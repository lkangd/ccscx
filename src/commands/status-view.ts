// The readable `status` result (spec §7.1, §8.3), as in the 09 prototype: plan lines `✓ ▸ ·`,
// `path (+a −r)`, `tokens: 48k (19% of context)`. Both the MCP tool and the CLI print this object.
import { fileLines, fileStat, outcomeText, planLine, short } from '../push/render'
import type { Turn } from '../registry/types'
import { type QueueView, queueView } from '../task/messaging'
import type { OwnerView } from '../core/owner-view'
import { ownerLabel } from '../task/ownership'
import { ordinal, waitsOnDrain } from '../task/slots'
import type { TaskListFacts, TaskStatusFacts } from '../task/status'

export type TaskStatusView = {
  task: string
  title: string
  status: string
  attached: boolean
  codexSession: string | null
  branch: string
  worktree: string
  failure?: TaskStatusFacts['failure']
  turn?: string
  /** `fix-up attempt 1 of 2 for turn 1`, on a hook-fix Turn. */
  hookFix?: string
  plan?: string[]
  filesTouched?: string[]
  latest?: string
  lastCommand?: string
  tokens?: string
  retrying?: string
  /** `<askId>: <question>` per open Ask. */
  openAsks?: string[]
  notifiesSinceLastCheck: number
  notifies?: string[]
  hooks?: string
  queue?: QueueView
  installing?: string
  lastTurn?: string
  /** `verbose`: the chain root’s full final message. */
  summary?: string
  fixUpMessage?: string
  /** `verbose`: the Task's snapshot (spec §9.2). */
  options?: TaskStatusFacts['options']
  config?: TaskStatusFacts['config']
  /** `verbose`: the Task-wide diff stat, first 50 files. */
  diffStat?: string[]
  /** `verbose`: the current Turn's last few items. */
  recentItems?: string[]
}

/** Files shown in plain `status`; `verbose` shows them all (spec §7.1). The `finished` push's cap too (spec §8.4). */
export const STATUS_FILES = 15
const DIFF_STAT_FILES = 50

export function statusView(f: TaskStatusFacts, o: { now: number; verbose?: boolean }): TaskStatusView {
  const r: TaskStatusView = {
    task: f.task,
    title: f.title,
    status: f.status,
    attached: f.attached,
    codexSession: f.codexSession,
    branch: f.branch,
    worktree: f.worktree,
    notifiesSinceLastCheck: f.notifiesSinceLastCheck,
  }
  if (f.failure) r.failure = f.failure
  if (f.turn) {
    const idle = o.now - Date.parse(f.turn.lastActivityAt)
    r.turn = `${f.turn.n} (${f.turn.kind}) · running ${durationText(f.turn.elapsedMs)} · last activity ${idle < 5_000 ? 'just now' : `${durationText(idle)} ago`}`
    const hf = f.turn.hookFix
    if (hf) r.hookFix = `fix-up attempt ${hf.attempt} of ${hf.of} for turn ${hf.rootTurn}`
  }
  const p = f.progress
  if (p) {
    if (p.installing) r.installing = p.installing
    if (p.plan.length) r.plan = p.plan.map(planLine)
    if (p.filesTouched.length) r.filesTouched = o.verbose ? p.filesTouched.map(fileStat) : fileLines(p.filesTouched, STATUS_FILES)
    if (p.commentary) r.latest = p.commentary
    if (p.lastCommand) r.lastCommand = `${p.lastCommand.command} (${p.lastCommand.exitCode === null ? 'running' : `exit ${p.lastCommand.exitCode}`})`
    if (p.tokens) r.tokens = `${tokens(p.tokens.total)} (${p.tokens.contextPct}% of context)`
    if (p.retrying) r.retrying = p.retrying
  }
  if (f.openAsks) r.openAsks = f.openAsks.map((a) => `${a.ask}: ${a.question}`)
  if (f.queue) r.queue = queueView({ queue: f.queue })
  if (f.lastTurn) {
    r.lastTurn = lastTurnLine(f.lastTurn)
    if (o.verbose) {
      const summary = f.chainSummary === undefined ? f.lastTurn.finalMessage : f.chainSummary
      if (summary) r.summary = summary
      if (f.chainSummary !== undefined && f.lastTurn.finalMessage) r.fixUpMessage = f.lastTurn.finalMessage
    }
  }
  if (f.notifies) r.notifies = f.notifies
  if (o.verbose && f.hooks) r.hooks = f.hooks
  if (o.verbose && f.options) r.options = f.options
  if (o.verbose && f.config) r.config = f.config
  if (o.verbose && f.diffStat) r.diffStat = fileLines(f.diffStat, DIFF_STAT_FILES)
  if (o.verbose && f.recentItems?.length) r.recentItems = f.recentItems
  return r
}

/**
 * `status()`: the Codex usage header (spec §8.3), then one line per Task, most recently active first. The owner column is the viewer's
 * (spec §7.1, §12): a Planning session reads `you` / `another Planning session (attached)` / …,
 * the CLI `attached` / `gone` / `nobody`.
 */
export function listView(f: { usage?: string; tasks: TaskListFacts[] }, o: { surface: 'mcp' | 'cli' } = { surface: 'cli' }): { usage?: string; tasks: string[]; owners?: { task: string; owner: OwnerView }[] } {
  const rows = [...f.tasks].sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? '') || a.task.localeCompare(b.task))
  return {
    ...(f.usage ? { usage: f.usage } : {}),
    tasks: rows.map((t) => listLine(t, o.surface)),
    ...(o.surface === 'mcp' ? { owners: rows.flatMap(({ task, owner, status }) => owner && (status !== 'cleaned-up' || owner === 'you') ? [{ task, owner }] : []) } : {}),
  }
}

function listLine(t: TaskListFacts, surface: 'mcp' | 'cli'): string {
  if (t.status === 'unreadable' || t.status === 'too-new') return `${t.task} · ${t.status}`
  const owner = t.owner ?? 'nobody'
  const status = t.slotPosition ? `${t.status} (${ordinal(t.slotPosition)})` : waitsOnDrain(t) ? `${t.status} (codex upgrade)` : t.status
  const parts = [t.task, status, `turn ${t.turn ?? '-'}`, `owner: ${surface === 'mcp' ? ownerLabel(owner) : owner}`]
  if (t.openAsks) parts.push(`${t.openAsks} open ${t.openAsks === 1 ? 'Ask' : 'Asks'}`)
  if (t.queued) parts.push(`${t.queued} queued`)
  return parts.join(' · ')
}

/**
 * `2 completed · commit abc1234`. Given the root of the hook-fix chain `t` ends, the chain reads as
 * one Turn, as in its `finished` push: `1 + fix-up turns 2–3 completed · not committed: hook-failed`.
 */
export function lastTurnLine(t: Turn, root: Turn = t): string {
  const commit = t.commit ? `commit ${short(t.commit)}` : t.commitError ? `not committed: ${t.commitError}` : 'no commit'
  const label = root.n === t.n ? `${t.n}` : `${root.n} + fix-up turn${t.n > root.n + 1 ? `s ${root.n + 1}–${t.n}` : ` ${t.n}`}`
  return `${label} ${t.outcome ? outcomeText(t) : 'ended'}${t.failureMessage ? `: ${t.failureMessage}` : ''} · ${commit}`
}

/** `12 s`, `5 min`, `2 h 3 min`. */
export function durationText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min`
  return `${Math.floor(m / 60)} h ${m % 60} min`
}

function tokens(n: number): string {
  return n < 1000 ? String(n) : `${Math.round(n / 1000)}k`
}
