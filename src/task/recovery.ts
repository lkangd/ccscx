// Startup reconciliation (spec §2.4 step 4, §11) for the Task service: every Task an earlier
// Supervisor left is loaded and settled from the evidence. A half-done unshare is repaired, a
// Worktree that is gone fails the Task, a Task that hadn't got its first Turn going goes on (or
// fails), a slot wait is taken up again, a Turn left running is looked up in Codex's rollout and
// ended, followed or sent again, and a persisted cleanup intent is finished. One Task's trouble is
// recorded on it as `recoveryError` and never stops the others.
import type { AppServerHost } from '../codex/app-server'
import { type CodexConnection, CodexRpcError } from '../codex/adapter'
import type { ClientParams, Turn as CodexTurn } from '../codex/protocol'
import type { Logger } from '../core/log'
import type { Registry } from '../registry/store'
import { ACTIVE_TURN_STATUSES, type FailureStage, type TaskDoc, type Turn } from '../registry/types'
import { commitPaths, worktreeMissing } from './commit'
import { recentSubjects } from './git'
import { type Live, type LiveTurn, newLiveTurn } from './live'
import { firstTurnText, lateSteerText, manualChangesText, withSteers } from './prompt'
import { linkedSharedPaths, repairUnshare } from './shared-paths'
import type { SlotGate } from './slot-gate'
import { waitsOnCap, waitsOnDrain } from './slots'

/** What recovery needs from the Task service. */
export type RecoveryHost = {
  registry(): Registry
  isLive(id: string): boolean
  /** Takes a Task an earlier Supervisor ran into memory. */
  load(doc: TaskDoc): Live
  log(live: Live): Logger
  appLog(): Logger
  /** Writes a document that may not be live. */
  update(doc: TaskDoc): void
  save(live: Live): void
  fail(live: Live, stage: FailureStage, message: string): void
  mainCheckout(): Promise<string>
  appServer(): AppServerHost
  slots(): SlotGate
  /** The Codex half of `starting`: the thread, then the first Turn once it has a slot. */
  begin(live: Live): Promise<void>
  firstTurn(live: Live, conn: CodexConnection): Promise<void>
  grantQueued(live: Live): void
  awaitDrain(live: Live): void
  runCleanup(doc: TaskDoc, o: { deleteBranch: boolean; force: boolean }): Promise<unknown>
  threadResumeParams(doc: TaskDoc, cwd: string): ClientParams<'thread/resume'>
  endTurn(live: Live, codexTurn: CodexTurn | null, lost?: boolean, recovered?: boolean): Promise<void>
  endTurnAndFail(live: Live, turn: LiveTurn, stage: FailureStage, message: string): void
  sendTurn(live: Live, turn: LiveTurn, text: string, conn: CodexConnection | null): Promise<void>
  preTurnCommit(live: Live, record: Turn, text: string): Promise<string>
  madeCommit(doc: TaskDoc, n: number, source: 'codex' | 'manual'): Promise<string | null>
  envOf(doc: TaskDoc): NodeJS.ProcessEnv
}

export class Recovery {
  constructor(private h: RecoveryHost) {}

  async run(): Promise<void> {
    // Every Task an earlier Supervisor left is this one's now (spec §2.4 step 4).
    const loaded: Live[] = []
    for (const e of this.h.registry().list()) {
      if (e.state !== 'ok' || e.doc.status === 'cleaned-up' || this.h.isLive(e.id)) continue
      loaded.push(this.h.load(e.doc))
    }
    for (const live of loaded) {
      try {
        await this.reconcileTask(live)
      } catch (err) {
        // One Task's trouble never stops the others, nor the Supervisor (spec §2.4).
        this.h.log(live).error('recovery.failed', { err })
        live.doc.recoveryError = (err as Error).message
        this.h.update(live.doc)
      }
    }
  }

  /**
   * One Task, from what the evidence settles (spec §11): a Turn left running is looked up in
   * Codex's rollout and ended, followed or sent again; then a persisted cleanup intent is finished.
   */
  private async reconcileTask(live: Live): Promise<void> {
    const { doc } = live
    if (doc.status !== 'failed') await this.repairUnshare(live)
    // Drift (spec §11): a Worktree that is gone fails the Task. A Turn still running in it is stopped.
    const missing = doc.status !== 'failed' && !doc.cleanup ? worktreeMissing(doc.worktree.path) : null
    if (missing && !ACTIVE_TURN_STATUSES.includes(doc.status)) return this.h.fail(live, 'worktree-missing', missing)
    if (doc.status === 'starting' || (doc.status === 'awaiting-slot' && !doc.turns.length && !doc.cleanup)) this.reconcileStart(live)
    else if (doc.status === 'awaiting-slot' && !doc.cleanup) this.reconcileQueuedWait(live)
    if (ACTIVE_TURN_STATUSES.includes(doc.status)) await this.reconcileTurn(live, !!missing)
    if (doc.cleanup?.state === 'intent') await this.finishCleanup(doc)
  }

  /** `unshare` half-done (spec §11): the temp clone is deleted and a link that went with it is relinked. */
  private async repairUnshare(live: Live): Promise<void> {
    const { doc } = live
    const r = await repairUnshare(doc.worktree.path, doc.worktree.sharedPaths, () => this.h.mainCheckout())
    if (!r.removed.length) return
    const l = this.h.log(live)
    l.warn('recovery.unshare-temp-removed', { temps: r.removed })
    for (const path of r.relinked) l.info('recovery.shared-path-relinked', { path })
  }

  /**
   * A Task that hadn't got its first Turn going. Without a Codex session it is failed: its setup
   * isn't idempotent, so it is never run again (spec §3.1). With one, or with only Codex left to
   * do (a drain wait, spec §4.6), it goes on from its persisted first prompt.
   */
  private reconcileStart(live: Live): void {
    const { doc } = live
    const drain = waitsOnDrain(doc)
    if (!doc.firstTurn || (!doc.codexSessionId && !drain)) return this.h.fail(live, 'thread-start', 'Supervisor stopped during start')
    this.h.log(live).info('recovery.first-turn', { waiting: doc.slotWait?.reason ?? null })
    if (drain) return void this.h.begin(live)
    if (doc.status === 'awaiting-slot') {
      // Its place in the repo FIFO is its `slotWait.requestedAt`, kept as it was.
      live.waiter = { grant: () => this.grantFirst(live), cancel: () => {} }
      return
    }
    void this.h.slots().takeSlot(live).then((ok) => ok && this.grantFirst(live))
  }

  /** A queued Turn that waited for a slot: it waits again, in its old place (spec §8.1). */
  private reconcileQueuedWait(live: Live): void {
    const { doc } = live
    if (waitsOnCap(doc) && doc.queue.items.length && !doc.queue.held) {
      live.waiter = { grant: () => this.h.grantQueued(live), cancel: () => {} }
      return
    }
    if (waitsOnDrain(doc) && doc.queue.items.length && !doc.queue.held) {
      this.h.awaitDrain(live)
      this.h.save(live)
      return
    }
    doc.status = 'idle'
    doc.slotWait = null
    this.h.save(live)
  }

  /** A first Turn got its slot: Turn 1 starts on a fresh thread if the last one never got that far. */
  private grantFirst(live: Live): void {
    this.h.appServer().connection().then(
      (conn) => this.h.firstTurn(live, conn),
      (e) => {
        this.h.log(live).error('slot.start-failed', { err: e })
        this.h.slots().granted.delete(live.doc.id)
        this.h.fail(live, 'thread-start', (e as Error).message)
      },
    )
  }

  /** Startup step (spec §5.5, §11 "cleanup half-done"): the cleanup is finished from its persisted intent. */
  private async finishCleanup(doc: TaskDoc): Promise<void> {
    const l = this.h.appLog().child({ taskId: doc.id, codexSessionId: doc.codexSessionId })
    l.info('cleanup.resumed', { deleteBranch: doc.cleanup!.deleteBranch, force: doc.cleanup!.forced })
    try {
      await this.h.runCleanup(doc, { deleteBranch: doc.cleanup!.deleteBranch, force: doc.cleanup!.forced })
    } catch (err) {
      // Refused (the hooks, say): the intent is cleared, and the reason recorded for doctor.
      doc.recoveryError = `cleanup: ${(err as Error).message}`
      this.h.update(doc)
      l.error('cleanup.resume-failed', { err })
    }
  }

  /**
   * A Turn that was active when the last Supervisor stopped (spec §11). Its thread is resumed on
   * the adopted app-server, or on a fresh one if none was left, and its rollout decides:
   * - finished there: the normal end-of-Turn pipeline, with its real outcome
   * - still running on a live app-server: followed, as if nothing happened (a pending Ask is replayed)
   * - still `inProgress` on a dead one, or missing: `interrupted/lost`
   * - never acknowledged: its id is adopted if the rollout has a Turn the Registry doesn't know,
   *   else it is sent again
   * A Task being cleaned up gets its Turn stopped and ended silently instead of followed.
   */
  private async reconcileTurn(live: Live, worktreeGone = false): Promise<void> {
    const { doc } = live
    const record = doc.turns.at(-1)
    if (!record || record.endedAt) {
      // Its end was written, but not the next Turn's start: nothing is running.
      doc.status = 'idle'
      this.h.save(live)
      return
    }
    const adopted = await this.h.appServer().adopted()
    const conn = adopted ?? (await this.h.appServer().connection())
    const turn = newLiveTurn(record, conn, 0)
    live.turn = turn
    const silent = !!doc.cleanup
    if (silent) turn.interrupt = { by: record.interruptedBy ?? 'cli', silent: true }
    // Neither is worth following: the Worktree is (about to be) gone.
    const stop = silent || worktreeGone
    const l = this.h.log(live)
    l.info('recovery.turn', { n: record.n, codexTurnId: record.codexTurnId, appServer: adopted ? 'adopted' : 'fresh' })

    let thread
    try {
      thread = (await conn.request('thread/resume', this.h.threadResumeParams(doc, live.threadCwd))).thread
      live.resumedOn = conn
    } catch (e) {
      if (!(e instanceof CodexRpcError && /no rollout found/i.test(e.message))) throw e
      if (record.codexTurnId || doc.turns.some((t) => t.codexTurnId)) {
        turn.resolveAccepted()
        turn.resolveSent()
        return this.h.endTurnAndFail(
          live,
          turn,
          'codex-session-missing',
          `Codex session ${doc.codexSessionId} is gone (${e.message}); its work is on ${doc.worktree.branch}`,
        )
      }
      // Codex never materialized the thread, so it never got this Turn.
      return stop ? this.endUnsent(live, turn) : this.resendTurn(live, turn)
    }
    const list = await conn.request('thread/turns/list', { threadId: doc.codexSessionId!, limit: 20, sortDirection: 'desc', itemsView: 'full' })
    if (!record.codexTurnId) {
      const known = new Set(doc.turns.flatMap((t) => (t.codexTurnId ? [t.codexTurnId] : [])))
      const unknown = list.data.find((t) => !known.has(t.id))
      if (!unknown) return stop ? this.endUnsent(live, turn) : this.resendTurn(live, turn)
      record.codexTurnId = unknown.id // the turn/start that went out before the crash (spec §11)
      this.h.save(live)
      l.info('recovery.turn-adopted', { n: record.n, codexTurnId: unknown.id })
    }
    turn.resolveSent()
    turn.resolveAccepted()
    const codexTurn = list.data.find((t) => t.id === record.codexTurnId)
    if (!turn.ended) {
      if (codexTurn && codexTurn.status !== 'inProgress') await this.h.endTurn(live, codexTurn, false, true)
      else if (codexTurn && thread.status.type === 'active' && !stop) {
        l.info('recovery.turn-followed', { n: record.n })
        return // its own events end it
      } else {
        l.info('recovery.turn-lost', { n: record.n, inRollout: !!codexTurn })
        // Ended `lost` first, so Codex's own `interrupted` for it changes nothing.
        const ending = this.h.endTurn(live, null, true, true)
        if (codexTurn && thread.status.type === 'active') {
          // Its Worktree is gone, or about to go: stop it.
          await conn.request('turn/interrupt', { threadId: doc.codexSessionId!, turnId: record.codexTurnId! }).catch(() => {})
        }
        await ending
      }
    }
    await turn.done
  }

  /** A Turn Codex never got, on a Task that can't go on: it ends `lost` without being sent. */
  private async endUnsent(live: Live, turn: LiveTurn): Promise<void> {
    turn.resolveSent()
    turn.resolveAccepted()
    await this.h.endTurn(live, null, true)
  }

  /** Sends a Turn Codex never acknowledged again, from its record (spec §11). */
  private async resendTurn(live: Live, turn: LiveTurn): Promise<void> {
    const record = turn.record
    this.h.log(live).info('recovery.turn-resent', { n: record.n, kind: record.kind })
    const { doc } = live
    let text = await this.turnText(doc, record)
    if (record.kind === 'follow-up' || record.kind === 'late-steer') {
      // Its pre-Turn commit may have been made before the crash, or not at all.
      record.preTurnCommit ??= await this.h.madeCommit(doc, record.n, 'manual')
      if (record.preTurnCommit) {
        this.h.save(live)
        text = manualChangesText(text, { commit: record.preTurnCommit, files: await commitPaths(doc.worktree.path, this.h.envOf(doc), record.preTurnCommit) })
      } else text = await this.h.preTurnCommit(live, record, text)
    }
    await this.h.sendTurn(live, turn, text, null)
  }

  /** A Turn's input as `turn/start` sends it, rebuilt from its record (before any pre-Turn commit note). */
  private async turnText(doc: TaskDoc, record: Turn): Promise<string> {
    if (record.kind === 'initial')
      return firstTurnText(withSteers(record.prompt, record.steers.map((s) => s.text)), {
        branch: doc.worktree.branch,
        sharedPaths: linkedSharedPaths(doc),
        subjects: await recentSubjects(doc.worktree.baseCommit, { cwd: doc.worktree.path, env: this.h.envOf(doc) }),
      })
    if (record.kind === 'late-steer') return lateSteerText(record.prompt)
    return record.prompt
  }
}
