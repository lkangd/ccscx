// The text of `[ccscx]` pushes (spec §6.5, §7.3, §7.4, §8.4). The Supervisor sends push events as
// data; the MCP server renders them here, posts them to the inbox, or hands them out from `wait`.
// The golden files under test/golden/push are the reference: change them by hand, never from this code.
import type { ProgressSnapshot, TaskDoc, Turn } from '../registry/types'

/** The Task facts every push names. */
export type PushTask = { id: string; title: string; branch: string; baseCommit: string }

/** What the Task does after the Turn (spec §7.4 `Next:`). */
export type NextState = { kind: 'idle' } | { kind: 'started'; n: number; moreQueued: number } | { kind: 'held'; queued: number }

/** A Turn ended (spec §5.4 step 6). */
export type FinishedEvent = {
  kind: 'finished'
  task: PushTask
  turn: Turn
  /** The plan as it stood when the Turn ended, for a Turn with no final message. */
  plan: ProgressSnapshot['plan']
  next: NextState
}

/** Another Planning session took the Task with `attach` (spec §7.3). Sent to the previous owner. */
export type MovedEvent = { kind: 'moved'; task: PushTask; seq: number }

/** The Task failed and can only be cleaned up (spec §3.1, §7.3). `seq` tells repeats apart. */
export type FailedEvent = { kind: 'failed'; task: PushTask; failure: NonNullable<TaskDoc['failure']>; seq: number }

/** One Task's part of a reconnect catch-up: only what the owner has not acked (spec §6.6). */
export type CatchUpTask = {
  task: PushTask
  status: string
  /** Undelivered ended Turns, each as its one-line `turnsWhileAway` text. */
  turns: { n: number; line: string }[]
  /** Open Asks not pushed yet. */
  asks: { ask: string; question: string }[]
  /** Notifies not delivered yet: how many, the last few, and the total to ack. */
  notifies: { new: number; last: string[]; total: number }
}

/** The one inbox post an owner gets when it reconnects with its ownerId (spec §6.6). */
export type CatchUpEvent = { kind: 'catch-up'; seq: number; tasks: CatchUpTask[] }

/** Every event the Supervisor pushes to the owner's connection. Ticket 07 adds asks and notifies. */
export type PushEvent = FinishedEvent | MovedEvent | FailedEvent | CatchUpEvent

/** What an `ack` reports delivered. A catch-up acks each Task's part. */
export type PushKey =
  | { task: string; kind: 'finished'; turn: number }
  | { task: string; kind: 'moved' | 'failed'; seq: number }
  | { kind: 'catch-up'; seq: number; tasks: { task: string; turns: number; notifies: number; asks: string[] }[] }

/** The ack for a single-Task event. */
export function pushKey(e: FinishedEvent | MovedEvent | FailedEvent): PushKey {
  return e.kind === 'finished' ? { task: e.task.id, kind: 'finished', turn: e.turn.n } : { task: e.task.id, kind: e.kind, seq: e.seq }
}

export type RenderOptions = {
  /** HH:MM for a reset time. Default: local time. */
  formatTime?: (iso: string) => string
}

const BODY_MAX = 4_000
const SUMMARY_MAX = 1_500
const FILES_MAX = 15

export function renderPush(e: PushEvent, opts: RenderOptions = {}): string {
  if (e.kind === 'moved') return frame(e.task, 'moved', 'another Planning session attached and now owns this Task. You no longer get its messages.', null)
  if (e.kind === 'catch-up') return e.tasks.map(catchUpBlock).join('\n\n')
  if (e.kind === 'failed') return renderFailed(e)
  return renderFinished(e, opts)
}

/** What failed, by stage, and what to fix before launching again (the 09 prototype's wording for setup). */
const FAILED_STAGE: Record<FailedEvent['failure']['stage'], { what: string; fix?: string }> = {
  worktree: { what: 'creating the Worktree failed, so Codex never started.' },
  'shared-paths': { what: 'linking the Shared paths failed, so Codex never started.', fix: 'Fix sharedPaths in .ccscx.json' },
  setup: { what: 'the setup command failed, so Codex never started.', fix: 'Fix the setup' },
  'codex-install': { what: 'installing the pinned Codex failed, so Codex never started.' },
  'thread-start': { what: 'starting the Codex session failed, so Codex never started.' },
  'worktree-missing': { what: 'the Worktree is gone; the work so far is on its branch.' },
  'codex-session-missing': { what: "the Codex session's rollout is gone, so it can't be resumed; the work so far is on its branch." },
}

/** `failed`: the stage, the message and the log tail (spec §7.3). */
function renderFailed(e: FailedEvent): string {
  const stage = FAILED_STAGE[e.failure.stage] ?? { what: `the Task failed (${e.failure.stage}).` }
  const body = [stage.what, e.failure.message, ...(e.failure.logTail ? [e.failure.logTail] : [])].join('\n')
  const next = `cleanup(task=${e.task.id}) removes the Worktree${stage.fix ? `. ${stage.fix}, then launch again` : ''}`
  return frame(e.task, 'failed', body, next)
}

/** One Task's block of a reconnect catch-up post. */
function catchUpBlock(t: CatchUpTask): string {
  const id = t.task.id
  const lines = ['what you missed while disconnected:']
  for (const turn of t.turns) lines.push(turn.line)
  for (const a of t.asks) lines.push(`Ask ${a.ask}: ${a.question}`)
  if (t.notifies.new) lines.push(`${t.notifies.new} ${t.notifies.new === 1 ? 'Notify' : 'Notifies'}${t.notifies.last.map((m) => `\n  ${m}`).join('')}`)
  lines.push(`Task is ${t.status}.`)
  const next = t.asks.length
    ? `reply(task=${id}${t.asks.length > 1 ? ', ask=…' : ''}, text=…)`
    : `status(task=${id}) for the details`
  return frame(t.task, 'catch-up', lines.join('\n'), next)
}

/**
 * Every post: `[ccscx] Task <id> "<title>" <verb>: <first line>`, more lines, then `→ <calls>`.
 * The body (first line and more lines) is capped at 4k chars; the full text is in `status(task)`.
 */
export function frame(task: PushTask, verb: string, body: string, next: string | null): string {
  let b = body
  if (b.length > BODY_MAX) {
    const more = `… (full: status(task=${task.id}))`
    b = b.slice(0, BODY_MAX - more.length) + more
  }
  return `[ccscx] Task ${task.id} "${task.title}" ${verb}: ${b}${next ? `\n→ ${next}` : ''}`
}

/** The `finished` body of spec §7.4, also the `turnEnded` of an interrupt result (ticket 08). */
export function finishedBody(e: FinishedEvent, opts: RenderOptions = {}): { body: string; next: string } {
  const { task, turn } = e
  const lines = [`turn ${turn.n} ${outcomeText(turn, opts)} · ${commitText(turn, task)}`]
  lines.push(`Summary: ${summaryText(turn, e.plan, task)}`)
  if (turn.filesTouched.length) lines.push(`Files: ${filesText(turn.filesTouched)}`)
  // Hooks: (ticket 11) and Human: (tickets 07, 08) lines go here.
  const id = task.id
  let next: string
  if (e.next.kind === 'started') {
    const more = e.next.moreQueued ? ` (${e.next.moreQueued} more queued)` : ''
    lines.push(`Next: queued turn ${e.next.n} started${more}.`)
    next = `status(task=${id}) to watch · steer(task=${id}, text=…) to adjust`
  } else if (e.next.kind === 'held') {
    lines.push(`Queue held: ${e.next.queued} queued turn(s) wait for you.`)
    next = `queue(task=${id}, resume=true) to run them · queue(task=${id}, drop=<item>|"all")`
  } else {
    lines.push('Task is idle.')
    next = `review: git diff ${short(task.baseCommit)}...${task.branch} · continue: send(task=${id}, prompt=…) · done: cleanup(task=${id})`
  }
  return { body: lines.join('\n'), next }
}

function renderFinished(e: FinishedEvent, opts: RenderOptions): string {
  const { body, next } = finishedBody(e, opts)
  return frame(e.task, 'finished', body, next)
}

/** A Turn's outcome as spec §7.4 words it: `failed (rate limit)`, `interrupted (lost)`, … */
export function outcomeText(turn: Turn, opts: RenderOptions = {}): string {
  if (turn.outcome === 'interrupted') {
    if (turn.interruptCause === 'requested') return turn.interruptedBy === 'cli' ? 'interrupted (requested by human)' : 'interrupted (requested)'
    return 'interrupted (lost)'
  }
  if (turn.outcome === 'failed') {
    if (turn.failureCause === 'usage-limit') {
      const at = turn.resetsAt ? `, resets ${(opts.formatTime ?? localTime)(turn.resetsAt)}` : ''
      return `failed (usage limit${at})`
    }
    if (turn.failureCause === 'rate-limit') return 'failed (rate limit)'
    return 'failed'
  }
  return 'completed'
}

function commitText(turn: Turn, task: PushTask): string {
  if (turn.commit) return `commit ${short(turn.commit)} on ${task.branch}`
  if (turn.commitError) return `NOT committed (${turn.commitError}); the work is in the Worktree`
  return 'no changes, so no commit'
}

function summaryText(turn: Turn, plan: FinishedEvent['plan'], task: PushTask): string {
  const text = turn.finalMessage
  if (!text) return plan.length ? `(no final message) plan was ${plan.map(planLine).join(', ')}` : '(no final message)'
  if (text.length <= SUMMARY_MAX) return text
  return `${text.slice(0, SUMMARY_MAX)}… (full: status(task=${task.id}, verbose=true))`
}

/** A plan step as `✓ done`, `▸ in progress` or `· pending`. */
export function planLine(p: FinishedEvent['plan'][number]): string {
  return `${p.status === 'completed' ? '✓' : p.status === 'inProgress' ? '▸' : '·'} ${p.step}`
}

/** `path (+a −r)`. */
export function fileStat(f: { path: string; added: number; removed: number }): string {
  return `${f.path} (+${f.added} −${f.removed})`
}

function filesText(files: Turn['filesTouched']): string {
  const shown = files.slice(0, FILES_MAX).map(fileStat)
  const rest = files.slice(FILES_MAX)
  if (rest.length) {
    const added = rest.reduce((s, f) => s + f.added, 0)
    const removed = rest.reduce((s, f) => s + f.removed, 0)
    shown.push(`…and ${rest.length} more (+${added} −${removed} total)`)
  }
  return shown.join(', ')
}

export const short = (sha: string) => sha.slice(0, 7)

function localTime(iso: string): string {
  const d = new Date(iso)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
