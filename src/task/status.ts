// The facts `status` returns (spec §3.5, §7.1), from one Task document. The Supervisor answers
// `status` with these, from its live documents; a read-only CLI command with no Supervisor running
// computes the same from the Registry. The readable view is src/commands/status-view.ts.
import { CcscxError } from '../core/errors'
import type { ListEntry } from '../registry/store'
import { ACTIVE_TURN_STATUSES, type TaskDoc } from '../registry/types'
import { hooksText } from '../push/render'
import type { OwnerView } from '../core/owner-view'
import { chainRoot, type Caller, ownerView } from './ownership'
import { capFifo } from './slots'
import { type FileStat, parseNumstat } from './commit'
import { tryGit } from './git'

export type TaskStatusFacts = {
  task: string
  title: string
  status: TaskDoc['status']
  attached: boolean
  codexSession: string | null
  branch: string
  worktree: string
  failure?: NonNullable<TaskDoc['failure']>
  /** While a Turn is active (or the Task is starting). */
  turn?: {
    n: number
    kind: string
    startedAt: string
    elapsedMs: number
    lastActivityAt: string
    /** A fix-up Turn's place in its hook-fix chain (spec §5.4). */
    hookFix?: { rootTurn: number; attempt: number; of: number }
  }
  progress?: NonNullable<TaskDoc['progress']>
  /** The open Asks (spec §3.5), oldest first. */
  openAsks?: { ask: string; question: string }[]
  /** Notifies since the owner's last `status(task)` (spec §3.5, §7.1). */
  notifiesSinceLastCheck: number
  notifies?: string[]
  hooks?: string
  chainSummary?: string | null
  /** The Queued Turns, when there are any or the queue is held. */
  queue?: TaskDoc['queue']
  /** The full record of the last Turn, while idle. */
  lastTurn?: TaskDoc['turns'][number]
  /** `verbose`: the Task's snapshot (spec §9.2). */
  options?: TaskDoc['options']
  config?: TaskDoc['config']
  /** `verbose`: `git diff --numstat <base>...<branch>`, the Task's committed work (spec §7.1). */
  diffStat?: FileStat[]
  /** `verbose`: the current Turn's last few items, one line each (spec §3.5). Only a running Supervisor has them. */
  recentItems?: string[]
}

export type TaskListFacts = {
  task: string
  title?: string
  status: TaskDoc['status'] | 'unreadable' | 'too-new'
  turn?: number | null
  attached?: boolean
  /** The owner as the caller sees it: `you` only for the owning Planning session (spec §7.1). */
  owner?: OwnerView
  openAsks?: number
  queued?: number
  branch?: string
  lastActivityAt?: string
  /** `awaiting-slot`: why, and for the cap its place in the repo FIFO, 1-based (spec §7.1, §8.1). */
  slotWait?: { reason: 'cap' | 'codex-upgrade' }
  slotPosition?: number
}

export function taskStatus(doc: TaskDoc, o: { attached: boolean; now: number; verbose?: boolean; includeNotifies?: boolean }): TaskStatusFacts {
  const r: TaskStatusFacts = {
    task: doc.id,
    title: doc.title,
    status: doc.status,
    attached: o.attached,
    codexSession: doc.codexSessionId,
    branch: doc.worktree.branch,
    worktree: doc.worktree.path,
    notifiesSinceLastCheck: doc.progress?.notifiesSinceCheck ?? 0,
  }
  if (doc.failure) r.failure = doc.failure
  const cur = doc.turns.at(-1)
  if (cur && !cur.endedAt) {
    r.turn = {
      n: cur.n,
      kind: cur.kind,
      startedAt: cur.startedAt,
      elapsedMs: o.now - Date.parse(cur.startedAt),
      lastActivityAt: doc.progress?.lastActivityAt ?? cur.startedAt,
      ...(cur.hookFix ? { hookFix: { ...cur.hookFix, of: doc.config.commit.hookFixAttempts } } : {}),
    }
  }
  if (doc.progress && (doc.status === 'starting' || ACTIVE_TURN_STATUSES.includes(doc.status))) r.progress = doc.progress
  const open = doc.asks.filter((a) => a.state === 'open')
  if (open.length) r.openAsks = open.map((a) => ({ ask: a.id, question: a.question }))
  if (doc.queue.items.length || doc.queue.held) r.queue = doc.queue
  if (cur?.endedAt && doc.status === 'idle') {
    const { hooksBaseline: _, heldNotes: _notes, ...turn } = cur // internal bookkeeping, not status
    r.lastTurn = turn
  }
  if ((o.verbose || o.includeNotifies) && doc.notifies.recent.length) r.notifies = doc.notifies.recent.map((note) => note.message)
  if (o.verbose) {
    if (cur && r.lastTurn) {
      const root = chainRoot(doc, cur)
      if (root !== cur) r.chainSummary = root.finalMessage
      const result = root.hookFixResult
      if (result) r.hooks = hooksText(result, cur)
    }
    r.options = doc.options
    r.config = doc.config
  }
  return r
}

/** One entry per Registry document. `docOf` swaps in a fresher copy (the Supervisor's live one). */
export function taskList(
  entries: ListEntry[],
  o: { attached: (doc: TaskDoc) => boolean; caller?: Caller; docOf?: (id: string) => TaskDoc | undefined },
): { tasks: TaskListFacts[] } {
  const docs = entries.flatMap((e) => (e.state === 'ok' ? [o.docOf?.(e.id) ?? e.doc] : []))
  const fifo = capFifo(docs).map((d) => d.id)
  return {
    tasks: entries.map((e) => {
      if (e.state !== 'ok') return { task: e.id, status: e.state === 'too-new' ? 'too-new' : 'unreadable' }
      const doc = o.docOf?.(e.id) ?? e.doc
      const position = fifo.indexOf(doc.id) + 1
      return {
        ...(doc.status === 'awaiting-slot' && doc.slotWait ? { slotWait: { reason: doc.slotWait.reason } } : {}),
        ...(position ? { slotPosition: position } : {}),
        task: doc.id,
        title: doc.title,
        status: doc.status,
        turn: doc.turns.at(-1)?.n ?? null,
        attached: o.attached(doc),
        owner: ownerView(doc, o.caller ?? { ownerId: null }, o.attached(doc)),
        openAsks: doc.asks.filter((a) => a.state === 'open').length,
        queued: doc.queue.items.length,
        branch: doc.worktree.branch,
        lastActivityAt: doc.progress?.lastActivityAt ?? doc.updatedAt,
      }
    }),
  }
}

/** The Task-wide diff stat: what the branch has over its base. Empty if git can't tell (the branch is gone). */
export async function taskDiffStat(doc: TaskDoc, g: { cwd: string; env: NodeJS.ProcessEnv }): Promise<FileStat[]> {
  const out = await tryGit(['diff', '--numstat', '--no-renames', '-z', `${doc.worktree.baseCommit}...${doc.worktree.branch}`], g)
  return out ? parseNumstat(out) : []
}

export function unknownTask(ref: string): CcscxError {
  return new CcscxError('unknown-task', `no Task "${ref}" in this repo`, [{ call: 'status' }, ' lists every Task'])
}
