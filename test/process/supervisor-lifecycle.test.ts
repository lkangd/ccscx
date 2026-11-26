import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { ccscxPaths } from '../../src/core/paths'
import { resolveRepo } from '../../src/core/repo'
import type { HelloResult } from '../../src/supervisor/protocol'
import { VERSION } from '../../src/version'
import { bundlePath, bundleScript, runNode } from '../helpers/bundle'
import { makeRepo, shortTempDir } from '../helpers/git'

let clientScript: string
beforeAll(async () => {
  clientScript = await bundleScript(fileURLToPath(new URL('./fixtures/client.ts', import.meta.url)))
})

const supervisors = new Set<number>()
afterEach(() => {
  for (const pid of supervisors) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
  supervisors.clear()
})

const IDLE_MS = 400

async function fixture() {
  const repoDir = makeRepo()
  const home = shortTempDir()
  const env: NodeJS.ProcessEnv = { ...process.env, CCSCX_HOME: home, CCSCX_TEST_TIMINGS: JSON.stringify({ supervisorIdleMs: IDLE_MS }) }
  delete env.CCSCX_TEST_CRASH_AT
  const repo = await resolveRepo(repoDir)
  return { repoDir, env, paths: ccscxPaths(home, repo.hash) }
}

type Fx = Awaited<ReturnType<typeof fixture>>

/** Runs a client process to completion; resolves to the hello it got. */
async function runClient(fx: Fx, holdMs = 0): Promise<HelloResult> {
  const r = await runNode(clientScript, [fx.repoDir, bundlePath, String(holdMs)], { env: fx.env })
  if (r.code !== 0) throw new Error(`client failed (${r.code}): ${r.stderr}`)
  const hello = JSON.parse(r.stdout) as HelloResult
  supervisors.add(hello.pid)
  return hello
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return cond()
}

function logEvents(fx: Fx): { event: string; [k: string]: unknown }[] {
  const file = join(fx.paths.logsDir, 'supervisor.log')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
}

/** The lock's contents, once there is a whole one (waiting up to 5 s for it to appear). */
async function readLock(fx: Fx): Promise<{ pid: number; version: string }> {
  let last: unknown
  const parsed = () => {
    try {
      last = JSON.parse(readFileSync(fx.paths.supervisorLock, 'utf8'))
      return true
    } catch {
      return false
    }
  }
  if (!(await waitFor(parsed, 5_000))) throw new Error(`no readable ${fx.paths.supervisorLock}`)
  return last as { pid: number; version: string }
}

describe('Supervisor process lifecycle', () => {
  it('a Supervisor killed as its lock appears leaves a whole lock, which the next one takes over', async () => {
    const fx = await fixture()
    const crashed = await runNode(bundlePath, ['supervisor'], { env: { ...fx.env, CCSCX_TEST_CRASH_AT: 'lock.created' }, cwd: fx.repoDir })
    expect(crashed.signal).toBe('SIGKILL')
    const left = await readLock(fx)
    expect(left).toMatchObject({ version: VERSION })
    expect(isAlive(left.pid)).toBe(false)

    const hello = await runClient(fx)
    expect(hello.pid).not.toBe(left.pid)
    expect(await readLock(fx)).toMatchObject({ pid: hello.pid })
  })

  it('two clients starting at once end up with one Supervisor', async () => {
    const fx = await fixture()
    const [a, b] = await Promise.all([runClient(fx, 200), runClient(fx, 200)])
    expect(a.pid).toBe(b.pid)
    expect(a.version).toBe(VERSION)
    expect(await readLock(fx)).toMatchObject({ pid: a.pid, version: VERSION })
    expect(logEvents(fx).filter((e) => e.event === 'supervisor.start')).toHaveLength(1)
  })

  it('exits after the idle timeout once its last client disconnects, removing its socket and lock', async () => {
    const fx = await fixture()
    const holding = runClient(fx, IDLE_MS * 3)
    expect(await waitFor(() => existsSync(fx.paths.supervisorLock), 5_000)).toBe(true)
    const pid = (await readLock(fx)).pid
    supervisors.add(pid)

    await holding
    expect(await waitFor(() => !isAlive(pid), 5_000)).toBe(true)
    expect(existsSync(fx.paths.supervisorSock)).toBe(false)
    expect(existsSync(fx.paths.supervisorLock)).toBe(false)
    // Timed from the Supervisor's own log, not from how fast this machine notices: it stayed up the
    // whole time the client was connected (3 idle timeouts), and the idle timeout ran from the disconnect.
    const events = logEvents(fx)
    const at = (event: string) => Date.parse(events.find((e) => e.event === event)!.ts as string)
    expect(events.filter((e) => e.event === 'supervisor.exit')).toMatchObject([{ reason: 'idle' }])
    expect(at('connection.down') - at('connection.up')).toBeGreaterThanOrEqual(IDLE_MS * 3 - 50)
    expect(at('supervisor.exit') - at('connection.down')).toBeGreaterThanOrEqual(IDLE_MS - 5)
  })

  it('takes over a stale lock whose pid is dead', async () => {
    const fx = await fixture()
    const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
    await new Promise((r) => dead.once('exit', r))
    mkdirSync(fx.paths.runDir, { recursive: true })
    writeFileSync(fx.paths.supervisorLock, JSON.stringify({ pid: dead.pid, processStartTime: 'Thu Jan  1 00:00:00 2026', version: '0.0.1' }))
    writeFileSync(fx.paths.supervisorSock, '') // a stale socket file from the dead one

    const hello = await runClient(fx)
    expect(hello.pid).not.toBe(dead.pid)
    expect(await readLock(fx)).toMatchObject({ pid: hello.pid, version: VERSION })
  })

  it('takes over a stale lock whose pid now belongs to another process', async () => {
    const fx = await fixture()
    mkdirSync(fx.paths.runDir, { recursive: true })
    // This test process is alive, but it did not start at this time, so the pid was reused.
    writeFileSync(fx.paths.supervisorLock, JSON.stringify({ pid: process.pid, processStartTime: 'Thu Jan  1 00:00:00 2026', version: '0.0.1' }))

    const hello = await runClient(fx)
    expect(hello.pid).not.toBe(process.pid)
    expect(await readLock(fx)).toMatchObject({ pid: hello.pid, version: VERSION })
  })
})
