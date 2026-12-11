// The bundled `ccscx.js mcp` as Claude Code runs it: stdio MCP, the shim written on start, the
// Supervisor spawned on the first tool call, and the `finished` push posted to the inbox socket
// named by CLAUDE_CODE_MESSAGING_SOCKET.
import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ccscxPaths } from '../../src/core/paths'
import { resolveRepo } from '../../src/core/repo'
import { VERSION } from '../../src/version'
import { bundlePath, bundleScript } from '../helpers/bundle'
import { git, makeRepo, shortTempDir, tempDir } from '../helpers/git'
import { type FakeInbox, inboxPath, startFakeInbox } from '../helpers/inbox'

let fakeBin: string
let fakeScript: string
beforeAll(async () => {
  fakeBin = await bundleScript(fileURLToPath(new URL('../fake-app-server/bin.ts', import.meta.url)))
  fakeScript = await bundleScript(fileURLToPath(new URL('./fixtures/fake-script-commit.ts', import.meta.url)))
})

const pids = new Set<number>()
const children: ChildProcessWithoutNullStreams[] = []
const inboxes: FakeInbox[] = []
afterEach(async () => {
  for (const c of children.splice(0)) c.kill('SIGKILL')
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // gone
    }
  }
  pids.clear()
  for (const i of inboxes.splice(0)) await i.close()
})

function startMcp(cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [bundlePath, 'mcp'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
  children.push(child)
  let buf = ''
  let seq = 0
  const pending = new Map<number, (r: unknown) => void>()
  child.stdout.setEncoding('utf8').on('data', (d: string) => {
    buf += d
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const msg = JSON.parse(buf.slice(0, i)) as { id: number; result: unknown }
      buf = buf.slice(i + 1)
      pending.get(msg.id)?.(msg.result)
    }
  })
  const rpc = <T>(method: string, params: unknown) =>
    new Promise<T>((resolve) => {
      const id = ++seq
      pending.set(id, resolve as (r: unknown) => void)
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  return { child, rpc }
}

describe('ccscx.js mcp', () => {
  it('serves the tools over stdio, writes the shim, and posts the finished push to the inbox', async () => {
    const repoDir = makeRepo()
    git(repoDir, 'config', 'user.name', 'Repo Person')
    git(repoDir, 'config', 'user.email', 'repo.person@example.invalid')
    const home = shortTempDir()
    const bin = tempDir()
    const wrapper = join(bin, 'codex')
    writeFileSync(wrapper, `#!/bin/sh\nCCSCX_FAKE_SCRIPT='${fakeScript}' exec '${process.execPath}' '${fakeBin}' "$@"\n`)
    chmodSync(wrapper, 0o755)
    const inbox = await startFakeInbox(inboxPath())
    inboxes.push(inbox)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CCSCX_HOME: home,
      CCSCX_CODEX_PATH: wrapper,
      CLAUDE_CODE_MESSAGING_SOCKET: inbox.path,
      CLAUDE_CODE_MESSAGING_TOKEN: 'tok-9',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    }
    delete env.CCSCX_TEST_TIMINGS
    delete env.CCSCX_TEST_CRASH_AT
    const paths = ccscxPaths(home, (await resolveRepo(repoDir)).hash)

    const { rpc } = startMcp(repoDir, env)
    const init = await rpc<{ serverInfo: { name: string; version: string }; protocolVersion: string }>('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '0' },
    })
    expect(init.serverInfo).toEqual({ name: 'ccscx', version: VERSION })
    expect(init.protocolVersion).toBe('2025-06-18')

    const shim = join(home, 'bin', 'ccscx')
    expect(readFileSync(shim, 'utf8')).toContain(`# ccscx-shim version=${VERSION}`)

    const r = await rpc<{ structuredContent: { task: string } }>('tools/call', { name: 'launch', arguments: { title: 'Process push', prompt: 'Write it.' } })
    const task = r.structuredContent.task
    expect(task).toMatch(/^process-push-[a-z0-9]{4}$/)
    pids.add((JSON.parse(readFileSync(paths.supervisorLock, 'utf8')) as { pid: number }).pid)

    await vi.waitFor(() => expect(inbox.posts).toHaveLength(1), { timeout: 30_000, interval: 50 })
    if (existsSync(paths.appServerPid)) pids.add((JSON.parse(readFileSync(paths.appServerPid, 'utf8')) as { pid: number }).pid)
    expect(inbox.posts[0]!.auth).toBe('tok-9')
    const branch = `ccscx/${task}`
    const base = git(repoDir, 'rev-parse', 'HEAD').slice(0, 7)
    const commit = git(repoDir, 'rev-parse', branch).slice(0, 7)
    expect(inbox.posts[0]!.content).toBe([
      `[ccscx] Task ${task} "Process push" finished: turn 1 completed · commit ${commit} on ${branch}`,
      'Summary: Wrote the turn file.',
      'Files: turn-1.txt (+1 −0)',
      'Task is idle.',
      `→ review this turn: git diff ${base}..${commit} · whole task: git diff ${base}...${branch} · continue: send(task=${task}, prompt=…) · done (after merging): cleanup(task=${task})`,
    ].join('\n'))

    // The shim runs this bundle: the human CLI sees the Task, through the running Supervisor.
    const list = execFileSync(shim, ['list', '-C', repoDir], { env, encoding: 'utf8' })
    expect(list).toMatch(new RegExp(`^${task} · idle · turn 1 · owner: attached · ccscx/${task} · age \\d+ s\n$`))
    expect(existsSync(join(paths.logsDir, 'supervisor.log'))).toBe(true)
    const mcpLog = readdirSync(paths.logsDir).find((f) => /^mcp-\d+\.log$/.test(f))
    expect(readFileSync(join(paths.logsDir, mcpLog!), 'utf8')).toContain('"event":"inbox.posted"')
  })
})
