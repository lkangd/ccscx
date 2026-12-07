// What the end-of-Turn pipeline (spec §5.4) reads off Codex's ended Turn: its outcome and cause
// (spec §3.2), its final message, the last few items for `status(verbose)`, and how a gave-up
// hook-fix chain is recorded. Pure functions.
import type { ThreadItem, Turn as CodexTurn, TurnError } from '../codex/protocol'
import type { Turn } from '../registry/types'
import type { CommitResult } from './commit'
import { cut } from './messaging'
import { hookOutputTail } from './prompt'

/**
 * Sets the outcome and its cause from Codex's ended Turn (spec §3.2). `lost`: the app-server died
 * or was killed, whatever was asked for before.
 */
export function applyOutcome(record: Turn, codexTurn: CodexTurn | null, lastError: TurnError | null, terminalStatus?: 'lost' | 'systemError'): void {
  if (terminalStatus === 'lost') {
    record.outcome = 'interrupted'
    record.interruptCause = 'lost'
    return
  }
  const status = terminalStatus === 'systemError' ? 'failed' : codexTurn?.status ?? 'failed'
  // A requested interrupt that lost the race against the Turn's own end: not interrupted after all.
  if (status !== 'interrupted' && status !== 'inProgress') {
    delete record.interruptCause
    delete record.interruptedBy
  }
  if (status === 'completed') record.outcome = 'completed'
  else if (status === 'failed') {
    record.outcome = 'failed'
    const error = codexTurn?.error ?? lastError
    record.failureCause = failureCause(error)
    const message = error?.message || (terminalStatus === 'systemError' ? 'the Codex session hit a system error' : null)
    if (message) record.failureMessage = cut(message, 500)
    if (error) record.codexErrorInfo = error.codexErrorInfo
  } else {
    // `interrupted`, or still `inProgress` in a Turn that ended anyway. ccscx requests interrupts
    // only through `interrupt` (ticket 08), which marks the Turn first; anything else was lost.
    record.outcome = 'interrupted'
    record.interruptCause ??= 'lost'
  }
}

/** A chain that gave up, as its root Turn records it. Only a hook failure has output to show. */
export function gaveUp(attempts: number, r: CommitResult, result: 'gave-up' | 'hook-env' = 'gave-up'): NonNullable<Turn['hookFixResult']> {
  if (r.kind !== 'hook-failed') return { attempts, result: 'gave-up', hookOutputTail: '' }
  return { attempts, result, hookOutputTail: hookOutputTail(r.output), ...(r.hook ? { hook: r.hook } : {}) }
}

export function isHookEnvFailure(output: string, exitCode?: number): boolean {
  const tail = hookOutputTail(output)
  return /\b(?:command not found|command "[^"\r\n]+" not found|cannot find module)\b/i.test(tail) || (exitCode === 127 && /\bnot found\b/i.test(tail))
}

export function failureCause(error: TurnError | null): NonNullable<Turn['failureCause']> {
  const info = error?.codexErrorInfo
  if (info === 'model_not_found' || info === 'modelNotFound') return 'model-not-found'
  if (info === 'usageLimitExceeded') return 'usage-limit'
  if (info === 'rateLimitExceeded') return 'rate-limit'
  if (info && typeof info === 'object' && 'responseTooManyFailedAttempts' in info) {
    const status = (info as { responseTooManyFailedAttempts: { httpStatusCode: number | null } }).responseTooManyFailedAttempts.httpStatusCode
    if (status === 429) return 'rate-limit'
  }
  return 'error'
}

/**
 * The Turn's final agent message: the last `final_answer`, else the last message with no phase
 * (older models don't set one). Commentary never counts.
 */
export function finalMessage(items: ThreadItem[]): string | null {
  const messages = items.filter((i): i is Extract<ThreadItem, { type: 'agentMessage' }> => i.type === 'agentMessage')
  const final = messages.findLast((m) => m.phase === 'final_answer') ?? messages.findLast((m) => m.phase === null)
  const text = final?.text.trim()
  return text ? text : null
}

const RECENT_ITEMS = 5
const ITEM_TEXT_MAX = 200

/** The last few items of a Turn, one line each (spec §3.5 verbose). Prompts and reasoning are left out. */
export function recentItems(items: ThreadItem[]): string[] {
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
