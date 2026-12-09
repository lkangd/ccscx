import type { EngineInterface } from 'claude-code'
import { parseTaskDoc } from '../registry/migrate'
import { ACTIVE_TURN_STATUSES, type TaskDoc, type Turn } from '../registry/types'

export const marks = {
  live: { glyph: '●', color: 'suggestion', dim: false },
  ask: { glyph: '?', color: 'permission', dim: false },
  ended: { glyph: '●', color: undefined, dim: true },
  turnFailed: { glyph: '!', color: 'warning', dim: false },
  failed: { glyph: '✗', color: 'error', dim: false },
  unknown: { glyph: ' ', color: undefined, dim: false },
} as const

type TaskRow = {
  id: string
  title: string
  createdAt: number
  mark: keyof typeof marks
  activity: string
  branch?: string
  worktreePath?: string
  workedMs: number
  activeSince?: number
  tokens: string
  turns: TurnHeader[]
}

export type TurnHeader = Pick<Turn, 'n' | 'kind' | 'prompt' | 'outcome' | 'endedAt' | 'finalMessage' | 'filesTouched' | 'preTurnCommit' | 'commit'>
export type VisibleRow = TaskRow & { time: string }
export type ObservedTask = { mtimeMs?: number; row?: TaskRow | null; pending?: Promise<void> }

function firstLine(text: string | null | undefined) {
  return text?.split(/[\r\n\u2028\u2029]/, 1)[0]?.trim() ?? ''
}

function turnFailure(turn: Turn) {
  switch (turn.failureCause) {
    case 'usage-limit': {
      const resets = new Date(turn.resetsAt ?? '')
      return Number.isFinite(resets.getTime())
        ? `usage limit, resets ${pad(resets.getHours())}:${pad(resets.getMinutes())}`
        : 'usage limit'
    }
    case 'rate-limit': return 'rate limit'
    case 'model-not-found': return 'model not found'
    default: return firstLine(turn.failureMessage) || 'failed'
  }
}

function rowStatus(doc: TaskDoc, last: Turn | undefined): Pick<TaskRow, 'mark' | 'activity'> {
  const progress = doc.progress
  switch (doc.status) {
    case 'awaiting-reply': {
      const question = firstLine(doc.asks?.find((ask) => ask.state === 'open')?.question)
      return { mark: 'ask', activity: question ? `asks: ${question}` : 'waiting for a reply' }
    }
    case 'awaiting-slot': return { mark: 'live', activity: doc.slotWait?.reason === 'codex-upgrade' ? 'waiting for codex upgrade' : 'waiting for a slot' }
    case 'starting': return { mark: 'live', activity: firstLine(progress?.installing) || 'starting' }
    case 'running': return {
      mark: 'live',
      activity: firstLine(progress?.retrying)
        || firstLine(progress?.plan.find((step) => step.status === 'inProgress')?.step)
        || firstLine(progress?.commentary)
        || firstLine(progress?.lastCommand?.command)
        || 'working',
    }
    case 'idle': {
      const activity = last?.outcome === 'failed' ? turnFailure(last)
        : last?.outcome === 'interrupted' ? 'interrupted' : firstLine(last?.finalMessage)
      return {
        mark: last?.outcome === 'failed' ? 'turnFailed' : 'ended',
        activity: [activity, doc.queue?.held && 'queue held'].filter(Boolean).join(' · '),
      }
    }
    case 'failed': return { mark: 'failed', activity: doc.failure ? `failed at ${doc.failure.stage}: ${firstLine(doc.failure.message)}` : 'failed' }
    default: return { mark: 'unknown', activity: '' }
  }
}

function pad(value: number) {
  return String(value).padStart(2, '0')
}

function duration(ms: number) {
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rest = pad(seconds % 60)
  return minutes < 60 ? `${minutes}m ${rest}s` : `${Math.floor(minutes / 60)}h ${pad(minutes % 60)}m ${rest}s`
}

function tokenCount(total: number) {
  if (total >= 1_000_000) return `↓${(total / 1_000_000).toFixed(1)}M`
  if (total >= 1000) return `↓${(total / 1000).toFixed(1)}k`
  return total > 0 ? `↓${total}` : ''
}

function taskRow(id: string, doc: TaskDoc): TaskRow | null {
  if (doc.status === 'cleaned-up') return null
  const last = doc.turns.at(-1)
  const active = last?.endedAt === null && ACTIVE_TURN_STATUSES.includes(doc.status) ? last : undefined
  const createdAt = Date.parse(doc.createdAt)
  const activeSince = active ? Date.parse(active.startedAt) : NaN
  let workedMs = 0
  let tokens = active ? doc.progress?.tokens?.total ?? 0 : 0
  for (const turn of doc.turns) {
    if (turn.endedAt) {
      const elapsed = Date.parse(turn.endedAt) - Date.parse(turn.startedAt)
      if (elapsed > 0 && Number.isFinite(elapsed)) workedMs += elapsed
    }
    tokens += turn.tokens?.total ?? 0
  }
  return {
    id, title: firstLine(doc.title) || id, createdAt: Number.isFinite(createdAt) ? createdAt : Infinity,
    ...rowStatus(doc, last), workedMs, activeSince: Number.isFinite(activeSince) ? activeSince : undefined,
    branch: doc.worktree?.branch,
    worktreePath: doc.worktree?.path,
    tokens: tokenCount(tokens),
    turns: doc.turns.map(({ n, kind, prompt, outcome, endedAt, finalMessage, filesTouched, preTurnCommit, commit }) =>
      ({ n, kind, prompt, outcome, endedAt, finalMessage, filesTouched, preTurnCommit, commit })),
  }
}

export function visibleRows(tasks: Map<string, ObservedTask>, now: number): VisibleRow[] {
  const rows: VisibleRow[] = []
  for (const [id, task] of tasks) {
    const row: TaskRow | null = task.row !== undefined ? task.row
      : { id, title: id, createdAt: Infinity, mark: 'unknown', activity: '', workedMs: 0, tokens: '', turns: [] }
    if (row) rows.push({ ...row, time: duration(row.workedMs + (row.activeSince === undefined ? 0 : Math.max(0, now - row.activeSince))) })
  }
  return rows.sort((first, second) => first.createdAt - second.createdAt || first.id.localeCompare(second.id))
}

export function pollTask($: EngineInterface, dir: string, id: string, task: ObservedTask, valid: () => boolean) {
  return task.pending ??= readTask($, `${dir}/${id}.json`, id, task, valid).finally(() => { task.pending = undefined })
}

async function readTask($: EngineInterface, path: string, id: string, task: ObservedTask, valid: () => boolean) {
  try {
    const stat = await $.fs.stat(path)
    if (!valid() || stat.kind !== 'file' || stat.mtimeMs === task.mtimeMs) return
    const text = await $.fs.read(path)
    if (!valid()) return
    task.mtimeMs = stat.mtimeMs
    task.row = taskRow(id, parseTaskDoc(id, text).doc)
  } catch {
    return
  }
}
