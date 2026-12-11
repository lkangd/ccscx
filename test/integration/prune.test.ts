// `ccscx prune` (spec §12): through the Supervisor, it removes `cleaned-up` records, their Codex
// rollouts in the ccscx Codex home and installed Codex versions other than the pin and any still in
// use. It never touches live Tasks, branches, logs or `~/.codex`. `--dry-run` changes nothing; it
// confirms on a TTY and otherwise needs `--yes`.
import { type ChildProcess, spawn } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CODEX_VERSION } from '../../src/codex/pin'
import { ccscxPaths, registryDir } from '../../src/core/paths'
import { run } from '../../src/dispatch'
import { cli } from '../helpers/cli'
import { git } from '../helpers/git'
import { type TaskHarness, taskHarness } from '../helpers/tasks'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const WAIT = { timeout: 15_000, interval: 10 }
const DAY = 24 * 3_600_000

async function harness(): Promise<TaskHarness> {
  const h = await taskHarness()
  cleanups.push(() => h.close())
  return h
}

const ccscx = (h: TaskHarness, ...args: string[]) => cli(h.fx.env, [...args, '-C', h.fx.repoDir])

async function idleTask(h: TaskHarness, title: string): Promise<string> {
  const { task } = await h.launch({ title, prompt: 'Do it.' })
  await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), WAIT)
  return task
}

/** A rollout as Codex names it, under `<codexHome>/sessions/YYYY/MM/DD/`. */
function rollout(codexHome: string, session: string): string {
  const dir = join(codexHome, 'sessions', '2026', '01', '01')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `rollout-2026-01-01T00-00-00-${session}.jsonl`)
  writeFileSync(file, '{}\n')
  return file
}

/** An installed Codex version: `<home>/codex/<v>/bin/codex`. */
function installed(home: string, version: string, script = '#!/bin/sh\nexit 0\n'): string {
  const bin = join(home, 'codex', version, 'bin', 'codex')
  mkdirSync(join(bin, '..'), { recursive: true })
  writeFileSync(bin, script)
  chmodSync(bin, 0o755)
  return bin
}

/** Every path (with its size) under a directory, symlinks not followed. */
function tree(dir: string, skip: string[] = []): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name)
      if (skip.includes(p)) continue
      const st = lstatSync(p)
      out.push(`${p} ${st.isDirectory() ? 'dir' : st.size}`)
      if (st.isDirectory()) walk(p)
    }
  }
  walk(dir)
  return out
}

/**
 * Two cleaned-up Tasks (one a week ago), a live one, rollouts for all three in the ccscx Codex
 * home, one in the user's `~/.codex`, and Codex versions: the pin, a stale one and one in use.
 */
async function scenario() {
  const h = await harness()
  const paths = ccscxPaths(h.fx.homeInfo.home, h.fx.repo.hash)
  const old = await idleTask(h, 'Old work')
  await h.client.request('cleanup', { task: old })
  h.clock.advance(7 * DAY)
  const recent = await idleTask(h, 'Recent work')
  await h.client.request('cleanup', { task: recent })
  const live = await idleTask(h, 'Live work')
  const session = (id: string) => h.doc(id).codexSessionId!
  const rollouts = { old: rollout(paths.codexHome, session(old)), recent: rollout(paths.codexHome, session(recent)), live: rollout(paths.codexHome, session(live)) }
  const userRollout = rollout(join(h.fx.env.HOME!, '.codex'), session(old))
  installed(paths.home, CODEX_VERSION)
  installed(paths.home, '0.150.0')
  const busyBin = installed(paths.home, '0.160.0', '#!/bin/sh\nsleep 30\n')
  const busy: ChildProcess = spawn(busyBin, ['app-server'], { stdio: 'ignore' })
  cleanups.push(() => void busy.kill('SIGKILL'))
  await vi.waitFor(() => expect(busy.pid).toBeTruthy(), WAIT)
  mkdirSync(paths.logsDir, { recursive: true })
  writeFileSync(join(paths.logsDir, `setup-${old}.log`), 'setup ran\n')
  const registry = join(registryDir(h.fx.repo.identity, h.fx.homeInfo), 'tasks')
  /** Everything prune could touch, apart from the Supervisor's run dir. */
  const state = () => ({
    home: tree(paths.home, [paths.runDir]),
    userCodex: tree(join(h.fx.env.HOME!, '.codex')),
    registry: tree(registry),
    refs: git(h.fx.repoDir, 'for-each-ref', '--format=%(refname) %(objectname)'),
  })
  return { h, paths, old, recent, live, rollouts, userRollout, registry, state }
}

describe('prune', () => {
  it('--dry-run lists what it would remove and changes nothing', async () => {
    const { h, old, recent, rollouts, state } = await scenario()
    const before = state()
    const r = await ccscx(h, 'prune', '--dry-run', '--json')
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
    expect(r.json()).toEqual({
      dryRun: true,
      records: [old, recent].sort(),
      rollouts: [rollouts.old, rollouts.recent].sort(),
      codexVersions: ['0.150.0'],
    })
    expect(state()).toEqual(before)

    const human = await ccscx(h, 'prune', '--dry-run')
    expect(human.stdout).toBe(
      [
        `would remove 2 cleaned-up records: ${[old, recent].sort().join(', ')}`,
        `would remove 2 Codex rollouts`,
        `would remove 1 Codex version: 0.150.0`,
        '',
      ].join('\n'),
    )
    expect(state()).toEqual(before)
  })

  it('--yes removes them and never touches live Tasks, branches, logs or ~/.codex', async () => {
    const { h, paths, old, recent, live, rollouts, userRollout, registry, state } = await scenario()
    const before = state()
    const r = await ccscx(h, 'prune', '--yes')
    expect(r.code).toBe(0)
    expect(r.stdout).toBe(
      [`removed 2 cleaned-up records: ${[old, recent].sort().join(', ')}`, `removed 2 Codex rollouts`, `removed 1 Codex version: 0.150.0`, ''].join('\n'),
    )

    expect(readdirSync(registry)).toEqual([`${live}.json`])
    expect(h.doc(live).status).toBe('idle')
    expect(existsSync(rollouts.old)).toBe(false)
    expect(existsSync(rollouts.recent)).toBe(false)
    expect(existsSync(rollouts.live)).toBe(true)
    expect(existsSync(userRollout)).toBe(true)
    expect(readdirSync(join(paths.home, 'codex')).sort()).toEqual(['0.160.0', CODEX_VERSION].sort())
    const after = state()
    expect(after.refs).toBe(before.refs)
    expect(after.userCodex).toEqual(before.userCodex)
    expect(after.home.filter((l) => l.startsWith(paths.logsDir))).toEqual(before.home.filter((l) => l.startsWith(paths.logsDir)))
    expect(after.home.filter((l) => l.startsWith(paths.worktreesDir))).toEqual(before.home.filter((l) => l.startsWith(paths.worktreesDir)))

    expect((await ccscx(h, 'prune', '--yes')).stdout).toBe('nothing to prune\n')
  })

  it('--older-than keeps records cleaned up more recently', async () => {
    const { h, old, recent } = await scenario()
    const r = await ccscx(h, 'prune', '--older-than', '3d', '--yes', '--json')
    expect(r.json()).toMatchObject({ dryRun: false, records: [old] })
    expect(h.doc(recent).status).toBe('cleaned-up')
    expect((await ccscx(h, 'prune', '--older-than', 'soon')).code).toBe(2)
  })

  it('needs --yes off a terminal, and asks on one', async () => {
    const { h, old, recent, state } = await scenario()
    const before = state()
    const refused = await ccscx(h, 'prune')
    expect(refused.code).toBe(1)
    expect(refused.stderr).toBe(
      `ccscx: needs-confirmation: prune would remove 2 cleaned-up records, 2 Codex rollouts and 1 Codex version; off a terminal it needs --yes\n→ ccscx prune --yes\n`,
    )
    expect(state()).toEqual(before)

    const tty = async (answer: string) => {
      const stdin = Object.assign(new PassThrough(), { isTTY: true })
      let stdout = ''
      let stderr = ''
      const code = run(['prune', '-C', h.fx.repoDir], {
        stdout: { write: (s: string) => (stdout += s) },
        stderr: { write: (s: string) => (stderr += s) },
        env: h.fx.env,
        stdin,
      })
      await vi.waitFor(() => expect(stderr).toContain('Go ahead? [y/N] '), WAIT)
      stdin.write(`${answer}\n`)
      return { code: await code, stdout, stderr }
    }
    const no = await tty('n')
    expect(no.code).toBe(1)
    expect(no.stderr).toContain(`will remove 2 cleaned-up records: ${[old, recent].sort().join(', ')}`)
    expect(state()).toEqual(before)
    const yes = await tty('y')
    expect(yes.code).toBe(0)
    expect(yes.stdout).toContain('removed 2 cleaned-up records')
  })
})
