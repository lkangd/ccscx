// `ccscx.js mcp`: the stdio MCP server Claude Code starts from the plugin's .mcp.json. It writes the
// CLI shim, generates its ownerId, and serves until stdin closes. stdout carries only MCP messages;
// logs go to `logs/<repo-hash>/mcp-<pid>.log`.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { systemClock } from '../core/clock'
import { createLogger, fileSink, type LogSink, nullSink, parseLevel } from '../core/log'
import { ccscxPaths, resolveHome } from '../core/paths'
import { type Repo, resolveRepo } from '../core/repo'
import { resolveTimings } from '../core/timings'
import type { Handler } from '../dispatch'
import { connectSupervisor } from '../supervisor/client'
import { VERSION } from '../version'
import { inboxFromEnv } from './inbox'
import { McpServer } from './server'
import { writeShim } from './shim'

export const mcpCommand: Handler = async (_args, io) => {
  const env = io.env
  const cwd = io.cwd ?? process.cwd()
  const home = resolveHome(env)
  let repo: Repo | null = null
  try {
    repo = await resolveRepo(cwd, env)
  } catch {
    // Not in a repo: every tool call says not-a-repo.
  }
  const sink: LogSink = repo ? fileSink(join(ccscxPaths(home.home, repo.hash).logsDir, `mcp-${process.pid}.log`)) : nullSink
  const log = createLogger({ component: 'mcp', level: parseLevel(env.CCSCX_LOG), sink, clock: systemClock })
  const bundlePath = process.argv[1] ?? ''
  try {
    const r = writeShim({ home: home.home, version: VERSION, bundlePath, nodePath: process.execPath })
    log.info('shim.checked', { result: r, bundlePath })
  } catch (err) {
    log.error('shim.failed', { err })
  }
  const ownerId = randomUUID()
  const server = new McpServer({
    input: (io.stdin ?? process.stdin) as Readable,
    output: io.stdout as Writable,
    ownerId,
    cwd,
    connect: (onNotification) => connectSupervisor({ cwd, env, ownerId, bundlePath, log, onNotification }),
    claudeConfigDir: env.CLAUDE_CONFIG_DIR ?? null,
    inbox: inboxFromEnv(env, systemClock),
    clock: systemClock,
    timings: resolveTimings(env),
    log,
  })
  await server.closed
  return 0
}
