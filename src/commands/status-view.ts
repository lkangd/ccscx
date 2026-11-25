// The readable `status` result (spec §7.1, §8.3), as in the 09 prototype: plan lines `✓ ▸ ·`,
// `path (+a −r)`, `tokens: 48k (19% of context)`. Both the MCP tool and the CLI print this object.
import { fileStat, outcomeText, planLine, short } from '../push/render'
import type { Turn } from '../registry/types'
import { type QueueView, queueView } from '../task/messaging'
import { ownerLabel } from '../task/ownership'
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
  queue?: QueueView
  installing?: string
  lastTurn?: string
  /** `verbose`: the last Turn's full final message. */
  summary?: string
  /** `verbose`: the Task's snapshot (spec §9.2). */
  options?: TaskStatusFacts['options']
  config?: TaskStatusFacts['config']
}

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
    r.turn = `${f.turn.n} (${f.turn.kind}) · running ${duration(f.turn.elapsedMs)} · last activity ${idle < 5_000 ? 'just now' : `${duration(idle)} ago`}`
    const hf = f.turn.hookFix
    if (hf) r.hookFix = `fix-up attempt ${hf.attempt} of ${hf.of} for turn ${hf.rootTurn}`
  }
  const p = f.progress
  if (p) {
    if (p.installing) r.installing = p.installing
    if (p.plan.length) r.plan = p.plan.map(planLine)
    if (p.filesTouched.length) r.filesTouched = p.filesTouched.map(fileStat)
    if (p.commentary) r.latest = p.commentary
    if (p.lastCommand) r.lastCommand = `${p.lastCommand.command} (${p.lastCommand.exitCode === null ? 'running' : `exit ${p.lastCommand.exitCode}`})`
    if (p.tokens) r.tokens = `${tokens(p.tokens.total)} (${p.tokens.contextPct}% of context)`
    if (p.retrying) r.retrying = p.retrying
  }
  if (f.openAsks) r.openAsks = f.openAsks.map((a) => `${a.ask}: ${a.question}`)
  if (f.queue) r.queue = queueView({ queue: f.queue })
  if (f.lastTurn) {
    r.lastTurn = lastTurnLine(f.lastTurn)
    if (o.verbose && f.lastTurn.finalMessage) r.summary = f.lastTurn.finalMessage
  }
  if (o.verbose && f.options) r.options = f.options
  if (o.verbose && f.config) r.config = f.config
  return r
}

/** `status()`: one line per Task, most recently active first. */
/**
 * `status()`: one line per Task, most recently active first. The owner column is the viewer's
 * (spec §7.1, §12): a Planning session reads `you` / `another Planning session (attached)` / …,
 * the CLI `attached` / `gone` / `nobody`.
 */
export function listView(f: { tasks: TaskListFacts[] }, o: { surface: 'mcp' | 'cli' } = { surface: 'cli' }): { tasks: string[] } {
  const rows = [...f.tasks].sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? '') || a.task.localeCompare(b.task))
  return { tasks: rows.map((t) => listLine(t, o.surface)) }
}

function listLine(t: TaskListFacts, surface: 'mcp' | 'cli'): string {
  if (t.status === 'unreadable' || t.status === 'too-new') return `${t.task} · ${t.status}`
  const owner = t.owner ?? 'nobody'
  const parts = [t.task, t.status, `turn ${t.turn ?? '-'}`, `owner: ${surface === 'mcp' ? ownerLabel(owner) : owner}`]
  if (t.openAsks) parts.push(`${t.openAsks} open ${t.openAsks === 1 ? 'Ask' : 'Asks'}`)
  if (t.queued) parts.push(`${t.queued} queued`)
  return parts.join(' · ')
}

function lastTurnLine(t: Turn): string {
  const commit = t.commit ? `commit ${short(t.commit)}` : t.commitError ? `not committed: ${t.commitError}` : 'no commit'
  return `${t.n} ${t.outcome ? outcomeText(t) : 'ended'} · ${commit}`
}

function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min`
  return `${Math.floor(m / 60)} h ${m % 60} min`
}

function tokens(n: number): string {
  return n < 1000 ? String(n) : `${Math.round(n / 1000)}k`
}
