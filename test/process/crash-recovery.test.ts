// Crash recovery with real processes (spec §11, §13.3): the bundled Supervisor is SIGKILLed at a
// named crashPoint (CCSCX_TEST_CRASH_AT) or from outside, with the fake app-server bin as "Codex"
// in its own process group. The next Supervisor, spawned by a client, repairs what the evidence
// settles: one test per row of the crash table, plus respawn, the crash-loop cap, a Turn that
// ends while no Supervisor is up, and an app-server found dead at startup.
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ccscxPaths, registryDir, resolveHome } from '../../src/core/paths'
import { resolveRepo } from '../../src/core/repo'
import { DEFAULT_TIMINGS } from '../../src/core/timings'
import type { TaskDoc } from '../../src/registry/types'
import { connectSupervisor, type SupervisorClient } from '../../src/supervisor/client'
import { recordCrash } from '../../src/supervisor/crashes'
import { connectFakeControl, type FakeControl } from '../fake-app-server/control'
import { bundlePath, bundleScript } from '../helpers/bundle'
import { git, makeRepo, shortTempDir, tempDir } from '../helpers/git'

let fakeBin: string
let fakeScript: string
beforeAll(async () => {
  fakeBin = await bundleScript(fileURLToPath(new URL('../fake-app-server/bin.ts', import.meta.url)))
  fakeScript = await bundleScript(fileURLToPath(new URL('./fixtures/fake-script-recovery.ts', import.meta.url)))
})

const pids = new Set<number>()
const closers: (() => Promise<unknown> | unknown)[] = []
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await Promise.resolve(c()).catch(() => {})
  for (const pid of pids) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // gone
      }
    }
  }
  pids.clear()
})

const WAIT = { timeout: 15_000, interval: 50 }

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

type Push = { kind: string; turn?: { n: number }; failure?: { message: string }; tasks?: { task: { id: string }; turns: { n: number }[] }[] }

async function fixture(opts: { sharedCache?: boolean } = {}) {
  const repoDir = makeRepo()
  git(repoDir, 'config', 'user.name', 'Repo Person')
  git(repoDir, 'config', 'user.email', 'repo.person@example.invalid')
  if (opts.sharedCache) {
    writeFileSync(join(repoDir, '.ccscx.json'), JSON.stringify({ sharedPaths: ['cache'] }))
    writeFileSync(join(repoDir, '.gitignore'), 'cache/\n')
    git(repoDir, 'add', '.ccscx.json', '.gitignore')
    git(repoDir, 'commit', '-q', '-m', 'share cache')
    mkdirSync(join(repoDir, 'cache'))
    writeFileSync(join(repoDir, 'cache', 'a.bin'), 'data')
  }
  const home = shortTempDir()
  const wrapper = join(tempDir(), 'codex')
  writeFileSync(wrapper, `#!/bin/sh\nCCSCX_FAKE_SCRIPT='${fakeScript}' exec '${process.execPath}' '${fakeBin}' "$@"\n`)
  chmodSync(wrapper, 0o755)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CCSCX_HOME: home,
    HOME: tempDir('ccscx-home-'),
    CCSCX_CODEX_PATH: wrapper,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  delete env.CCSCX_TEST_TIMINGS
  delete env.CCSCX_TEST_CRASH_AT
  const repo = await resolveRepo(repoDir)
  const paths = ccscxPaths(home, repo.hash)
  // The app-server runs in its own process group and outlives a SIGKILLed Supervisor, so kill
  // whichever one the pid file names at teardown, whether or not the test asked for `fake()`.
  closers.push(() => {
    try {
      pids.add((JSON.parse(readFileSync(paths.appServerPid, 'utf8')) as { pid: number }).pid)
    } catch {
      // never started
    }
  })
  const docOf = (id: string) => JSON.parse(readFileSync(join(registryDir(repo.identity, resolveHome(env)), 'tasks', `${id}.json`), 'utf8')) as TaskDoc

  /** A client; `crashAt` goes into the env of the Supervisor it spawns. It never respawns unless told to. */
  async function client(o: { crashAt?: string; ownerId?: string | null; respawn?: boolean } = {}) {
    const pushes: Push[] = []
    const c: SupervisorClient = await connectSupervisor({
      cwd: repoDir,
      env: o.crashAt ? { ...env, CCSCX_TEST_CRASH_AT: o.crashAt } : env,
      bundlePath,
      ownerId: o.ownerId ?? null,
      respawn: o.respawn ?? false,
      onNotification: (m, p) => m === 'push' && pushes.push(p as Push),
    })
    closers.push(() => c.close())
    pids.add(c.hello.pid)
    return Object.assign(c, { pushes })
  }

  let control: FakeControl | null = null
  async function fake(): Promise<FakeControl> {
    if (control) return control
    await vi.waitFor(() => expect(existsSync(paths.appServerPid)).toBe(true), WAIT)
    pids.add((JSON.parse(readFileSync(paths.appServerPid, 'utf8')) as { pid: number }).pid)
    control = await connectFakeControl(join(paths.runDir, 'fake-control.sock'))
    closers.push(() => control?.close())
    return control
  }

  async function launch(c: SupervisorClient, prompt: string) {
    return c.request<{ task: string; branch: string; worktree: string }>('launch', { title: 'Crash test', prompt, checkout: repoDir })
  }

  /** Waits for the Supervisor behind `c` to be gone. */
  const died = (c: SupervisorClient) => vi.waitFor(() => expect(alive(c.hello.pid)).toBe(false), WAIT)

  return { repoDir, paths, env, docOf, client, fake, launch, died }
}

type Fx = Awaited<ReturnType<typeof fixture>>

const status = (c: SupervisorClient, task: string) => c.request<{ status: string; failure?: { message: string; stage: string } }>('status', { task })
const until = (c: SupervisorClient, task: string, want: string) =>
  vi.waitFor(async () => expect((await status(c, task)).status).toBe(want), WAIT)

/** The Turn commits on the Task's branch, newest first, as `<sha> <subject>`. */
const commits = (fx: Fx, branch: string, base: string) => git(fx.repoDir, 'log', '--format=%H %s', `${base}..${branch}`).split('\n').filter(Boolean)

describe('the crash table (spec §11), one crashPoint per row', () => {
  it('commit made, sha not recorded (commit.after-commit): the commit is found by its trailers and adopted, never made again', async () => {
    const fx = await fixture()
    const first = await fx.client({ crashAt: 'commit.after-commit' })
    const r = await fx.launch(first, 'Write it.')
    await fx.died(first)
    expect(fx.docOf(r.task).turns[0]).toMatchObject({ commit: null, outcome: null })

    const second = await fx.client()
    expect(await status(second, r.task)).toMatchObject({ status: 'idle' })
    const doc = fx.docOf(r.task)
    const made = commits(fx, r.branch, doc.worktree.baseCommit)
    expect(made).toHaveLength(1)
    expect(made[0]).toBe(`${doc.turns[0]!.commit} Turn 1 done`)
    expect(doc.turns[0]).toMatchObject({ outcome: 'completed', commitError: null })
  })

  it('Turn record written, turn/start not acknowledged (turn.after-start): the rollout has the Turn, so its id is adopted', async () => {
    const fx = await fixture()
    const first = await fx.client({ crashAt: 'turn.after-start' })
    const r = await fx.launch(first, 'Write it.')
    await fx.died(first)
    expect(fx.docOf(r.task).turns[0]!.codexTurnId).toBeNull()

    const second = await fx.client()
    expect(await status(second, r.task)).toMatchObject({ status: 'idle' })
    const control = await fx.fake()
    const turnStarts = (await control.wire()).filter((w) => w.dir === 'in' && 'method' in w.msg && w.msg.method === 'turn/start')
    expect(turnStarts).toHaveLength(1)
    const doc = fx.docOf(r.task)
    expect(doc.turns[0]).toMatchObject({ outcome: 'completed', finalMessage: 'Turn 1 done.' })
    expect(doc.turns[0]!.codexTurnId).toBeTruthy()
    expect(commits(fx, r.branch, doc.worktree.baseCommit)).toHaveLength(1)
  })

  it('Turn record written, turn/start never sent (turn.before-start): the Turn is sent again', async () => {
    const fx = await fixture()
    const first = await fx.client({ crashAt: 'turn.before-start' })
    const r = await fx.launch(first, 'Write it.')
    await fx.died(first)
    expect(fx.docOf(r.task).turns).toMatchObject([{ n: 1, codexTurnId: null }])

    const second = await fx.client()
    await until(second, r.task, 'idle')
    const doc = fx.docOf(r.task)
    expect(doc.turns).toHaveLength(1)
    expect(doc.turns[0]).toMatchObject({ outcome: 'completed', finalMessage: 'Turn 1 done.' })
    expect(git(fx.repoDir, 'log', '-1', '--format=%s', r.branch)).toBe('Turn 1 done')
  })

  it('reply recorded, not sent (reply.after-record): thread/resume replays the Ask and the stored reply is sent', async () => {
    const fx = await fixture()
    const first = await fx.client({ crashAt: 'reply.after-record' })
    const r = await fx.launch(first, 'ASK first.')
    await until(first, r.task, 'awaiting-reply')
    await expect(first.request('reply', { task: r.task, text: 'left' })).rejects.toThrow()
    await fx.died(first)
    expect(fx.docOf(r.task).asks).toMatchObject([{ state: 'answered', reply: 'left' }])

    const second = await fx.client()
    await until(second, r.task, 'idle')
    expect(fx.docOf(r.task).turns[0]).toMatchObject({ outcome: 'completed', finalMessage: 'Turn 1 done. Told: left.' })
  })

  it('starting with codexSessionId null (start.before-thread-start): failed "Supervisor stopped during start", with a push', async () => {
    const fx = await fixture()
    const first = await fx.client({ crashAt: 'start.before-thread-start', ownerId: 'owner-1' })
    const r = await fx.launch(first, 'Write it.')
    await fx.died(first)
    expect(fx.docOf(r.task)).toMatchObject({ status: 'starting', codexSessionId: null })

    const second = await fx.client({ ownerId: 'owner-1' })
    expect(await status(second, r.task)).toMatchObject({ status: 'failed', failure: { message: 'Supervisor stopped during start' } })
    await vi.waitFor(() => expect(second.pushes).toMatchObject([{ kind: 'failed', failure: { message: 'Supervisor stopped during start' } }]), WAIT)
  })

  it('cleanup half-done (cleanup.after-interrupt-requested): the forced cleanup’s Turn ends lost, then the cleanup is finished', async () => {
    const fx = await fixture()
    const first = await fx.client({ crashAt: 'cleanup.after-interrupt-requested' })
    const r = await fx.launch(first, 'WAIT here.')
    await until(first, r.task, 'running')
    await expect(first.request('cleanup', { task: r.task, force: true })).rejects.toThrow()
    await fx.died(first)
    expect(fx.docOf(r.task)).toMatchObject({ status: 'running', cleanup: { state: 'intent', forced: true } })

    const second = await fx.client()
    expect(await status(second, r.task)).toMatchObject({ status: 'cleaned-up' })
    const doc = fx.docOf(r.task)
    expect(doc.turns[0]).toMatchObject({ outcome: 'interrupted', interruptCause: 'lost' })
    expect(existsSync(r.worktree)).toBe(false)
    await vi.waitFor(async () => expect((await (await fx.fake()).status()).threads[0]?.activeTurnId).toBeNull(), WAIT)
  })

  it('unshare half-done (unshare.after-unlink): the temp clone is deleted, and the replayed call unshares again', async () => {
    const fx = await fixture({ sharedCache: true })
    const first = await fx.client({ crashAt: 'unshare.after-unlink' })
    const r = await fx.launch(first, 'UNSHARE then WAIT.')
    await fx.died(first)
    const temps = () => readdirSync(dirname(r.worktree)).filter((n) => n.startsWith(`.unshare-${r.task}-`))
    expect(temps()).toHaveLength(1)

    const second = await fx.client()
    await vi.waitFor(() => expect(fx.docOf(r.task).worktree.sharedPaths).toMatchObject([{ path: 'cache', state: 'unshared', by: 'tool' }]), WAIT)
    expect(temps()).toEqual([])
    const cache = join(r.worktree, 'cache')
    expect(lstatSync(cache).isDirectory()).toBe(true)
    expect(readFileSync(join(cache, 'a.bin'), 'utf8')).toBe('data')
    await (await fx.fake()).release('go1')
    await until(second, r.task, 'idle')
  })
})

describe('Supervisor crashes', () => {
  it('a Turn that completes while the Supervisor is down is committed and pushed once it returns', async () => {
    const fx = await fixture()
    const owner = await fx.client({ ownerId: 'owner-1' })
    const r = await fx.launch(owner, 'WAIT here.')
    await until(owner, r.task, 'running')
    await vi.waitFor(() => expect(fx.docOf(r.task).turns[0]?.codexTurnId).toBeTruthy(), WAIT) // Codex has the Turn
    const control = await fx.fake()
    process.kill(owner.hello.pid, 'SIGKILL')
    await fx.died(owner)
    await control.release('go1')
    await vi.waitFor(async () => expect((await control.status()).threads[0]?.activeTurnId).toBeNull(), WAIT)
    expect(fx.docOf(r.task).status).toBe('running')

    // The owner's next call brings a Supervisor back, which adopts the app-server.
    expect(await status(owner, r.task)).toMatchObject({ status: 'idle' })
    const doc = fx.docOf(r.task)
    expect(doc.turns[0]).toMatchObject({ outcome: 'completed', finalMessage: 'Turn 1 done.' })
    expect(git(fx.repoDir, 'log', '-1', '--format=%H %s', r.branch)).toBe(`${doc.turns[0]!.commit} Turn 1 done`)
    const aboutTurn1 = (p: Push) => (p.kind === 'finished' && p.turn?.n === 1) || (p.kind === 'catch-up' && !!p.tasks?.some((t) => t.task.id === r.task))
    await vi.waitFor(() => expect(owner.pushes.some(aboutTurn1)).toBe(true), WAIT)
    expect((await control.status()).pid).toBe(JSON.parse(readFileSync(fx.paths.appServerPid, 'utf8')).pid)
  })

  it('an app-server found dead at startup: a fresh one reads the rollout, and the Turn still in progress is lost', async () => {
    const fx = await fixture()
    const first = await fx.client()
    const r = await fx.launch(first, 'WAIT here.')
    await until(first, r.task, 'running')
    await vi.waitFor(() => expect(fx.docOf(r.task).turns[0]?.codexTurnId).toBeTruthy(), WAIT) // Codex has the Turn
    const control = await fx.fake()
    const appServer = (await control.status()).pid
    process.kill(first.hello.pid, 'SIGKILL')
    process.kill(appServer, 'SIGKILL')
    await vi.waitFor(() => expect(alive(appServer) || alive(first.hello.pid)).toBe(false), WAIT)

    const second = await fx.client()
    expect(await status(second, r.task)).toMatchObject({ status: 'idle' })
    const doc = fx.docOf(r.task)
    expect(doc.turns[0]).toMatchObject({ outcome: 'interrupted', interruptCause: 'lost' })
    expect(git(fx.repoDir, 'log', '-1', '--format=%s', r.branch)).toBe('WIP: turn 1 interrupted (lost)')
    const fresh = JSON.parse(readFileSync(fx.paths.appServerPid, 'utf8')).pid as number
    pids.add(fresh)
    expect(fresh).not.toBe(appServer)
  })

  it('a connected client respawns the Supervisor at once; after 3 unclean exits in 10 min it stops', async () => {
    const fx = await fixture()
    const c = await fx.client({ ownerId: 'owner-1', respawn: true })
    const seen = [c.hello.pid]
    for (let i = 0; i < 2; i++) {
      process.kill(c.hello.pid, 'SIGKILL')
      await vi.waitFor(() => expect(c.connected && !seen.includes(c.hello.pid)).toBe(true), WAIT)
      seen.push(c.hello.pid)
      pids.add(c.hello.pid)
    }
    process.kill(c.hello.pid, 'SIGKILL')
    await vi.waitFor(() => expect(c.connected).toBe(false), WAIT)
    await new Promise((r) => setTimeout(r, 1_500))
    expect(c.connected).toBe(false)
    expect(existsSync(fx.paths.supervisorSock) && alive(JSON.parse(readFileSync(fx.paths.supervisorLock, 'utf8')).pid)).toBe(false)
    expect(c.crashLoop).toBe(true)
    // An explicit call still tries.
    expect(await c.request('status', {})).toMatchObject({ tasks: [] })
    pids.add(c.hello.pid)
  })

  // Ticket 22: `tail -f` used to re-observe through an explicit request, which spawned again.
  it('with the crash record at 3 unclean exits, a running `tail -f` stops and reports the crash loop, and no Supervisor starts', async () => {
    const fx = await fixture()
    const c = await fx.client()
    for (const pid of [1, 2]) recordCrash(fx.paths, pid, Date.now(), DEFAULT_TIMINGS.crashLoopWindowMs)
    const log = join(fx.paths.logsDir, 'supervisor.log')
    const ups = () => readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('"connection.up"')).length
    const before = ups()
    const tail = spawn(process.execPath, [bundlePath, 'tail', '-f'], { cwd: fx.repoDir, env: fx.env, stdio: ['ignore', 'pipe', 'pipe'] })
    closers.push(() => tail.kill('SIGKILL'))
    let stderr = ''
    tail.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d))
    const exited = new Promise<number | null>((r) => tail.on('exit', (code) => r(code)))
    await vi.waitFor(() => expect(ups()).toBeGreaterThan(before), WAIT) // tail is observing

    process.kill(c.hello.pid, 'SIGKILL')
    expect(await exited).toBe(1)
    expect(stderr).toContain('no longer restarted automatically')
    expect(stderr).toContain(log)
    expect(readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('"supervisor.start"'))).toHaveLength(1)
    expect(existsSync(fx.paths.supervisorSock) && alive(JSON.parse(readFileSync(fx.paths.supervisorLock, 'utf8')).pid)).toBe(false)
  })
})

