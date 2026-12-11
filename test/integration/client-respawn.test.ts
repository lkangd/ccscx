// The client side of Supervisor restarts (spec §2.4): a clean shutdown (`exiting`) is followed by
// a lazy reconnect on the next request; a drop without `exiting` is a crash, and a connected
// client respawns the Supervisor at once, until 3 unclean exits in 10 min make it a crash loop.
import { mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ccscxPaths } from '../../src/core/paths'
import { DEFAULT_TIMINGS } from '../../src/core/timings'
import type { SupervisorClient } from '../../src/supervisor/client'
import { recordCrash } from '../../src/supervisor/crashes'
import { PROTOCOL_VERSION } from '../../src/supervisor/protocol'
import { VERSION } from '../../src/version'
import { tail } from '../../src/cli/tail'
import type { Registry } from '../../src/registry/store'
import { startTestSupervisor, supervisorFixture, testClient } from '../helpers/supervisor'

const cleanups: (() => Promise<unknown> | unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

/**
 * A stand-in Supervisor on supervisor.sock: it answers hello (with its own pid) and echoes any
 * other method's name. `crash()` drops every connection without `exiting` and stops listening,
 * as a SIGKILLed Supervisor would.
 */
function fakeSupervisor(sock: string, pid: number, hellos: unknown[], crashOn?: string) {
  const sockets = new Set<Socket>()
  const server: Server = createServer((s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
    s.on('error', () => {})
    let buf = ''
    s.setEncoding('utf8').on('data', (d: string) => {
      buf += d
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const msg = JSON.parse(buf.slice(0, i)) as { id: number; method: string; params: unknown }
        buf = buf.slice(i + 1)
        if (msg.method === 'hello') hellos.push(msg.params)
        if (msg.method === crashOn) {
          server.close()
          for (const other of sockets) other.destroy()
          return
        }
        const result =
          msg.method === 'hello' ? { version: VERSION, protocolVersion: PROTOCOL_VERSION, pid, activeTurns: 0, restarting: false } : msg.method
        s.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`)
      }
    })
  })
  const listening = new Promise<void>((r) => server.listen(sock, () => r()))
  return {
    listening,
    crash() {
      server.close()
      for (const s of sockets) s.destroy()
    },
  }
}

async function fixture() {
  const fx = await supervisorFixture()
  const paths = ccscxPaths(fx.homeInfo.home, fx.repo.hash)
  mkdirSync(paths.runDir, { recursive: true })
  let pid = 1000
  const hellos: unknown[] = []
  let current = fakeSupervisor(paths.supervisorSock, ++pid, hellos)
  await current.listening
  const spawns: number[] = []
  const spawn = (_ctx?: unknown) => {
    spawns.push(Date.now())
    rmSync(paths.supervisorSock, { force: true })
    current = fakeSupervisor(paths.supervisorSock, ++pid, hellos)
  }
  cleanups.push(() => current.crash())
  return { fx, paths, spawns, spawn, hellos, crash: () => current.crash() }
}

async function client(fx: Awaited<ReturnType<typeof supervisorFixture>>, overrides: Parameters<typeof testClient>[1] = {}): Promise<SupervisorClient> {
  const c = await testClient(fx, overrides)
  cleanups.push(() => c.close())
  return c
}

describe('client: a clean Supervisor shutdown', () => {
  it('reconnects on the very next request, without waiting for the closed socket to be noticed', async () => {
    const fx = await supervisorFixture()
    const first = await startTestSupervisor(fx)
    first.sup.handle('which', () => 'first')
    const c = await client(fx)
    expect(await c.request('which')).toBe('first')

    await first.sup.stop('shutdown')
    const second = await startTestSupervisor(fx)
    cleanups.push(() => second.sup.stop('shutdown'))
    second.sup.handle('which', () => 'second')
    expect(await c.request('which')).toBe('second')
  })

  it('is not a crash: nothing is respawned', async () => {
    const fx = await supervisorFixture()
    const first = await startTestSupervisor(fx)
    let spawned = 0
    const c = await client(fx, { spawnSupervisor: () => void spawned++ })
    await first.sup.stop('shutdown')
    await vi.waitFor(() => expect(c.connected).toBe(false))
    await new Promise((r) => setTimeout(r, 100))
    expect(spawned).toBe(0)
  })
})

describe('client: a Supervisor crash', () => {
  it('respawns the Supervisor at once and reconnects, with the same ownerId', async () => {
    const { fx, spawns, spawn, crash, hellos } = await fixture()
    const c = await client(fx, { ownerId: 'owner-1', spawnSupervisor: spawn })
    expect(c.hello.pid).toBe(1001)
    let reconnects = 0
    c.onReconnect(() => reconnects++)
    crash()
    await vi.waitFor(() => expect(c.connected && c.hello.pid).toBe(1002))
    expect(spawns).toHaveLength(1)
    expect(reconnects).toBe(1) // an observer subscribes again here (`tail --follow`)
    expect(hellos.at(-1)).toMatchObject({ ownerId: 'owner-1' })
  })

  it('stops respawning after 3 unclean exits in 10 min; an explicit call still tries, and fails with supervisor-crash-loop', async () => {
    const { fx, paths, spawns, spawn, crash } = await fixture()
    let spawning = true
    const c = await client(fx, {
      spawnSupervisor: (ctx) => {
        if (spawning) spawn(ctx)
      },
      timings: { ...DEFAULT_TIMINGS, supervisorStartMs: 300 },
    })
    for (const pid of [1002, 1003]) {
      crash()
      await vi.waitFor(() => expect(c.connected && c.hello.pid).toBe(pid))
    }
    crash()
    await new Promise((r) => setTimeout(r, 300))
    expect(spawns).toHaveLength(2)
    expect(c.connected).toBe(false)

    // An explicit call spawns once more.
    expect(await c.request('again')).toBe('again')
    expect(spawns).toHaveLength(3)
    // And when that doesn't bring one up, the error says why.
    spawning = false
    crash()
    await vi.waitFor(() => expect(c.connected).toBe(false))
    await expect(c.request('more')).rejects.toMatchObject({
      code: 'supervisor-crash-loop',
      message: expect.stringContaining(join(paths.logsDir, 'supervisor.log')),
    })
  })

  // Ticket 22: `tail -f`'s re-observe went through `request`, which spawned like an explicit call.
  it('an automatic request during a crash loop fails with supervisor-crash-loop and spawns nothing', async () => {
    const { fx, paths, spawns, spawn, crash } = await fixture()
    const c = await client(fx, { spawnSupervisor: spawn, respawn: false })
    const now = Date.now()
    for (const pid of [1, 2]) recordCrash(paths, pid, now, DEFAULT_TIMINGS.crashLoopWindowMs)
    crash()
    await vi.waitFor(() => expect(c.connected).toBe(false))
    expect(c.crashLoop).toBe(true)

    await expect(c.request('observe', {}, { automatic: true })).rejects.toMatchObject({
      code: 'supervisor-crash-loop',
      message: expect.stringContaining(join(paths.logsDir, 'supervisor.log')),
    })
    expect(spawns).toHaveLength(0)
    // The user's own call still tries (spec §2.4).
    expect(await c.request('again')).toBe('again')
    expect(spawns).toHaveLength(1)
  })

  it('an automatic request reaches a Supervisor someone else started, crash loop or not', async () => {
    const { fx, paths, spawns, spawn, crash } = await fixture()
    const c = await client(fx, { spawnSupervisor: spawn, respawn: false })
    const now = Date.now()
    for (const pid of [1, 2]) recordCrash(paths, pid, now, DEFAULT_TIMINGS.crashLoopWindowMs)
    crash()
    await vi.waitFor(() => expect(c.connected).toBe(false))
    spawn() // another client's explicit call
    expect(await c.request('observe', {}, { automatic: true })).toBe('observe')
    expect(spawns).toHaveLength(1)
  })

  it('a client told not to respawn reconnects only on its next request', async () => {
    const { fx, spawns, spawn, crash } = await fixture()
    const c = await client(fx, { spawnSupervisor: spawn, respawn: false })
    crash()
    await vi.waitFor(() => expect(c.connected).toBe(false))
    await new Promise((r) => setTimeout(r, 100))
    expect(spawns).toHaveLength(0)
    expect(await c.request('later')).toBe('later')
    expect(spawns).toHaveLength(1)
  })
})

describe('tail --follow and a Supervisor crash', () => {
  // A crash between hello and the first `observe` reply used to end `tail -f` with
  // supervisor-disconnected instead of reporting the crash loop.
  it('reports the crash loop when the Supervisor crashes during the first observe', async () => {
    const fx = await supervisorFixture()
    const paths = ccscxPaths(fx.homeInfo.home, fx.repo.hash)
    mkdirSync(paths.runDir, { recursive: true })
    const server = fakeSupervisor(paths.supervisorSock, 1001, [], 'observe')
    cleanups.push(() => server.crash())
    await server.listening
    for (const pid of [1, 2]) recordCrash(paths, pid, Date.now(), DEFAULT_TIMINGS.crashLoopWindowMs)
    const stopped = new AbortController()
    cleanups.push(() => stopped.abort())
    let client: SupervisorClient | undefined
    cleanups.push(() => client?.close())
    const io = { stdout: { write: () => true }, stderr: { write: () => true }, env: fx.env, signal: stopped.signal }
    await expect(tail({ io, repo: fx.repo, registry: {} as Registry, follow: true, untilIdle: false, json: false,
      signal: stopped.signal, onClient: (c) => (client = c) })).rejects.toMatchObject({ code: 'supervisor-crash-loop' })
  })
})
