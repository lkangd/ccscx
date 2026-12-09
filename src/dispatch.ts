import { doctorCommand } from './cli/doctor'
import type { Clock } from './core/clock'
import { cliCommand } from './cli/main'
import { mcpCommand } from './mcp/main'
import { supervisorCommand } from './supervisor/main'
import { VERSION } from './version'

export type Io = {
  stdout: { write(s: string): unknown; once?(event: 'drain', listener: () => void): unknown }
  stderr: { write(s: string): unknown }
  env: NodeJS.ProcessEnv
  /** Default `process.cwd()`. */
  cwd?: string
  /** Default `process.stdin`. */
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean }
  /** Ends a streaming command (`tail -f`, `logs -f`) as ^C would. Default: SIGINT. */
  signal?: AbortSignal
  /** Default: the system clock. */
  clock?: Clock
}

/** A subcommand handler. `args` excludes the subcommand name. Resolves to the exit code. */
export type Handler = (args: string[], io: Io) => Promise<number>

type Entry = { summary: string; handler: Handler }

/** The subcommands of the bundle. */
const commands: Record<string, Entry> = {
  mcp: { summary: 'run the stdio MCP server (started by Claude Code from .mcp.json)', handler: mcpCommand },
  supervisor: { summary: 'run the per-repo Supervisor (started by ccscx itself)', handler: supervisorCommand },
  list: { summary: 'list Tasks', handler: cliCommand('list') },
  show: { summary: 'show one Task', handler: cliCommand('show') },
  launch: { summary: 'launch a Task', handler: cliCommand('launch') },
  send: { summary: 'send a follow-up Turn', handler: cliCommand('send') },
  steer: { summary: 'steer the running Turn', handler: cliCommand('steer') },
  reply: { summary: 'reply to an Ask', handler: cliCommand('reply') },
  interrupt: { summary: 'interrupt the running Turn', handler: cliCommand('interrupt') },
  queue: { summary: 'show or change the Queued Turns', handler: cliCommand('queue') },
  cleanup: { summary: 'remove a Task Worktree', handler: cliCommand('cleanup') },
  tail: { summary: 'show recent Task events', handler: cliCommand('tail') },
  transcript: { summary: 'read or follow a Task’s Transcript', handler: cliCommand('transcript') },
  logs: { summary: 'pretty-print ccscx logs', handler: cliCommand('logs') },
  prune: { summary: 'remove cleaned-up records', handler: cliCommand('prune') },
  doctor: { summary: 'check the setup and report problems', handler: doctorCommand },
  path: { summary: 'print a Task Worktree path', handler: cliCommand('path') },
}

function usage(): string {
  const width = Math.max(...Object.keys(commands).map((c) => c.length))
  const lines = Object.entries(commands).map(([name, e]) => `  ${name.padEnd(width)}  ${e.summary}`)
  return `ccscx ${VERSION}\n\nUsage: ccscx <command> [args]\n\nCommands:\n${lines.join('\n')}\n\n  --version  print the version\n`
}

/** Runs one subcommand and resolves to the process exit code. */
export async function run(argv: string[], io: Io): Promise<number> {
  const [cmd, ...rest] = argv
  if (cmd === '--version') {
    io.stdout.write(`${VERSION}\n`)
    return 0
  }
  if (cmd === undefined || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    io.stdout.write(usage())
    return 0
  }
  const entry = Object.hasOwn(commands, cmd) ? commands[cmd] : undefined
  if (!entry) {
    io.stderr.write(`ccscx: unknown command '${cmd}'\n\n${usage()}`)
    return 2
  }
  return entry.handler(rest, io)
}
