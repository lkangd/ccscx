// A fake Claude Code inbox socket (spec §13.2): a unix socket listener standing in for
// CLAUDE_CODE_MESSAGING_SOCKET. It records each connection's lines and closes once the client ends.
import { rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { shortTempDir } from './git'

export type InboxPost = { auth: string | null; content: string }

export type FakeInbox = Awaited<ReturnType<typeof startFakeInbox>>

/** A path for an inbox socket with nothing listening on it yet. */
export function inboxPath(): string {
  return join(shortTempDir('ccx-inbox-'), 'inbox.sock')
}

/**
 * Listens at `path`. With `hold: true`, a post's connection stays open until `release()`, so the
 * poster can't count it delivered yet.
 */
export async function startFakeInbox(path: string, opts: { hold?: boolean } = {}) {
  const posts: InboxPost[] = []
  const held: Socket[] = []
  let hold = opts.hold ?? false
  const server: Server = createServer({ allowHalfOpen: true }, (s) => {
    let buf = ''
    s.setEncoding('utf8')
    s.on('data', (d: string) => (buf += d))
    s.on('end', () => {
      let auth: string | null = null
      for (const line of buf.split('\n').filter(Boolean)) {
        const m = JSON.parse(line) as { type: string; token?: string; message?: { role: string; content: string } }
        if (m.type === 'auth') auth = m.token ?? null
        if (m.type === 'user' && m.message?.role === 'user') posts.push({ auth, content: m.message.content })
      }
      if (hold) held.push(s)
      else s.end()
    })
    s.on('error', () => {})
  })
  await new Promise<void>((r) => server.listen(path, r))
  return {
    path,
    posts,
    contents: () => posts.map((p) => p.content),
    /** Lets every held connection close, and stops holding. */
    release() {
      hold = false
      for (const s of held.splice(0)) s.end()
    },
    async close() {
      for (const s of held.splice(0)) s.destroy()
      await new Promise<void>((r) => server.close(() => r()))
      rmSync(path, { force: true })
    },
  }
}
