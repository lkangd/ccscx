// The human CLI's first commands (spec §12): `launch` (an unowned Task), `list`, `show`, `path`,
// with `--json`, `-C`, `<task>` resolution, CLI-form hints and exit codes. Read-only commands never
// start a Supervisor.
import { existsSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ccscxPaths, registryDir } from '../../src/core/paths'
import { Registry } from '../../src/registry/store'
import { cli } from '../helpers/cli'
import { tempDir } from '../helpers/git'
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
    await vi.waitFor(() => expect(h.doc(id!).status).toBe('idle'), { timeout: 5_000, interval: 10 })

    const list = await cli(env, ['list', ...C])
    expect(list).toMatchObject({ code: 0, stdout: `${id} · idle · turn 1 · owner: nobody\n` })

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
    await vi.waitFor(() => expect(h.doc(r.json().task).turns[0]?.prompt).toBe('Do the thing.\n'), { timeout: 5_000, interval: 10 })
  })
})

describe('ccscx errors', () => {
  it('prints the CLI form of the hint, and --json the error object, exit 1', async () => {
    const fx = await supervisorFixture()
    const human = await cli(fx.env, ['show', 'nope', '-C', fx.repoDir])
    expect(human).toMatchObject({ code: 1, stdout: '', stderr: 'ccscx: no Task "nope" in this repo\n→ ccscx list lists every Task\n' })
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
    expect(outside.stderr).toMatch(/^ccscx: not inside a git repo/)
  })
})

describe('read-only commands with no Supervisor running', () => {
  it('read the Registry and never start one', async () => {
    const fx = await supervisorFixture()
    const env = { ...fx.env }
    const reg = new Registry(registryDir(fx.repo.identity, fx.homeInfo))
    reg.write(makeTaskDoc({ id: 'old-task-k3f9', ownerId: 'someone', status: 'idle' }))
    reg.write(makeTaskDoc({ id: 'gone-task-p2xa', status: 'cleaned-up' }))

    const list = await cli(env, ['list', '-C', fx.repoDir])
    expect(list).toMatchObject({ code: 0, stdout: 'old-task-k3f9 · idle · turn - · owner: gone\n' })
    expect((await cli(env, ['list', '--all', '-C', fx.repoDir])).stdout).toContain('gone-task-p2xa · cleaned-up')
    const show = await cli(env, ['show', 'old', '--json', '-C', fx.repoDir])
    expect(show.json()).toMatchObject({ task: 'old-task-k3f9', status: 'idle', attached: false })
    expect(existsSync(ccscxPaths(fx.homeInfo.home, fx.repo.hash).supervisorSock)).toBe(false)
    expect(existsSync(ccscxPaths(fx.homeInfo.home, fx.repo.hash).supervisorLock)).toBe(false)
  })
})
