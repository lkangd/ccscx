// `ccscx logs [task] [--follow] [--level] [--since] [--raw] [--all-sources]` (spec §2.5, §12): it
// pretty-prints `supervisor.log`; given a Task it filters to it and includes `setup-<task>.log`;
// MCP and app-server logs only with `--all-sources`. Read-only: it never starts a Supervisor.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { ccscxPaths } from '../../src/core/paths'
import { run } from '../../src/dispatch'
import { cli } from '../helpers/cli'
import { supervisorFixture } from '../helpers/supervisor'

type Line = Record<string, unknown>

const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()

function entry(msAgo: number, level: string, component: string, event: string, taskId: string | null, more: Line = {}): Line {
  return { ts: at(msAgo), level, component, event, taskId, codexSessionId: null, turnId: null, ...more }
}

const jsonl = (lines: Line[]) => lines.map((l) => `${JSON.stringify(l)}\n`).join('')

/** A logs dir with a rotated supervisor log, an MCP log, the app-server's stderr and one setup log. */
async function logsFixture() {
  const fx = await supervisorFixture()
  const paths = ccscxPaths(fx.homeInfo.home, fx.repo.hash)
  mkdirSync(paths.logsDir, { recursive: true })
  const older = [entry(3 * 3_600_000, 'info', 'supervisor', 'supervisor.start', null, { version: '0.1.0' })]
  const current = [
    entry(30 * 60_000, 'info', 'supervisor', 'task.created', 'fix-login-k3f9', { branch: 'ccscx/fix-login-k3f9', promptLength: 12 }),
    entry(20 * 60_000, 'debug', 'supervisor', 'turn.started', 'fix-login-k3f9', { n: 1, kind: 'initial' }),
    entry(10 * 60_000, 'warn', 'supervisor', 'push.parked', 'other-task-a1b2', { kind: 'finished' }),
    entry(5 * 60_000, 'error', 'supervisor', 'task.failed', 'fix-login-k3f9', { stage: 'setup', message: 'setup command `npm ci` exited 1' }),
  ]
  const mcp = [entry(15 * 60_000, 'info', 'mcp', 'tool.call', 'fix-login-k3f9', { tool: 'status' })]
  writeFileSync(join(paths.logsDir, 'supervisor.log.1'), jsonl(older))
  writeFileSync(join(paths.logsDir, 'supervisor.log'), jsonl(current))
  writeFileSync(join(paths.logsDir, 'mcp-4242.log'), jsonl(mcp))
  writeFileSync(join(paths.logsDir, 'app-server.log'), 'codex: listening\n')
  writeFileSync(join(paths.logsDir, 'setup-fix-login-k3f9.log'), 'npm ERR! missing script\n')
  const ccscx = (...args: string[]) => cli(fx.env, ['logs', ...args, '-C', fx.repoDir])
  return { fx, paths, older, current, mcp, ccscx }
}

/** Output lines with the leading `HH:MM:SS.mmm` masked. */
const masked = (out: string) =>
  out
    .trim()
    .split('\n')
    .map((l) => l.replace(/^\d\d:\d\d:\d\d\.\d\d\d /, 'T '))

describe('logs', () => {
  it('pretty-prints supervisor.log, rotated files first, and leaves the other sources out', async () => {
    const { fx, paths, ccscx } = await logsFixture()
    const r = await ccscx()
    expect(r.code).toBe(0)
    expect(masked(r.stdout)).toEqual([
      'T info  supervisor supervisor.start version=0.1.0',
      'T info  supervisor task.created task=fix-login-k3f9 branch=ccscx/fix-login-k3f9 promptLength=12',
      'T debug supervisor turn.started task=fix-login-k3f9 n=1 kind=initial',
      'T warn  supervisor push.parked task=other-task-a1b2 kind=finished',
      'T error supervisor task.failed task=fix-login-k3f9 stage=setup message="setup command `npm ci` exited 1"',
    ])
    expect(existsSync(paths.supervisorSock)).toBe(false)
    expect(existsSync(paths.supervisorLock)).toBe(false)
    void fx
  })

  it('given a Task, filters to it and includes its setup log', async () => {
    const { ccscx } = await logsFixture()
    const r = await ccscx('fix-login-k3f9')
    expect(masked(r.stdout)).toEqual([
      'T info  supervisor task.created branch=ccscx/fix-login-k3f9 promptLength=12',
      'T debug supervisor turn.started n=1 kind=initial',
      'T error supervisor task.failed stage=setup message="setup command `npm ci` exited 1"',
      'setup-fix-login-k3f9.log: npm ERR! missing script',
    ])
  })

  it('filters by --level and --since', async () => {
    const { ccscx } = await logsFixture()
    expect(masked((await ccscx('--level', 'warn')).stdout)).toEqual([
      'T warn  supervisor push.parked task=other-task-a1b2 kind=finished',
      'T error supervisor task.failed task=fix-login-k3f9 stage=setup message="setup command `npm ci` exited 1"',
    ])
    expect(masked((await ccscx('--since', '15m')).stdout)).toEqual([
      'T warn  supervisor push.parked task=other-task-a1b2 kind=finished',
      'T error supervisor task.failed task=fix-login-k3f9 stage=setup message="setup command `npm ci` exited 1"',
    ])
    expect((await ccscx('--level', 'loud')).code).toBe(2)
    expect((await ccscx('--since', 'yesterday')).code).toBe(2)
  })

  it('--raw prints the JSONL untouched, and --all-sources adds the MCP and app-server logs', async () => {
    const { ccscx, current, mcp } = await logsFixture()
    const raw = await ccscx('fix-login-k3f9', '--raw')
    expect(raw.stdout).toBe(jsonl([current[0]!, current[1]!, current[3]!]) + 'npm ERR! missing script\n')

    const all = masked((await ccscx('--all-sources', '--since', '25m')).stdout)
    expect(all).toEqual([
      'T debug supervisor turn.started task=fix-login-k3f9 n=1 kind=initial',
      'T info  mcp tool.call task=fix-login-k3f9 tool=status',
      'T warn  supervisor push.parked task=other-task-a1b2 kind=finished',
      'T error supervisor task.failed task=fix-login-k3f9 stage=setup message="setup command `npm ci` exited 1"',
      'app-server.log: codex: listening',
    ])
    void mcp
  })

  it('--follow prints lines as they are appended, until ^C', async () => {
    const { fx, paths } = await logsFixture()
    const ac = new AbortController()
    let stdout = ''
    const done = run(['logs', 'fix-login-k3f9', '-f', '-C', fx.repoDir], {
      stdout: { write: (s: string) => (stdout += s) },
      stderr: { write: () => {} },
      env: fx.env,
      stdin: new PassThrough(),
      signal: ac.signal,
    })
    await vi.waitFor(() => expect(stdout).toContain('missing script'), { timeout: 15_000, interval: 10 })
    appendFileSync(join(paths.logsDir, 'supervisor.log'), jsonl([entry(0, 'info', 'supervisor', 'turn.ended', 'fix-login-k3f9', { n: 1 })]))
    appendFileSync(join(paths.logsDir, 'supervisor.log'), jsonl([entry(0, 'info', 'supervisor', 'turn.ended', 'someone-else', { n: 1 })]))
    appendFileSync(join(paths.logsDir, 'setup-fix-login-k3f9.log'), 'retrying\n')
    await vi.waitFor(() => expect(stdout).toContain('setup-fix-login-k3f9.log: retrying'), { timeout: 15_000, interval: 10 })
    await vi.waitFor(() => expect(masked(stdout)).toContain('T info  supervisor turn.ended n=1'), { timeout: 15_000, interval: 10 })
    ac.abort()
    expect(await done).toBe(0)
    expect(stdout).not.toContain('someone-else')
  })
})
