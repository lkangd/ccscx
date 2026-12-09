import { CcscxError } from '../core/errors'
import type { Repo } from '../core/repo'
import type { Io } from '../dispatch'
import { connectSupervisor, type SupervisorClient } from '../supervisor/client'
import { RpcDisconnected } from '../supervisor/rpc'
import type { TranscriptFrame } from '../supervisor/transcript-protocol'

export async function transcript(io: Io, repo: Repo, task: string): Promise<number> {
  let lastSeq = 0
  let client: SupervisorClient | undefined
  let complete = false
  let finish!: (code: number) => void
  const done = new Promise<number>((resolve) => { finish = resolve })
  const end = (code: number) => {
    complete = true
    finish(code)
  }
  const abort = () => end(0)
  if (io.signal?.aborted) return 0
  if (io.signal) io.signal.addEventListener('abort', abort, { once: true })
  else process.once('SIGINT', abort)

  try {
    client = await connectSupervisor({
      repo, env: io.env, ownerId: null, respawn: false,
      onNotification(method, params) {
        if (complete || method !== 'transcript') return
        const frame = params as TranscriptFrame
        lastSeq = frame.seq
        io.stdout.write(`${JSON.stringify(frame)}\n`)
        if (frame.type === 'end') end(0)
        if (frame.type === 'error') end(1)
      },
    })
    if (complete) return await done
    return await Promise.race([
      done,
      client.disconnected.then(() => { throw new RpcDisconnected() }),
      client.request('transcript', { task }).then(() => done),
    ])
  } catch (error) {
    if (complete) return await done
    return transcriptError(io, error, lastSeq + 1)
  } finally {
    complete = true
    io.signal?.removeEventListener('abort', abort)
    process.off('SIGINT', abort)
    await client?.close().catch(() => {})
  }
}

export function transcriptError(io: Io, error: unknown, seq = 1): number {
  const frame: TranscriptFrame = {
    type: 'error', seq, code: error instanceof CcscxError ? error.code : 'internal',
    message: error instanceof Error ? error.message : String(error),
  }
  io.stdout.write(`${JSON.stringify(frame)}\n`)
  return 1
}
