// The Task service: the Supervisor's Task logic (spec §3, §4.3, §4.4, §5.1, §5.4). It owns the
// live Tasks in memory, is the only writer of their Registry documents, and drives Codex through
// the AppServerHost. Request methods: `launch` and `status`.
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize } from 'node:path'
import { type AdoptedStopper, AppServerHost, type AppServerLauncher, versionFromUserAgent } from '../codex/app-server'
import type { CodexPin } from '../codex/install'
import { CodexPreflight } from '../codex/preflight'
import { exhaustedUntil, fromRead, isApiKeyRefusal, mergeSnapshot, readUsage, usageHeader, type UsageState, usageWarnings, writeUsage } from '../codex/usage'
import { type CodexConnection, CodexRpcError, type WireTap } from '../codex/adapter'
import type {
  ClientParams,
  DynamicToolCallResponse,
  ServerNotification,
  ServerRequestParams,
  ThreadItem,
  Turn as CodexTurn,
  TurnError,
} from '../codex/protocol'
import type { Clock, Timer } from '../core/clock'
import { crashPoint } from '../core/crash'
import { CcscxError, type Hint } from '../core/errors'
import type { Logger } from '../core/log'
import { canonicalPath } from '../core/paths'
import { resolveRepo } from '../core/repo'
import { DEFAULT_TIMINGS, type Timings } from '../core/timings'
import { ACTIVE_TURN_STATUSES, type Actor, type FailureStage, type QueueItem, type TaskDoc, type Turn, type TurnKind } from '../registry/types'
import type { Connection, Supervisor } from '../supervisor/supervisor'
import { installPushes } from '../push/supervisor'
import { branchTip, deleteBranch as deleteBranchRef, removeWorktree, unmergedCommits } from './cleanup'
import {
  cleanupCommitMessage,
  codexCommitMessage,
  commitErrorOf,
  type CommitResult,
  commitPaths,
  commitWorktree,
  type FileStat,
  findTurnCommit,
  filesTouched,
  manualCommitMessage,
  type OutcomeLabel,
  worktreeMissing,
} from './commit'
import { DEFAULT_TASK_CONFIG, type LaunchOverrides, loadRepoConfig, resolveOptions, taskSnapshot, userCodexDefaults } from './config'
import { mergedEnv, STRIPPED_PATTERNS } from './env'
import { runGit, tryGit } from './git'
import { newTaskId } from './ids'
import { applyNotification, newProgress, type ProgressState } from './progress'
import { type ObserveParams, Observers } from './observers'
import { codexVersionsInUse, type PruneParams, type PruneResult, prunePlan, removeFiles } from './prune'
import { parseDuration } from '../core/duration'
import { runSetup } from './setup'
import { detectUnshared, expandSharedPaths, linkSharedPaths, type SharedPathPlan, type ToolAnswer, unshare } from './shared-paths'
import {
  DYNAMIC_TOOLS,
  firstTurnText,
  hookFixText,
  hookOfFixText,
  hookOutputTail,
  lateSteerText,
  manualChangesText,
  manualHookFailedText,
  textInput,
  withSteers,
} from './prompt'
import { cut, enqueue, enqueueLateSteer, heldText, newestNotifies, openAsks, pickAsk, type QueueView, queueView, storeNotify, toolText } from './messaging'
import { type CatchUp, catchUp, chainEnd, requireOwner, turnLine, undelivered } from './ownership'
import { capFifo, DEFAULT_MAX_ACTIVE_TURNS, hasActiveTurn, ordinal, requestTime } from './slots'
import { type TaskListFacts, type TaskStatusFacts, taskDiffStat, taskList, taskStatus, unknownTask } from './status'
import { type CatchUpTask, type FinishedEvent, finishedBody, type HumanNote, type NextState, type PushEvent } from '../push/render'
import { finishedEvent, sendToOwner, sendToOwnerId } from '../push/supervisor'

export type TaskServiceOptions = {
  /** The environment the Supervisor inherited from the client that spawned it (spec §9.3). */
  env: NodeJS.ProcessEnv
  clock: Clock
  log: Logger
  timings?: Timings
  /** Starts the app-server. Default: spawn the pinned binary. */
  launcher?: AppServerLauncher
  /** The Codex to install on demand. Default: the pin this bundle was built with. */
  codexPin?: CodexPin
  /** Stops an adopted old-version app-server once it has drained. Default: by its app-server.pid. */
  stopAdopted?: AdoptedStopper
  /** A tap on every app-server connection's messages, for `test:live` transcripts (spec §13.3). */
  wireTap?: () => WireTap
}

export type LaunchParams = {
  title: string
  prompt: string
  /** A commit-ish to branch from. Default: HEAD of `checkout`. */
  base?: string
  /** A subpath of the Worktree for the thread's cwd (monorepos). */
  cwd?: string
  /** These three override `.ccscx.json` `defaults` (spec §4.5, §9.2). Nothing else can be overridden per Task. */
  network?: boolean
  model?: string | null
  reasoning?: string | null
  /** The caller's checkout (any worktree of the repo). Default: the Main checkout. */
  checkout?: string
  /**
   * The MCP server's inbox socket (`CLAUDE_CODE_MESSAGING_SOCKET`), null when it has none. Preflight
   * warns when it is missing (spec §7.2 check 6). Left out by the CLI, which has no inbox.
   */
  inboxSocket?: string | null
}

export type LaunchResult = {
  task: string
  status: 'starting'
  branch: string
  base: string
  worktree: string
  warnings?: string[]
  note: string
  /** The cap is full (spec §7.1, §8.1): the first Turn will wait, `position` in the repo FIFO, `active` as `4/4`. */
  awaitingSlot?: true
  position?: number
  active?: string
}

/** `verbose` adds the Task's snapshot (`options`, `config`; spec §9.2). */
export type StatusParams = { task?: string; verbose?: boolean }

/** The `doctor` method's result (ticket 17). */
export type DoctorFacts = {
  preflightPassed: boolean
  appServer: { version: string | null; codexHome: string } | null
}

/** `task` is a Task id or a Codex session ID. */
export type AttachParams = { task?: string }

export type SendParams = { task?: string; prompt?: string }

/**
 * Started at once on an idle Task, else queued (spec §6.2, §7.1): `startsAfter` while a Turn is
 * active or starting, `held` (with the call that lifts it) while the queue is held.
 */
/** `warnings`: `codex usage limit reached until HH:MM` (spec §7.1). */
export type SendResult = ({ started: true; turn: number } | QueuedResult) & { warnings?: string[] }

type QueuedResult = {
  queued: true
  item: string
  position: number
  startsAfter?: string
  held?: string
  /** The Task waits for a slot (spec §8.1): its place in the repo FIFO, and the Active Turns as `4/4`. */
  awaitingSlot?: true
  slotPosition?: number
  active?: string
}

/** `drop` is an item id or `"all"`; `resume` lifts the hold and starts the next Turn. */
export type QueueParams = { task?: string; resume?: boolean; drop?: string }

export type QueueResult = {
  dropped?: string[]
  started?: string
  queue: QueueView
  awaitingSlot?: true
  slotPosition?: number
  active?: string
  /** On `resume`: `codex usage limit reached until HH:MM` (spec §7.1). */
  warnings?: string[]
}

export type InterruptParams = { task?: string }

/**
 * `turnEnded` is the `finished` body (spec §7.4) without its `→` line. `note` says when Codex
 * didn't stop in time and its app-server was killed.
 */
export type InterruptResult = { interrupted: boolean; turnEnded: string; queue: QueueView; note?: string }

/** `ask` is needed only when more than one Ask is open (spec §6.3). */
export type ReplyParams = { task?: string; text?: string; ask?: string }

export type ReplyResult = { answered: string; status: TaskDoc['status']; stillOpen?: string[] }

export type SteerParams = { task?: string; text?: string }

export type CleanupParams = { task?: string; deleteBranch?: boolean; force?: boolean }

/** Spec §7.1: `branch` reads `ccscx/<id> kept at <sha>` or `ccscx/<id> deleted`. */
export type CleanupResult = { cleanedUp: true; worktreeRemoved: string; branch: string }

/** Spec §6.1, §7.1. */
export type SteerResult =
  | { delivered: 'steered'; turn: number; note?: string }
  | { delivered: 'follow-up-turn'; turn: number; note: string }
  | { delivered: 'queued-follow-up-turn'; item: string; held: string }

/** A Task this Supervisor is working on. `doc` is the source of truth; the Registry copy follows it. */
type Live = {
  doc: TaskDoc
  /** The canonical thread cwd: the Worktree root or its `cwd` subpath. */
  threadCwd: string
  turn: LiveTurn | null
  progressTimer: Timer | null
  lastProgressWrite: number
  /** The thread's latest token total, so each Turn's Progress counts its own tokens. */
  threadTokens: number
  /** The pending `ask` calls, by callId: answering one unblocks Codex. */
  askWaiters: Map<string, (r: DynamicToolCallResponse) => void>
  /** The Notify coalescing window (spec §6.4), and the total already pushed or parked. */
  notifyTimer: Timer | null
  notifiesPushed: number
  /** Set while the Task waits in the repo FIFO (spec §8.1): `grant` starts its Turn, `cancel` drops the wait. */
  waiter: { grant: () => void; cancel: () => void } | null
  /** The app-server connection its thread was started or resumed on; any other needs `thread/resume` first. */
  resumedOn: CodexConnection | null
}

type LiveTurn = {
  record: Turn
  /** The app-server connection the Turn runs on. */
  conn: CodexConnection
  /** Every item Codex completed in this Turn, in order. */
  items: ThreadItem[]
  /** The last `error{willRetry: false}`, for the failure cause. */
  lastError: TurnError | null
  progress: ProgressState
  ended: boolean
  /** Settles once `turn/start` is about to go out, after the pre-Turn commit (or the Turn ended first). */
  sent: Promise<void>
  resolveSent: () => void
  /** Settles once `turn/start` has answered (either way). */
  accepted: Promise<void>
  resolveAccepted: () => void
  /** Resolves when the end-of-Turn pipeline is done, with the queued Turn it started, if any. */
  done: Promise<TurnEnd>
  resolveDone: (e: TurnEnd) => void
  /** Resolves as soon as the Turn has stopped (`turn/completed`, or lost), before the pipeline. */
  stopped: Promise<void>
  resolveStopped: () => void
  /** Set by `interrupt` before `turn/interrupt` is sent. `silent`: a forced cleanup's, never pushed. */
  interrupt: { by: Actor; silent?: true } | null
  /** The queue items the CLI added while this Turn ran, for the `Human:` line (spec §7.4). */
  humanQueued: Set<string>
}

/** `finished`: the Turn's `finished` event as it stood at step 6, for an `interrupt` result. */
type TurnEnd = { started: { item: string; n: number } | null; event: TurnEndedEvent; finished: FinishedEvent }

/**
 * A Turn that just ended, as the end-of-Turn pipeline hands it to listeners (the `finished` push).
 * `inResult`: the owner's own `interrupt` call returns the body, so nothing is pushed (spec §7.3).
 */
export type TurnEndedEvent = {
  task: TaskDoc
  turn: Turn
  next: NextState
  human?: HumanNote
  inResult: boolean
  /** The root Turn of the hook-fix chain this Turn belongs to (itself, for a root that gave up at once). */
  chainRoot?: Turn
  /** The chain goes on with a fix-up Turn: no push until it ends (spec §5.4 step 6). */
  chainContinues?: boolean
}

const MAX_ID_TRIES = 20
const DIRTY_PATHS_SHOWN = 5

export function installTaskService(sup: Supervisor, o: TaskServiceOptions): TaskService {
  const svc = new TaskService(sup, o)
  sup.handle('launch', (p, conn) => svc.launch(p as LaunchParams, conn))
  sup.handle('status', (p, conn) => svc.status((p ?? {}) as StatusParams, conn))
  sup.handle('attach', (p, conn) => svc.attach((p ?? {}) as AttachParams, conn))
  sup.handle('send', (p, conn) => svc.send((p ?? {}) as SendParams, conn))
  sup.handle('reply', (p, conn) => svc.reply((p ?? {}) as ReplyParams, conn))
  sup.handle('steer', (p, conn) => svc.steer((p ?? {}) as SteerParams, conn))
  sup.handle('queue', (p, conn) => svc.queue((p ?? {}) as QueueParams, conn))
  sup.handle('interrupt', (p, conn) => svc.interrupt((p ?? {}) as InterruptParams, conn))
  sup.handle('cleanup', (p, conn) => svc.cleanup((p ?? {}) as CleanupParams, conn))
  // Ticket 16: read-only observers (`tail --follow`) and `prune`.
  sup.handle('observe', (p, conn) => svc.observers.observe((p ?? {}) as ObserveParams, conn))
  sup.handle('prune', (p) => svc.prune((p ?? {}) as PruneParams))
  // Ticket 17: what `ccscx doctor` can only learn from a running Supervisor.
  sup.handle('doctor', () => svc.doctorFacts())
  installPushes(sup, svc, o.log)
  return svc
}

export class TaskService {
  readonly appServer: AppServerHost
  readonly preflight: CodexPreflight
  /** `tail --follow` subscriptions (spec §2.3). Told of every Registry write and Progress change. */
  readonly observers: Observers
  private live = new Map<string, Live>()
  private byThread = new Map<string, Live>()
  private timings: Timings
  private closing = false
  /** `limits.maxActiveTurns`, re-read at startup and at every `launch` (spec §8.1). */
  private cap = DEFAULT_MAX_ACTIVE_TURNS
  /** Tasks handed a slot whose Turn hasn't started yet: they count as Active Turns. */
  private granted = new Set<string>()
  /** The account's Codex usage (spec §4.7, §8.3), as last read or merged. */
  private usage: UsageState | null
  /** The read on the latest connection, which `launch` waits for so its warnings are current. */
  private usageRead: Promise<void> = Promise.resolve()

  constructor(
    private sup: Supervisor,
    private o: TaskServiceOptions,
  ) {
    this.timings = o.timings ?? DEFAULT_TIMINGS
    this.observers = new Observers(sup, { doc: (id) => this.doc(id), all: () => this.docs() })
    this.appServer = new AppServerHost({
      paths: sup.paths,
      env: o.env,
      clock: o.clock,
      timings: this.timings,
      log: o.log,
      launcher: o.launcher,
      binary: () => {
        const bin = this.preflight.binary()
        if (!bin) throw new CcscxError('codex-not-installed', `Codex ${this.preflight.pin.version} is not installed`)
        return bin
      },
      stopAdopted: o.stopAdopted,
      wireTap: o.wireTap,
      activeTurns: () => sup.registry.list().filter((e) => e.state === 'ok' && ACTIVE_TURN_STATUSES.includes(e.doc.status)).length,
    })
    this.usage = readUsage(sup.paths.usage)
    this.appServer.onConnect((conn) => {
      this.subscribe(conn)
      this.usageRead = this.readUsage(conn)
    })
    sup.onOwnerHello((c) => {
      for (const id of this.failedAtStartup) {
        const doc = this.doc(id)
        if (doc?.ownerId !== c.ownerId) continue
        this.failedAtStartup.delete(id)
        this.firedFailed(doc)
      }
    })
    this.preflight = new CodexPreflight({ paths: sup.paths, env: o.env, host: this.appServer, clock: o.clock, log: o.log, pin: o.codexPin })
    this.capRead = this.readCap()
  }

  /** Stops timers and the Codex connection. With `stopAppServer`, also stops a server it started. */
  async close(opts: { stopAppServer?: boolean } = {}): Promise<void> {
    this.closing = true
    for (const l of this.live.values()) {
      if (l.progressTimer) this.o.clock.clearTimeout(l.progressTimer)
      if (l.notifyTimer) this.o.clock.clearTimeout(l.notifyTimer)
    }
    if (opts.stopAppServer ?? true) await this.appServer.stop()
    else this.appServer.disconnect()
  }

  // ---- launch ----

  async launch(p: LaunchParams, conn: Connection): Promise<LaunchResult> {
    if (typeof p?.title !== 'string' || !p.title.trim()) throw new CcscxError('bad-params', 'launch needs a title')
    if (typeof p.prompt !== 'string' || !p.prompt.trim()) throw new CcscxError('bad-params', 'launch needs a prompt')
    const overrides = launchOverrides(p)
    const main = await this.mainCheckout()
    const checkout = await this.checkout(p.checkout ?? main)
    if (p.inboxSocket !== undefined && p.inboxSocket !== null && typeof p.inboxSocket !== 'string') {
      throw new CcscxError('bad-params', 'inboxSocket must be a path or null')
    }
    const preflightWarnings = await this.preflight.atLaunch({ inboxSocket: p.inboxSocket })
    await this.usageRead
    // .ccscx.json, always from the Main checkout's working tree, snapshotted into the Task (spec §9.2).
    const home = this.o.env.HOME || homedir()
    const repoConfig = loadRepoConfig(main, { home, gitCommonDir: this.sup.repo.identity })
    this.setCap(repoConfig.config.limits.maxActiveTurns)
    const options = resolveOptions(overrides, repoConfig.config.defaults, userCodexDefaults(home))
    const config = taskSnapshot(repoConfig.config)
    const env = mergedEnv(this.o.env, DEFAULT_TASK_CONFIG)
    const g = { cwd: checkout, env }

    const baseSpec = p.base ?? 'HEAD'
    const baseCommit = (await tryGit(['rev-parse', '--verify', '--quiet', `${baseSpec}^{commit}`], g))?.trim()
    if (!baseCommit) throw new CcscxError('bad-base', `base '${baseSpec}' is not a commit in this repo`)
    const baseBranch = p.base === undefined ? await currentBranch(g) : await branchOf(p.base, g)
    const subpath = threadSubpath(p.cwd)

    const warnings: string[] = [...repoConfig.warnings, ...preflightWarnings, ...this.usageWarnings({ nearLimit: true })]
    // Expanded against the Main checkout now, so a skipped Shared path warns in the result (spec §5.2, §7.1).
    const sharedPlan = await expandSharedPaths(main, config.sharedPaths)
    for (const s of sharedPlan.skipped) warnings.push(`Shared path ${s} is not in the Main checkout; skipped`)
    // Launched from the Main checkout, its Shared paths do reach the Worktree, through the links.
    const linked = checkout === main ? sharedPlan.paths : []
    const dirtyPaths = porcelainPaths(await runGit(['status', '--porcelain=v1', '-z', '--untracked-files=all'], g)).filter(
      (d) => !linked.some((s) => d === s || d.startsWith(s + '/')),
    )
    if (dirtyPaths.length) {
      const shown = dirtyPaths.slice(0, DIRTY_PATHS_SHOWN).join(', ')
      const more = dirtyPaths.length > DIRTY_PATHS_SHOWN ? ', …' : ''
      warnings.push(`base checkout has ${dirtyPaths.length} uncommitted changes; they are not in the Worktree: ${shown}${more}`)
    }

    mkdirSync(this.sup.paths.worktreesDir, { recursive: true })
    const worktreesDir = realpathSync(this.sup.paths.worktreesDir)
    let id = ''
    for (let i = 0; ; i++) {
      if (i === MAX_ID_TRIES) throw new CcscxError('task-id-exhausted', 'could not pick a free Task id; try another title')
      id = newTaskId(p.title)
      const taken =
        this.live.has(id) ||
        this.sup.registry.read(id) !== null ||
        (await tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/ccscx/${id}`], g)) !== null ||
        existsSync(join(worktreesDir, id))
      if (!taken) break
    }
    const worktree = join(worktreesDir, id)
    const branch = `ccscx/${id}`
    const at = this.iso()
    const doc: TaskDoc = {
      schemaVersion: 1,
      id,
      title: p.title.trim(),
      status: 'starting',
      createdAt: at,
      updatedAt: at,
      ownerId: conn.ownerId,
      codexSessionId: null,
      codexVersion: null,
      options,
      config,
      worktree: { path: worktree, branch, baseCommit, baseBranch, cwd: subpath, sharedPaths: [] },
      failure: null,
      recoveryError: null,
      slotWait: null,
      turns: [],
      queue: { held: null, items: [] },
      asks: [],
      notifies: { total: 0, recent: [] },
      delivery: { notifiesDelivered: 0, turnsDelivered: 0 },
      progress: null,
      cleanup: null,
      firstTurn: { prompt: p.prompt, steers: [] },
    }
    const live = newLive(doc)
    this.live.set(id, live)
    this.save(live)
    this.log(live).info('task.created', { ownerId: doc.ownerId, baseCommit, baseBranch, branch }, { prompt: p.prompt })
    // Where its first Turn will stand, counting the Tasks still starting ahead of it (spec §7.1).
    const ahead = this.activeTurns() + this.startingTasks(id) + capFifo(this.docs()).length
    void this.start(live, checkout, { main, sharedPlan })
    this.dispatchSlots() // a raised cap frees slots at once

    const result: LaunchResult = {
      task: id,
      status: 'starting',
      branch,
      base: baseBranch ? `${baseBranch} @ ${baseCommit.slice(0, 7)}` : baseCommit.slice(0, 7),
      worktree,
      note: 'Codex is starting. The end of each Turn arrives as a [ccscx] push; status(task) shows progress meanwhile.',
    }
    if (warnings.length) result.warnings = warnings
    if (ahead >= this.cap) Object.assign(result, { awaitingSlot: true, position: ahead - this.cap + 1, active: `${this.activeTurns()}/${this.cap}` })
    return result
  }

  /** The caller's checkout, which must be a worktree of this Supervisor's repo. */
  private async checkout(dir: string): Promise<string> {
    let repo
    try {
      repo = await resolveRepo(dir, this.o.env)
    } catch {
      throw new CcscxError('not-a-repo', `not inside a git repo: ${dir}`)
    }
    if (repo.identity !== this.sup.repo.identity) throw new CcscxError('other-repo', `${dir} is not a checkout of this Supervisor's repo`)
    return realpathSync(dir)
  }

  private async mainCheckout(): Promise<string> {
    const out = await runGit(['worktree', 'list', '--porcelain'], { cwd: this.sup.repo.identity, env: this.o.env })
    const first = out.split('\n').find((l) => l.startsWith('worktree '))
    if (!first) throw new CcscxError('not-a-repo', 'the repo has no main checkout')
    return canonicalPath(first.slice('worktree '.length))
  }

  // ---- starting ----

  private async start(live: Live, checkout: string, prep: { main: string; sharedPlan: SharedPathPlan }): Promise<void> {
    const { doc } = live
    const env = this.envOf(doc)
    try {
      await runGit(['worktree', 'add', '-b', doc.worktree.branch, doc.worktree.path, doc.worktree.baseCommit], { cwd: checkout, env })
      await runGit(['worktree', 'lock', '--reason', `ccscx task ${doc.id}`, doc.worktree.path], { cwd: checkout, env })
      live.threadCwd = canonicalPath(live.threadCwd)
      this.log(live).info('worktree.created', { path: doc.worktree.path })
    } catch (e) {
      return this.fail(live, 'worktree', (e as Error).message)
    }
    // Shared paths (spec §5.2), then the setup command (§5.3), before thread/start.
    try {
      doc.worktree.sharedPaths = await linkSharedPaths({ main: prep.main, worktree: doc.worktree.path, env }, prep.sharedPlan)
      this.save(live)
      this.log(live).info('shared-paths.linked', { linked: prep.sharedPlan.paths.length, skipped: prep.sharedPlan.skipped.length })
    } catch (e) {
      return this.fail(live, 'shared-paths', (e as Error).message)
    }
    const setup = doc.config.setup
    if (setup.command) {
      const logPath = join(this.sup.paths.logsDir, `setup-${doc.id}.log`)
      this.log(live).info('setup.started', { logPath })
      const r = await runSetup({
        command: setup.command,
        shell: doc.config.shell,
        cwd: doc.worktree.path,
        env,
        logPath,
        timeoutMs: setup.timeoutMinutes * 60_000,
        clock: this.o.clock,
      })
      if (!r.ok) return this.fail(live, 'setup', r.message, r.logTail)
      this.log(live).info('setup.finished', { durationMs: r.durationMs })
    }

    // The pinned Codex, installed on demand (spec §4.1), then whatever preflight couldn't check
    // before it was there (§7.2).
    let bin: string
    try {
      bin = await this.preflight.install(() => this.setInstalling(live, `installing codex ${this.preflight.pin.version}`))
    } catch (e) {
      return this.fail(live, 'codex-install', (e as Error).message)
    } finally {
      if (live.doc.progress?.installing) this.setInstalling(live, null)
    }
    try {
      await this.preflight.complete(bin)
    } catch (e) {
      const code = e instanceof CcscxError ? e.code : ''
      const stage: FailureStage = code === 'codex-version-mismatch' || code === 'codex-config-invalid' ? 'codex-install' : 'thread-start'
      return this.fail(live, stage, (e as Error).message)
    }
    await this.begin(live)
  }

  /**
   * The Codex half of `starting`, once the Worktree is ready: the thread, then the first Turn once
   * it has a slot. A restarted Supervisor picks up a Task that was waiting out a drain here too.
   */
  private async begin(live: Live): Promise<void> {
    const { doc } = live
    let conn: CodexConnection
    try {
      // An adopted app-server on another Codex version keeps its running Turns; new ones wait
      // for it to drain and be swapped for the pinned one (spec §4.6). The wait isn't capped.
      if (await this.appServer.draining()) {
        doc.status = 'awaiting-slot'
        doc.slotWait ??= { reason: 'codex-upgrade', requestedAt: this.iso() }
        this.save(live)
        this.log(live).info('task.awaiting-slot', { reason: 'codex-upgrade' })
        this.sup.kick()
      }
      conn = await this.appServer.connection()
    } catch (e) {
      if (doc.cleanup) return
      const stage: FailureStage = e instanceof CcscxError && e.code === 'codex-not-installed' ? 'codex-install' : 'thread-start'
      return this.fail(live, stage, (e as Error).message)
    }
    // Cleaned up (or being cleaned up) while it waited for its slot (spec §5.5).
    if (doc.cleanup) return
    doc.slotWait = null
    crashPoint('start.before-thread-start')
    try {
      const r = await conn.request('thread/start', this.threadStartParams(doc, live.threadCwd))
      doc.codexSessionId = r.thread.id
      doc.codexVersion = versionFromUserAgent(conn.serverInfo.userAgent)
      this.byThread.set(r.thread.id, live)
      live.resumedOn = conn
    } catch (e) {
      return this.fail(live, 'thread-start', (e as Error).message)
    }
    this.log(live).info('thread.started', { codexVersion: doc.codexVersion })
    // Only turn/start is gated by the cap (spec §8.1). Dropping the waiting Turn leaves the Task idle.
    if (!(await this.takeSlot(live))) return
    await this.firstTurn(live, conn)
  }

  /** Turn 1, from the persisted first prompt; Steers sent while starting join its input (spec §6.1). */
  private async firstTurn(live: Live, conn: CodexConnection): Promise<void> {
    const { doc } = live
    const first = doc.firstTurn
    if (!first || doc.turns.length) return
    const steers = first.steers
    const text = firstTurnText(withSteers(first.prompt, steers.map((s) => s.text)), { branch: doc.worktree.branch, sharedPaths: linkedSharedPaths(doc) })
    await this.startTurn(live, conn, 'initial', first.prompt, text, steers)
  }

  private threadStartParams(doc: TaskDoc, cwd: string): ClientParams<'thread/start'> {
    const s = this.fixedSettings(doc)
    return {
      cwd,
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
      ...(doc.options.model ? { model: doc.options.model } : {}),
      config: {
        'sandbox_workspace_write.network_access': s.network,
        'sandbox_workspace_write.writable_roots': s.writableRoots,
        // `set` is the whole merged environment; `exclude` keeps an app-server that was started
        // with CLAUDE_*/CCSCX_* (an older ccscx's, adopted) from passing them on (spec §9.3).
        'shell_environment_policy.exclude': [...STRIPPED_PATTERNS],
        'shell_environment_policy.set': s.env,
        ...(doc.options.reasoning ? { model_reasoning_effort: doc.options.reasoning } : {}),
      },
      dynamicTools: DYNAMIC_TOOLS,
    }
  }

  /** `thread/resume` carries the same fixed settings as `thread/start` (spec §4.3). */
  private threadResumeParams(doc: TaskDoc, cwd: string): ClientParams<'thread/resume'> {
    const { dynamicTools: _, ...settings } = this.threadStartParams(doc, cwd)
    return { threadId: doc.codexSessionId!, excludeTurns: true, ...settings }
  }

  /**
   * The connection a Turn starts on, with the Task's thread loaded there: the pinned app-server's
   * (waiting out an old server's drain, spec §4.6), after `thread/resume` if the thread was started
   * or resumed on another connection (a restart, a dead or killed app-server, spec §11). A thread
   * Codex never materialized (no Turn of it was ever acknowledged) has nothing to resume, so a
   * fresh one is started. Throws `codex-session-missing` when the rollout is gone.
   */
  private async threadConnection(live: Live, conn: CodexConnection | null): Promise<CodexConnection> {
    if (!conn || conn !== this.appServer.current()) conn = await this.appServer.connection()
    if (live.resumedOn === conn) return conn
    const { doc } = live
    const materialized = doc.codexSessionId && doc.turns.some((t) => t.codexTurnId)
    if (!materialized) {
      const r = await conn.request('thread/start', this.threadStartParams(doc, live.threadCwd))
      if (doc.codexSessionId) this.byThread.delete(doc.codexSessionId)
      doc.codexSessionId = r.thread.id
      this.byThread.set(r.thread.id, live)
      this.log(live).info('thread.started', { codexVersion: versionFromUserAgent(conn.serverInfo.userAgent), replacing: 'unmaterialized' })
    } else {
      try {
        await conn.request('thread/resume', this.threadResumeParams(doc, live.threadCwd))
      } catch (e) {
        if (e instanceof CodexRpcError && /no rollout found/i.test(e.message))
          throw new CcscxError('codex-session-missing', `Codex session ${doc.codexSessionId} is gone (${e.message}); its work is on ${doc.worktree.branch}`)
        throw e
      }
      this.log(live).info('thread.resumed', { codexVersion: versionFromUserAgent(conn.serverInfo.userAgent) })
    }
    doc.codexVersion = versionFromUserAgent(conn.serverInfo.userAgent)
    live.resumedOn = conn
    this.save(live)
    return conn
  }

  private turnStartParams(live: Live, text: string): ClientParams<'turn/start'> {
    const { doc } = live
    const s = this.fixedSettings(doc)
    return {
      threadId: doc.codexSessionId!,
      input: textInput(text),
      cwd: live.threadCwd,
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: s.writableRoots, networkAccess: s.network, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
      ...(doc.options.model ? { model: doc.options.model } : {}),
      ...(doc.options.reasoning ? { effort: doc.options.reasoning as ClientParams<'turn/start'>['effort'] } : {}),
    }
  }

  /** The settings of spec §4.3 that go on every thread and Turn call, whatever any config layer says. */
  private fixedSettings(doc: TaskDoc) {
    const writableRoots = [doc.worktree.path, ...doc.config.writableRoots.map((r) => canonicalPath(r))]
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(this.envOf(doc))) if (v !== undefined) env[k] = v
    return { network: doc.options.network, writableRoots, env }
  }

  // ---- Turns ----

  private async startTurn(
    live: Live,
    conn: CodexConnection,
    kind: TurnKind,
    prompt: string,
    text: string,
    steers: Turn['steers'] = [],
  ): Promise<void> {
    const { doc } = live
    // A fix-up Turn follows the Turn whose hooks failed: the chain's root, or the previous fix-up.
    const prev = doc.turns.at(-1)
    const hookFix = kind === 'hook-fix' && prev ? { rootTurn: prev.hookFix?.rootTurn ?? prev.n, attempt: (prev.hookFix?.attempt ?? 0) + 1 } : null
    const record: Turn = {
      n: doc.turns.length + 1,
      kind,
      codexTurnId: null,
      prompt,
      steers,
      startedAt: this.iso(),
      endedAt: null,
      outcome: null,
      finalMessage: null,
      filesTouched: [],
      preTurnCommit: null,
      commit: null,
      commitError: null,
      hookFix,
    }
    doc.turns.push(record)
    doc.status = 'running'
    doc.slotWait = null
    this.granted.delete(doc.id) // the Turn holds the slot from here
    const unchecked = doc.progress?.notifiesSinceCheck ?? 0
    doc.progress = newProgress({ n: record.n, startedAt: record.startedAt }, record.startedAt)
    doc.progress.notifiesSinceCheck = unchecked // counts since the last status(task), across Turns
    if (kind === 'initial') delete doc.firstTurn // it is the Turn record now
    const turn = newLiveTurn(record, conn, live.threadTokens)
    live.turn = turn
    this.save(live) // the Turn record is written before turn/start (spec §10.1)
    this.sup.kick()
    // Edits made in the Worktree since the last Turn get their own commit first (spec §5.4). Not
    // before a fix-up Turn: what is uncommitted then is the chain's own work.
    if (kind === 'follow-up' || kind === 'late-steer') text = await this.preTurnCommit(live, record, text)
    return this.sendTurn(live, turn, text, conn)
  }

  /**
   * The rest of a Turn's start, once its record is written: the thread loaded on the connection,
   * then `turn/start`. Recovery resends a Turn Codex never acknowledged through here too.
   */
  private async sendTurn(live: Live, turn: LiveTurn, text: string, conn: CodexConnection | null): Promise<void> {
    const record = turn.record
    const accept = turn.resolveAccepted
    try {
      if (!turn.interrupt) turn.conn = await this.threadConnection(live, conn)
    } catch (e) {
      turn.resolveSent()
      accept()
      if (e instanceof CcscxError && e.code === 'codex-session-missing') return this.endTurnAndFail(live, turn, 'codex-session-missing', e.message)
      this.log(live).error('turn.start-failed', { n: record.n, err: e })
      turn.lastError = { message: (e as Error).message, codexErrorInfo: null, additionalDetails: null, misalignment: null }
      return this.endTurn(live, null)
    }
    if (turn.interrupt) {
      // Interrupted before turn/start went out (during the pre-Turn commit, say): Codex never got the Turn.
      turn.resolveSent()
      accept()
      return this.endTurn(live, { id: '', items: [], status: 'interrupted', error: null } as unknown as CodexTurn)
    }
    turn.resolveSent()
    const kind = record.kind
    crashPoint('turn.before-start')
    try {
      const r = await turn.conn.request('turn/start', this.turnStartParams(live, text))
      crashPoint('turn.after-start')
      record.codexTurnId ??= r.turn.id
      if (!turn.ended) this.save(live) // the acknowledged Turn id, for recovery (spec §11)
      this.log(live).info('turn.started', { n: record.n, kind }, { prompt: text })
      accept()
    } catch (e) {
      accept()
      // Codex never took the Turn. It still ends through the pipeline, as a failed Turn.
      this.log(live).error('turn.start-failed', { n: record.n, err: e })
      turn.lastError = { message: (e as Error).message, codexErrorInfo: null, additionalDetails: null, misalignment: null }
      await this.endTurn(live, null)
    }
  }

  private subscribe(conn: CodexConnection): void {
    conn.onNotification((n) => {
      if (this.closing) return // a stopping Supervisor acts on nothing more; the next one reconciles
      if (n.method === 'account/rateLimits/updated') return this.setUsage(mergeSnapshot(this.usage, n.params.rateLimits, this.iso()))
      const threadId = (n.params as { threadId?: string } | undefined)?.threadId
      const live = threadId ? this.byThread.get(threadId) : undefined
      if (live) this.onNotification(live, n)
    })
    // A stopping Supervisor never answers: Codex keeps the call and replays it to the next one.
    conn.onServerRequest('item/tool/call', (p) => (this.closing ? new Promise<never>(() => {}) : this.onToolCall(p)))
    void conn.closed.then(() => this.onConnectionLost(conn))
  }

  /**
   * The app-server connection closed under its Turns (spec §11 "Live death"): each becomes
   * `interrupted/lost` at once through the end-of-Turn pipeline (open Asks closed, a commit
   * attempt, a push, the queue held). The next Turn resumes its thread on a new app-server.
   */
  private onConnectionLost(conn: CodexConnection): void {
    if (this.closing) return
    const lost = [...this.live.values()].filter((l) => l.turn && !l.turn.ended && l.turn.conn === conn && l.turn.record.codexTurnId)
    if (!lost.length) return
    this.o.log.warn('app-server.lost', { turns: lost.map((l) => `${l.doc.id}#${l.turn!.record.n}`) })
    for (const l of lost) void this.endTurn(l, null, true)
  }

  /** Codex's dynamic tool calls (spec §4.4), routed by thread like notifications. */
  private async onToolCall(p: ServerRequestParams<'item/tool/call'>): Promise<DynamicToolCallResponse> {
    const live = this.byThread.get(p.threadId)
    if (!live) return toolAnswer({ success: false, text: `ccscx has no Task for thread ${p.threadId}` })
    const args = (p.arguments ?? {}) as Record<string, unknown>
    switch (p.tool) {
      case 'ask':
        return this.onAsk(live, p.callId, args)
      case 'notify':
        return this.onNotify(live, args)
      case 'unshare':
        return toolAnswer(await this.unshareTool(live, p.arguments))
      default:
        return toolAnswer({ success: false, text: `ccscx has no tool named ${p.tool}` })
    }
  }

  private async unshareTool(live: Live, args: unknown): Promise<ToolAnswer> {
    const { doc } = live
    const r = await unshare(doc.worktree.path, doc.worktree.sharedPaths, args, () => this.iso())
    this.save(live) // the record, before Codex writes to the copy
    this.log(live).info('shared-path.unshare', { path: (args as { path?: unknown } | null)?.path ?? null, success: r.success })
    return r
  }

  private onNotification(live: Live, n: ServerNotification): void {
    const turn = live.turn
    if (!turn || turn.ended) return
    const turnId = (n.params as { turnId?: string }).turnId ?? (n.params as { turn?: CodexTurn }).turn?.id
    if (turnId && turn.record.codexTurnId && turnId !== turn.record.codexTurnId) return // another Turn's late event
    if (turnId) turn.record.codexTurnId ??= turnId

    // A thread in `systemError` (spec §11): the Turn fails, and the next one resumes the thread first.
    if (n.method === 'thread/status/changed' && n.params.status.type === 'systemError') {
      live.resumedOn = null
      const error = { message: 'the Codex thread hit a system error', codexErrorInfo: null, additionalDetails: null, misalignment: null }
      this.log(live).warn('thread.system-error', { n: turn.record.n })
      return void this.endTurn(live, { id: turn.record.codexTurnId ?? '', items: [], status: 'failed', error } as unknown as CodexTurn)
    }
    if (n.method === 'item/completed') turn.items.push(n.params.item)
    if (n.method === 'error' && !n.params.willRetry) turn.lastError = n.params.error
    if (n.method === 'turn/completed') return void this.endTurn(live, n.params.turn)

    const progress = live.doc.progress
    if (!progress) return
    const before = this.observers.watching(live.doc.id) ? structuredClone(progress) : null
    const changed = applyNotification(progress, turn.progress, n, this.iso())
    live.threadTokens = turn.progress.threadTokens
    if (changed && before) this.observers.progressed(live.doc, before, this.iso())
    if (changed) this.saveProgressSoon(live)
  }

  /** Writes Progress at most every `progressWriteMs` while a Turn runs (spec §10.1). */
  private saveProgressSoon(live: Live): void {
    if (live.progressTimer) return
    const wait = live.lastProgressWrite + this.timings.progressWriteMs - this.o.clock.now()
    if (wait <= 0) return this.save(live)
    live.progressTimer = this.o.clock.setTimeout(() => {
      live.progressTimer = null
      this.save(live)
    }, wait)
  }

  // ---- the end-of-Turn pipeline (spec §5.4) ----

  /**
   * One code path for every outcome. `codexTurn` is Codex's view of the ended Turn, or null when
   * it never started.
   */
  private async endTurn(live: Live, codexTurn: CodexTurn | null, lost = false, recovered = false): Promise<void> {
    const turn = live.turn!
    // A stopping Supervisor commits nothing more: the next one ends the Turn from the rollout.
    if (turn.ended || this.closing) return
    turn.ended = true
    turn.resolveStopped()
    const { doc } = live
    const record = turn.record
    record.endedAt = this.iso()
    applyOutcome(record, codexTurn, turn.lastError, lost)
    if (record.failureCause === 'usage-limit') {
      // The window that ran out, from the snapshot Codex sends with the 429 (spec §4.7).
      const until = exhaustedUntil(this.usage, this.o.clock.now(), true)
      if (until !== null) record.resetsAt = new Date(until * 1000).toISOString()
    }
    if (doc.progress?.tokens) record.tokens = { ...doc.progress.tokens }
    this.closeAsks(live)

    // 1. The final message, from the Turn's items.
    const items = codexTurn?.items.length ? codexTurn.items : turn.items
    record.finalMessage = finalMessage(items)

    // 2. The commit, with hooks, at a checked commit point. A hook failure after a completed Turn
    //    starts (or goes on with) a hook-fix chain: a fix-up Turn at the front of the queue.
    const env = this.envOf(doc)
    const outcome = outcomeLabel(record)
    // A Turn that ended while no Supervisor was up may have been committed just before the crash:
    // its trailers find it, and it is adopted, never made again (spec §11).
    const made = recovered ? await this.madeCommit(doc, record.n, 'codex') : null
    if (made) this.log(live).info('recovery.commit-adopted', { n: record.n, commit: made, source: 'codex' })
    const result: CommitResult = made
      ? { kind: 'committed', commit: made, staged: [] }
      : await this.commitPoint(live, (staged) =>
          codexCommitMessage({
            taskId: doc.id,
            n: record.n,
            outcome,
            codexSessionId: doc.codexSessionId!,
            finalMessage: record.finalMessage,
            plan: doc.progress?.plan ?? [],
            files: staged,
          }),
        )
    if (result.kind === 'committed' && !made) crashPoint('commit.after-commit')
    record.commit = result.kind === 'committed' ? result.commit : null
    record.commitError = commitErrorOf(result)
    this.logCommit(live, record.n, 'codex', result)
    if (result.kind === 'worktree-missing') return this.endTurnWorktreeMissing(live, turn, result.message)
    const chain = this.hookChain(live, record, result)

    // 3. Detect unshared Shared paths. The commit already left them out, linked or not.
    const detected = await detectUnshared(doc.worktree.path, doc.worktree.sharedPaths, () => this.iso())
    if (detected.length) this.log(live).info('shared-path.detected-unshared', { paths: detected })

    // 4. filesTouched from git.
    try {
      record.filesTouched = await filesTouched(doc.worktree.path, env, record.commit)
    } catch (e) {
      this.log(live).error('turn.files-touched-failed', { n: record.n, err: e })
    }

    // 5. The Turn record, before any push or next turn/start. Only a completed Turn moves the queue
    //    on, and a hook-fix chain's fix-up Turn (at the head) always starts; any other outcome, and
    //    a chain that gave up, holds it (spec §6.2).
    const human = humanNote(record, doc, turn.humanQueued)
    // A Task being cleaned up starts no more Turns (spec §5.5).
    const advance = !doc.cleanup && (chain.continues || (record.outcome === 'completed' && !chain.gaveUp && !doc.queue.held))
    let nextItem = advance ? doc.queue.items.shift() : undefined
    if (!nextItem && record.outcome !== 'completed' && doc.queue.items.length)
      doc.queue.held ??= { reason: record.outcome === 'interrupted' ? 'interrupted' : 'failed', atTurn: record.n }
    else if (!nextItem && chain.gaveUp && doc.queue.items.length) doc.queue.held ??= { reason: 'hook-fix-gave-up', atTurn: record.n }
    // An old-version app-server being drained takes no new Turns (spec §4.6).
    if (nextItem && this.appServer.drainPending()) {
      doc.queue.items.unshift(nextItem)
      nextItem = undefined
      this.awaitDrain(live)
    }
    // The slot goes to the head of the repo FIFO, not to this Task's next Turn, except within a
    // hook-fix chain, which keeps it (spec §8.1).
    if (nextItem && nextItem.kind !== 'hook-fix' && !this.slotFree(live)) {
      doc.queue.items.unshift(nextItem)
      nextItem = undefined
      this.awaitSlot(live, () => this.grantQueued(live))
    }
    const next: NextState = nextItem
      ? { kind: 'started', n: record.n + 1, moreQueued: doc.queue.items.length }
      : doc.status === 'awaiting-slot'
        ? { kind: 'awaiting-slot', n: record.n + 1 }
        : doc.queue.held && doc.queue.items.length
          ? { kind: 'held', queued: doc.queue.items.length }
          : { kind: 'idle' }
    if (doc.status !== 'awaiting-slot') doc.status = nextItem ? 'running' : 'idle'
    live.turn = null
    this.save(live)
    this.log(live).info('turn.ended', {
      n: record.n,
      turnId: record.codexTurnId,
      outcome,
      durationMs: Date.parse(record.endedAt) - Date.parse(record.startedAt),
      tokens: record.tokens?.total ?? null,
    })

    // 6. The `finished` push hangs off this event. A hook-fix chain is pushed once, when it ends,
    //    as its root Turn (spec §7.4).
    const event: TurnEndedEvent = {
      task: doc,
      turn: record,
      next,
      ...(human ? { human } : {}),
      inResult: turn.interrupt?.by === 'owner' || !!turn.interrupt?.silent,
      ...(chain.root ? { chainRoot: chain.root } : {}),
      ...(chain.continues ? { chainContinues: true } : {}),
    }
    const finished = finishedEvent(event)
    for (const fn of this.turnEndedListeners) {
      try {
        fn(event)
      } catch (e) {
        this.log(live).error('turn.listener-failed', { err: e })
      }
    }

    // 7. Advance the queue: no await since step 5, so nothing else can start a Turn in between.
    //    A slot this Turn gave up goes to the head of the FIFO.
    const started = nextItem ? this.startQueued(live, turn.conn, nextItem) : null
    this.dispatchSlots()
    this.sup.kick()
    turn.resolveDone({ started, event, finished })
  }

  /** The commit ccscx made for Turn `n` on the Task's branch, by its trailers, if any. */
  private madeCommit(doc: TaskDoc, n: number, source: 'codex' | 'manual'): Promise<string | null> {
    if (worktreeMissing(doc.worktree.path)) return Promise.resolve(null)
    return findTurnCommit({ worktree: doc.worktree.path, env: this.envOf(doc), branch: doc.worktree.branch, base: doc.worktree.baseCommit, taskId: doc.id, n, source })
  }

  /** Builds the commit point's context from the Task's snapshot (spec §5.4, §9.2) and commits. */
  private commitPoint(live: Live, message: (staged: FileStat[]) => string): Promise<CommitResult> {
    return this.commitDoc(live.doc, message)
  }

  /** `noVerify`: cleanup's forced commit, the only one ccscx makes without hooks (spec §5.5). */
  private commitDoc(doc: TaskDoc, message: (staged: FileStat[]) => string, noVerify = false): Promise<CommitResult> {
    return commitWorktree(
      {
        worktree: doc.worktree.path,
        branch: doc.worktree.branch,
        env: this.envOf(doc),
        excludes: doc.worktree.sharedPaths.filter((s) => s.state !== 'skipped').map((s) => s.path),
        timeoutMs: doc.config.commit.timeoutMinutes * 60_000,
        clock: this.o.clock,
        shell: doc.config.shell,
        ...(noVerify ? { noVerify } : {}),
      },
      message,
    )
  }

  /**
   * The pre-Turn commit point (spec §5.4): edits made in the Worktree between Turns, as `Manual
   * changes before turn <n>`. Returns the Turn's input, with a note when it committed something or
   * its hooks refused it (spec §4.4). A hook failure here never starts a chain: the changes go
   * into the Turn's own commit.
   */
  private async preTurnCommit(live: Live, record: Turn, text: string): Promise<string> {
    const r = await this.commitPoint(live, (staged) => manualCommitMessage({ taskId: live.doc.id, n: record.n, files: staged }))
    this.logCommit(live, record.n, 'manual', r)
    if (r.kind === 'committed') {
      crashPoint('commit.after-manual-commit')
      record.preTurnCommit = r.commit
      this.save(live)
      return manualChangesText(text, { commit: r.commit, files: r.staged.map((f) => f.path) })
    }
    if (r.kind === 'hook-failed') return manualHookFailedText(text, { hook: r.hook, output: r.output })
    return text // branch-switched or another error: the Turn's own commit point checks again
  }

  private logCommit(live: Live, n: number, source: 'codex' | 'manual', r: CommitResult): void {
    const l = this.log(live)
    if (r.kind === 'committed') l.info('commit.made', { n, commit: r.commit, source })
    else if (r.kind === 'empty') l.info('commit.empty', { n, source })
    else if (r.kind === 'hook-failed') l.warn('commit.hook-failed', { n, source, hook: r.hook, timedOut: r.timedOut }, { output: r.output })
    else l.error('commit.failed', { n, source, commitError: commitErrorOf(r), ...(r.kind === 'branch-switched' ? { head: r.head } : {}) })
  }

  /**
   * The hook-fix chain (spec §5.4). After a completed Turn whose hooks failed, a fix-up Turn goes to
   * the front of the queue, up to `commit.hookFixAttempts`; then the chain gives up. `0` attempts
   * turns chains off: the failure is only recorded, as after an interrupted or failed Turn. An
   * interrupted fix-up Turn ends the chain `gave-up`, whatever its commit did. A fix-up Turn that
   * ends any other way ends the chain: `committed` if nothing is left uncommitted, else `gave-up`.
   * The result goes on the root Turn.
   */
  private hookChain(live: Live, record: Turn, result: CommitResult): { root: Turn | null; continues: boolean; gaveUp: boolean } {
    const { doc } = live
    const root = record.hookFix ? (doc.turns[record.hookFix.rootTurn - 1] ?? record) : record
    const attempt = record.hookFix?.attempt ?? 0
    const max = doc.config.commit.hookFixAttempts
    const l = this.log(live)
    if (!record.hookFix && max === 0) return { root: null, continues: false, gaveUp: false }
    if (record.hookFix && record.outcome === 'interrupted') {
      root.hookFixResult = gaveUp(attempt, result)
      l.warn('hook-fix.gave-up', { rootTurn: root.n, attempts: attempt, outcome: record.outcome, commitError: record.commitError })
      return { root, continues: false, gaveUp: true }
    }
    if (result.kind === 'hook-failed' && record.outcome === 'completed') {
      if (attempt < max) {
        const prompt = hookFixText({ hook: result.hook, output: result.output, timedOut: result.timedOut, attempt: attempt + 1, of: max })
        enqueue(doc, 'hook-fix', prompt, 'supervisor', this.iso())
        l.info('hook-fix.queued', { rootTurn: root.n, attempt: attempt + 1, of: max, hook: result.hook })
        return { root, continues: true, gaveUp: false }
      }
      root.hookFixResult = gaveUp(attempt, result)
      l.warn('hook-fix.gave-up', { rootTurn: root.n, attempts: attempt, hook: result.hook })
      return { root, continues: false, gaveUp: true }
    }
    if (!record.hookFix) return { root: null, continues: false, gaveUp: false }
    if (result.kind === 'committed' || result.kind === 'empty') {
      // The hook that started the chain is named in the first fix-up's prompt.
      const hook = hookOfFixText(doc.turns[root.n]?.prompt ?? '')
      root.hookFixResult = { attempts: attempt, result: 'committed', hookOutputTail: '', ...(hook ? { hook } : {}) }
      l.info('hook-fix.committed', { rootTurn: root.n, attempts: attempt })
      return { root, continues: false, gaveUp: false }
    }
    root.hookFixResult = gaveUp(attempt, result)
    l.warn('hook-fix.gave-up', { rootTurn: root.n, attempts: attempt, outcome: record.outcome, commitError: record.commitError })
    return { root, continues: false, gaveUp: true }
  }

  /**
   * The Worktree is gone at the end-of-Turn commit point: the Turn is recorded and the Task fails
   * `worktree-missing` (spec §3.1). The `failed` push says so; there is no `finished` push.
   */
  private endTurnWorktreeMissing(live: Live, turn: LiveTurn, message: string): void {
    this.endTurnAndFail(live, turn, 'worktree-missing', message)
  }

  /**
   * The Task can't go on (`worktree-missing`, `codex-session-missing`, spec §3.1): the Turn is
   * recorded as it stands (a Turn Codex never got is `failed`), the Task fails, and the `failed`
   * push says so. There is no `finished` push.
   */
  private endTurnAndFail(live: Live, turn: LiveTurn, stage: FailureStage, message: string): void {
    const { doc } = live
    const record = turn.record
    if (!turn.ended) {
      turn.ended = true
      turn.resolveStopped()
      record.endedAt = this.iso()
      record.outcome ??= 'failed'
      if (record.outcome === 'failed') record.failureCause ??= 'error'
      this.closeAsks(live)
    }
    live.turn = null
    this.log(live).info('turn.ended', { n: record.n, turnId: record.codexTurnId, outcome: outcomeLabel(record), stage })
    this.fail(live, stage, message)
    const event: TurnEndedEvent = { task: doc, turn: record, next: { kind: 'idle' }, inResult: turn.interrupt?.by === 'owner' }
    turn.resolveDone({ started: null, event, finished: finishedEvent(event) })
  }

  /**
   * Starts the head of the queue, if the queue isn't held. Call only with no Turn active. Over the
   * cap the Task waits in the repo FIFO instead (`awaiting-slot`, saved) and null is returned. A
   * hook-fix Turn at the head keeps the slot its chain holds. During a drain (`conn` is
   * `'draining'`) it waits for the pinned server instead, uncapped (spec §4.6).
   */
  private startNext(live: Live, conn: CodexConnection | 'draining'): { item: string; n: number } | null {
    const { doc } = live
    if (doc.queue.held || live.turn || live.waiter || this.granted.has(doc.id) || !doc.queue.items.length) return null
    if (conn === 'draining') {
      this.awaitDrain(live)
      this.save(live)
      return null
    }
    if (doc.queue.items[0]!.kind !== 'hook-fix' && !this.slotFree(live)) {
      this.awaitSlot(live, () => this.grantQueued(live))
      this.save(live)
      return null
    }
    return this.startQueued(live, conn, doc.queue.items.shift()!)
  }

  /**
   * Starts a queued Turn. Its record is written before this returns. Every Turn that comes off the
   * queue starts here; the slot gate is before it (`startNext`, end-of-Turn step 5, `grantQueued`).
   */
  private startQueued(live: Live, conn: CodexConnection, item: QueueItem): { item: string; n: number } | null {
    // Ticket 12: a Task being cleaned up starts no more Turns.
    if (live.doc.cleanup) {
      live.doc.queue.items.unshift(item)
      return null
    }
    // Ticket 11: the Worktree is checked before each Turn (spec §3.1 `worktree-missing`).
    const missing = worktreeMissing(live.doc.worktree.path)
    if (missing) {
      live.doc.queue.items.unshift(item)
      this.fail(live, 'worktree-missing', missing)
      return null
    }
    const n = live.doc.turns.length + 1
    const text = item.kind === 'late-steer' ? lateSteerText(item.prompt) : item.prompt
    void this.startTurn(live, conn, item.kind, item.prompt, text)
    return { item: item.id, n }
  }

  // ---- usage (spec §4.7, §8.3) ----

  /** `account/rateLimits/read` on a new app-server connection. It costs no quota; API-key auth refuses it. */
  private async readUsage(conn: CodexConnection): Promise<void> {
    try {
      this.setUsage(fromRead(await conn.request('account/rateLimits/read', { excludeResetCreditDetails: true }), this.iso()))
    } catch (e) {
      if (e instanceof CodexRpcError && isApiKeyRefusal(e.message)) this.setUsage({ auth: 'api-key', updatedAt: this.iso() })
      else this.o.log.info('usage.read-failed', { message: (e as Error).message })
    }
  }

  private setUsage(state: UsageState): void {
    this.usage = state
    if (this.closing) return
    try {
      writeUsage(this.sup.paths.usage, state)
    } catch (e) {
      this.o.log.warn('usage.write-failed', { err: e })
    }
  }

  /** The usage warnings a result carries: the exhausted limit, and with `nearLimit` (launch) 90% or more. */
  private usageWarnings(o: { nearLimit?: boolean } = {}): string[] {
    return usageWarnings(this.usage, this.o.clock.now(), o)
  }

  // ---- the Active Turn cap and the repo FIFO (spec §8.1) ----

  /** Reads `limits.maxActiveTurns` at startup. An unreadable or invalid file keeps the cap it had. */
  private async readCap(): Promise<void> {
    try {
      const main = await this.mainCheckout()
      this.setCap(loadRepoConfig(main, { home: this.o.env.HOME || homedir(), gitCommonDir: this.sup.repo.identity }).config.limits.maxActiveTurns)
      this.dispatchSlots()
    } catch (e) {
      this.o.log.warn('limits.unreadable', { err: e, maxActiveTurns: this.cap })
    }
  }

  /** The latest valid value applies; lowering it never interrupts anything. */
  private setCap(cap: number): void {
    if (cap === this.cap) return
    this.o.log.info('limits.changed', { maxActiveTurns: cap, previous: this.cap })
    this.cap = cap
  }

  /** Every readable Task document, the live copy where this Supervisor runs the Task. */
  private docs(): TaskDoc[] {
    return this.sup.registry.list().flatMap((e) => (e.state === 'ok' ? [this.live.get(e.id)?.doc ?? e.doc] : []))
  }

  /** The repo's Active Turns, plus slots granted to Turns that haven't started yet. `except` leaves one Task out. */
  private activeTurns(except?: string): number {
    const active = this.docs().filter((d) => d.id !== except && hasActiveTurn(d)).length
    return active + [...this.granted].filter((id) => id !== except).length
  }

  /** Tasks other than `except` that will want a slot once they are through `starting`. */
  private startingTasks(except: string): number {
    return this.docs().filter((d) => d.id !== except && (d.status === 'starting' || (d.status === 'awaiting-slot' && d.slotWait?.reason === 'codex-upgrade')))
      .length
  }

  /** Whether `live` may start a Turn now: a slot is free and no earlier request in the FIFO can take it. */
  private slotFree(live: Live): boolean {
    if (this.activeTurns(live.doc.id) >= this.cap) return false
    return !capFifo(this.docs()).some((d) => d.id !== live.doc.id && this.live.get(d.id)?.waiter)
  }

  /** 1-based, or 0 when the Task isn't waiting on the cap. */
  private fifoPosition(id: string): number {
    return capFifo(this.docs()).findIndex((d) => d.id === id) + 1
  }

  /** Puts the Task at the tail of the repo FIFO, `awaiting-slot` with reason `cap`. The caller saves. */
  private awaitSlot(live: Live, grant: () => void, cancel: () => void = () => {}): void {
    const { doc } = live
    const requestedAt = requestTime(capFifo(this.docs()), this.o.clock.now())
    doc.status = 'awaiting-slot'
    doc.slotWait = { reason: 'cap', requestedAt }
    live.waiter = { grant, cancel }
    this.log(live).info('task.awaiting-slot', { reason: 'cap', position: this.fifoPosition(doc.id), active: this.activeTurns(), cap: this.cap })
    this.sup.kick()
  }

  /** The first Turn's slot: at once when one is free, else once it reaches the FIFO head. False if the wait was dropped. */
  private takeSlot(live: Live): Promise<boolean> {
    if (this.slotFree(live)) {
      this.granted.add(live.doc.id)
      return Promise.resolve(true)
    }
    return new Promise((resolve) => {
      this.awaitSlot(
        live,
        () => resolve(true),
        () => resolve(false),
      )
      this.save(live)
    })
  }

  /** Hands free slots to the FIFO, oldest request first, while the cap allows. */
  private dispatchSlots(): void {
    if (this.closing) return
    for (const doc of capFifo(this.docs())) {
      if (this.activeTurns() >= this.cap) return
      const live = this.live.get(doc.id)
      const waiter = live?.waiter
      // A Task that waited under an earlier Supervisor keeps its place but can't start here (ticket 15 resumes it).
      if (!live || !waiter) continue
      live.waiter = null
      doc.slotWait = null
      this.granted.add(doc.id)
      this.save(live)
      this.log(live).info('slot.granted', { active: this.activeTurns(), cap: this.cap })
      waiter.grant()
    }
  }

  /** A waiting queued Turn got its slot: start the head of the queue, or give the slot back if it is gone. */
  private grantQueued(live: Live): void {
    const { doc } = live
    const release = () => {
      this.granted.delete(doc.id)
      if (doc.status === 'awaiting-slot' && !live.waiter) doc.status = 'idle'
      this.save(live)
      this.dispatchSlots()
    }
    this.pinnedOrDraining().then(
      (conn) => {
        if (!this.granted.has(doc.id) || live.turn) return
        if (conn === 'draining') {
          // The slot goes back: a drain wait isn't capped, and the cap is checked again after it.
          this.granted.delete(doc.id)
          this.awaitDrain(live)
          this.save(live)
          return this.dispatchSlots()
        }
        const item = doc.queue.held ? undefined : doc.queue.items.shift()
        if (!item) return release()
        this.startQueued(live, conn, item)
      },
      (e) => {
        this.log(live).error('slot.start-failed', { err: e })
        release()
      },
    )
  }

  /** Takes the Task out of the FIFO: its waiting Turn was dropped (spec §7.1 `queue`). The caller saves. */
  private leaveFifo(live: Live): void {
    const waiter = live.waiter
    live.waiter = null
    live.doc.slotWait = null
    live.doc.status = 'idle'
    this.log(live).info('slot.wait-dropped', {})
    waiter?.cancel()
  }

  /**
   * The pinned app-server's connection, or `'draining'` while an adopted old-version one still has
   * Active Turns (an idle one is swapped here), so a new Turn waits without blocking the call.
   */
  private async pinnedOrDraining(): Promise<CodexConnection | 'draining'> {
    return (await this.appServer.draining()) ? 'draining' : this.appServer.connection()
  }

  /**
   * The Task's next Turn waits out an old app-server's drain (spec §4.6): `awaiting-slot`, reason
   * `codex-upgrade`, not counted against the cap. Once the pinned server is up, the queue head
   * starts through the usual gate. Dropping the waiting Turn returns the Task to idle, as in the
   * FIFO. The caller saves.
   */
  private awaitDrain(live: Live): void {
    const { doc } = live
    doc.status = 'awaiting-slot'
    if (doc.slotWait?.reason !== 'codex-upgrade') doc.slotWait = { reason: 'codex-upgrade', requestedAt: this.iso() }
    const waiter = { grant: () => {}, cancel: () => {} }
    live.waiter = waiter
    this.log(live).info('task.awaiting-slot', { reason: 'codex-upgrade' })
    this.sup.kick()
    this.appServer.connection().then(
      (conn) => {
        if (live.waiter !== waiter || this.closing) return
        live.waiter = null
        doc.slotWait = null
        doc.status = 'idle'
        this.startNext(live, conn)
        if (doc.status === 'idle') this.save(live)
      },
      (e) => {
        if (live.waiter !== waiter || this.closing) return
        this.log(live).error('slot.start-failed', { err: e })
        live.waiter = null
        doc.slotWait = null
        doc.status = 'idle'
        this.save(live)
      },
    )
  }

  private turnEndedListeners = new Set<(e: TurnEndedEvent) => void>()

  /** Called once per ended Turn, after its record is written. Returns the unsubscribe function. */
  onTurnEnded(fn: (e: TurnEndedEvent) => void): () => void {
    this.turnEndedListeners.add(fn)
    return () => this.turnEndedListeners.delete(fn)
  }

  /** A Task's current document: the live one, else the Registry's. */
  doc(id: string): TaskDoc | null {
    return this.live.get(id)?.doc ?? this.sup.registry.read(id)
  }

  /**
   * Advances the delivery watermarks (spec §6.6), on the owner's ack only (or an `attach`, whose
   * result is the delivery). They never move back.
   */
  markDelivered(id: string, w: { turns?: number; notifies?: number; asks?: string[] }): void {
    const doc = this.doc(id)
    if (!doc) return
    let changed = false
    const l = this.o.log.child({ taskId: doc.id, codexSessionId: doc.codexSessionId, turnId: this.live.get(id)?.turn?.record.codexTurnId ?? null })
    if (w.turns !== undefined && w.turns > doc.delivery.turnsDelivered) {
      doc.delivery.turnsDelivered = w.turns
      changed = true
    }
    if (w.notifies !== undefined && w.notifies > doc.delivery.notifiesDelivered) {
      l.info('notify.delivered', { count: w.notifies - doc.delivery.notifiesDelivered, total: w.notifies })
      doc.delivery.notifiesDelivered = w.notifies
      changed = true
    }
    for (const a of doc.asks)
      if (!a.delivered && w.asks?.includes(a.id)) {
        a.delivered = true
        l.info('ask.delivered', { turnId: doc.turns[a.turn - 1]?.codexTurnId ?? null, ask: a.id, latencyMs: this.o.clock.now() - Date.parse(a.askedAt) })
        changed = true
      }
    if (changed) this.update(doc)
  }

  // ---- ownership (spec §3.4) ----

  /** A Task by id or Codex session ID: the live document, else the Registry's. */
  private find(ref: string): TaskDoc | null {
    const byId = this.live.get(ref)?.doc ?? (TASK_ID.test(ref) ? this.sup.registry.read(ref) : null)
    if (byId) return byId
    for (const l of this.live.values()) if (l.doc.codexSessionId === ref) return l.doc
    for (const e of this.sup.registry.list()) if (e.state === 'ok' && e.doc.codexSessionId === ref) return this.doc(e.id)
    return null
  }

  /** The Task `ref` names, if the caller may act on it (the `not-owner` guard). */
  private owned(ref: unknown, conn: Connection): TaskDoc {
    if (typeof ref !== 'string' || !ref) throw new CcscxError('bad-params', 'needs a task')
    const doc = this.find(ref)
    if (!doc) throw unknownTask(ref)
    requireOwner(doc, conn, this.attached(doc))
    return doc
  }

  /**
   * `attach(task)`: takes the Task from anyone and returns the catch-up (spec §6.6, §7.1). The
   * result is the delivery, so the watermarks advance; a still-Attached previous owner gets `moved`.
   */
  attach(p: AttachParams, conn: Connection): CatchUp {
    if (typeof p.task !== 'string' || !p.task) throw new CcscxError('bad-params', 'attach needs a task')
    if (!conn.ownerId) throw new CcscxError('not-a-session', 'only a Planning session can attach; the CLI acts on any Task without owning it')
    const doc = this.find(p.task)
    if (!doc) throw new CcscxError('unknown-task', `no Task or Codex session "${p.task}" in this repo`, [{ call: 'status' }, ' lists every Task'])
    if (doc.status === 'cleaned-up') throw new CcscxError('cleaned-up', `Task ${doc.id} was cleaned up`)
    const prev = doc.ownerId
    const prevAttached = !!prev && prev !== conn.ownerId && this.attached(doc)
    const r = catchUp(doc)
    doc.ownerId = conn.ownerId
    doc.delivery.turnsDelivered = Math.max(doc.delivery.turnsDelivered, ...doc.turns.filter((t) => t.endedAt).map((t) => t.n))
    doc.delivery.notifiesDelivered = Math.max(doc.delivery.notifiesDelivered, doc.notifies.total)
    for (const a of doc.asks) if (a.state === 'open') a.delivered = true
    this.update(doc)
    this.o.log
      .child({ taskId: doc.id, codexSessionId: doc.codexSessionId })
      .info('task.attached', { ownerId: conn.ownerId, previousOwner: prev, previousAttached: prevAttached, turnsWhileAway: r.turnsWhileAway.length })
    if (prev === conn.ownerId) r.note = 'already yours'
    else if (prev) {
      r.previousOwner = prevAttached ? 'another Planning session (still open; it has been told)' : 'another Planning session (gone)'
      if (prevAttached) {
        const sent = sendToOwnerId(this.sup, prev, { kind: 'moved', task: pushTask(doc), seq: this.o.clock.now() })
        this.o.log.child({ taskId: doc.id }).info('push.sent', { kind: 'moved', ownerId: prev, connections: sent })
      }
    }
    return r
  }

  /**
   * `send(task, prompt)`: a follow-up Turn, started at once on an idle Task and queued otherwise,
   * never refused for being busy (spec §6.2). The queue item is persisted before this returns.
   */
  async send(p: SendParams, conn: Connection): Promise<SendResult> {
    const doc = this.owned(p.task, conn)
    if (typeof p.prompt !== 'string' || !p.prompt.trim()) throw new CcscxError('bad-params', 'send needs a prompt')
    this.refuseEnded(doc)
    const live = this.live.get(doc.id)
    if (!live) throw notLoaded(doc)
    const by: Actor = conn.ownerId ? 'owner' : 'cli'
    const codex = doc.status === 'idle' && !live.turn && !doc.queue.held ? await this.pinnedOrDraining() : null
    // From here to startNext nothing is awaited, so no other Turn can start in between.
    const item = enqueue(doc, 'follow-up', p.prompt, by, this.iso())
    if (by === 'cli' && live.turn && !live.turn.ended) live.turn.humanQueued.add(item.id)
    this.save(live)
    const started = codex && doc.status === 'idle' ? this.startNext(live, codex) : null
    this.log(live).info('queue.enqueued', { item: item.id, kind: item.kind, by, started: started?.item === item.id }, { prompt: p.prompt })
    const r: SendResult = started?.item === item.id ? { started: true, turn: started.n } : this.queuedResult(live, item)
    const warnings = this.usageWarnings()
    return warnings.length ? { ...r, warnings } : r
  }

  private queuedResult(live: Live, item: QueueItem): QueuedResult {
    const { doc } = live
    const position = doc.queue.items.indexOf(item) + 1
    const held = heldText(doc)
    if (held) return { queued: true, item: item.id, position, held }
    // Each item ahead becomes a Turn of its own first. A Task waiting for a slot has no Turn running:
    // its waiting Turn is the first queue item, or the first Turn while it has none.
    const waiting = doc.status === 'awaiting-slot'
    const current = live.turn?.record.n ?? (doc.turns.length || 1)
    const r: QueuedResult = { queued: true, item: item.id, position }
    if (!(waiting && doc.turns.length && position === 1)) r.startsAfter = `turn ${current + position - 1} completes`
    if (waiting) Object.assign(r, this.slotFacts(doc))
    return r
  }

  /** `awaitingSlot: true, slotPosition: 2, active: "4/4"` for a result (spec §7.1). */
  private slotFacts(doc: TaskDoc): { awaitingSlot: true; slotPosition?: number; active: string } {
    const position = this.fifoPosition(doc.id)
    return { awaitingSlot: true, ...(position ? { slotPosition: position } : {}), active: `${this.activeTurns()}/${this.cap}` }
  }

  /**
   * `queue(task, resume?, drop?)` (spec §6.2, §7.1): drops an item or all of them, lifts the hold
   * and starts the next Turn on an idle Task. Without either it only shows the queue.
   */
  async queue(p: QueueParams, conn: Connection): Promise<QueueResult> {
    const doc = this.owned(p.task, conn)
    if (p.resume !== undefined && typeof p.resume !== 'boolean') throw new CcscxError('bad-params', 'resume must be true or false')
    if (p.drop !== undefined && (typeof p.drop !== 'string' || !p.drop)) throw new CcscxError('bad-params', 'drop must be a queue item id or "all"')
    if (doc.status === 'cleaned-up') throw new CcscxError('cleaned-up', `Task ${doc.id} was cleaned up`)
    if (p.drop !== undefined && p.drop !== 'all' && !doc.queue.items.some((q) => q.id === p.drop))
      throw new CcscxError('unknown-item', `Task ${doc.id} has no queued turn ${p.drop}.`, [{ call: 'status', args: { task: doc.id } }, ' lists the queue'])
    const resume = p.resume === true
    if (resume) this.refuseEnded(doc)
    const live = this.live.get(doc.id)
    const left = doc.queue.items.filter((q) => p.drop !== 'all' && q.id !== p.drop).length
    const wantsStart = resume && doc.status === 'idle' && left > 0
    if (wantsStart && !live) throw notLoaded(doc)
    const codex = wantsStart ? await this.pinnedOrDraining() : null

    const r: QueueResult = { queue: queueView(doc) }
    if (p.drop !== undefined) {
      const at = doc.queue.items.findIndex((q) => q.id === p.drop)
      const dropped = p.drop === 'all' ? doc.queue.items.splice(0) : doc.queue.items.splice(at, 1)
      r.dropped = dropped.map((q) => q.id)
    }
    // An empty queue has nothing to hold.
    if (resume || !doc.queue.items.length) doc.queue.held = null
    // Dropping the waiting Turn of an awaiting-slot Task returns it to idle (spec §7.1): the first
    // Turn goes with "all", a queued one when nothing is left.
    if (live?.waiter && p.drop !== undefined && (doc.turns.length ? !doc.queue.items.length : p.drop === 'all')) this.leaveFifo(live)
    if (!doc.turns.length && p.drop === 'all') delete doc.firstTurn // the waiting first Turn goes with it
    this.update(doc)
    const l = this.o.log.child({ taskId: doc.id, codexSessionId: doc.codexSessionId })
    const by: Actor = conn.ownerId ? 'owner' : 'cli'
    if (r.dropped) l.info('queue.dropped', { items: r.dropped, by })
    if (resume) l.info('queue.resumed', { by, queued: doc.queue.items.length })
    const started = codex && live && doc.status === 'idle' ? this.startNext(live, codex) : null
    if (started) r.started = `turn ${started.n}`
    else if (doc.status === 'awaiting-slot') Object.assign(r, this.slotFacts(doc))
    r.queue = queueView(doc)
    if (resume) {
      const warnings = this.usageWarnings()
      if (warnings.length) r.warnings = warnings
    }
    this.dispatchSlots()
    return r
  }

  /**
   * `interrupt(task)` (spec §3.2, §7.1): marks the Turn requested, sends `turn/interrupt` and waits
   * for the Turn to stop and go through the end-of-Turn pipeline. If Codex doesn't stop within
   * `interruptKillMs`, the app-server is killed and every Turn it hosts ends `interrupted/lost`.
   */
  async interrupt(p: InterruptParams, conn: Connection): Promise<InterruptResult> {
    const doc = this.owned(p.task, conn)
    this.refuseEnded(doc)
    const live = this.live.get(doc.id)
    const turn = live?.turn
    if (!live || !turn || turn.ended || !ACTIVE_TURN_STATUSES.includes(doc.status)) {
      if (!live && ACTIVE_TURN_STATUSES.includes(doc.status)) throw notLoaded(doc)
      throw noActiveTurn(doc)
    }
    const by: Actor = conn.ownerId ? 'owner' : 'cli'
    let killed = 0
    if (!turn.interrupt) {
      turn.interrupt = { by }
      turn.record.interruptCause = 'requested'
      turn.record.interruptedBy = by
      this.save(live) // before turn/interrupt, so the outcome reads as requested (spec §10.2)
      this.log(live).info('interrupt.requested', { n: turn.record.n, by })
      killed = await this.stopTurn(live, turn)
    }
    const { event, finished } = await turn.done
    const { body } = finishedBody(finished)
    const r: InterruptResult = { interrupted: event.turn.outcome === 'interrupted', turnEnded: body, queue: queueView(event.task) }
    if (killed) {
      const which = killed === 1 ? 'its Turn' : `the ${killed} Turns on it`
      r.note = `Codex did not stop within ${Math.round(this.timings.interruptKillMs / 1000)} s, so ccscx killed its app-server; ${which} ended interrupted (lost).`
    }
    return r
  }

  /** `turn/interrupt`, then waits for the Turn to stop. Returns how many Turns a kill ended, or 0. */
  private async stopTurn(live: Live, turn: LiveTurn): Promise<number> {
    // The 30 s start once turn/start goes out: the pre-Turn commit's hooks don't count.
    await Promise.race([turn.sent, turn.stopped])
    if (turn.ended) return 0
    let timer: Timer | null = null
    const timedOut = new Promise<'timeout'>((r) => (timer = this.o.clock.setTimeout(() => r('timeout'), this.timings.interruptKillMs)))
    const send = async () => {
      await turn.accepted
      if (turn.ended || !turn.record.codexTurnId) return
      try {
        await turn.conn.request('turn/interrupt', { threadId: live.doc.codexSessionId!, turnId: turn.record.codexTurnId })
        this.log(live).info('interrupt.sent', { n: turn.record.n })
      } catch (e) {
        // The Turn ended first, or the app-server went away: either way it stops.
        this.log(live).info('interrupt.refused', { n: turn.record.n, message: (e as Error).message })
      }
    }
    void send()
    const r = await Promise.race([turn.stopped.then(() => 'stopped' as const), timedOut])
    if (timer) this.o.clock.clearTimeout(timer)
    if (r === 'stopped') return 0
    return this.killAppServer(turn.conn)
  }

  /**
   * Kills a hung app-server (spec §3.2, §11 "Hang"). Every Turn it hosts ends `interrupted/lost`
   * through the end-of-Turn pipeline; the next Turn starts a new app-server. Returns how many.
   */
  private async killAppServer(conn: CodexConnection): Promise<number> {
    const lost = [...this.live.values()].filter((l) => l.turn && !l.turn.ended && l.turn.conn === conn)
    this.o.log.warn('app-server.hung', { turns: lost.map((l) => `${l.doc.id}#${l.turn!.record.n}`) })
    try {
      await this.appServer.kill(conn)
    } catch (e) {
      this.o.log.error('app-server.kill-failed', { err: e })
    }
    for (const l of lost) void this.endTurn(l, null, true)
    return lost.length
  }

  /** `failed` and `cleaned-up` Tasks take no more Turns, nor does one being cleaned up. */
  private refuseEnded(doc: TaskDoc): void {
    if (doc.status === 'cleaned-up') throw new CcscxError('cleaned-up', `Task ${doc.id} was cleaned up`)
    if (doc.cleanup) throw beingCleanedUp(doc)
    if (doc.status === 'failed')
      throw new CcscxError('task-failed', `Task ${doc.id} failed (${doc.failure?.stage ?? 'unknown'}); it can only be cleaned up`, [
        { call: 'cleanup', args: { task: doc.id } },
        ' removes it',
      ])
  }

  // ---- cleanup (spec §5.5) ----

  /**
   * `cleanup(task, deleteBranch?, force?)`: from `idle`, `failed` and `awaiting-slot`; with `force`,
   * a `running` or `awaiting-reply` Task is interrupted first. The intent is persisted before the
   * first step and every step is idempotent, so startup finishes a cleanup a crash cut short
   * (`reconcile`). A refusal (hooks, unmerged) clears the intent and removes nothing.
   */
  async cleanup(p: CleanupParams, conn: Connection): Promise<CleanupResult> {
    const doc = this.owned(p.task, conn)
    for (const k of ['deleteBranch', 'force'] as const)
      if (p[k] !== undefined && typeof p[k] !== 'boolean') throw new CcscxError('bad-params', `${k} must be true or false`)
    const deleteBranch = p.deleteBranch === true
    const force = p.force === true
    const by: Actor = conn.ownerId ? 'owner' : 'cli'
    if (doc.status === 'cleaned-up') throw new CcscxError('cleaned-up', `Task ${doc.id} was cleaned up`)
    // A half-done cleanup (one that failed on git, say) can be run again; one in flight can't.
    if (this.cleaning.has(doc.id)) throw beingCleanedUp(doc)
    const live = this.live.get(doc.id)
    const active = ACTIVE_TURN_STATUSES.includes(doc.status)
    if (active && !force)
      throw new CcscxError('task-busy', `Task ${doc.id} is ${doc.status}.`, [
        { call: 'interrupt', args: { task: doc.id } },
        ' first, or ',
        { call: 'cleanup', args: { task: doc.id, force: true } },
      ])
    if (active && !live?.turn) throw notLoaded(doc)
    if (!active && !CLEANUP_FROM.includes(doc.status))
      throw new CcscxError('task-busy', `Task ${doc.id} is ${doc.status}.`, [
        { call: 'status', args: { task: doc.id } },
        ' shows when its first Turn runs; then ',
        { call: 'cleanup', args: { task: doc.id, force: true } },
      ])
    if (deleteBranch && !force && !doc.worktree.baseBranch) throw noBaseBranch(doc)

    this.cleaning.add(doc.id)
    try {
      // The intent, before the first step (spec §10.1). From here no queued Turn starts.
      doc.cleanup = { state: 'intent', deleteBranch, forced: force, at: this.iso() }
      this.releaseSlot(doc)
      this.update(doc)
      this.o.log.child({ taskId: doc.id, codexSessionId: doc.codexSessionId }).info('cleanup.intent', { deleteBranch, force, by, status: doc.status })
      crashPoint('cleanup.after-intent')
      if (active) await this.interruptForCleanup(live!, live!.turn!, by)

      const r = await this.runCleanup(doc, { deleteBranch, force })
      if (by === 'cli' && this.attached(doc))
        this.push(doc, { kind: 'cleaned-up', task: pushTask(doc), branch: r.branch, seq: this.o.clock.now() }, { branch: r.branch })
      return r
    } finally {
      this.cleaning.delete(doc.id)
      this.dispatchSlots()
    }
  }

  /** The Tasks a `cleanup` call is working on right now. */
  private cleaning = new Set<string>()

  /**
   * Startup step (spec §5.5, §11 "cleanup half-done"): every Task with a persisted cleanup intent is
   * cleaned up from it. Ticket 15 does the rest of startup reconciliation.
   */
  async reconcile(): Promise<void> {
    this.reconciling = true
    try {
      await this.reconcileAll()
    } finally {
      this.reconciling = false
    }
    // Tasks that waited for a slot under the last Supervisor take theirs in FIFO order (spec §8.1),
    // under the cap this repo sets.
    await this.capRead
    this.dispatchSlots()
  }

  private async reconcileAll(): Promise<void> {
    // Every Task an earlier Supervisor left is this one's now (spec §2.4 step 4).
    const loaded: Live[] = []
    for (const e of this.sup.registry.list()) {
      if (e.state !== 'ok' || e.doc.status === 'cleaned-up' || this.live.has(e.id)) continue
      loaded.push(this.load(e.doc))
    }
    for (const live of loaded) {
      try {
        await this.reconcileTask(live)
      } catch (err) {
        // One Task's trouble never stops the others, nor the Supervisor (spec §2.4).
        this.log(live).error('recovery.failed', { err })
        live.doc.recoveryError = (err as Error).message
        this.update(live.doc)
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
    if (missing && !ACTIVE_TURN_STATUSES.includes(doc.status)) return this.fail(live, 'worktree-missing', missing)
    if (doc.status === 'starting' || (doc.status === 'awaiting-slot' && !doc.turns.length && !doc.cleanup)) this.reconcileStart(live)
    else if (doc.status === 'awaiting-slot' && !doc.cleanup) this.reconcileQueuedWait(live)
    if (ACTIVE_TURN_STATUSES.includes(doc.status)) await this.reconcileTurn(live, !!missing)
    if (doc.cleanup?.state === 'intent') await this.finishCleanup(doc)
  }

  /**
   * `unshare` half-done (spec §11): a crash between unlinking a directory's link and renaming its
   * clone into place leaves `<worktreesDir>/.unshare-<id>-*`. The clone is deleted, and a linked
   * path whose link went with it is linked again, so a replayed `unshare` call can redo it.
   */
  private async repairUnshare(live: Live): Promise<void> {
    const { doc } = live
    const dir = dirname(doc.worktree.path)
    let temps: string[]
    try {
      temps = readdirSync(dir).filter((n) => n.startsWith(`.unshare-${doc.id}-`))
    } catch {
      return
    }
    if (!temps.length) return
    for (const t of temps) rmSync(join(dir, t), { recursive: true, force: true })
    const l = this.log(live)
    l.warn('recovery.unshare-temp-removed', { temps })
    if (worktreeMissing(doc.worktree.path)) return
    const main = await this.mainCheckout()
    for (const s of doc.worktree.sharedPaths) {
      if (s.state !== 'linked') continue
      const at = join(doc.worktree.path, s.path)
      if (lexists(at)) continue
      mkdirSync(dirname(at), { recursive: true })
      symlinkSync(join(main, s.path), at)
      l.info('recovery.shared-path-relinked', { path: s.path })
    }
  }

  /**
   * A Task that hadn't got its first Turn going. Without a Codex session it is failed: its setup
   * isn't idempotent, so it is never run again (spec §3.1). With one, or with only Codex left to
   * do (a drain wait, spec §4.6), it goes on from its persisted first prompt.
   */
  private reconcileStart(live: Live): void {
    const { doc } = live
    const drain = doc.status === 'awaiting-slot' && doc.slotWait?.reason === 'codex-upgrade'
    if (!doc.firstTurn || (!doc.codexSessionId && !drain)) return this.fail(live, 'thread-start', 'Supervisor stopped during start')
    this.log(live).info('recovery.first-turn', { waiting: doc.slotWait?.reason ?? null })
    if (drain) return void this.begin(live)
    if (doc.status === 'awaiting-slot') {
      // Its place in the repo FIFO is its `slotWait.requestedAt`, kept as it was.
      live.waiter = { grant: () => this.grantFirst(live), cancel: () => {} }
      return
    }
    void this.takeSlot(live).then((ok) => ok && this.grantFirst(live))
  }

  /** A queued Turn that waited for a slot: it waits again, in its old place (spec §8.1). */
  private reconcileQueuedWait(live: Live): void {
    const { doc } = live
    if (doc.slotWait?.reason === 'cap' && doc.queue.items.length && !doc.queue.held) {
      live.waiter = { grant: () => this.grantQueued(live), cancel: () => {} }
      return
    }
    if (doc.slotWait?.reason === 'codex-upgrade' && doc.queue.items.length && !doc.queue.held) {
      this.awaitDrain(live)
      this.save(live)
      return
    }
    doc.status = 'idle'
    doc.slotWait = null
    this.save(live)
  }

  /** A first Turn got its slot: Turn 1 starts on a fresh thread if the last one never got that far. */
  private grantFirst(live: Live): void {
    this.appServer.connection().then(
      (conn) => this.firstTurn(live, conn),
      (e) => {
        this.log(live).error('slot.start-failed', { err: e })
        this.granted.delete(live.doc.id)
        this.fail(live, 'thread-start', (e as Error).message)
      },
    )
  }

  /** Startup step (spec §5.5, §11 "cleanup half-done"): the cleanup is finished from its persisted intent. */
  private async finishCleanup(doc: TaskDoc): Promise<void> {
    const l = this.o.log.child({ taskId: doc.id, codexSessionId: doc.codexSessionId })
    l.info('cleanup.resumed', { deleteBranch: doc.cleanup!.deleteBranch, force: doc.cleanup!.forced })
    try {
      await this.runCleanup(doc, { deleteBranch: doc.cleanup!.deleteBranch, force: doc.cleanup!.forced })
    } catch (err) {
      // Refused (the hooks, say): the intent is cleared, and the reason recorded for doctor.
      doc.recoveryError = `cleanup: ${(err as Error).message}`
      this.update(doc)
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
      this.save(live)
      return
    }
    const adopted = await this.appServer.adopted()
    const conn = adopted ?? (await this.appServer.connection())
    const turn = newLiveTurn(record, conn, 0)
    live.turn = turn
    const silent = !!doc.cleanup
    if (silent) turn.interrupt = { by: record.interruptedBy ?? 'cli', silent: true }
    // Neither is worth following: the Worktree is (about to be) gone.
    const stop = silent || worktreeGone
    const l = this.log(live)
    l.info('recovery.turn', { n: record.n, codexTurnId: record.codexTurnId, appServer: adopted ? 'adopted' : 'fresh' })

    let thread
    try {
      thread = (await conn.request('thread/resume', this.threadResumeParams(doc, live.threadCwd))).thread
      live.resumedOn = conn
    } catch (e) {
      if (!(e instanceof CodexRpcError && /no rollout found/i.test(e.message))) throw e
      if (record.codexTurnId || doc.turns.some((t) => t.codexTurnId)) {
        turn.resolveAccepted()
        turn.resolveSent()
        return this.endTurnAndFail(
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
      this.save(live)
      l.info('recovery.turn-adopted', { n: record.n, codexTurnId: unknown.id })
    }
    turn.resolveSent()
    turn.resolveAccepted()
    const codexTurn = list.data.find((t) => t.id === record.codexTurnId)
    if (!turn.ended) {
      if (codexTurn && codexTurn.status !== 'inProgress') await this.endTurn(live, codexTurn, false, true)
      else if (codexTurn && thread.status.type === 'active' && !stop) {
        l.info('recovery.turn-followed', { n: record.n })
        return // its own events end it
      } else {
        l.info('recovery.turn-lost', { n: record.n, inRollout: !!codexTurn })
        // Ended `lost` first, so Codex's own `interrupted` for it changes nothing.
        const ending = this.endTurn(live, null, true, true)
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
    await this.endTurn(live, null, true)
  }

  /** Sends a Turn Codex never acknowledged again, from its record (spec §11). */
  private async resendTurn(live: Live, turn: LiveTurn): Promise<void> {
    const record = turn.record
    this.log(live).info('recovery.turn-resent', { n: record.n, kind: record.kind })
    const { doc } = live
    let text = this.turnText(doc, record)
    if (record.kind === 'follow-up' || record.kind === 'late-steer') {
      // Its pre-Turn commit may have been made before the crash, or not at all.
      record.preTurnCommit ??= await this.madeCommit(doc, record.n, 'manual')
      if (record.preTurnCommit) {
        this.save(live)
        text = manualChangesText(text, { commit: record.preTurnCommit, files: await commitPaths(doc.worktree.path, this.envOf(doc), record.preTurnCommit) })
      } else text = await this.preTurnCommit(live, record, text)
    }
    await this.sendTurn(live, turn, text, null)
  }

  /** A Turn's input as `turn/start` sends it, rebuilt from its record (before any pre-Turn commit note). */
  private turnText(doc: TaskDoc, record: Turn): string {
    if (record.kind === 'initial')
      return firstTurnText(withSteers(record.prompt, record.steers.map((s) => s.text)), {
        branch: doc.worktree.branch,
        sharedPaths: linkedSharedPaths(doc),
      })
    if (record.kind === 'late-steer') return lateSteerText(record.prompt)
    return record.prompt
  }

  /** Takes a Task an earlier Supervisor ran into memory. Its thread is resumed before its next Turn. */
  private load(doc: TaskDoc): Live {
    const live = newLive(doc)
    this.live.set(doc.id, live)
    if (doc.codexSessionId) this.byThread.set(doc.codexSessionId, live)
    return live
  }

  /** The silent interrupt of a forced cleanup: the `cleaned up` result (or push) speaks for it. */
  private async interruptForCleanup(live: Live, turn: LiveTurn, by: Actor): Promise<void> {
    if (!turn.interrupt) {
      turn.interrupt = { by, silent: true }
      turn.record.interruptCause = 'requested'
      turn.record.interruptedBy = by
      this.save(live)
      this.log(live).info('interrupt.requested', { n: turn.record.n, by, for: 'cleanup' })
      crashPoint('cleanup.after-interrupt-requested')
      await this.stopTurn(live, turn)
    }
    await turn.done
  }

  /** The steps (spec §5.5), each idempotent. Throws, with the intent cleared, on a refusal. */
  private async runCleanup(doc: TaskDoc, o: { deleteBranch: boolean; force: boolean }): Promise<CleanupResult> {
    const l = this.o.log.child({ taskId: doc.id, codexSessionId: doc.codexSessionId })
    const g = { cwd: this.sup.repo.identity, env: this.envOf(doc) }
    const { branch, baseBranch, path } = doc.worktree
    const refuse = (e: CcscxError): never => {
      doc.cleanup = null
      this.update(doc)
      l.info('cleanup.refused', { error: e.code, message: e.message })
      throw e
    }

    // 1. The final commit of stray changes, with hooks. A missing Worktree has nothing to commit.
    if (!worktreeMissing(path)) {
      const message = (hooksSkipped: boolean) => (staged: FileStat[]) => cleanupCommitMessage({ taskId: doc.id, files: staged, hooksSkipped })
      let c = await this.commitDoc(doc, message(false))
      if (c.kind === 'hook-failed') {
        if (!o.force) refuse(uncommittedHookFailed(doc, c))
        l.warn('cleanup.hooks-skipped', { hook: c.kind === 'hook-failed' ? c.hook : null })
        c = await this.commitDoc(doc, message(true), true)
      }
      if (c.kind === 'committed') l.info('commit.made', { commit: c.commit, source: 'cleanup' })
      else if (c.kind !== 'empty' && c.kind !== 'worktree-missing') {
        const why = commitErrorOf(c) ?? c.kind
        if (!o.force)
          refuse(
            new CcscxError('uncommitted', `${why}: the cleanup commit failed, so nothing was removed.`, [
              { call: 'cleanup', args: { task: doc.id, force: true } },
              ' removes the Worktree with the changes uncommitted',
            ]),
          )
        l.warn('cleanup.commit-skipped', { commitError: why })
      }
    }

    // The branch: kept by default; deleted only if its work is in `baseBranch`, or with force.
    const tip = await branchTip(branch, g)
    if (o.deleteBranch && !o.force && tip) {
      if (!baseBranch) refuse(noBaseBranch(doc))
      const unmerged = await unmergedCommits(tip, baseBranch!, g)
      if (unmerged === null) refuse(noBaseBranch(doc))
      if (unmerged) refuse(unmergedError(doc, unmerged))
    }

    // 2–3. unlock and remove, or prune a Worktree that is already gone.
    await removeWorktree(path, this.sup.paths.worktreesDir, g)
    // 4. The branch.
    if (o.deleteBranch) await deleteBranchRef(branch, g)

    doc.status = 'cleaned-up'
    doc.cleanup = {
      state: 'done',
      deleteBranch: o.deleteBranch,
      forced: o.force,
      at: this.iso(),
      ...(tip ? { branchTip: tip } : {}),
      branchDeleted: o.deleteBranch && !!tip,
    }
    doc.slotWait = null
    this.update(doc)
    this.unload(doc)
    l.info('cleanup.done', { branchTip: tip, branchDeleted: o.deleteBranch && !!tip })
    this.sup.kick()
    const branchText = !tip ? `${branch} was never created` : o.deleteBranch ? `${branch} deleted` : `${branch} kept at ${tip.slice(0, 7)}`
    return { cleanedUp: true, worktreeRemoved: path, branch: branchText }
  }

  /**
   * A Task waiting for a slot (`awaiting-slot`, reason `cap`) leaves the repo FIFO, and a slot granted
   * to a Turn that hasn't started is given back; `cleanup` then calls `dispatchSlots`. A
   * `codex-upgrade` wait holds no slot: `start()` sees the intent once the wait is over.
   */
  private releaseSlot(doc: TaskDoc): void {
    const live = this.live.get(doc.id)
    if (live?.waiter) this.leaveFifo(live)
    else if (doc.slotWait?.reason === 'cap') doc.slotWait = null // waited under an earlier Supervisor
    this.granted.delete(doc.id)
  }

  /** A cleaned-up Task is no longer live: its document is the Registry's from now on. */
  private unload(doc: TaskDoc): void {
    const live = this.live.get(doc.id)
    if (!live) return
    if (live.progressTimer) this.o.clock.clearTimeout(live.progressTimer)
    if (live.notifyTimer) this.o.clock.clearTimeout(live.notifyTimer)
    live.progressTimer = live.notifyTimer = null
    if (doc.codexSessionId) this.byThread.delete(doc.codexSessionId)
    this.live.delete(doc.id)
  }

  // ---- Ask, Notify and Steer (spec §6.1, §6.3, §6.4) ----

  /**
   * `ask({question})`: recorded (id = callId) before it is pushed, and answered only by `reply`
   * or closed with its Turn. A replayed callId is never recorded or pushed twice.
   */
  private onAsk(live: Live, callId: string, args: Record<string, unknown>): Promise<DynamicToolCallResponse> {
    const question = typeof args.question === 'string' ? args.question.trim() : ''
    if (!question) return Promise.resolve(toolText('ask needs a question', false))
    const { doc } = live
    const known = doc.asks.find((a) => a.id === callId)
    // Answered while the call was in flight elsewhere (a reply recorded, not sent): send it now.
    if (known?.state === 'answered') return Promise.resolve(toolText(known.reply ?? ''))
    if (known?.state === 'closed') return Promise.resolve(toolText('This Ask was closed when its Turn ended.', false))
    const turn = live.turn
    if (!known && (!turn || turn.ended)) return Promise.resolve(toolText('This Turn has ended, so nobody can answer the Ask.', false))
    return new Promise((resolve) => {
      live.askWaiters.set(callId, resolve)
      if (known) return
      const n = turn!.record.n
      doc.asks.push({ id: callId, turn: n, question, askedAt: this.iso(), delivered: false, state: 'open' })
      doc.status = 'awaiting-reply'
      this.save(live)
      const open = openAsks(doc).length
      this.log(live).info('ask.opened', { ask: callId, n, open }, { question })
      this.push(doc, { kind: 'asks', task: pushTask(doc), ask: callId, question, open }, { ask: callId })
    })
  }

  /** Every open Ask closes with its Turn; Codex gets a failed call if it still waits. */
  private closeAsks(live: Live): void {
    for (const a of openAsks(live.doc)) {
      a.state = 'closed'
      this.log(live).info('ask.closed', { ask: a.id, latencyMs: this.o.clock.now() - Date.parse(a.askedAt) })
      live.askWaiters.get(a.id)?.(toolText('This Ask was closed when its Turn ended.', false))
      live.askWaiters.delete(a.id)
    }
  }

  /** `notify({message})`: answered `ok` at once; stored, and pushed coalesced over ~3 s. */
  private onNotify(live: Live, args: Record<string, unknown>): DynamicToolCallResponse {
    const message = typeof args.message === 'string' ? args.message.trim() : ''
    if (!message) return toolText('notify needs a message', false)
    const { doc } = live
    const n = live.turn?.record.n ?? doc.turns.at(-1)?.n ?? 0
    storeNotify(doc, message, n, this.iso())
    this.save(live)
    this.log(live).info('notify.received', { n, total: doc.notifies.total }, { message })
    live.notifyTimer ??= this.o.clock.setTimeout(() => this.flushNotifies(live), this.timings.notifyCoalesceMs)
    return toolText('ok')
  }

  /** One `notifies` push with every Notify since the last (spec §6.4). Parked when nobody is Attached. */
  private flushNotifies(live: Live): void {
    live.notifyTimer = null
    if (this.closing) return
    const { doc } = live
    const count = doc.notifies.total - Math.max(live.notifiesPushed, doc.delivery.notifiesDelivered)
    live.notifiesPushed = doc.notifies.total
    if (count <= 0) return
    const event: PushEvent = { kind: 'notifies', task: pushTask(doc), messages: newestNotifies(doc, count), count, total: doc.notifies.total }
    this.push(doc, event, { count, total: doc.notifies.total })
  }

  /** Sends a push to the owner's connections, or logs it parked for the next catch-up. */
  private push(doc: TaskDoc, event: PushEvent, fields: Record<string, unknown>): void {
    const l = this.o.log.child({ taskId: doc.id, codexSessionId: doc.codexSessionId, turnId: this.live.get(doc.id)?.turn?.record.codexTurnId ?? null })
    const sent = sendToOwner(this.sup, doc, event)
    if (sent) l.info('push.sent', { kind: event.kind, ...fields, connections: sent })
    else l.info('push.parked', { kind: event.kind, ...fields, ownerId: doc.ownerId })
  }

  /**
   * `reply(task, text, ask?)`: the answer is persisted, then sent to Codex as the `ask` call's
   * `inputText`. From the CLI, an Attached owner is told with an `ask answered` push.
   */
  reply(p: ReplyParams, conn: Connection): ReplyResult {
    const doc = this.owned(p.task, conn)
    if (typeof p.text !== 'string' || !p.text.trim()) throw new CcscxError('bad-params', 'reply needs a text')
    if (p.ask !== undefined && typeof p.ask !== 'string') throw new CcscxError('bad-params', 'ask must be an Ask id')
    const a = pickAsk(doc, p.ask)
    const by: Actor = conn.ownerId ? 'owner' : 'cli'
    a.state = 'answered'
    a.reply = p.text
    a.repliedAt = this.iso()
    a.repliedBy = by
    const stillOpen = openAsks(doc).map((x) => x.id)
    if (doc.status === 'awaiting-reply' && !stillOpen.length) doc.status = 'running'
    this.update(doc) // persisted before it is sent (spec §11)
    crashPoint('reply.after-record')
    const live = this.live.get(doc.id)
    const l = this.o.log.child({ taskId: doc.id, codexSessionId: doc.codexSessionId, turnId: live?.turn?.record.codexTurnId ?? null })
    l.info('ask.answered', { ask: a.id, by, latencyMs: this.o.clock.now() - Date.parse(a.askedAt), stillOpen: stillOpen.length }, { reply: p.text })
    const waiter = live?.askWaiters.get(a.id)
    live?.askWaiters.delete(a.id)
    waiter?.(toolText(p.text))
    if (by === 'cli' && this.attached(doc))
      this.push(doc, { kind: 'ask-answered', task: pushTask(doc), ask: a.id, question: a.question, reply: p.text }, { ask: a.id })
    this.sup.kick()
    return { answered: a.id, status: doc.status, ...(stillOpen.length ? { stillOpen } : {}) }
  }

  /**
   * `steer(task, text)` (spec §6.1): `turn/steer` into the active Turn; during `starting` it joins
   * the first Turn's input; once the Turn has ended it becomes a `late-steer` Turn at the front
   * of the queue.
   */
  async steer(p: SteerParams, conn: Connection): Promise<SteerResult> {
    const doc = this.owned(p.task, conn)
    if (typeof p.text !== 'string' || !p.text.trim()) throw new CcscxError('bad-params', 'steer needs a text')
    this.refuseEnded(doc)
    const live = this.live.get(doc.id)
    if (!live)
      throw new CcscxError('task-not-loaded', `Task ${doc.id} was started by an earlier Supervisor; resuming its Codex session is not built yet`)
    const by: Actor = conn.ownerId ? 'owner' : 'cli'
    const text = p.text
    if (!live.turn && !doc.turns.length && (doc.status === 'starting' || doc.status === 'awaiting-slot')) {
      doc.firstTurn?.steers.push({ text, at: this.iso(), by })
      this.update(doc) // persisted with the prompt, so it survives a restart
      this.log(live).info('steer.delivered', { delivered: 'appended', by, latencyMs: 0 }, { text })
      return { delivered: 'steered', turn: doc.turns.length + 1, note: 'Codex has not started yet, so the Steer joins the first Turn’s input.' }
    }
    if (live.turn) {
      const r = await this.steerActive(live, live.turn, text, by)
      if (r) return r
    }
    return this.lateSteer(live, text, by)
  }

  /** `turn/steer` with `expectedTurnId`. Null when the Turn ended first (Codex says it has no such active Turn). */
  private async steerActive(live: Live, turn: LiveTurn, text: string, by: Actor): Promise<SteerResult | null> {
    await turn.accepted
    if (turn.ended || !turn.record.codexTurnId) return null
    const steer = { text, at: this.iso(), by }
    turn.record.steers.push(steer)
    this.save(live)
    const started = this.o.clock.now()
    this.log(live).info('steer.sent', { n: turn.record.n, by }, { text })
    try {
      await turn.conn.request('turn/steer', { threadId: live.doc.codexSessionId!, expectedTurnId: turn.record.codexTurnId, input: textInput(text) })
    } catch (e) {
      const gone = e instanceof CcscxError && e.code === 'app-server-disconnected'
      if (!gone && (!(e instanceof CodexRpcError) || !/active turn/i.test(e.message))) throw e
      // Lost the race against the Turn's end, or the app-server died under it (which ends the
      // Turn lost): the Steer never reached it.
      turn.record.steers.splice(turn.record.steers.indexOf(steer), 1)
      this.save(live)
      this.log(live).info('steer.missed-turn', { n: turn.record.n, message: e.message })
      return null
    }
    this.log(live).info('steer.delivered', { delivered: 'steered', n: turn.record.n, by, latencyMs: this.o.clock.now() - started })
    const ask = openAsks(live.doc)[0]
    return {
      delivered: 'steered',
      turn: turn.record.n,
      ...(ask ? { note: `Codex is still waiting on Ask ${ask.id}. A Steer doesn't answer it; use reply.` } : {}),
    }
  }

  /**
   * A Steer for a Turn that has ended: a `late-steer` Turn at the front of the queue, started
   * now when the Task is idle, after the end-of-Turn pipeline when the Turn is still ending, and
   * not at all while the queue is held.
   */
  private async lateSteer(live: Live, text: string, by: Actor): Promise<SteerResult> {
    const codex = live.turn ? null : await this.pinnedOrDraining()
    const { doc } = live
    const item = enqueueLateSteer(doc, text, by, this.iso())
    if (by === 'cli' && live.turn) live.turn.humanQueued.add(item.id)
    this.save(live)
    // From here to startQueued nothing is awaited, so no other Turn can start in between.
    const ending = live.turn
    let started: { item: string; n: number } | null = null
    if (ending) started = (await ending.done).started
    else started = this.startNext(live, codex!) // codex is set: there was no Turn before the await either
    if (started?.item === item.id) {
      this.log(live).info('steer.delivered', { delivered: 'follow-up-turn', n: started.n, by, latencyMs: 0 }, { text })
      return { delivered: 'follow-up-turn', turn: started.n, note: `turn ${started.n - 1} had already ended, so the Steer became turn ${started.n}.` }
    }
    this.log(live).info('steer.delivered', { delivered: 'queued-follow-up-turn', item: item.id, by, latencyMs: 0 }, { text })
    const held = doc.queue.held
    const position = this.fifoPosition(doc.id)
    return {
      delivered: 'queued-follow-up-turn',
      item: item.id,
      held: held
        ? `the queue is held after turn ${held.atTurn} (${held.reason}); queue(task=${doc.id}, resume=true) runs it`
        : position
          ? `it runs when the Task gets a slot (${ordinal(position)} in line)`
          : 'it runs after the queued Turns ahead of it',
    }
  }

  /** Every Task the owner has something undelivered on, for its reconnect catch-up (spec §6.6). */
  undeliveredFor(ownerId: string): CatchUpTask[] {
    const out: CatchUpTask[] = []
    for (const e of this.sup.registry.list()) {
      if (e.state !== 'ok') continue
      const doc = this.doc(e.id)!
      if (doc.ownerId !== ownerId) continue
      const u = undelivered(doc)
      if (!u) continue
      out.push({
        task: pushTask(doc),
        status: doc.status,
        turns: u.turns.map((t) => ({ n: chainEnd(doc, t).n, line: turnLine(t, doc) })),
        asks: u.asks,
        notifies: { new: u.notifies.new, last: u.notifies.last, total: doc.notifies.total },
      })
    }
    return out
  }

  /** Writes a document: through the live Task if this Supervisor runs it, else straight to the Registry. */
  private update(doc: TaskDoc): void {
    const live = this.live.get(doc.id)
    if (live) this.save(live)
    else {
      doc.updatedAt = this.iso()
      this.sup.registry.write(doc)
      this.observers.written(doc)
    }
  }

  // ---- doctor (spec §11, ticket 17) ----

  /**
   * What only a running Supervisor knows: whether its cached preflight passed (spec §7.2), and the
   * app-server it is connected to, if any. Read-only: it never starts an app-server.
   */
  doctorFacts(): DoctorFacts {
    const conn = this.appServer.current()
    return {
      preflightPassed: this.preflight.passed,
      appServer: conn ? { version: versionFromUserAgent(conn.serverInfo.userAgent), codexHome: conn.serverInfo.codexHome } : null,
    }
  }

  // ---- prune (spec §12, ticket 16) ----

  /**
   * `prune {olderThan?, dryRun?}`: `cleaned-up` records, their rollouts in the ccscx Codex home and
   * unused Codex versions. Only the Supervisor writes the Registry, so the CLI asks it.
   */
  prune(p: PruneParams): PruneResult {
    if (p.olderThan !== undefined && typeof p.olderThan !== 'string') throw new CcscxError('bad-params', 'olderThan must be a duration like 30d')
    for (const k of ['tasks', 'codexVersions'] as const)
      if (p[k] !== undefined && !(Array.isArray(p[k]) && p[k].every((x) => typeof x === 'string')))
        throw new CcscxError('bad-params', `${k} must be a list of strings`)
    const codexDir = join(this.sup.paths.home, 'codex')
    const plan = prunePlan({
      docs: this.docs().filter((d) => !this.live.has(d.id) && !this.cleaning.has(d.id)),
      now: this.o.clock.now(),
      olderThanMs: p.olderThan === undefined ? null : parseDuration(p.olderThan),
      codexHome: this.sup.paths.codexHome,
      codexDir,
      pin: this.preflight.pin.version,
      inUse: codexVersionsInUse(codexDir),
      only: { tasks: p.tasks, codexVersions: p.codexVersions },
    })
    const dryRun = p.dryRun === true
    if (!dryRun) {
      for (const id of plan.records) this.sup.registry.remove(id)
      removeFiles(plan, codexDir)
      this.o.log.info('prune.done', { records: plan.records, rollouts: plan.rollouts.length, codexVersions: plan.codexVersions })
    }
    return { dryRun, ...plan }
  }

  // ---- helpers ----

  /** Progress `installing codex <version>` while `starting` (spec §3.5). */
  private setInstalling(live: Live, text: string | null): void {
    live.doc.progress ??= newProgress(null, this.iso())
    live.doc.progress.installing = text
    live.doc.progress.lastActivityAt = this.iso()
    this.save(live)
  }

  private fail(live: Live, stage: FailureStage, message: string, logTail?: string): void {
    live.doc.status = 'failed'
    live.doc.failure = logTail ? { stage, message, logTail } : { stage, message }
    live.doc.slotWait = null
    live.waiter = null
    this.granted.delete(live.doc.id)
    this.save(live)
    this.dispatchSlots()
    this.log(live).error('task.failed', { stage, message })
    // Found failed at startup, before its owner is back: the push waits for the owner's hello.
    if (this.reconciling) {
      this.failedAtStartup.add(live.doc.id)
      return this.sup.kick()
    }
    this.firedFailed(live.doc)
    this.sup.kick()
  }

  private firedFailed(doc: TaskDoc): void {
    for (const fn of this.failedListeners) {
      try {
        fn(doc)
      } catch (e) {
        this.o.log.child({ taskId: doc.id }).error('task.listener-failed', { err: e })
      }
    }
  }

  /** True while startup reconciliation runs (spec §2.4 step 4). */
  private reconciling = false
  /** The startup read of `limits.maxActiveTurns`. */
  private capRead: Promise<void> = Promise.resolve()
  /** Tasks reconciliation failed, whose `failed` push goes out when their owner says hello. */
  private failedAtStartup = new Set<string>()

  private failedListeners = new Set<(task: TaskDoc) => void>()

  /** Called once when a Task fails, after the failure is written (the `failed` push). Returns the unsubscribe function. */
  onTaskFailed(fn: (task: TaskDoc) => void): () => void {
    this.failedListeners.add(fn)
    return () => this.failedListeners.delete(fn)
  }

  private save(live: Live): void {
    if (this.closing) return
    const at = this.iso()
    live.doc.updatedAt = at
    if (live.doc.progress) live.doc.progress.writtenAt = at
    if (live.progressTimer) this.o.clock.clearTimeout(live.progressTimer)
    live.progressTimer = null
    live.lastProgressWrite = this.o.clock.now()
    this.sup.registry.write(live.doc)
    this.observers.written(live.doc)
  }

  private envOf(doc: TaskDoc): NodeJS.ProcessEnv {
    return mergedEnv(this.o.env, doc.config, doc.worktree.path)
  }

  private log(live: Live) {
    return this.o.log.child({ taskId: live.doc.id, codexSessionId: live.doc.codexSessionId, turnId: live.turn?.record.codexTurnId ?? null })
  }

  private iso(): string {
    return new Date(this.o.clock.now()).toISOString()
  }

  // ---- status ----

  /** One Task's snapshot (spec §7.1), or one line of facts per Task. Rendering is the caller's job. */
  async status(p: StatusParams, caller: { ownerId: string | null } = { ownerId: null }): Promise<TaskStatusFacts | { usage?: string; tasks: TaskListFacts[] }> {
    const attached = (doc: TaskDoc) => this.attached(doc)
    if (!p.task) {
      const usage = usageHeader(this.usage, this.o.clock.now())
      return { ...(usage ? { usage } : {}), ...taskList(this.sup.registry.list(), { attached, caller, docOf: (id) => this.live.get(id)?.doc }) }
    }
    const doc = this.live.get(p.task)?.doc ?? this.sup.registry.read(p.task)
    if (!doc) throw unknownTask(p.task)
    const facts = taskStatus(doc, { attached: this.attached(doc), now: this.o.clock.now(), verbose: p.verbose === true })
    if (p.verbose === true) {
      facts.diffStat = await taskDiffStat(doc, { cwd: this.sup.repo.identity, env: this.o.env })
      const turn = this.live.get(doc.id)?.turn
      if (turn && !turn.ended) facts.recentItems = recentItems(turn.items)
    }
    // The owner's look is the check `notifiesSinceLastCheck` counts from; the CLI's isn't.
    if (doc.progress?.notifiesSinceCheck && caller.ownerId && caller.ownerId === doc.ownerId) {
      doc.progress.notifiesSinceCheck = 0
      this.update(doc)
    }
    return facts
  }

  private attached(doc: TaskDoc): boolean {
    return !!doc.ownerId && this.sup.connections().some((c) => c.ownerId === doc.ownerId)
  }
}

/**
 * Sets the outcome and its cause from Codex's ended Turn (spec §3.2). `lost`: the app-server died
 * or was killed, whatever was asked for before.
 */
function applyOutcome(record: Turn, codexTurn: CodexTurn | null, lastError: TurnError | null, lost = false): void {
  if (lost) {
    record.outcome = 'interrupted'
    record.interruptCause = 'lost'
    return
  }
  const status = codexTurn?.status ?? 'failed'
  // A requested interrupt that lost the race against the Turn's own end: not interrupted after all.
  if (status !== 'interrupted' && status !== 'inProgress') {
    delete record.interruptCause
    delete record.interruptedBy
  }
  if (status === 'completed') record.outcome = 'completed'
  else if (status === 'failed') {
    record.outcome = 'failed'
    record.failureCause = failureCause(codexTurn?.error ?? lastError)
  } else {
    // `interrupted`, or still `inProgress` in a Turn that ended anyway. ccscx requests interrupts
    // only through `interrupt` (ticket 08), which marks the Turn first; anything else was lost.
    record.outcome = 'interrupted'
    record.interruptCause ??= 'lost'
  }
}

/** A chain that gave up, as its root Turn records it. Only a hook failure has output to show. */
function gaveUp(attempts: number, r: CommitResult): NonNullable<Turn['hookFixResult']> {
  if (r.kind !== 'hook-failed') return { attempts, result: 'gave-up', hookOutputTail: '' }
  return { attempts, result: 'gave-up', hookOutputTail: hookOutputTail(r.output), ...(r.hook ? { hook: r.hook } : {}) }
}

function failureCause(error: TurnError | null): NonNullable<Turn['failureCause']> {
  const info = error?.codexErrorInfo
  if (info === 'usageLimitExceeded') return 'usage-limit'
  if (info === 'rateLimitExceeded') return 'rate-limit'
  if (info && typeof info === 'object' && 'responseTooManyFailedAttempts' in info) {
    const status = (info as { responseTooManyFailedAttempts: { httpStatusCode: number | null } }).responseTooManyFailedAttempts.httpStatusCode
    if (status === 429) return 'rate-limit'
  }
  return 'error'
}

function outcomeLabel(record: Turn): OutcomeLabel {
  if (record.outcome === 'interrupted') return `interrupted (${record.interruptCause ?? 'lost'})`
  return record.outcome === 'completed' ? 'completed' : 'failed'
}

/**
 * The Turn's final agent message: the last `final_answer`, else the last message with no phase
 * (older models don't set one). Commentary never counts.
 */
function finalMessage(items: ThreadItem[]): string | null {
  const messages = items.filter((i): i is Extract<ThreadItem, { type: 'agentMessage' }> => i.type === 'agentMessage')
  const final = messages.findLast((m) => m.phase === 'final_answer') ?? messages.findLast((m) => m.phase === null)
  const text = final?.text.trim()
  return text ? text : null
}

const RECENT_ITEMS = 5
const ITEM_TEXT_MAX = 200

/** The last few items of a Turn, one line each (spec §3.5 verbose). Prompts and reasoning are left out. */
function recentItems(items: ThreadItem[]): string[] {
  const one = (t: string) => cut(t.replace(/\s+/g, ' ').trim(), ITEM_TEXT_MAX)
  const line = (i: ThreadItem): string | null => {
    switch (i.type) {
      case 'agentMessage':
        return `${i.phase === 'commentary' ? 'commentary' : 'message'}: ${one(i.text)}`
      case 'commandExecution':
        return `command: ${one(i.command)}${i.exitCode === null || i.exitCode === undefined ? '' : ` (exit ${i.exitCode})`}`
      case 'fileChange':
        return `file change: ${one(i.changes.map((c) => c.path).join(', '))}`
      case 'dynamicToolCall':
        return `tool: ${i.tool}`
      case 'mcpToolCall':
        return `tool: ${i.server}.${i.tool}`
      case 'userMessage':
      case 'reasoning':
        return null
      default:
        return i.type
    }
  }
  return items.flatMap((i) => line(i) ?? []).slice(-RECENT_ITEMS)
}

/** The `launch` params that override `.ccscx.json` `defaults`, type-checked. */
function launchOverrides(p: LaunchParams): LaunchOverrides {
  if (p.network !== undefined && typeof p.network !== 'boolean') throw new CcscxError('bad-params', 'network must be true or false')
  for (const k of ['model', 'reasoning'] as const) {
    if (p[k] !== undefined && p[k] !== null && typeof p[k] !== 'string') throw new CcscxError('bad-params', `${k} must be a string`)
  }
  return { network: p.network, model: p.model, reasoning: p.reasoning }
}

function threadSubpath(cwd: string | undefined): string {
  if (cwd === undefined || cwd === '' || cwd === '.') return ''
  const n = normalize(cwd).replace(/\/+$/, '')
  if (isAbsolute(n) || n === '..' || n.startsWith('../')) throw new CcscxError('bad-params', `cwd must be a subpath of the Worktree: ${cwd}`)
  return n
}

async function currentBranch(g: { cwd: string; env: NodeJS.ProcessEnv }): Promise<string | null> {
  return (await tryGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], g))?.trim() || null
}

async function branchOf(commitish: string, g: { cwd: string; env: NodeJS.ProcessEnv }): Promise<string | null> {
  const full = (await tryGit(['rev-parse', '--symbolic-full-name', commitish], g))?.trim()
  return full?.startsWith('refs/heads/') ? full.slice('refs/heads/'.length) : null
}

/** The paths in `git status --porcelain=v1 -z` output. A rename or copy entry is followed by its source path. */
function porcelainPaths(out: string): string[] {
  const entries = out.split('\0')
  const paths: string[] = []
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!
    if (e.length < 4) continue
    paths.push(e.slice(3))
    if (e[0] === 'R' || e[0] === 'C') i++
  }
  return paths
}

const TASK_ID = /^[a-z0-9][a-z0-9-]*$/

function pushTask(doc: TaskDoc) {
  return { id: doc.id, title: doc.title, branch: doc.worktree.branch, baseCommit: doc.worktree.baseCommit }
}

/** `no-active-turn` (spec §7.1); a Task waiting for a slot has a waiting Turn to drop instead. */
function noActiveTurn(doc: TaskDoc): CcscxError {
  const hint: Hint | undefined =
    doc.status === 'awaiting-slot' ? [{ call: 'queue', args: { task: doc.id, drop: '…' } }, ' drops the waiting Turn'] : undefined
  return new CcscxError('no-active-turn', `Task ${doc.id} has no active Turn (status: ${doc.status})`, hint)
}

function notLoaded(doc: TaskDoc): CcscxError {
  return new CcscxError('task-not-loaded', `Task ${doc.id} was started by an earlier Supervisor; resuming its Codex session is not built yet`)
}

/** What the human did from the CLI during the Turn (spec §7.4 `Human:`): Steers, and Turns queued. */
function humanNote(record: Turn, doc: TaskDoc, humanQueued: Set<string>): HumanNote | undefined {
  const steers = record.steers.filter((s) => s.by === 'cli').length
  // Each queued item becomes the next Turn in order, so its position gives its number.
  const queued = doc.queue.items.flatMap((q, i) => (humanQueued.has(q.id) ? [record.n + 1 + i] : []))
  return steers || queued.length ? { steers, queued } : undefined
}

function linkedSharedPaths(doc: TaskDoc): string[] {
  return doc.worktree.sharedPaths.filter((s) => s.state === 'linked').map((s) => s.path)
}

/** The statuses cleanup takes without `force` (spec §5.5). */
const CLEANUP_FROM: readonly TaskDoc['status'][] = ['idle', 'failed', 'awaiting-slot']

function beingCleanedUp(doc: TaskDoc): CcscxError {
  return new CcscxError('task-busy', `Task ${doc.id} is being cleaned up`)
}

/** `deleteBranch` with no base branch to check against (a detached base, or one deleted since). */
function noBaseBranch(doc: TaskDoc): CcscxError {
  const base = doc.worktree.baseBranch
  const why = base ? `its base branch ${base} is gone` : 'it was launched from a commit, not a branch'
  return new CcscxError('unmerged', `${doc.worktree.branch} can't be checked for unmerged work: ${why}. Nothing was removed.`, [
    { call: 'cleanup', args: { task: doc.id } },
    ' keeps the branch, or ',
    { call: 'cleanup', args: { task: doc.id, deleteBranch: true, force: true } },
    ' deletes it anyway',
  ])
}

/** `unmerged: N commits` (spec §5.5), in the 09 prototype's words. */
function unmergedError(doc: TaskDoc, n: number): CcscxError {
  return new CcscxError('unmerged', `${n} commit(s) on ${doc.worktree.branch} are not in ${doc.worktree.baseBranch}. Nothing was removed.`, [
    `merge it into ${doc.worktree.baseBranch} first, `,
    { call: 'cleanup', args: { task: doc.id } },
    ' keeps the branch, or ',
    { call: 'cleanup', args: { task: doc.id, deleteBranch: true, force: true } },
    ' deletes it anyway',
  ])
}

/** `uncommitted: hook-failed` (spec §5.5), listing the paths the hooks refused. */
function uncommittedHookFailed(doc: TaskDoc, r: Extract<CommitResult, { kind: 'hook-failed' }>): CcscxError {
  const paths = r.staged.map((f) => f.path).join(', ')
  const hook = r.hook ?? 'a commit hook'
  return new CcscxError('uncommitted', `hook-failed: ${hook} refused the cleanup commit of ${paths}. Nothing was removed.`, [
    'fix it in the Worktree, ',
    { call: 'send', args: { task: doc.id, prompt: '…' } },
    ' to have Codex fix it, or ',
    { call: 'cleanup', args: { task: doc.id, force: true } },
    ' to commit it with --no-verify',
  ])
}

/** A dynamic tool's answer, as Codex reads it. */
function toolAnswer(a: ToolAnswer): DynamicToolCallResponse {
  return { success: a.success, contentItems: [{ type: 'inputText', text: a.text }] }
}

/** A Task as this Supervisor holds it in memory, from its document. */
function newLive(doc: TaskDoc): Live {
  return {
    doc,
    threadCwd: canonicalPath(join(doc.worktree.path, doc.worktree.cwd)),
    turn: null,
    progressTimer: null,
    lastProgressWrite: 0,
    threadTokens: 0,
    askWaiters: new Map(),
    notifyTimer: null,
    notifiesPushed: 0,
    waiter: null,
    resumedOn: null,
  }
}

/** The in-memory side of a Turn record: what its start, its events and its end hang off. */
function newLiveTurn(record: Turn, conn: CodexConnection, threadTokens: number): LiveTurn {
  let resolveAccepted!: () => void
  let resolveDone!: (e: TurnEnd) => void
  let resolveStopped!: () => void
  let resolveSent!: () => void
  return {
    record,
    conn,
    items: [],
    lastError: null,
    progress: { retryAttempts: 0, tokenBaseline: threadTokens, threadTokens },
    ended: false,
    sent: new Promise<void>((r) => (resolveSent = r)),
    resolveSent: () => resolveSent(),
    accepted: new Promise<void>((r) => (resolveAccepted = r)),
    resolveAccepted: () => resolveAccepted(),
    done: new Promise<TurnEnd>((r) => (resolveDone = r)),
    resolveDone: (e) => resolveDone(e),
    stopped: new Promise<void>((r) => (resolveStopped = r)),
    resolveStopped: () => resolveStopped(),
    interrupt: null,
    humanQueued: new Set(),
  }
}

function lexists(p: string): boolean {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}
