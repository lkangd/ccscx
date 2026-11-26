// Posting into the Planning session's inbox socket (spec §6.5, research/02). Claude Code exports
// CLAUDE_CODE_MESSAGING_SOCKET (and _TOKEN) to its children, the MCP server included. A post is one
// connection: an optional auth line, then `{"type":"user","message":{"role":"user","content":…}}`.
// The line format is observed in the 2.1.311 binary, not documented. Claude Code sends no reply we
// know of, so a post counts as delivered once it is written and the connection ends cleanly.
import { createConnection } from 'node:net'
import type { Clock, Timer } from '../core/clock'

export type Inbox = {
  /** The socket's path, for preflight's "inbox socket present" check (spec §7.2 check 6). */
  readonly path?: string
  /** Resolves once the message is handed over; rejects if the socket refused or dropped it. */
  post(text: string): Promise<void>
}

/** After the message is written, how long to wait for the other end to close before counting it delivered. */
const CLOSE_GRACE_MS = 2_000

/** The inbox at `CLAUDE_CODE_MESSAGING_SOCKET`, or null when this session has none (push off). */
export function inboxFromEnv(env: NodeJS.ProcessEnv, clock: Clock): Inbox | null {
  const path = env.CLAUDE_CODE_MESSAGING_SOCKET
  return path ? socketInbox(path, env.CLAUDE_CODE_MESSAGING_TOKEN || null, clock) : null
}

export function socketInbox(path: string, token: string | null, clock: Clock): Inbox {
  return {
    path,
    post(text) {
      return new Promise<void>((resolve, reject) => {
        let settled = false
        let written = false
        let grace: Timer | null = null
        const done = (err?: Error) => {
          if (settled) return
          settled = true
          if (grace) clock.clearTimeout(grace)
          s.destroy()
          if (err) reject(err)
          else resolve()
        }
        const s = createConnection(path)
        s.on('error', (e) => done(e))
        s.on('close', () => (written ? done() : done(new Error('the inbox socket closed before the message was written'))))
        s.on('data', () => {}) // nothing is expected back; keep the stream flowing
        s.once('connect', () => {
          const lines = []
          if (token) lines.push(JSON.stringify({ type: 'auth', token }))
          lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }))
          s.end(`${lines.join('\n')}\n`, () => {
            written = true
            grace = clock.setTimeout(() => done(), CLOSE_GRACE_MS)
          })
        })
      })
    },
  }
}

/**
 * Posts with retries: 3 attempts over about 10 s (spec §6.5), `retryMs` then 4 × `retryMs` apart.
 * Resolves to whether one attempt succeeded. `cancelled()` stops it between attempts.
 */
export async function postWithRetry(
  inbox: Inbox,
  text: string,
  o: { clock: Clock; retryMs: number; onAttemptFailed?: (attempt: number, err: Error) => void; cancelled?: () => boolean },
): Promise<boolean> {
  const delays = [0, o.retryMs, 4 * o.retryMs]
  for (let i = 0; i < delays.length; i++) {
    if (delays[i]) await new Promise<void>((r) => o.clock.setTimeout(r, delays[i]!))
    if (o.cancelled?.()) return false
    try {
      await inbox.post(text)
      return true
    } catch (e) {
      o.onAttemptFailed?.(i + 1, e as Error)
    }
  }
  return false
}
