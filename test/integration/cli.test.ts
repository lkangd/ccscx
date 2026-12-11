// The human CLI's first commands (spec §12): `launch` (an unowned Task), `list`, `show`, `path`,
// with `--json`, `-C`, `<task>` resolution, CLI-form hints and exit codes. Read-only commands never
// start a Supervisor.
import { existsSync, rmSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ccscxPaths, registryDir } from '../../src/core/paths'
import { Registry } from '../../src/registry/store'
import { cli } from '../helpers/cli'
import { defineScript } from '../fake-app-server/fake'
import { tempDir } from '../helpers/git'
import { ManualClock } from '../helpers/manual-clock'
import { supervisorFixture } from '../helpers/supervisor'
import { makeTaskDoc } from '../helpers/task-doc'
import { type TaskHarness, taskHarness } from '../helpers/tasks'

const harnesses: TaskHarness[] = []
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.close()
})

describe('ccscx launch, list, show, path through a running Supervisor', () => {
  it('launches an unowned Task and finds it again by id prefix', async () => {
    const h = await taskHarness()
    harnesses.push(h)
    const env = h.fx.env
    const C = ['-C', h.fx.repoDir]

    const launched = await cli(env, ['launch', ...C, '--title', 'Tidy the docs', '--network', 'off', 'Tidy them.'])
    expect(launched.code).toBe(0)
    const id = /^(tidy-the-docs-[a-z0-9]{4}) starting on ccscx\/\1 \(base main @ [0-9a-f]{7}\)$/m.exec(launched.stdout)?.[1]
    expect(id).toBeTruthy()
    expect(launched.stdout).toContain(`→ ccscx show ${id}`)
    expect(h.doc(id!).ownerId).toBeNull()
    await vi.waitFor(() => expect(h.doc(id!).status).toBe('idle'), { timeout: 15_000, interval: 10 })

    h.clock.advance(3 * 60_000)
    const list = await cli(env, ['list', ...C], { clock: h.clock })
    // Spec §12: the status() columns, then the branch and the Task's age.
    expect(list).toMatchObject({ code: 0, stdout: `${id} · idle · turn 1 · owner: nobody · ccscx/${id} · age 3 min\n` })

    const show = await cli(env, ['show', id!.slice(0, 'tidy-the'.length), ...C])
    expect(show.code).toBe(0)
    expect(show.stdout).toContain(`${id} "Tidy the docs" · idle`)
    expect(show.stdout).toMatch(/^diff: git diff [0-9a-f]{7}\.\.\.ccscx\/tidy-the-docs-/m)
    expect(show.stdout).toContain('last turn: 1 completed · no commit')

    const path = await cli(env, ['path', id!, ...C])
    expect(path).toMatchObject({ code: 0, stdout: `${h.doc(id!).worktree.path}\n` })
    expect((await cli(env, ['path', id!, '--json'], { cwd: h.fx.repoDir })).json()).toEqual({ task: id, worktree: h.doc(id!).worktree.path })
  })

  it('reads the prompt from stdin with -', async () => {
    const h = await taskHarness()
    harnesses.push(h)
    const r = await cli(h.fx.env, ['launch', '--title', 'From stdin', '-', '--json'], { cwd: h.fx.repoDir, stdin: 'Do the thing.\n' })
    expect(r.code).toBe(0)
    await vi.waitFor(() => expect(h.doc(r.json().task).turns[0]?.prompt).toBe('Do the thing.\n'), { timeout: 15_000, interval: 10 })
  })

  it('show prints the Codex resume command, with a warning while the Turn runs', async () => {
    const h = await taskHarness({ script: defineScript({ onTurn: async (turn) => void (await turn.waitFor('go')) }) })
    harnesses.push(h)
    const { task } = await h.launch({ title: 'Resume me', prompt: 'Do it.' })
    await vi.waitFor(() => expect(h.doc(task).turns[0]?.codexTurnId).toBeTruthy(), { timeout: 15_000, interval: 10 })
    const session = h.doc(task).codexSessionId!
    const resume = `resume: CODEX_HOME=${h.fx.homeInfo.home}/codex-home ${h.fx.env.CCSCX_CODEX_PATH} resume ${session}`

    const running = await cli(h.fx.env, ['show', task, '-C', h.fx.repoDir])
    expect(running.stdout).toContain(`${resume}\nwarning: turn 1 is running; resuming the session in Codex now would compete with it (ccscx interrupt ${task} first)\n`)

    h.fake().release('go')
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), { timeout: 15_000, interval: 10 })
    const idle = await cli(h.fx.env, ['show', task, '-C', h.fx.repoDir])
    expect(idle.stdout).toContain(`${resume}\n`)
    expect(idle.stdout).not.toContain('warning:')
  })
})

describe('ccscx errors', () => {
  it('prints the CLI form of the hint, and --json the error object, exit 1', async () => {
    const fx = await supervisorFixture()
    const human = await cli(fx.env, ['show', 'nope', '-C', fx.repoDir])
    expect(human).toMatchObject({ code: 1, stdout: '', stderr: 'ccscx: unknown-task: no Task "nope" in this repo\n→ ccscx list lists every Task\n' })
    const json = await cli(fx.env, ['show', 'nope', '--json', '-C', fx.repoDir])
    expect(json.code).toBe(1)
    expect(json.json()).toEqual({ error: 'unknown-task', message: 'no Task "nope" in this repo', hint: 'ccscx list lists every Task' })
  })

  it('fails an ambiguous prefix with the matches', async () => {
    const fx = await supervisorFixture()
    const reg = new Registry(registryDir(fx.repo.identity, fx.homeInfo))
    reg.write(makeTaskDoc({ id: 'fix-login-aaaa' }))
    reg.write(makeTaskDoc({ id: 'fix-login-bbbb' }))
    const r = await cli(fx.env, ['path', 'fix-login', '--json', '-C', fx.repoDir])
    expect(r.code).toBe(1)
    expect(r.json()).toEqual({ error: 'ambiguous-task', message: '"fix-login" matches 2 Tasks: fix-login-aaaa, fix-login-bbbb' })
  })

  it('exits 2 on a usage error and 1 outside a repo', async () => {
    const fx = await supervisorFixture()
    const noTitle = await cli(fx.env, ['launch', 'text', '-C', fx.repoDir])
    expect(noTitle.code).toBe(2)
    expect(noTitle.stderr).toContain('ccscx launch: needs --title\nUsage: ccscx launch --title <t>')
    expect((await cli(fx.env, ['list', '--bogus', '-C', fx.repoDir])).code).toBe(2)
    expect((await cli(fx.env, ['launch', '--network', 'maybe', '--title', 't', 'x', '-C', fx.repoDir])).code).toBe(2)
    const outside = await cli(fx.env, ['list', '-C', tempDir()])
    expect(outside.code).toBe(1)
    expect(outside.stderr).toMatch(/^ccscx: not-a-repo: not inside a git repo/)
  })

  it('the first send after the Worktree was deleted prints worktree-missing, exit 1', async () => {
    const h = await taskHarness()
    harnesses.push(h)
    const { task, branch } = await h.launch({ title: 'Add feature', prompt: 'Add it.' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), { timeout: 15_000, interval: 10 })
    rmSync(h.doc(task).worktree.path, { recursive: true, force: true })

    const r = await cli(h.fx.env, ['send', task, 'Now polish it.', '-C', h.fx.repoDir])
    expect(r.code).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).toMatch(
      new RegExp(`^ccscx: worktree-missing: Task ${task} failed: .*; its work is on ${branch}\\n→ ccscx cleanup ${task} removes it\\n$`),
    )
  })

  it('every error path prints its code before the message', async () => {
    const h = await taskHarness()
    harnesses.push(h)
    const C = ['-C', h.fx.repoDir]
    const reg = new Registry(registryDir(h.fx.repo.identity, h.fx.homeInfo))
    reg.write(makeTaskDoc({ id: 'fix-login-aaaa' }))
    reg.write(makeTaskDoc({ id: 'fix-login-bbbb' }))
    const ambiguous = await cli(h.fx.env, ['path', 'fix-login', ...C])
    expect(ambiguous).toMatchObject({ code: 1, stderr: 'ccscx: ambiguous-task: "fix-login" matches 2 Tasks: fix-login-aaaa, fix-login-bbbb\n' })

    const outside = await cli(h.fx.env, ['list', '-C', tempDir()])
    expect(outside.code).toBe(1)
    expect(outside.stderr).toMatch(/^ccscx: not-a-repo: not inside a git repo: /)

    const { task } = await h.launch({ title: 'Fix login redirect', prompt: 'Fix the loop.' })
    await vi.waitFor(() => expect(h.doc(task).status).toBe('idle'), { timeout: 15_000, interval: 10 })
    const idle = await cli(h.fx.env, ['interrupt', task, '--yes', ...C])
    expect(idle).toMatchObject({ code: 1, stdout: '', stderr: `ccscx: no-active-turn: Task ${task} has no active Turn (status: idle)\n` })
    // --json is unchanged: the code stays in its own field.
    const json = await cli(h.fx.env, ['interrupt', task, '--yes', '--json', ...C])
    expect(json.json()).toEqual({ error: 'no-active-turn', message: `Task ${task} has no active Turn (status: idle)` })
  })
})

describe('read-only commands with no Supervisor running', () => {
  it('read the Registry and never start one', async () => {
    const fx = await supervisorFixture()
    const env = { ...fx.env }
    const reg = new Registry(registryDir(fx.repo.identity, fx.homeInfo))
    reg.write(makeTaskDoc({ id: 'old-task-k3f9', ownerId: 'someone', status: 'idle' }))
    reg.write(makeTaskDoc({ id: 'gone-task-p2xa', status: 'cleaned-up' }))

    const list = await cli(env, ['list', '-C', fx.repoDir], { clock: new ManualClock(Date.parse('2026-01-01T02:05:00Z')) })
    expect(list).toMatchObject({ code: 0, stdout: 'old-task-k3f9 · idle · turn - · owner: gone · ccscx/old-task-k3f9 · age 2 h 5 min\n' })
    expect((await cli(env, ['list', '--all', '-C', fx.repoDir])).stdout).toContain('gone-task-p2xa · cleaned-up')
    const show = await cli(env, ['show', 'old', '--json', '-C', fx.repoDir])
    expect(show.json()).toMatchObject({ task: 'old-task-k3f9', status: 'idle', attached: false })
    const tail = await cli(env, ['tail', '--json', '-C', fx.repoDir])
    expect(tail.code).toBe(0)
    expect(JSON.parse(tail.stdout.split('\n')[0]!)).toMatchObject({ task: 'old-task-k3f9', verb: 'launched' })
    expect((await cli(env, ['logs', 'old-task-k3f9', '-C', fx.repoDir])).code).toBe(0)
    expect(existsSync(ccscxPaths(fx.homeInfo.home, fx.repo.hash).supervisorSock)).toBe(false)
    expect(existsSync(ccscxPaths(fx.homeInfo.home, fx.repo.hash).supervisorLock)).toBe(false)
  })
})
