// The setup command (spec §5.3, §9.3): run once per Task after the Shared paths and before
// thread/start, outside the sandbox in the Worktree root with the merged environment, its output in
// `setup-<task-id>.log`. A non-zero exit or a timeout fails the Task (`setup`) with the log tail.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { socketInbox } from '../../src/mcp/inbox'
import { git, tempDir } from '../helpers/git'
import { inboxPath, startFakeInbox } from '../helpers/inbox'
import { mcpHarness } from '../helpers/mcp'
import { type TaskHarness, taskHarness } from '../helpers/tasks'

const harnesses: TaskHarness[] = []
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
  for (const h of harnesses.splice(0)) await h.close()
})

async function harness(config: Record<string, unknown>, env?: Record<string, string>) {
  const h = await taskHarness({ env })
  harnesses.push(h)
  writeFileSync(join(h.fx.repoDir, '.ccscx.json'), JSON.stringify(config))
  git(h.fx.repoDir, 'add', '.ccscx.json')
  git(h.fx.repoDir, 'commit', '-q', '-m', 'ccscx config')
  return h
}

async function settled(h: TaskHarness, id: string) {
  await vi.waitFor(() => expect(h.doc(id).status).toMatch(/^(idle|failed)$/), { timeout: 15_000, interval: 10 })
  return h.doc(id)
}

const setupLog = (h: TaskHarness, id: string) => join(h.sup.paths.logsDir, `setup-${id}.log`)

describe('the setup command', () => {
  it('runs in the Worktree root after the Shared paths are linked, with the merged env, and logs to setup-<id>.log', async () => {
    const h = await harness({
      sharedPaths: ['.env'],
      env: { GREETING: 'hello' },
      setup: { command: 'pwd; echo "greeting=$GREETING"; test -L .env && echo linked; echo oops >&2' },
    })
    writeFileSync(join(h.fx.repoDir, '.env'), 'A=1\n')
    const r = await h.launch({ title: 'Setup ok', prompt: 'x' })
    const doc = await settled(h, r.task)
    expect(doc.status).toBe('idle')
    expect(readFileSync(setupLog(h, r.task), 'utf8')).toBe(`${doc.worktree.path}\ngreeting=hello\nlinked\noops\n`)
  })

  it('fails the Task (setup) on a non-zero exit, with the log tail, and never starts Codex', async () => {
    const h = await harness({ setup: { command: 'echo installing; echo "ERR lockfile is out of date" >&2; exit 3' } })
    const r = await h.launch({ title: 'Setup fails', prompt: 'x' })
    const doc = await settled(h, r.task)
    expect(doc.status).toBe('failed')
    expect(doc.failure).toEqual({
      stage: 'setup',
      message: 'setup command `echo installing; echo "ERR lockfile is out of date" >&2; exit 3` exited 3',
      logTail: 'installing\nERR lockfile is out of date',
    })
    expect(doc.codexSessionId).toBeNull()
    // Preflight may have started the app-server at launch, but no thread was ever started.
    expect(h.fake().wire.some((w) => w.dir === 'in' && 'method' in w.msg && w.msg.method === 'thread/start')).toBe(false)
  })

  it('fails the Task (setup) when the command outlives setup.timeoutMinutes', async () => {
    const h = await harness({ setup: { command: 'echo started; exec sleep 30', timeoutMinutes: 1 } })
    const r = await h.launch({ title: 'Setup hangs', prompt: 'x' })
    await vi.waitFor(() => expect(readFileSync(setupLog(h, r.task), 'utf8')).toBe('started\n'), { timeout: 15_000, interval: 10 })
    await h.clock.advanceAsync(60_000)
    const doc = await settled(h, r.task)
    expect(doc.failure).toEqual({ stage: 'setup', message: 'setup command `echo started; exec sleep 30` timed out after 1 min', logTail: 'started' })
  })

  it('runs through $SHELL -lc when shell is "login"', async () => {
    const bin = tempDir('ccscx-shell-')
    const shell = join(bin, 'login-shell')
    writeFileSync(shell, `#!/bin/sh\necho "argv: $*"\nexec /bin/sh -c "$2"\n`)
    chmodSync(shell, 0o755)
    const h = await harness({ shell: 'login', setup: { command: 'echo via-login' } }, { SHELL: shell })
    const r = await h.launch({ title: 'Login shell', prompt: 'x' })
    await settled(h, r.task)
    expect(readFileSync(setupLog(h, r.task), 'utf8')).toBe('argv: -lc echo via-login\nvia-login\n')
  })

  it("pushes `failed` to the owner's inbox with the stage, the message and the log tail", async () => {
    const h = await harness({ setup: { command: 'echo "ERR lockfile is out of date" >&2; exit 1' } })
    const path = inboxPath()
    const inbox = await startFakeInbox(path)
    const m = await mcpHarness(h, { inbox: socketInbox(path, 'tok-1', h.clock) })
    cleanups.push(() => m.close(), () => inbox.close())
    const r = await m.call<{ task: string }>('launch', { title: 'Fix login redirect', prompt: 'x' })
    await vi.waitFor(() => expect(inbox.contents()).toHaveLength(1), { timeout: 15_000, interval: 10 })
    expect(inbox.contents()[0]).toBe(
      [
        `[ccscx] Task ${r.task} "Fix login redirect" failed: the setup command failed, so Codex never started.`,
        'setup command `echo "ERR lockfile is out of date" >&2; exit 1` exited 1',
        'ERR lockfile is out of date',
        `→ cleanup(task=${r.task}) removes the Worktree. Fix the setup, then launch again`,
      ].join('\n'),
    )
  })

  it('runs nothing without a setup command', async () => {
    const h = await harness({})
    mkdirSync(h.sup.paths.logsDir, { recursive: true })
    const r = await h.launch({ title: 'No setup', prompt: 'x' })
    expect((await settled(h, r.task)).status).toBe('idle')
    expect(existsSync(setupLog(h, r.task))).toBe(false)
  })
})
