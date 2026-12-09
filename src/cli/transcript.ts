import { CcscxError } from '../core/errors'
import type { Repo } from '../core/repo'
import type { Io } from '../dispatch'
import { connectSupervisor, type SupervisorClient } from '../supervisor/client'
import { RpcDisconnected } from '../supervisor/rpc'
import type { TranscriptFrame, TranscriptParams } from '../supervisor/transcript-protocol'

export async function transcript(io: Io, repo: Repo, params: TranscriptParams): Promise<number> {
  let lastSeq = 0
  let client: SupervisorClient | undefined
  let exitCode: number | undefined
  let closing: Promise<void> | undefined
  const write = (frame: TranscriptFrame) => {
    lastSeq = frame.seq
    if (io.stdout.write(`${JSON.stringify(frame)}\n`) === false) {
      const resume = io.stdout.once && client?.pauseReading()
      if (resume) io.stdout.once!('drain', resume)
    }
  }
  const end = (code: number) => {
    if (exitCode !== undefined) return
    exitCode = code
    closing = client?.close()
  }
  const abort = () => end(0)
  if (io.signal?.aborted) return 0
  if (io.signal) io.signal.addEventListener('abort', abort, { once: true })
  else process.once('SIGINT', abort)

  try {
    const supervisor = await connectSupervisor({
      repo, env: io.env, ownerId: null, respawn: false,
      onNotification(method, params) {
        if (exitCode !== undefined || method !== 'transcript') return
        const frame = params as TranscriptFrame
        write(frame)
        if (frame.type === 'end') end(0)
        if (frame.type === 'error') end(1)
      },
    })
    client = supervisor
    let disconnected = supervisor.disconnected
    supervisor.onReconnect(() => {
      disconnected = supervisor.disconnected
      if (exitCode === undefined) write({ type: 'gap', seq: lastSeq + 1 })
    })

    while (exitCode === undefined) {
      try {
        await supervisor.request('transcript', params, { automatic: true })
        if (params.follow === false) end(0)
      } catch (error) {
        if (exitCode !== undefined) break
        if (error instanceof CcscxError && error.code === 'unknown-method') {
          write({ type: 'unavailable', seq: lastSeq + 1, reason: 'supervisor-outdated' })
          return 0
        }
        if (params.follow === false || !(error instanceof RpcDisconnected)) throw error
      }
      if (exitCode === undefined) await disconnected
    }
    return exitCode
  } catch (error) {
    return exitCode ?? transcriptError(io, error, lastSeq + 1)
  } finally {
    io.signal?.removeEventListener('abort', abort)
    process.off('SIGINT', abort)
    await (closing ?? client?.close())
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
