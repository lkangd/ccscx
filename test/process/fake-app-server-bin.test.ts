import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { connectCodex } from '../../src/codex/adapter'
import type { ServerNotification } from '../../src/codex/protocol'
import { connectFakeControl } from '../fake-app-server/control'
import { bundleScript } from '../helpers/bundle'
import { tempDir } from '../helpers/git'

let bin: string
let script: string
beforeAll(async () => {
  bin = await bundleScript(fileURLToPath(new URL('../fake-app-server/bin.ts', import.meta.url)))
  script = await bundleScript(fileURLToPath(new URL('./fixtures/fake-script-gated.ts', import.meta.url)))
})

let child: ChildProcess | undefined
afterEach(() => {
  child?.kill('SIGKILL')
  child = undefined
})

const exited = (c: ChildProcess) =>
  new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
    c.exitCode !== null || c.signalCode !== null ? r({ code: c.exitCode, signal: c.signalCode }) : c.once('exit', (code, signal) => r({ code, signal })),
  )

/** Starts the bin the way the Supervisor starts Codex: `app-server --listen unix://...` plus the fixed flags. */
async function startBin() {
  const run = tempDir()
  const sock = join(run, 'app-server.sock')
  const control = join(run, 'fake-control.sock')
  child = spawn(
    process.execPath,
    [bin, 'app-server', '--listen', `unix://${sock}`, '--disable', 'hooks', '-c', 'notify=[]', '-c', 'check_for_update_on_startup=false'],
    { env: { ...process.env, CCSCX_FAKE_SCRIPT: script, CCSCX_FAKE_CONTROL: control }, stdio: ['ignore', 'ignore', 'pipe'] },
  )
  const pidFile = join(run, 'app-server.pid')
  await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 30_000, interval: 20 })
  return { run, sock, control, pidFile, child }
}

describe('the fake-app-server bin', () => {
  it('writes app-server.pid with its own pid and start time', async () => {
    const { pidFile, child } = await startBin()
    const info = JSON.parse(readFileSync(pidFile, 'utf8')) as { pid: number; processStartTime: string | null }
    expect(info.pid).toBe(child.pid)
    expect(info.processStartTime).toEqual(expect.any(String))
  })

  it('runs a scripted Turn that the test steers over the control socket', async () => {
    const { sock, control } = await startBin()
    const conn = await connectCodex(sock, { clientInfo: { name: 'ccscx-test', title: null, version: '0.0.0' } })
    const ctl = await connectFakeControl(control)
    try {
      const seen: ServerNotification[] = []
      conn.onNotification((n) => seen.push(n))
      const { thread } = await conn.request('thread/start', { cwd: '/tmp' })
      const started = await conn.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'go', text_elements: [] }] })

      await vi.waitFor(async () => expect((await ctl.status()).threads).toEqual([{ id: thread.id, turns: 1, activeTurnId: started.turn.id }]))
      expect(seen.some((n) => n.method === 'turn/completed')).toBe(false)

      await ctl.release('go', 42)
      await vi.waitFor(() => expect(seen.some((n) => n.method === 'turn/completed')).toBe(true))
      expect(seen).toContainEqual(
        expect.objectContaining({ method: 'item/completed', params: expect.objectContaining({ item: expect.objectContaining({ text: 'released with 42' }) }) }),
      )
    } finally {
      ctl.close()
      conn.close()
    }
  })

  it('dies with its connections when killed', async () => {
    const { sock, child } = await startBin()
    const conn = await connectCodex(sock, { clientInfo: { name: 'ccscx-test', title: null, version: '0.0.0' } })
    child.kill('SIGKILL')
    expect(await exited(child)).toEqual({ code: null, signal: 'SIGKILL' })
    await conn.closed
  })

  it('exits 0 and removes its pid file on a control shutdown', async () => {
    const { control, pidFile, child } = await startBin()
    const ctl = await connectFakeControl(control)
    await ctl.shutdown()
    expect(await exited(child)).toEqual({ code: 0, signal: null })
    expect(existsSync(pidFile)).toBe(false)
  })
})
