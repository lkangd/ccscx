// The Progress snapshot (spec §3.5), folded from app-server events. Pull-only: `status` reads it,
// and the Registry gets it at Turn boundaries and at most every ~2 s.
import type { ServerNotification } from '../codex/protocol'
import type { ProgressSnapshot } from '../registry/types'
import type { FileStat } from './commit'

const COMMENTARY_MAX = 300
const RETRY_LIMIT = 5

export function newProgress(turn: { n: number; startedAt: string } | null, at: string): ProgressSnapshot {
  return {
    writtenAt: at,
    turn,
    plan: [],
    filesTouched: [],
    commentary: null,
    lastCommand: null,
    tokens: null,
    notifiesSinceCheck: 0,
    retrying: null,
    installing: null,
    lastActivityAt: at,
  }
}

/** Per-Turn state the snapshot alone can't hold. */
export type ProgressState = {
  retryAttempts: number
  /** The thread's token total when the Turn started, so `tokens.total` counts this Turn only. */
  tokenBaseline: number
  /** The thread's latest token total. */
  threadTokens: number
}

/** Applies one notification for this Task's thread. Returns whether the snapshot changed. */
export function applyNotification(p: ProgressSnapshot, s: ProgressState, n: ServerNotification, at: string): boolean {
  p.lastActivityAt = at
  switch (n.method) {
    case 'turn/plan/updated':
      p.plan = n.params.plan.map((step) => ({ step: step.step, status: step.status }))
      return true
    case 'turn/diff/updated':
      p.filesTouched = diffStats(n.params.diff)
      return true
    case 'thread/tokenUsage/updated': {
      const u = n.params.tokenUsage
      s.threadTokens = u.total.totalTokens
      const window = u.modelContextWindow
      p.tokens = {
        total: Math.max(0, u.total.totalTokens - s.tokenBaseline),
        contextPct: window ? Math.round((u.last.totalTokens / window) * 100) : 0,
      }
      return true
    }
    case 'error':
      if (!n.params.willRetry) return false
      s.retryAttempts++
      p.retrying = `attempt ${Math.min(s.retryAttempts, RETRY_LIMIT)}/${RETRY_LIMIT} (${retryReason(n.params.error.codexErrorInfo)})`
      return true
    case 'item/started': {
      const item = n.params.item
      let changed = false
      if (item.type !== 'userMessage' && p.retrying) {
        p.retrying = null // the next model output clears it
        changed = true
      }
      if (item.type === 'commandExecution') {
        p.lastCommand = { command: item.command, exitCode: null }
        changed = true
      }
      return changed
    }
    case 'item/completed': {
      const item = n.params.item
      if (item.type === 'commandExecution') {
        p.lastCommand = { command: item.command, exitCode: item.exitCode ?? null }
        return true
      }
      if (item.type === 'agentMessage' && item.phase === 'commentary') {
        p.commentary = cap(item.text.trim(), COMMENTARY_MAX)
        return true
      }
      return false
    }
    default:
      return false
  }
}

function retryReason(info: unknown): string {
  return info === 'rateLimitExceeded' ? 'rate limit' : typeof info === 'string' ? info : 'error'
}

function cap(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`
}

/** Paths with +/− counts from a unified diff (`turn/diff/updated`). */
export function diffStats(diff: string): FileStat[] {
  const files: FileStat[] = []
  let cur: FileStat | null = null
  let inHunk = false
  for (const line of diff.split('\n')) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
    if (header) {
      cur = { path: header[2]!, added: 0, removed: 0 }
      files.push(cur)
      inHunk = false
      continue
    }
    if (!cur) continue
    if (line.startsWith('@@')) inHunk = true
    else if (!inHunk && line.startsWith('+++ ') && line !== '+++ /dev/null') cur.path = line.slice(4).replace(/^b\//, '')
    else if (inHunk && line.startsWith('+')) cur.added++
    else if (inHunk && line.startsWith('-')) cur.removed++
  }
  return files
}
