// `ccscx doctor` (spec §11, §7.2, §12): every check of "`doctor` reports", report-only, with the
// exact commands for each problem. Exit 3 when a check fails, 0 with warnings only. Golden reports
// (test/golden/doctor/, hand-written: never regenerate them from the code) for a healthy repo and
// for each problem kind, plus a check that the filesystem and git state are the same afterwards.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppServerLauncher } from '../../src/codex/app-server'
import { CODEX_VERSION } from '../../src/codex/pin'
import { createLogger, nullSink } from '../../src/core/log'
import { ccscxPaths, registryDir, resolveHome, shortHash } from '../../src/core/paths'
import { resolveRepo } from '../../src/core/repo'
import { writeShim } from '../../src/mcp/shim'
import { Registry } from '../../src/registry/store'
import type { TaskDoc } from '../../src/registry/types'
import { processStartTime } from '../../src/supervisor/lock'
import { installTaskService } from '../../src/task/service'
import { VERSION } from '../../src/version'
import { startFakeAppServer } from '../fake-app-server/fake'
import { cli } from '../helpers/cli'
import { fakeCodexScript } from '../helpers/codex-package'
import { git, makeRepo, shortTempDir, tempDir } from '../helpers/git'
import { ManualClock } from '../helpers/manual-clock'
import { startTestSupervisor, testClient } from '../helpers/supervisor'
import { makeTaskDoc } from '../helpers/task-doc'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const BUNDLE = resolve(__dirname, '../../plugin/dist/ccscx.js')
const GOLDEN = resolve(__dirname, '../golden/doctor')
const WAIT = { timeout: 15_000, interval: 10 }

/**
 * A healthy setup: a repo, a `CCSCX_HOME` whose `bin` is on PATH with a shim to the real bundle, a
 * Codex stand-in at `CCSCX_CODEX_PATH`, the user's Codex login linked into the ccscx Codex home,
 * and (via `addTask`) idle Tasks with their locked Worktrees. The environment is built from
 * scratch, so nothing of the machine running the tests (a Claude Code inbox socket, say) leaks in.
 */
async function fixture(repoDir = makeRepo()) {
  const home = shortTempDir('ccd-')
  const userHome = tempDir('ccscx-user-')
  const tools = tempDir('ccscx-tools-')
  mkdirSync(join(userHome, '.codex'))
  writeFileSync(join(userHome, '.codex', 'auth.json'), '{}')
  symlinkSync(process.execPath, join(tools, 'node'))
  writeFileSync(join(tools, 'codex'), fakeCodexScript(CODEX_VERSION))
  chmodSync(join(tools, 'codex'), 0o755)
  const env: NodeJS.ProcessEnv = {
    HOME: userHome,
    CCSCX_HOME: home,
    PATH: `${home}/bin:${tools}:/usr/bin:/bin`,
    CCSCX_CODEX_PATH: join(tools, 'codex'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  const repo = await resolveRepo(repoDir, env)
  const homeInfo = resolveHome(env)
  const paths = ccscxPaths(homeInfo.home, repo.hash)
  mkdirSync(paths.codexHome, { recursive: true })
  symlinkSync(join(userHome, '.codex', 'auth.json'), join(paths.codexHome, 'auth.json'))
  writeShim({ home, version: VERSION, bundlePath: BUNDLE, nodePath: process.execPath })
  const registry = new Registry(registryDir(repo.identity, homeInfo))
  const supervisorFx = { repoDir, home, env, repo, homeInfo }

  /** A Task record with a real, locked Worktree on `ccscx/<id>` (as `launch` makes them). */
  const addTask = (id: string, overrides: Partial<TaskDoc> = {}): TaskDoc => {
    const path = join(paths.worktreesDir, id)
    mkdirSync(paths.worktreesDir, { recursive: true })
    git(repoDir, 'worktree', 'add', '-q', '-b', `ccscx/${id}`, path, 'HEAD')
    git(repoDir, 'worktree', 'lock', '--reason', `ccscx task ${id}`, path)
    const base = makeTaskDoc({ id })
    const doc = makeTaskDoc({
      id,
      worktree: { ...base.worktree, path, branch: `ccscx/${id}`, baseCommit: git(repoDir, 'rev-parse', 'HEAD') },
      ...overrides,
    })
    registry.write(doc)
    return doc
  }

  let cwd = repoDir
  const doctor = (...args: string[]) => cli(env, ['doctor', ...args], { cwd })
  /** Runs doctor from another directory from now on (outside the repo, or the repo after a move). */
  const runFrom = (dir: string) => (cwd = dir)

  /** Pids shown as `<pid>`. The test process (an in-process Supervisor) shows as `<supervisor-pid>`. */
  const pids: number[] = []
  const extra: [string, string][] = []

  /** The report with this run's temp paths, pids and versions replaced by placeholders. */
  const mask = (text: string) => {
    const pairs: [string, string][] = [
      [registry.dir, '<repo>/.git/ccscx-<home-hash>/registry'],
      [BUNDLE, '<bundle>'],
      [process.execPath, '<node>'],
      [repoDir, '<repo>'],
      [userHome, '<user-home>'],
      [tools, '<tools>'],
      [home, '<home>'],
      [repo.hash, '<repo-hash>'],
      [shortHash(homeInfo.home), '<home-hash>'],
      [`ccscx ${VERSION}`, 'ccscx <version>'],
      [CODEX_VERSION, '<codex>'],
      ...extra,
    ]
    let out = text
    for (const [from, to] of pairs.sort((a, b) => b[0].length - a[0].length)) out = out.replaceAll(from, to)
    for (const pid of pids) out = out.replace(new RegExp(`\\b${pid}\\b`, 'g'), '<pid>')
    out = out.replace(new RegExp(`\\b${process.pid}\\b`, 'g'), '<supervisor-pid>')
    return out.replace(/\(v\d+\.\d+\.\d+\)/g, '(<node-version>)').replace(/\(git version [^\n]*\)$/gm, '(<git-version>)')
  }

  /** A live process doctor can recognise by pid and start time (an app-server or Supervisor stand-in). */
  const sleeper = (): { pid: number; processStartTime: string | null } => {
    const child = spawn('sleep', ['60'], { stdio: 'ignore' })
    cleanups.push(() => void child.kill('SIGKILL'))
    pids.push(child.pid!)
    return { pid: child.pid!, processStartTime: processStartTime(child.pid!) }
  }

  /**
   * An in-process Supervisor on this repo, with the Task service and an in-process fake app-server
   * (which, like every in-process stand-in, writes no pid file), unless `bare`.
   */
  const supervisor = async (o: { fake?: { codexHome?: string }; version?: string; protocolVersion?: number; bare?: boolean } = {}) => {
    const clock = new ManualClock()
    const log = createLogger({ component: 'supervisor', level: 'debug', sink: nullSink, clock })
    const { sup } = await startTestSupervisor(supervisorFx, { clock, log, version: o.version, protocolVersion: o.protocolVersion })
    const launcher: AppServerLauncher = async (ctx) => {
      const f = await startFakeAppServer({ codexHome: ctx.codexHome, ...o.fake, socketPath: ctx.socketPath })
      return { pid: null, stop: () => f.close() }
    }
    const tasks = o.bare ? null : installTaskService(sup, { env, clock, log, launcher })
    const client = await testClient(supervisorFx, { ownerId: 'owner-1', version: o.version, protocolVersion: o.protocolVersion })
    cleanups.push(async () => {
      await client.close()
      await tasks?.close()
      await sup.stop('shutdown')
    })
    return { sup, tasks, client }
  }

  return { repoDir, home, userHome, tools, env, repo, paths, registry, addTask, doctor, runFrom, mask, extra, sleeper, supervisor }
}

type Fixture = Awaited<ReturnType<typeof fixture>>

const golden = (name: string) => readFileSync(join(GOLDEN, `${name}.txt`), 'utf8')

/** Runs doctor and compares the masked report with the golden file. */
async function expectReport(fx: Fixture, name: string, code: 0 | 3) {
  const r = await fx.doctor()
  expect(r.stderr).toBe('')
  expect(fx.mask(r.stdout)).toBe(golden(name))
  expect(r.code).toBe(code)
}

/** A Codex stand-in at `CCSCX_CODEX_PATH` that prints `out` for anything and exits `exit`. */
function codexStandIn(fx: Fixture, out: string, exit: number) {
  writeFileSync(join(fx.tools, 'codex'), `#!/bin/sh\necho '${out}'\nexit ${exit}\n`)
}

/** Everything doctor could touch: every path (mode, mtime, size and content hash, or link target) and the git state. */
function snapshot(fx: Fixture) {
  const tree = (dir: string): string[] => {
    const out: string[] = []
    const walk = (d: string) => {
      for (const name of readdirSync(d).sort()) {
        const p = join(d, name)
        const st = lstatSync(p)
        const what = st.isSymbolicLink()
          ? `-> ${readlinkSync(p)}`
          : st.isDirectory()
            ? 'dir'
            : st.isFile()
              ? `${st.size} ${createHash('sha1').update(readFileSync(p)).digest('hex')}`
              : 'other'
        out.push(`${p} ${st.mode.toString(8)} ${st.mtimeMs} ${what}`)
        if (st.isDirectory()) walk(p)
      }
    }
    const root = lstatSync(dir)
    out.push(`${dir} ${root.mode.toString(8)} ${root.mtimeMs} dir`)
    walk(dir)
    return out
  }
  const g = (...args: string[]) => git(fx.repoDir, '--no-optional-locks', ...args)
  return {
    files: [fx.repoDir, fx.home, fx.userHome, fx.tools].flatMap(tree),
    refs: g('for-each-ref', '--format=%(refname) %(objectname)'),
    worktrees: g('worktree', 'list', '--porcelain'),
    status: g('status', '--porcelain=v1', '--untracked-files=all'),
  }
}

describe('doctor', () => {
  it.each(['refuse', 'hold', 'accept', undefined])('reports crossSessionInbound=%s', async (value) => {
    const fx = await fixture(makeRepo('/tmp'))
    mkdirSync(join(fx.userHome, '.claude'))
    writeFileSync(join(fx.userHome, '.claude/settings.json'), JSON.stringify({ crossSessionInbound: value }))
    const result = await fx.doctor('--json')
    const check = result.json().checks.find((entry: { check: string }) => entry.check === 'crossSessionInbound')
    if (value === 'hold' || value === 'refuse') {
      expect(result.code).toBe(3)
      expect(check).toMatchObject({ status: 'fail', text: expect.stringMatching(new RegExp(`${value}.*accept.*unset`)) })
    } else {
      expect(result.code).toBe(0)
      expect(check).toMatchObject({ status: 'ok' })
    }
  })

  it('reports a healthy repo: every check passes, exit 0', async () => {
    const fx = await fixture()
    fx.addTask('fix-login-k3f9')
    await expectReport(fx, 'healthy', 0)
  })

  it('--json prints the report object', async () => {
    const fx = await fixture()
    fx.addTask('fix-login-k3f9')
    fx.env.CCSCX_CODEX_PATH = join(fx.tools, 'missing-codex')
    const r = await fx.doctor('--json')
    expect(r.code).toBe(3)
    const report = r.json()
    expect(report).toMatchObject({ ok: false, version: VERSION, protocolVersion: 1, repo: fx.repoDir, config: { limits: { maxActiveTurns: 4 } } })
    expect(report.checks).toContainEqual({
      check: 'codex binary',
      status: 'fail',
      text: `CCSCX_CODEX_PATH does not exist: ${join(fx.tools, 'missing-codex')} (codex-not-installed)`,
      commands: ['unset CCSCX_CODEX_PATH'],
    })
    expect(report.checks.find((c: { check: string }) => c.check === 'git repo')).toEqual({ check: 'git repo', status: 'ok', text: fx.repoDir })
  })

  it('fails a bad argument as a usage error (exit 2)', async () => {
    const fx = await fixture()
    const r = await fx.doctor('--fix')
    expect(r.code).toBe(2)
    expect(r.stderr).toBe("ccscx doctor: unexpected argument '--fix'\nUsage: ccscx doctor [--json] [-C <path>]\n")
  })

  it('runs outside a repo too, failing that check and reporting the rest', async () => {
    const fx = await fixture()
    const elsewhere = tempDir('ccscx-elsewhere-')
    fx.extra.push([elsewhere, '<elsewhere>'])
    fx.runFrom(elsewhere)
    await expectReport(fx, 'outside-repo', 3)
  })

  it('-C names the repo', async () => {
    const fx = await fixture()
    fx.addTask('fix-login-k3f9')
    fx.runFrom(tempDir('ccscx-elsewhere-'))
    const r = await fx.doctor('-C', fx.repoDir)
    expect(fx.mask(r.stdout)).toBe(golden('healthy'))
  })

  describe('preflight (spec §7.2)', () => {
    it('a CCSCX_CODEX_PATH that does not exist', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      fx.env.CCSCX_CODEX_PATH = join(fx.tools, 'missing-codex')
      await expectReport(fx, 'codex-path-missing', 3)
    })

    it('a Codex that is not the pinned version', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      codexStandIn(fx, '{"appServerVersion":"0.100.0"}', 0)
      await expectReport(fx, 'codex-version-mismatch', 3)
    })

    it("a Codex config that doesn't load", async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      codexStandIn(fx, '{"error":{"code":-32600,"message":"failed to load configuration: bad key"}}', 1)
      await expectReport(fx, 'codex-config-invalid', 3)
    })

    it('no login and no Codex installed yet', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      delete fx.env.CCSCX_CODEX_PATH
      rmSync(join(fx.paths.codexHome, 'auth.json'))
      rmSync(join(fx.userHome, '.codex', 'auth.json'))
      await expectReport(fx, 'codex-not-logged-in', 3)
    })

    it('no auth.json with a Codex installed: account/read decides at launch, so a warning', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      rmSync(join(fx.paths.codexHome, 'auth.json'))
      rmSync(join(fx.userHome, '.codex', 'auth.json'))
      await expectReport(fx, 'codex-login-unknown', 0)
    })

    it('an inbox socket that is set but missing', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      fx.env.CLAUDE_CODE_MESSAGING_SOCKET = join(fx.home, 'no-inbox.sock')
      await expectReport(fx, 'inbox-socket-missing', 0)
    })

    it('skills in ~/.agents/skills, which leak into every Task', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      for (const s of ['review', 'pdf']) mkdirSync(join(fx.userHome, '.agents', 'skills', s), { recursive: true })
      await expectReport(fx, 'agents-skills', 0)
    })

    it("an app-server under another CODEX_HOME (codex-home-mismatch), from the running Supervisor's connection", async () => {
      const fx = await fixture()
      const { client } = await fx.supervisor({ fake: { codexHome: '/tmp/ccscx-elsewhere' } })
      await expect(client.request('launch', { title: 'Fix', prompt: 'Fix it.', checkout: fx.repoDir })).rejects.toMatchObject({ code: 'codex-home-mismatch' })
      writeFileSync(fx.paths.appServerPid, JSON.stringify(fx.sleeper()))
      await expectReport(fx, 'codex-home-mismatch', 3)
    })
  })

  describe('the Supervisor and the app-server', () => {
    it('a running Supervisor: its version and protocol, its cached preflight, its app-server', async () => {
      const fx = await fixture()
      const { client, sup } = await fx.supervisor()
      const { task } = await client.request<{ task: string }>('launch', { title: 'Fix', prompt: 'Fix it.', checkout: fx.repoDir })
      await vi.waitFor(() => expect(sup.registry.read(task)?.status).toBe('idle'), WAIT)
      await expectReport(fx, 'supervisor-running', 0)
    })

    it('an older Supervisor on another protocol, which doctor leaves running', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      const { client } = await fx.supervisor({ version: '0.0.1', protocolVersion: 0, bare: true })
      await expectReport(fx, 'supervisor-protocol-older', 0)
      // A newer client's hello would have made it restart (spec §2.3); doctor's doesn't.
      await new Promise((r) => setTimeout(r, 50))
      expect(client.connected).toBe(true)
      expect(existsSync(fx.paths.supervisorSock)).toBe(true)
    })

    it('a Supervisor of the same version on another protocol', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      await fx.supervisor({ protocolVersion: 2, bare: true })
      await expectReport(fx, 'supervisor-protocol-same-version', 3)
    })

    it('a live lock holder that does not answer', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      mkdirSync(fx.paths.runDir, { recursive: true })
      writeFileSync(fx.paths.supervisorLock, JSON.stringify({ ...fx.sleeper(), version: VERSION }))
      await expectReport(fx, 'supervisor-not-answering', 3)
    })

    it('a Supervisor crash loop', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      mkdirSync(fx.paths.runDir, { recursive: true })
      const now = Date.now()
      writeFileSync(join(fx.paths.runDir, 'supervisor-crashes.json'), JSON.stringify([1, 2, 3].map((pid) => ({ pid, at: now - 1_000 * pid }))))
      await expectReport(fx, 'crash-loop', 3)
    })

    it('an orphaned app-server (no Supervisor), with a kill command', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      mkdirSync(fx.paths.runDir, { recursive: true })
      writeFileSync(fx.paths.appServerPid, JSON.stringify(fx.sleeper()))
      await expectReport(fx, 'orphaned-app-server', 0)
    })
  })

  describe('PATH, shim, config, tools, usage', () => {
    it('no shim yet and $CCSCX_HOME/bin not on PATH', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      rmSync(fx.paths.shim)
      fx.env.PATH = `${fx.tools}:/usr/bin:/bin`
      await expectReport(fx, 'no-shim', 0)
    })

    it('a shim whose bundle is gone', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      writeShim({ home: fx.home, version: VERSION, bundlePath: join(fx.home, 'old-plugin', 'dist', 'ccscx.js'), nodePath: process.execPath })
      await expectReport(fx, 'shim-bundle-gone', 3)
    })

    it('an invalid .ccscx.json', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      writeFileSync(join(fx.repoDir, '.ccscx.json'), '{"setup": {"timeoutMinutes": "ten"}}\n')
      await expectReport(fx, 'repo-config-invalid', 3)
    })

    it('config warnings, the effective config and the PATH it gives', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      writeFileSync(join(fx.repoDir, '.gitignore'), 'node_modules/\n')
      mkdirSync(join(fx.repoDir, 'node_modules'))
      writeFileSync(join(fx.repoDir, '.ccscx.json'), '{"pathPrepend": ["node_modules/.bin", "~/bin"], "retries": 3, "shell": "login"}\n')
      await expectReport(fx, 'config-warnings', 0)
    })

    it('no node on the task PATH', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      fx.env.PATH = `${fx.home}/bin:/usr/bin:/bin`
      await expectReport(fx, 'node-missing', 0)
    })

    it('the Codex usage header', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      const windows = [
        { usedPercent: 62, windowDurationMins: 300, resetsAt: null },
        { usedPercent: 31, windowDurationMins: 10_080, resetsAt: null },
      ]
      writeFileSync(fx.paths.usage, JSON.stringify({ auth: 'chatgpt', buckets: { codex: windows }, updatedAt: new Date().toISOString() }))
      await expectReport(fx, 'usage-header', 0)
    })
  })

  describe('the Registry and the Worktrees', () => {
    it('an unreadable Registry document', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      writeFileSync(join(fx.registry.tasksDir, 'broken-a1b2.json'), '{not json')
      await expectReport(fx, 'registry-unreadable-document', 3)
    })

    it('a Registry document newer than this ccscx', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      writeFileSync(join(fx.registry.tasksDir, 'future-c3d4.json'), JSON.stringify({ ...makeTaskDoc({ id: 'future-c3d4' }), schemaVersion: 2 }))
      await expectReport(fx, 'registry-too-new', 3)
    })

    it('a Registry directory that cannot be read', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      chmodSync(fx.registry.tasksDir, 0o000)
      cleanups.push(() => chmodSync(fx.registry.tasksDir, 0o755))
      await expectReport(fx, 'registry-unreadable-directory', 3)
    })

    it('a Task with a recoveryError', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9', { recoveryError: 'cleanup: the cleanup commit failed' })
      await expectReport(fx, 'recovery-error', 0)
    })

    it('Worktree directories without a record, and a leftover unshare clone', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      const stray = join(fx.paths.worktreesDir, 'old-task-e5f6')
      git(fx.repoDir, 'worktree', 'add', '-q', '-b', 'ccscx/old-task-e5f6', stray, 'HEAD')
      git(fx.repoDir, 'worktree', 'lock', stray)
      mkdirSync(join(fx.paths.worktreesDir, 'leftover-g7h8'))
      mkdirSync(join(fx.paths.worktreesDir, '.unshare-fix-login-k3f9-abc123'))
      await expectReport(fx, 'stray-worktree-directories', 0)
      // The printed commands do what they say.
      git(fx.repoDir, 'worktree', 'unlock', stray)
      git(fx.repoDir, 'worktree', 'remove', stray)
      expect(existsSync(stray)).toBe(false)
    })

    it('a record whose Worktree directory is gone', async () => {
      const fx = await fixture()
      const doc = fx.addTask('fix-login-k3f9')
      rmSync(doc.worktree.path, { recursive: true, force: true })
      await expectReport(fx, 'worktree-record-without-directory', 0)
    })

    it('broken Worktree gitdir links after the repo moved, with the repair command', async () => {
      const fx = await fixture()
      const doc = fx.addTask('fix-login-k3f9')
      const moved = `${fx.repoDir}-moved`
      renameSync(fx.repoDir, moved)
      cleanups.push(() => renameSync(moved, fx.repoDir))
      fx.runFrom(moved)
      await expectReport(fx, 'repo-moved', 3)
      // The printed command repairs it, and then doctor has nothing to say about it.
      git(moved, 'worktree', 'repair', doc.worktree.path)
      const again = await fx.doctor()
      expect(again.code).toBe(0)
      expect(fx.mask(again.stdout)).toContain('ok    worktrees: 1, each with its record and intact git links')
    })
  })

  describe('report-only', () => {
    it('leaves the filesystem and git state as they were, problems and all', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9', { recoveryError: 'reconcile: boom' })
      const gone = fx.addTask('gone-task-a1a1')
      rmSync(gone.worktree.path, { recursive: true, force: true })
      const stray = join(fx.paths.worktreesDir, 'old-task-e5f6')
      git(fx.repoDir, 'worktree', 'add', '-q', '-b', 'ccscx/old-task-e5f6', stray, 'HEAD')
      git(fx.repoDir, 'worktree', 'lock', stray)
      mkdirSync(join(fx.paths.worktreesDir, '.unshare-fix-login-k3f9-abc123'))
      writeFileSync(join(fx.registry.tasksDir, 'broken-a1b2.json'), '{not json')
      writeFileSync(join(fx.repoDir, '.ccscx.json'), '{"retries": 3}\n')
      mkdirSync(join(fx.userHome, '.agents', 'skills', 'pdf'), { recursive: true })
      mkdirSync(fx.paths.runDir, { recursive: true })
      writeFileSync(fx.paths.appServerPid, JSON.stringify(fx.sleeper()))
      writeFileSync(join(fx.paths.runDir, 'supervisor-crashes.json'), JSON.stringify([{ pid: 1, at: Date.now() }]))
      // No Codex home at all: preflight would create it and link the user's login in; doctor must not.
      rmSync(fx.paths.codexHome, { recursive: true })

      const before = snapshot(fx)
      expect((await fx.doctor()).code).toBe(3)
      expect((await fx.doctor('--json')).code).toBe(3)
      expect(snapshot(fx)).toEqual(before)
    })

    it('with a Supervisor running, it starts nothing and changes nothing', async () => {
      const fx = await fixture()
      const { client, sup } = await fx.supervisor()
      const { task } = await client.request<{ task: string }>('launch', { title: 'Fix', prompt: 'Fix it.', checkout: fx.repoDir })
      await vi.waitFor(() => expect(sup.registry.read(task)?.status).toBe('idle'), WAIT)
      const before = snapshot(fx)
      expect((await fx.doctor()).code).toBe(0)
      expect(snapshot(fx)).toEqual(before)
    })

    it('checks the Codex version and config without Codex writing under the ccscx Codex home', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      writeFileSync(join(fx.paths.codexHome, 'config.toml'), 'model = "gpt-5"\n')
      // Like the real binary, it makes and removes its arg0 temp dir and logs under CODEX_HOME at
      // startup; it also says which config it saw (outside every snapshotted dir).
      const seen = join(tempDir('ccscx-seen-'), 'config.toml')
      writeFileSync(
        join(fx.tools, 'codex'),
        [
          '#!/bin/sh',
          'mkdir -p "$CODEX_HOME/tmp/arg0/codex-arg0-$$" && rmdir "$CODEX_HOME/tmp/arg0/codex-arg0-$$"',
          'echo started >> "$CODEX_HOME/logs.txt"',
          `cat "$CODEX_HOME/config.toml" > '${seen}'`,
          `echo '{"appServerVersion":"${CODEX_VERSION}","configRequirements":{"requirements":null}}'`,
          '',
        ].join('\n'),
      )
      const before = snapshot(fx)
      const r = await fx.doctor()
      expect(fx.mask(r.stdout)).toContain('ok    codex version and config: Codex <codex> under <home>/codex-home')
      expect(readFileSync(seen, 'utf8')).toBe('model = "gpt-5"\n')
      expect(snapshot(fx)).toEqual(before)
    })

    it('never starts a Supervisor', async () => {
      const fx = await fixture()
      fx.addTask('fix-login-k3f9')
      await fx.doctor()
      expect(existsSync(fx.paths.supervisorSock)).toBe(false)
      expect(existsSync(fx.paths.supervisorLock)).toBe(false)
    })
  })
})
