// The text of `[ccscx]` pushes (spec §6.5, §7.3, §7.4, §8.4). The Supervisor sends push events as
// data; the MCP server renders them here, posts them to the inbox, or hands them out from `wait`.
// The golden files under test/golden/push are the reference: change them by hand, never from this code.
import type { ProgressSnapshot, TaskDoc, Turn } from '../registry/types'
import { NOTIFIES_KEPT } from '../task/messaging'
import { outcomeLabel } from '../task/outcome'

/** The Task facts every push names. */
export type PushTask = { id: string; title: string; branch: string; baseCommit: string }

/** What the Task does after the Turn (spec §7.4 `Next:`). */
export type NextState =
  | { kind: 'idle' }
  | { kind: 'started'; n: number; moreQueued: number }
  | { kind: 'held'; queued: number }
  /** Held with nothing queued (after an interrupted, failed or gave-up Turn): `after` reads `after turn N (<reason>)`, as `queueView` says it. */
  | { kind: 'held-empty'; after: string }
  /** The next queued Turn lost the slot to the repo FIFO (spec §8.1). */
  | { kind: 'awaiting-slot'; n: number }

/** What the human did from the CLI during a Turn (spec §7.4 `Human:`): Steers, and the Turns it queued. */
export type HumanNote = { steers: number; queued: number[] }

/** A Turn ended (spec §5.4 step 6). */
export type FinishedEvent = {
  kind: 'finished'
  notes?: string[]
  task: PushTask
  turn: Turn
  /** Diff baseline at the chain root. Older Supervisors omit it. */
  turnBase?: string
  /** The plan as it stood when the Turn ended, for a Turn with no final message. */
  plan: ProgressSnapshot['plan']
  next: NextState
  human?: HumanNote
  /**
   * The root Turn of the hook-fix chain `turn` ends (spec §5.4, §7.4): the push speaks for the
   * whole chain, with the root's summary and its `hookFixResult`.
   */
  chainRoot?: Turn
}

/** Another Planning session took the Task with `attach` (spec §7.3). Sent to the previous owner. */
export type MovedEvent = { kind: 'moved'; task: PushTask; seq: number }

/** The Task failed and can only be cleaned up (spec §3.1, §7.3). `seq` tells repeats apart. */
export type FailedEvent = { kind: 'failed'; task: PushTask; failure: NonNullable<TaskDoc['failure']>; seq: number; turnNotes?: { turn: number; messages: string[] } }

/** One Task's part of a reconnect catch-up: only what the owner has not acked (spec §6.6). */
export type CatchUpTask = {
  task: PushTask
  status: string
  /** Undelivered Turns with their held Notes; offsets mark the newline before each whole Note. */
  turns: { n: number; line: string; endedAt?: string | null; noteOffsets?: number[] }[]
  /** Open Asks not pushed yet. */
  asks: { ask: string; question: string }[]
  /** Notifies not delivered yet: how many, the last few, and the total to ack. */
  notifies: { new: number; last: string[]; total: number }
  /** An idle Task's held queue: `after` as `queueView` says it, and how many Turns wait. */
  held?: { after: string; queued: number }
}

/** The one inbox post an owner gets when it reconnects with its ownerId (spec §6.6). */
export type CatchUpEvent = { kind: 'catch-up'; seq: number; tasks: CatchUpTask[] }

/** Codex opened an Ask (spec §6.3). `open` counts the Task's open Asks, this one included. */
export type AsksEvent = { kind: 'asks'; task: PushTask; ask: string; question: string; open: number }

/** Urgent Notify. The renderer also accepts batched events from older Supervisors. */
export type NotifiesEvent = { kind: 'notifies'; task: PushTask; messages: string[]; count: number; total: number }

/** A human answered an Ask from the CLI (spec §6.3). Sent to the owner. */
export type AskAnsweredEvent = { kind: 'ask-answered'; task: PushTask; ask: string; question: string; reply: string }

/**
 * A human cleaned up the Task from the CLI (spec §7.3). Sent to the owner. `branch` is the cleanup
 * result's: `ccscx/<id> kept at <sha>` or `ccscx/<id> deleted`.
 */
export type CleanedUpEvent = { kind: 'cleaned-up'; task: PushTask; branch: string; seq: number }

/** Every event the Supervisor pushes to the owner's connection. */
export type PushEvent = FinishedEvent | MovedEvent | FailedEvent | CatchUpEvent | AsksEvent | NotifiesEvent | AskAnsweredEvent | CleanedUpEvent

/** The events about one Task. */
export type TaskPushEvent = Exclude<PushEvent, CatchUpEvent>

/** What an `ack` reports delivered. A catch-up acks each Task's part. */
export type PushKey =
  | { task: string; kind: 'finished'; turn: number }
  | { task: string; kind: 'moved' | 'failed' | 'cleaned-up'; seq: number }
  | { task: string; kind: 'asks'; ask: string }
  | { task: string; kind: 'notifies'; total: number }
  | { task: string; kind: 'ask-answered'; ask: string }
  | { kind: 'catch-up'; seq: number; tasks: { task: string; turns: number; turnIds?: number[]; notifies: number; asks: string[] }[] }

/** The ack for a single-Task event. */
export function pushKey(e: TaskPushEvent): PushKey {
  const task = e.task.id
  switch (e.kind) {
    case 'finished':
      return { task, kind: 'finished', turn: e.turn.n }
    case 'moved':
    case 'failed':
    case 'cleaned-up':
      return { task, kind: e.kind, seq: e.seq }
    case 'asks':
      return { task, kind: 'asks', ask: e.ask }
    case 'notifies':
      return { task, kind: 'notifies', total: e.total }
    case 'ask-answered':
      return { task, kind: 'ask-answered', ask: e.ask }
  }
}

export type RenderOptions = {
  /** HH:MM for a reset time. Default: local time. */
  formatTime?: (iso: string) => string
}

const BODY_MAX = 4_000
const SUMMARY_MAX = 8_000
const POST_MAX = 16_000
const FILES_MAX = 15

export function renderPush(e: PushEvent, opts: RenderOptions = {}): string {
  if (e.kind === 'moved') return frame(e.task, 'moved', 'another Planning session attached and now owns this Task. You no longer get its messages.', null)
  if (e.kind === 'catch-up') return renderCatchUp(e.tasks).text
  if (e.kind === 'asks') {
    const several = e.open > 1
    const reply = `answer with reply(task=${e.task.id}${several ? `, ask=${e.ask}` : ''}, text=…)`
    return frame(e.task, 'asks', `${several ? `(${e.ask}, ${e.open} Asks open) ` : ''}${e.question}`, reply)
  }
  if (e.kind === 'notifies') return frame(e.task, 'notifies', notifiesBody(e), `steer(task=${e.task.id}, …) if this changes the plan; otherwise nothing to call`)
  if (e.kind === 'failed') return renderFailed(e)
  if (e.kind === 'ask-answered')
    return frame(e.task, 'ask answered', `the human answered ${e.ask} from the CLI: "${e.reply}". Codex continues.\nAsk: ${e.question}`, null)
  if (e.kind === 'cleaned-up')
    return frame(e.task, 'cleaned up', `the human cleaned up this Task from the CLI. Its Worktree is removed; branch ${e.branch}.`, null)
  return renderFinished(e, opts)
}

const NOTIFIES_SHOWN = 5
const NOTIFY_MAX = 500

/** One Notify as is; several as a count, then up to 5 of them (500 chars each) and `+N more`. */
function notifiesBody(e: NotifiesEvent): string {
  const cap = (m: string) => (m.length > NOTIFY_MAX ? `${m.slice(0, NOTIFY_MAX - 1)}…` : m)
  if (e.count === 1 && e.messages.length === 1) return cap(e.messages[0]!)
  const shown = e.messages.slice(0, NOTIFIES_SHOWN)
  const lines = [`${e.count} messages`, ...shown.map((m) => `- ${cap(m)}`)]
  if (e.count > shown.length) lines.push(`+${e.count - shown.length} more`)
  return lines.join('\n')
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
  const notes = notesText(e.turnNotes?.messages ?? [])
  if (!notes.length) return frame(e.task, 'failed', body, next)
  const marker = `… (full: status(task=${e.task.id}, verbose=true))`
  return renderCappedPost([frameHeader(e.task, 'failed'), bodyPart(cappedBody(body, marker)), '\n', { text: notes.join('\n'), marker, priority: 'first' }, `\n→ ${next}`])
}

type CatchUpSelection = Omit<CatchUpTask, 'turns'> & { turns: Set<CatchUpTask['turns'][number]> }

export function renderCatchUp(tasks: CatchUpTask[]) {
  const selected = tasks.map((part) => ({ ...part, turns: new Set(part.turns) }))
  const text = renderCappedPost(selected.flatMap((part, index) => [...(index ? ['\n\n'] : []), ...catchUpBlock(part)]))
  return { text, shown: selected.map((part) => ({ ...part, turns: [...part.turns] })) }
}

function catchUpBlock(t: CatchUpSelection): PostPart[] {
  const id = t.task.id
  const parts: PostPart[] = [frameHeader(t.task, 'catch-up'), bodyPart('what you missed while disconnected:\n')]
  for (const turn of t.turns) {
    parts.push({
      text: `${turn.line}\n`, priority: 'turn', endedAt: turn.endedAt,
      fit: (budget, last) => fitCatchUpTurn(turn, id, budget, last),
      onOmit: () => t.turns.delete(turn),
    })
  }
  for (const ask of t.asks) parts.push(`Ask ${ask.ask}: ${cappedBody(ask.question, `… (full: status(task=${id}))`)}\n`)
  if (t.notifies.new) {
    const text = `${t.notifies.new} ${t.notifies.new === 1 ? 'Notify' : 'Notifies'}${t.notifies.last.map((message) => `\n  ${message}`).join('')}\n`
    parts.push(bodyPart(text, () => { t.notifies = { ...t.notifies, new: 0, last: [] } }))
  }
  parts.push(bodyPart(!t.held ? `Task is ${t.status}.` : t.held.queued ? heldLine(t.held.queued) : heldEmptyLine(t.held.after)))
  const next = t.asks.length
    ? `reply(task=${id}${t.asks.length > 1 ? ', ask=…' : ''}, text=…)`
    : `status(task=${id}) for the details`
  return [...parts, `\n→ ${next}`]
}

function fitCatchUpTurn(turn: CatchUpTask['turns'][number], task: string, budget: number, last: boolean): string {
  const offsets = turn.noteOffsets
  if (offsets?.length) {
    if (!last) return ''
    for (let index = offsets.length - 1; index >= 0; index--) {
      const marker = `\n+${offsets.length - index} more Notes not shown; status(task=${task}, verbose=true) lists the latest ${NOTIFIES_KEPT}\n`
      const length = offsets[index]!
      if (length + marker.length <= budget) return turn.line.slice(0, length) + marker
    }
    return ''
  }
  if (turn.line.includes('\n') || budget <= 2) return ''
  return turn.line.slice(0, budget - 2) + '…\n'
}

type PostPart = string
  | { text: string; priority: 'first' | 'body'; marker: string; onTrim?: () => void }
  | { text: string; priority: 'turn'; endedAt?: string | null; fit(budget: number, last: boolean): string; onOmit(): void }

function bodyPart(text: string, onTrim?: () => void): PostPart {
  return { priority: 'body', text, marker: '…', onTrim }
}

function renderCappedPost(parts: PostPart[]): string {
  const chunks = parts.map((part) => typeof part === 'string' ? part : part.text)
  let excess = chunks.reduce((size, chunk) => size + chunk.length, -POST_MAX)
  if (excess <= 0) return chunks.join('')
  const entries = parts.flatMap((part, index) => typeof part === 'string' ? [] : [{ ...part, index }])
  const order = { first: 0, turn: 1, body: 2 }
  entries.sort((left, right) => left.priority === 'turn' && right.priority === 'turn'
    ? (left.endedAt ?? '').localeCompare(right.endedAt ?? '') : order[left.priority] - order[right.priority])
  let turnsLeft = entries.filter((part) => part.priority === 'turn').length
  for (const part of entries) {
    const { text, index } = part
    const keep = Math.max(0, text.length - excess)
    if (part.priority === 'turn') {
      chunks[index] = part.fit(keep, --turnsLeft === 0)
      if (!chunks[index]) part.onOmit()
    } else {
      chunks[index] = keep >= part.marker.length ? text.slice(0, keep - part.marker.length) + part.marker : keep ? '…' : ''
      part.onTrim?.()
    }
    excess -= text.length - chunks[index]!.length
    if (excess <= 0) break
  }
  return chunks.join('')
}

function frameHeader(task: PushTask, verb: string): string {
  return `[ccscx] Task ${task.id} "${task.title}" ${verb}: `
}

function cappedBody(body: string, marker: string): string {
  return body.length > BODY_MAX ? body.slice(0, BODY_MAX - marker.length) + marker : body
}

export function frame(task: PushTask, verb: string, body: string, next: string | null): string {
  const marker = `… (full: status(task=${task.id}))`
  const text = verb === 'finished' ? body : cappedBody(body, marker)
  return renderCappedPost([frameHeader(task, verb), { text, marker, priority: 'first' }, next ? `\n→ ${next}` : ''])
}

/** The `finished` body of spec §7.4, also the `turnEnded` of an interrupt result (ticket 08). */
export function finishedBody(e: FinishedEvent, opts: RenderOptions = {}): { body: string; next: string } {
  const { details, notes, footer, next } = finishedContent(e, opts)
  return { body: [details, ...notes, footer].join('\n'), next }
}

function finishedContent(e: FinishedEvent, opts: RenderOptions) {
  const { task, turn } = e
  const root = e.chainRoot ?? turn
  const reason = !root.finalMessage && turn.failureMessage
  const details = [`${chainLabel(root, turn)} ${outcomeText(turn, opts)}${reason ? `: ${reason}` : ''} · ${commitText(turn, task)}`]
  if (!reason) details.push(`Summary: ${summaryText(root, e.plan, task)}`)
  // The last Turn's files cover the chain: its commit, or what is still uncommitted, has it all.
  if (turn.filesTouched.length) details.push(`Files: ${filesText(turn.filesTouched)}`)
  if (e.chainRoot?.hookFixResult && e.chainRoot.hookFixResult.result !== 'committed') details.push(`Hooks: ${hooksText(e.chainRoot.hookFixResult, turn)}`)
  const lines: string[] = []
  if (e.human) lines.push(`Human: ${humanText(e.human)}`)
  const id = task.id
  let next: string
  if (e.next.kind === 'started') {
    const more = e.next.moreQueued ? ` (${e.next.moreQueued} more queued)` : ''
    lines.push(`Next: queued turn ${e.next.n} started${more}.`)
    next = `status(task=${id}) to watch · steer(task=${id}, text=…) to adjust`
  } else if (e.next.kind === 'awaiting-slot') {
    lines.push(`Next: queued turn ${e.next.n} waits for a slot (the repo's Active Turn cap is reached).`)
    next = `status(task=${id}) to watch · queue(task=${id}, drop=<item>|"all") to drop it`
  } else if (e.next.kind === 'held') {
    lines.push(heldLine(e.next.queued))
    next = `queue(task=${id}, resume=true) to run them · queue(task=${id}, drop=<item>|"all")`
  } else {
    const resume = e.next.kind === 'held-empty' ? ` then queue(task=${id}, resume=true)` : ''
    lines.push(e.next.kind === 'held-empty' ? heldEmptyLine(e.next.after) : 'Task is idle.')
    next = `${reviewHint(e)} · continue: send(task=${id}, prompt=…)${resume} · done (after merging): cleanup(task=${id})`
  }
  if (turn.failureCause === 'model-not-found') next = `cleanup(task=${id}), then launch again with a valid model`
  if (root.hookFixResult?.result === 'hook-env') {
    const retry = e.next.kind === 'held-empty' ? 'send a retry, then ' : ''
    next = `Set sharedPaths or setup.command in .ccscx.json for new Tasks. Repair this Worktree and ${retry}queue(task=${id}, resume=true), or cleanup and launch again.`
  }
  return { details: details.join('\n'), notes: notesText(e.notes ?? []), footer: lines.join('\n'), next }
}

export function notesText(notes: string[]): string[] {
  return notes.length ? ['Notes during the turn:', ...notes.map((message) => `- ${message}`)] : []
}

/** `Queue held: k queued turn(s) wait for you.` */
function heldLine(queued: number): string {
  return `Queue held: ${queued} queued turn(s) wait for you.`
}

/** `Queue held after turn N (<reason>): new sends wait until you resume it.`, where `Task is idle.` would be. */
export function heldEmptyLine(after: string): string {
  return `Queue held ${after}: new sends wait until you resume it.`
}

function reviewHint({ task, turn, turnBase }: FinishedEvent): string {
  const wholeTask = `git diff ${short(task.baseCommit)}...${task.branch}`
  if (!turn.commit || !turnBase) return `review: ${wholeTask}`
  return `review this turn: git diff ${short(turnBase)}..${short(turn.commit)} · whole task: ${wholeTask}`
}

/** `turn 1`, `turn 1 + fix-up turn 2`, `turn 1 + fix-up turns 2–3`. */
function chainLabel(root: Turn, last: Turn): string {
  if (root.n === last.n) return `turn ${last.n}`
  return last.n === root.n + 1 ? `turn ${root.n} + fix-up turn ${last.n}` : `turn ${root.n} + fix-up turns ${root.n + 1}–${last.n}`
}

const HOOK_TAIL_LINES = 20
const HOOK_TAIL_CHARS = 1_500

/**
 * The `Hooks:` line (spec §7.4): how the chain ended, with the end of the hook output if it gave up.
 * `last` is the chain's last Turn.
 */
export function hooksText(r: NonNullable<Turn['hookFixResult']>, last: Turn): string {
  const hook = r.hook ?? 'a commit hook'
  if (r.result === 'committed') return `${hook} failed, and fix-up turn${r.attempts > 1 ? 's' : ''} fixed it.`
  if (!r.hookOutputTail) {
    if (last.hookFix && last.outcome === 'interrupted') return `the hook-fix chain ended when fix-up turn ${last.n} was interrupted.`
    return `the hook-fix chain ended after ${r.attempts} fix-up turn(s) without a commit.`
  }
  let tail = r.hookOutputTail.split('\n').slice(-HOOK_TAIL_LINES).join('\n')
  if (tail.length > HOOK_TAIL_CHARS) tail = `…${tail.slice(-HOOK_TAIL_CHARS)}`
  if (r.result === 'hook-env') return `${hook} is missing a dependency:\n${tail}`
  return `${hook} still fails after ${r.attempts} fix-up turn(s):\n${tail}`
}

/** `steered ×1, queued turn 4` / `queued turns 4, 5`. */
function humanText(h: HumanNote): string {
  const parts: string[] = []
  if (h.steers) parts.push(`steered ×${h.steers}`)
  if (h.queued.length) parts.push(`queued ${h.queued.length === 1 ? 'turn' : 'turns'} ${h.queued.join(', ')}`)
  return parts.join(', ')
}

function renderFinished(e: FinishedEvent, opts: RenderOptions): string {
  const { details, notes, footer, next } = finishedContent(e, opts)
  if (!notes.length) return frame(e.task, 'finished', `${details}\n${footer}`, next)
  const marker = `… (full: status(task=${e.task.id}, verbose=true))`
  return renderCappedPost([
    frameHeader(e.task, 'finished'),
    { text: details, marker, priority: 'body' },
    { text: `\n${notes.join('\n')}`, marker: `\n${marker}`, priority: 'first' },
    `\n${footer}\n→ ${next}`,
  ])
}

/** A Turn's outcome as spec §7.4 words it: `failed (rate limit)`, `interrupted (lost)`, … */
export function outcomeText(turn: Turn, opts: RenderOptions = {}): string {
  const label = outcomeLabel(turn)
  if (label === 'interrupted (requested)' && turn.interruptedBy === 'cli') return 'interrupted (requested by human)'
  if (label === 'failed') {
    const cause = failureCauseText(turn, opts)
    if (cause) return `failed (${cause})`
    if (turn.failureCause === 'error' && turn.failureMessage) return 'failed (error)'
  }
  return label
}

export function failureCauseText(turn: Turn, opts: RenderOptions = {}): string | undefined {
  switch (turn.failureCause) {
    case 'usage-limit': {
      const at = turn.resetsAt && (opts.formatTime ?? localTime)(turn.resetsAt)
      return at ? `usage limit, resets ${at}` : 'usage limit'
    }
    case 'rate-limit': return 'rate limit'
    case 'model-not-found': return 'model-not-found'
  }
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
  return fileLines(files, FILES_MAX).join(', ')
}

/** At most `max` `path (+a −r)` entries, then `…and N more (+a −r total)` (spec §7.4, §8.4). */
export function fileLines(files: Turn['filesTouched'], max: number): string[] {
  const shown = files.slice(0, max).map(fileStat)
  const rest = files.slice(max)
  if (rest.length) {
    const added = rest.reduce((s, f) => s + f.added, 0)
    const removed = rest.reduce((s, f) => s + f.removed, 0)
    shown.push(`…and ${rest.length} more (+${added} −${removed} total)`)
  }
  return shown
}

export const short = (sha: string) => sha.slice(0, 7)

function localTime(iso: string): string {
  const d = new Date(iso)
  return Number.isFinite(d.getTime()) ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : ''
}
