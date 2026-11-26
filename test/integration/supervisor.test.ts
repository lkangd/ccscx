import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ccscxPaths, registryDir } from '../../src/core/paths'
import { Registry } from '../../src/registry/store'
import type { SupervisorClient } from '../../src/supervisor/client'
import { PROTOCOL_VERSION, type Supervisor } from '../../src/supervisor/supervisor'
import { VERSION } from '../../src/version'
import { type SupervisorFixture, startTestSupervisor, supervisorFixture, testClient } from '../helpers/supervisor'
import { makeTaskDoc } from '../helpers/task-doc'

const cleanups: (() => Promise<unknown> | unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function setup(overrides: Parameters<typeof startTestSupervisor>[1] = {}) {
  const fx = await supervisorFixture()
  const { sup, clock } = await startTestSupervisor(fx, overrides)
  cleanups.push(() => sup.stop('shutdown'))
  return { fx, sup, clock, paths: ccscxPaths(fx.homeInfo.home, fx.repo.hash) }
}

async function client(fx: SupervisorFixture, overrides: Parameters<typeof testClient>[1] = {}) {
  const c = await testClient(fx, overrides)
  cleanups.push(() => c.close())
  return c
}

/** Resolves to the next line a raw connection receives, parsed. */
function rawConnection(sock: string) {
  const s = createConnection(sock)
  let buf = ''
  const lines: unknown[] = []
  const waiters: ((v: unknown) => void)[] = []
  s.setEncoding('utf8').on('data', (d: string) => {
    buf += d
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const msg = JSON.parse(buf.slice(0, i))
      buf = buf.slice(i + 1)
      const w = waiters.shift()
      if (w) w(msg)
      else lines.push(msg)
    }
  })
  cleanups.push(() => s.destroy())
  return {
    send: (msg: unknown) => s.write(`${JSON.stringify(msg)}\n`),
    next: () => new Promise((r) => (lines.length ? r(lines.shift()) : waiters.push(r))),
  }
}

const tick = () => new Promise((r) => setTimeout(r, 20))

describe('Supervisor hello', () => {
  it('answers hello with its version, protocol version, pid and Active Turn count', async () => {
    const { fx } = await setup()
    const c = await client(fx, { ownerId: 'owner-1' })
    expect(c.hello).toEqual({ version: VERSION, protocolVersion: PROTOCOL_VERSION, pid: process.pid, activeTurns: 0, restarting: false })
  })

  it('records the ownerId a connection presents', async () => {
    const { fx, sup } = await setup()
    await client(fx, { ownerId: 'owner-1' })
    await client(fx)
    expect(sup.connections().map((c) => c.ownerId).sort()).toEqual([null, 'owner-1'])
  })

  it('refuses any request before hello', async () => {
    const { paths } = await setup()
    const raw = rawConnection(paths.supervisorSock)
    raw.send({ jsonrpc: '2.0', id: 1, method: 'whatever', params: {} })
    expect(await raw.next()).toMatchObject({ id: 1, error: { data: { error: 'hello-required' } } })
  })

  it('answers an unknown method with unknown-method', async () => {
    const { fx } = await setup()
    const c = await client(fx)
    await expect(c.request('frobnicate')).rejects.toMatchObject({ code: 'unknown-method' })
  })

  it('serves methods registered on it, with the calling connection', async () => {
    const { fx, sup } = await setup()
    sup.handle('echo', (params, conn) => ({ params, ownerId: conn.ownerId }))
    const c = await client(fx, { ownerId: 'owner-1' })
    expect(await c.request('echo', { a: 1 })).toEqual({ params: { a: 1 }, ownerId: 'owner-1' })
  })
})

describe('Supervisor startup', () => {
  it('holds requests other than hello until reconciliation is done', async () => {
    let finish!: () => void
    const { fx, sup } = await setup({ reconcile: () => new Promise<void>((r) => (finish = r)) })
    sup.handle('echo', (p) => p)
    const c = await client(fx)
    let answered = false
    const pending = c.request('echo', { x: 1 }).then((v) => ((answered = true), v))
    await tick()
    expect(answered).toBe(false)
    finish()
    expect(await pending).toEqual({ x: 1 })
  })

  it('fails a held request with supervisor-recovering after 30 s', async () => {
    const { fx, sup, clock } = await setup({ reconcile: () => new Promise<void>(() => {}) })
    sup.handle('echo', (p) => p)
    const c = await client(fx)
    const pending = c.request('echo', {})
    pending.catch(() => {})
    await tick()
    await clock.advanceAsync(29_999)
    await clock.advanceAsync(1)
    await expect(pending).rejects.toMatchObject({ code: 'supervisor-recovering' })
  })

  it('deletes leftover Registry temp files and leaves a newer document untouched', async () => {
    const fx = await supervisorFixture()
    const registry = new Registry(registryDir(fx.repo.identity, fx.homeInfo))
    registry.write(makeTaskDoc({ id: 'a-1111' }))
    const temp = join(registry.tasksDir, '.a-1111.json.tmp-77')
    writeFileSync(temp, '{"half')
    const future = join(registry.tasksDir, 'future-0000.json')
    writeFileSync(future, '{"schemaVersion": 9}')
    writeFileSync(join(registry.tasksDir, 'broken-0000.json'), 'not json')
    const mtime = statSync(future).mtimeMs

    const { sup } = await startTestSupervisor(fx)
    cleanups.push(() => sup.stop('shutdown'))
    expect(existsSync(temp)).toBe(false)
    expect(readFileSync(future, 'utf8')).toBe('{"schemaVersion": 9}')
    expect(statSync(future).mtimeMs).toBe(mtime)
  })

  it('keeps the Registry under the git common dir, namespaced by a non-default CCSCX_HOME', async () => {
    const { sup, fx } = await setup()
    expect(sup.registry.dir).toBe(registryDir(fx.repo.identity, fx.homeInfo))
    expect(sup.registry.dir).toMatch(/\/\.git\/ccscx-[0-9a-f]{12}\/registry$/)
  })

  it('does not start while another Supervisor holds the lock', async () => {
    const { fx } = await setup()
    const second = await startTestSupervisor(fx).catch((e: Error) => e)
    expect(second).toBeInstanceOf(Error)
  })
})

describe('Supervisor idle exit', () => {
  const IDLE = 10 * 60_000

  it('stays up while a client is connected, and exits the idle timeout after it disconnects', async () => {
    const { fx, sup, clock, paths } = await setup()
    const c = await client(fx)
    await clock.advanceAsync(IDLE * 2)
    expect(sup.exitReason).toBeNull()

    await c.close()
    await tick()
    await clock.advanceAsync(IDLE - 1)
    expect(sup.exitReason).toBeNull()
    await clock.advanceAsync(1)
    expect(await sup.closed).toBe('idle')
    expect(existsSync(paths.supervisorSock)).toBe(false)
    expect(existsSync(paths.supervisorLock)).toBe(false)
  })

  it('stays up while a Task has an Active Turn, then exits once it ends', async () => {
    const { sup, clock } = await setup()
    sup.registry.write(makeTaskDoc({ id: 'busy-0001', status: 'running' }))
    sup.kick()
    await clock.advanceAsync(IDLE * 3)
    expect(sup.exitReason).toBeNull()

    sup.registry.write(makeTaskDoc({ id: 'busy-0001', status: 'idle' }))
    sup.kick()
    await clock.advanceAsync(IDLE)
    expect(await sup.closed).toBe('idle')
  })

  it('stays up while a Task has a parked Ask', async () => {
    const { sup, clock } = await setup()
    sup.registry.write(makeTaskDoc({ id: 'ask-0001', status: 'awaiting-reply' }))
    sup.kick()
    await clock.advanceAsync(IDLE * 3)
    expect(sup.exitReason).toBeNull()
  })

  it('tells connected clients it is exiting before it closes', async () => {
    const { fx, sup } = await setup()
    const c = await client(fx)
    const seen: [string, unknown][] = []
    c.onNotification((m, p) => seen.push([m, p]))
    await sup.stop('shutdown')
    await tick()
    expect(seen).toEqual([['exiting', { reason: 'shutdown', inFlight: [] }]])
  })
})

describe('protocol versions', () => {
  /** An in-process "spawn" that starts a current Supervisor once the old one has gone. */
  function spawnCurrent(fx: SupervisorFixture, started: Supervisor[]) {
    return () => {
      void startTestSupervisor(fx).then(
        ({ sup }) => {
          started.push(sup)
          cleanups.push(() => sup.stop('shutdown'))
        },
        () => {}, // the old one still holds the lock; the client spawns again
      )
    }
  }

  it('same protocol: an older Supervisor with no Active Turn is replaced by the current one', async () => {
    const fx = await supervisorFixture()
    const { sup: old } = await startTestSupervisor(fx, { version: '0.0.1' })
    cleanups.push(() => old.stop('shutdown'))
    const started: Supervisor[] = []
    const c = await client(fx, { spawnSupervisor: spawnCurrent(fx, started) })
    expect(await old.closed).toBe('superseded')
    expect(c.hello.version).toBe(VERSION)
    expect(started).toHaveLength(1)
  })

  it('same protocol: an older Supervisor with an Active Turn keeps serving, and restarts once no Turn is active', async () => {
    const fx = await supervisorFixture()
    let active = 1
    const { sup: old } = await startTestSupervisor(fx, { version: '0.0.1', activeTurns: () => active })
    cleanups.push(() => old.stop('shutdown'))
    old.handle('which', () => 'old')
    const started: Supervisor[] = []
    const c: SupervisorClient = await client(fx, { spawnSupervisor: spawnCurrent(fx, started) })
    expect(c.hello).toMatchObject({ version: '0.0.1', activeTurns: 1 })
    expect(await c.request('which')).toBe('old')

    active = 0
    old.kick()
    expect(await old.closed).toBe('superseded')
    await tick()
    await expect(c.request('which')).rejects.toMatchObject({ code: 'unknown-method' }) // answered by the new one
    expect(c.hello.version).toBe(VERSION)
  })

  it('same protocol: a newer Supervisor is used as it is', async () => {
    const fx = await supervisorFixture()
    const { sup } = await startTestSupervisor(fx, { version: '99.0.0' })
    cleanups.push(() => sup.stop('shutdown'))
    const c = await client(fx)
    expect(c.hello.version).toBe('99.0.0')
    await expect(c.request('frobnicate')).rejects.toMatchObject({ code: 'unknown-method' })
    expect(sup.exitReason).toBeNull()
  })

  it('different protocol with Turns running: actions are refused with the N Turns error', async () => {
    const fx = await supervisorFixture()
    const { sup } = await startTestSupervisor(fx, { version: '0.0.9', protocolVersion: PROTOCOL_VERSION - 1, activeTurns: () => 2 })
    cleanups.push(() => sup.stop('shutdown'))
    sup.handle('echo', (p) => p)
    const c = await client(fx)
    await expect(c.request('echo', {})).rejects.toMatchObject({
      code: 'supervisor-protocol-mismatch',
      message: '2 Turns still running on ccscx 0.0.9; retry when they end',
    })
    expect(sup.exitReason).toBeNull()
  })

  it('different protocol with no Turn running: the older Supervisor is replaced', async () => {
    const fx = await supervisorFixture()
    const { sup: old } = await startTestSupervisor(fx, { version: '0.0.9', protocolVersion: PROTOCOL_VERSION - 1 })
    cleanups.push(() => old.stop('shutdown'))
    const started: Supervisor[] = []
    const c = await client(fx, { spawnSupervisor: spawnCurrent(fx, started) })
    expect(await old.closed).toBe('superseded')
    expect(c.hello).toMatchObject({ version: VERSION, protocolVersion: PROTOCOL_VERSION })
  })

  it('different protocol from a newer Supervisor: actions are refused and it keeps running', async () => {
    const fx = await supervisorFixture()
    const { sup } = await startTestSupervisor(fx, { version: '99.0.0', protocolVersion: PROTOCOL_VERSION + 1 })
    cleanups.push(() => sup.stop('shutdown'))
    const c = await client(fx)
    await expect(c.request('echo', {})).rejects.toMatchObject({ code: 'supervisor-protocol-mismatch' })
    expect(sup.exitReason).toBeNull()
  })
})
