// The human CLI (spec §12): the CLI renderer over the command table. Flags are the twin tool's
// params in kebab-case, `--json` prints the tool's result object or `{error, message, hint}` with the
// hint as a CLI command, and the human output is plain text. Exit codes: 0 ok, 1 a ccscx error, 2 a
// usage error. Read-only commands (`list`, `show`, `path`, `tail` without `--follow`, `logs`) never
// start a Supervisor: they ask one that is already running, else read the Registry or the log files.
// `tail`, `logs` and `prune` are CLI-only (no twin).
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { type Clock, systemClock } from '../core/clock'
import { CcscxError } from '../core/errors'
import { ccscxPaths, registryDir, resolveHome } from '../core/paths'
import { readUsage, usageHeader } from '../codex/usage'
import { findCodexBinary } from '../codex/app-server'
import { installedCodexPath } from '../codex/install'
import { type Repo, resolveRepo } from '../core/repo'
import { Registry } from '../registry/store'
import { ACTIVE_TURN_STATUSES, type TaskDoc } from '../registry/types'
import { connectSupervisor, type SupervisorClient } from '../supervisor/client'
import { taskDiffStat, taskList, taskStatus, unknownTask } from '../task/status'
import { cliHint, kebab } from '../commands/hint'
import { type CommandContext, COMMANDS, type ParamSpec, validateParams } from '../commands/table'
import { durationText, lastTurnLine, STATUS_FILES, type TaskStatusView } from '../commands/status-view'
import { fileLines, hooksText, short } from '../push/render'
import type { FileStat } from '../task/commit'
import { chainRoot } from '../task/ownership'
import type { Handler, Io } from '../dispatch'
import { tail } from './tail'
import { transcript, transcriptError } from './transcript'
import { LOG_LEVELS, logs } from './logs'
import type { LogLevel } from '../core/log'
import { prune, pruneText } from './prune'
import type { PruneResult } from '../task/prune'
import { parseDuration } from '../core/duration'

/** A usage error: exit 2. */
class UsageError extends Error {}

export type Ctx = {
  io: Io
  json: boolean
  repo: Repo
  dir: string
  registry: Registry
  flags: Record<string, unknown>
  /** The connection this command made, if any; closed when it is done. */
  client: SupervisorClient | null
  /** The resolved `<task>`, if the command takes one. */
  task?: string
}

type CliCommand = {
  name: string
  usage: string
  /** The command-table entry it is the twin of. */
  twin?: string
  /** Twin params this CLI command doesn't offer. */
  omit?: string[]
  /** CLI-only params, not passed to the twin. */
  extra?: Record<string, ParamSpec>
  /** Params required here though optional on the twin. */
  require?: string[]
  /** Runs without a twin. */
  local?: (p: Record<string, unknown>, ctx: Ctx) => Promise<unknown>
  /** Writes its own output as it goes (`tail`, `logs`) and resolves to the exit code. */
  stream?: (p: Record<string, unknown>, ctx: Ctx) => Promise<number>
  jsonError?: (io: Io, error: unknown) => number
  /** Runs before the twin; throws to stop it (the Attached-owner guard, spec §12). */
  guard?: (p: Record<string, unknown>, ctx: Ctx) => Promise<void>
  /** `<task>` may name a Task the Registry no longer has (its logs outlive a `prune`). */
  anyTask?: true
  /** Short flags, e.g. `-f` for `--follow`. */
  aliases?: Record<string, string>
  human(result: unknown, ctx: Ctx): string | Promise<string>
}

const CLI: Record<string, CliCommand> = {
  launch: {
    name: 'launch',
    usage: 'ccscx launch --title <t> [--base <ref>] [--cwd <subpath>] [--network on|off] [--model <m>] [--reasoning <r>] [text | -f <file> | -]',
    twin: 'launch',
    human(result) {
      const r = result as { task: string; status: string; branch: string; base: string; worktree: string; warnings?: string[] }
      const out = [`${r.task} ${r.status} on ${r.branch} (base ${r.base})`, `worktree: ${r.worktree}`]
      for (const w of r.warnings ?? []) out.push(`warning: ${w}`)
      out.push(`→ ccscx show ${r.task}`)
      return out.join('\n')
    },
  },
  list: {
    name: 'list',
    usage: 'ccscx list [--all]',
    twin: 'status',
    omit: ['task', 'verbose'],
    extra: { all: { type: 'boolean', description: 'include cleaned-up Tasks' } },
    human(result, ctx) {
      const r = result as { usage?: string; tasks: string[] }
      const lines = withBranchAndAge(
        r.tasks.filter((l) => ctx.flags.all || l.split(' · ')[1] !== 'cleaned-up'),
        ctx.registry,
        clockOf(ctx.io).now(),
      )
      const body = lines.length ? lines.join('\n') : 'No Tasks in this repo. Start one with: ccscx launch --title <t> <text>'
      return r.usage ? `${r.usage}\n${body}` : body
    },
  },
  show: {
    name: 'show',
    usage: 'ccscx show <task> [--verbose]',
    twin: 'status',
    require: ['task'],
    async human(result, ctx) {
      const r = result as TaskStatusView
      const doc = ctx.registry.read(r.task)
      // The files the Task touched (spec §12): what its `diff` line shows, unless verbose lists them already.
      const files = doc && !r.diffStat ? await taskDiffStat(doc, { cwd: ctx.repo.identity, env: ctx.io.env }) : []
      return showText(r, doc, files, ctx.io.env)
    },
  },
  send: {
    name: 'send',
    usage: 'ccscx send <task> [text | -f <file> | -]',
    twin: 'send',
    human(result) {
      const r = result as {
        started?: true
        turn?: number
        item?: string
        position?: number
        startsAfter?: string
        held?: string
        awaitingSlot?: true
        slotPosition?: number
        active?: string
        warnings?: string[]
      }
      const head = r.started
        ? `turn ${r.turn} started`
        : r.awaitingSlot && !r.startsAfter
          ? `queued as ${r.item} (position ${r.position}); waits for a slot (${r.slotPosition ?? '?'} in line, ${r.active} Active Turns)`
          : `queued as ${r.item} (position ${r.position}); ${r.startsAfter ? `starts after ${r.startsAfter}` : r.held}`
      return [head, ...(r.warnings ?? []).map((w) => `warning: ${w}`)].join('\n')
    },
  },
  interrupt: {
    name: 'interrupt',
    usage: 'ccscx interrupt <task> [--yes]',
    twin: 'interrupt',
    extra: { yes: { type: 'boolean', description: "interrupt even though the Task's owner is Attached" } },
    guard: (p, ctx) => confirmOwnerAttached('interrupt', 'interrupting it', p, ctx),
    human(result, ctx) {
      const r = result as { turnEnded: string; note?: string; queue: { held: string | null } }
      const out = [r.turnEnded]
      if (r.note) out.push(`note: ${r.note}`)
      // The body says the queue is held (spec §7.4 `Next:`); this is the CLI form of the push's resume call.
      if (r.queue.held) out.push(`→ ccscx queue ${ctx.task} --resume`)
      return out.join('\n')
    },
  },
  queue: {
    name: 'queue',
    usage: 'ccscx queue <task> [--resume] [--drop <id|all>]',
    twin: 'queue',
    human(result, ctx) {
      const r = result as { dropped?: string[]; started?: string; awaitingSlot?: true; active?: string; queue: { held: string | null; items: string[] }; warnings?: string[] }
      const out: string[] = []
      for (const w of r.warnings ?? []) out.push(`warning: ${w}`)
      if (r.awaitingSlot) out.push(`waits for a slot (${r.active} Active Turns)`)
      if (r.dropped) out.push(r.dropped.length ? `dropped ${r.dropped.join(', ')}` : 'nothing to drop')
      if (r.started) out.push(`${r.started} started`)
      if (r.queue.held) out.push(`held ${r.queue.held}`)
      out.push(...r.queue.items)
      if (!r.queue.held && !r.queue.items.length) out.push('queue empty')
      if (r.queue.held && r.queue.items.length) out.push(`→ ccscx queue ${ctx.task} --resume`)
      return out.join('\n')
    },
  },
  cleanup: {
    name: 'cleanup',
    usage: 'ccscx cleanup <task> [--delete-branch] [--force] [--yes]',
    twin: 'cleanup',
    extra: { yes: { type: 'boolean', description: "clean up even though the Task's owner is Attached" } },
    guard: (p, ctx) => confirmOwnerAttached('cleanup', 'cleaning it up', p, ctx),
    human(result, ctx) {
      const r = result as { worktreeRemoved: string; branch: string }
      return `${ctx.task} cleaned up: worktree ${r.worktreeRemoved} removed; branch ${r.branch}`
    },
  },
  steer: {
    name: 'steer',
    usage: 'ccscx steer <task> [text | -f <file> | -]',
    twin: 'steer',
    human(result) {
      const r = result as { delivered: string; turn?: number; item?: string; note?: string; held?: string }
      const head =
        r.delivered === 'steered'
          ? `steered turn ${r.turn}`
          : r.delivered === 'follow-up-turn'
            ? `turn ${r.turn} started with the Steer (the Turn it was meant for had ended)`
            : `queued as ${r.item}: ${r.held}`
      return r.note && r.delivered === 'steered' ? `${head}\nnote: ${r.note}` : head
    },
  },
  reply: {
    name: 'reply',
    usage: 'ccscx reply <task> [--ask <id>] [text | -f <file> | -]',
    twin: 'reply',
    human(result) {
      const r = result as { answered: string; status: string; stillOpen?: string[] }
      const out = [`answered ${r.answered}; the Task is ${r.status}`]
      if (r.stillOpen?.length) out.push(`still open: ${r.stillOpen.join(', ')}`)
      return out.join('\n')
    },
  },
  tail: {
    name: 'tail',
    usage: 'ccscx tail [task] [--follow | -f] [--until-idle] [--json]',
    extra: {
      task: { type: 'string', cli: 'task', description: 'a Task; every Task without one' },
      follow: { type: 'boolean', description: 'then stream events and progress as they happen' },
      untilIdle: { type: 'boolean', description: 'with --follow: exit when the Task leaves running' },
    },
    aliases: { '-f': '--follow' },
    async stream(p, ctx) {
      if (p.untilIdle && !p.follow) throw new UsageError('--until-idle needs --follow')
      if (p.untilIdle && !p.task) throw new UsageError('--until-idle needs a <task>')
      return tail({
        io: ctx.io,
        repo: ctx.repo,
        registry: ctx.registry,
        task: p.task as string | undefined,
        follow: p.follow === true,
        untilIdle: p.untilIdle === true,
        json: ctx.json,
        onClient: (c) => (ctx.client = c),
        signal: ctx.io.signal,
      })
    },
    human: () => '',
  },
  transcript: {
    name: 'transcript',
    jsonError: transcriptError,
    usage: 'ccscx transcript <task> [--follow] [--turns <from>-<to>] --json',
    extra: {
      task: { type: 'string', cli: 'task', description: 'the Task whose Transcript to read' },
      follow: { type: 'boolean', description: 'keep streaming after backfill' },
      turns: { type: 'string', description: 'inclusive range of Turn numbers to backfill' },
    },
    require: ['task'],
    async stream(params, ctx) {
      if (!ctx.json) throw new UsageError('needs --json')
      const range = params.turns as string | undefined
      const match = range?.match(/^([1-9]\d*)-([1-9]\d*)$/)
      const from = Number(match?.[1])
      const to = Number(match?.[2])
      if (range !== undefined && (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to < from)) {
        throw new UsageError('--turns needs an inclusive range such as 1-2')
      }
      const follow = params.follow === true
      return transcript(ctx.io, ctx.repo, {
        task: params.task as string,
        ...(match ? { turns: { from, to } } : {}),
        ...(!follow ? { follow: false } : {}),
      })
    },
    human: () => '',
  },
  logs: {
    name: 'logs',
    usage: 'ccscx logs [task] [--follow | -f] [--level debug|info|warn|error] [--since <dur>] [--raw] [--all-sources]',
    extra: {
      task: { type: 'string', cli: 'task', description: 'only this Task, with its setup log' },
      follow: { type: 'boolean', description: 'then print lines as they are written' },
      level: { type: 'string', description: 'the lowest level shown; default debug' },
      since: { type: 'string', description: 'only lines this recent, e.g. 2h' },
      raw: { type: 'boolean', description: 'the JSONL as written' },
      allSources: { type: 'boolean', description: 'also the MCP servers’ and the app-server’s logs' },
    },
    aliases: { '-f': '--follow' },
    anyTask: true,
    async stream(p, ctx) {
      const level = (p.level ?? 'debug') as LogLevel
      if (!LOG_LEVELS.includes(level)) throw new UsageError(`--level takes ${LOG_LEVELS.join(', ')}`)
      let since: number | null = null
      if (p.since !== undefined) {
        try {
          since = clockOf(ctx.io).now() - parseDuration(p.since as string)
        } catch (e) {
          throw new UsageError((e as Error).message)
        }
      }
      return logs({
        io: ctx.io,
        logsDir: ccscxPaths(resolveHome(ctx.io.env).home, ctx.repo.hash).logsDir,
        task: p.task as string | undefined,
        level,
        since,
        raw: p.raw === true,
        allSources: p.allSources === true,
        follow: p.follow === true,
        signal: ctx.io.signal,
      })
    },
    human: () => '',
  },
  prune: {
    name: 'prune',
    usage: 'ccscx prune [--older-than <dur>] [--dry-run] [--yes]',
    extra: {
      olderThan: { type: 'string', description: 'only records cleaned up at least this long ago, e.g. 30d' },
      dryRun: { type: 'boolean', description: 'show what would be removed; remove nothing' },
      yes: { type: 'boolean', description: 'no confirmation' },
    },
    async local(p, ctx) {
      if (p.olderThan !== undefined) {
        try {
          parseDuration(p.olderThan as string)
        } catch (e) {
          throw new UsageError((e as Error).message)
        }
      }
      const stdin = ctx.io.stdin ?? process.stdin
      return prune({
        olderThan: p.olderThan as string | undefined,
        dryRun: p.dryRun === true,
        yes: p.yes === true,
        request: (params) => commandContext(ctx).request('prune', params) as Promise<PruneResult>,
        confirm: stdin.isTTY
          ? async (q) => {
              ctx.io.stderr.write(q)
              return /^y(es)?$/i.test((await readLine(stdin)).trim())
            }
          : null,
        note: (text) => ctx.io.stderr.write(`${text}\n`),
      })
    },
    human: (result) => pruneText(result as PruneResult),
  },
  path: {
    name: 'path',
    usage: 'ccscx path <task>',
    extra: { task: { type: 'string', cli: 'task', required: true, description: 'a Task' } },
    async local(p, ctx) {
      const doc = ctx.registry.read(p.task as string)
      if (!doc) throw unknownTask(p.task as string)
      return { task: doc.id, worktree: doc.worktree.path }
    },
    human: (result) => (result as { worktree: string }).worktree,
  },
}

/** The dispatch handler of one CLI command. */
export function cliCommand(name: keyof typeof CLI): Handler {
  return (args, io) => runCli(CLI[name]!, args, io)
}

async function runCli(cmd: CliCommand, args: string[], io: Io): Promise<number> {
  let json = args.includes('--json')
  let ctx: Ctx | null = null
  try {
    const parsed = parseArgs(cmd, args)
    json = parsed.json
    const dir = resolve(io.cwd ?? process.cwd(), parsed.dir ?? '.')
    const repo = await resolveRepo(dir, io.env)
    const registry = new Registry(registryDir(repo.identity, resolveHome(io.env)))
    ctx = { io, json, repo, dir, registry, flags: parsed.flags, client: null }
    const params = await withText(cmd, parsed, io)
    if (typeof params.task === 'string') params.task = resolveTask(registry, params.task, cmd.anyTask)
    ctx.task = typeof params.task === 'string' ? params.task : undefined
    await cmd.guard?.(params, ctx)
    if (cmd.stream) return await cmd.stream(params, ctx)
    const result = cmd.local ? await cmd.local(params, ctx) : await runTwin(cmd, params, ctx)
    io.stdout.write(`${json ? JSON.stringify(result, null, 2) : await cmd.human(result, ctx)}\n`)
    return 0
  } catch (e) {
    if (e instanceof UsageError) {
      io.stderr.write(`ccscx ${cmd.name}: ${e.message}\nUsage: ${cmd.usage}\n`)
      return 2
    }
    if (json && cmd.jsonError) return cmd.jsonError(io, e)
    const err = e instanceof CcscxError ? e : null
    const hint = err ? cliHint(err.hint) : undefined
    const out = { error: err?.code ?? 'internal', message: (e as Error)?.message ?? String(e), ...(hint ? { hint } : {}) }
    if (json) io.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
    else io.stderr.write(`ccscx: ${out.error}: ${out.message}${hint ? `\n→ ${hint}` : ''}\n`)
    return 1
  } finally {
    await ctx?.client?.close().catch(() => {})
  }
}

async function runTwin(cmd: CliCommand, params: Record<string, unknown>, ctx: Ctx): Promise<unknown> {
  const twin = COMMANDS[cmd.twin!]!
  const twinParams: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(params)) if (twin.params[k] && !cmd.extra?.[k]) twinParams[k] = v
  return twin.run(validateParams(twin, twinParams), commandContext(ctx))
}

function commandContext(ctx: Ctx): CommandContext {
  const supervisor = async () => (ctx.client ??= await connectSupervisor({ repo: ctx.repo, env: ctx.io.env, ownerId: null }))
  return {
    surface: 'cli',
    checkout: ctx.dir,
    clock: clockOf(ctx.io),
    request: async (method, params) => (await supervisor()).request(method, params),
    async statusFacts(p) {
      const running = await runningSupervisor(ctx)
      if (running) return running.request('status', p)
      // No Supervisor, so no connection can be up: nothing is Attached.
      const attached = () => false
      if (!p.task) {
        const usage = usageHeader(readUsage(ccscxPaths(resolveHome(ctx.io.env).home, ctx.repo.hash).usage), clockOf(ctx.io).now())
        return { ...(usage ? { usage } : {}), ...taskList(ctx.registry.list(), { attached }) }
      }
      const doc = ctx.registry.read(p.task)
      if (!doc) throw unknownTask(p.task as string)
      const facts = taskStatus(doc, { attached: false, now: clockOf(ctx.io).now(), verbose: p.verbose, includeNotifies: true })
      if (p.verbose) facts.diffStat = await taskDiffStat(doc, { cwd: ctx.repo.identity, env: ctx.io.env })
      return facts
    },
  }
}

/** A Supervisor that is already running, or null. Never starts one. */
async function runningSupervisor(ctx: Ctx): Promise<SupervisorClient | null> {
  if (ctx.client) return ctx.client
  try {
    ctx.client = await connectSupervisor({
      repo: ctx.repo,
      env: ctx.io.env,
      ownerId: null,
      spawnSupervisor: () => {
        throw new CcscxError('no-supervisor', 'no Supervisor is running')
      },
    })
    return ctx.client
  } catch {
    return null
  }
}

/**
 * The guard on `interrupt` and `cleanup` (spec §12): on a Task whose owner is Attached, confirm on
 * a TTY, else refuse without `--yes`.
 */
async function confirmOwnerAttached(call: string, doing: string, p: Record<string, unknown>, ctx: Ctx): Promise<void> {
  if (p.yes === true) return
  const running = await runningSupervisor(ctx)
  if (!running) return // no Supervisor, so nobody is Attached
  const facts = await running.request<{ attached?: boolean }>('status', { task: p.task })
  if (!facts.attached) return
  const message = `Task ${p.task} belongs to a Planning session that is attached; ${doing} from here needs --yes`
  const stdin = ctx.io.stdin ?? process.stdin
  if (stdin.isTTY) {
    ctx.io.stderr.write(`Task ${p.task} belongs to a Planning session that is attached. Go ahead? [y/N] `)
    if (/^y(es)?$/i.test((await readLine(stdin)).trim())) return
    throw new CcscxError('not-confirmed', 'nothing done')
  }
  throw new CcscxError('needs-confirmation', message, [{ call, args: { task: p.task as string, yes: true } }])
}

function readLine(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((ok) => {
    let s = ''
    stream.setEncoding('utf8')
    const onData = (d: string) => {
      s += d
      if (!s.includes('\n')) return
      stream.off('data', onData)
      stream.pause()
      ok(s.slice(0, s.indexOf('\n')))
    }
    stream.on('data', onData)
    stream.once('end', () => ok(s))
  })
}

// ---- arguments ----

type Parsed = { json: boolean; dir?: string; file?: string; positionals: string[]; flags: Record<string, unknown> }

function paramsOf(cmd: CliCommand): Record<string, ParamSpec> {
  const twin = cmd.twin ? COMMANDS[cmd.twin]!.params : {}
  const out: Record<string, ParamSpec> = {}
  for (const [k, p] of Object.entries(twin)) if (!cmd.omit?.includes(k) && p.cli !== 'mcpOnly') out[k] = p
  return { ...out, ...cmd.extra }
}

function parseArgs(cmd: CliCommand, args: string[]): Parsed {
  const params = paramsOf(cmd)
  const byFlag = new Map<string, string>()
  for (const [k, p] of Object.entries(params)) if (p.cli !== 'task' && p.cli !== 'text') byFlag.set(`--${kebab(k)}`, k)
  const out: Parsed = { json: false, positionals: [], flags: {} }
  for (let i = 0; i < args.length; i++) {
    const a = cmd.aliases?.[args[i]!] ?? args[i]!
    const value = (name: string) => {
      const v = args[++i]
      if (v === undefined) throw new UsageError(`${name} needs a value`)
      return v
    }
    if (a === '--') {
      out.positionals.push(...args.slice(i + 1))
      break
    }
    if (a === '--json') out.json = true
    else if (a === '-C') out.dir = value('-C')
    else if (a === '-f' && hasText(params)) out.file = value('-f')
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      const flag = eq < 0 ? a : a.slice(0, eq)
      const name = byFlag.get(flag)
      if (!name) throw new UsageError(`unknown flag ${flag}`)
      const p = params[name]!
      const raw = eq >= 0 ? a.slice(eq + 1) : p.type === 'boolean' && p.cli !== 'onOff' ? undefined : value(flag)
      out.flags[name] = flagValue(flag, p, raw)
    } else if (a !== '-' && a.startsWith('-')) throw new UsageError(`unknown flag ${a}`)
    else out.positionals.push(a)
  }
  return out
}

function flagValue(flag: string, p: ParamSpec, raw: string | undefined): unknown {
  if (p.cli === 'onOff') {
    if (raw !== 'on' && raw !== 'off') throw new UsageError(`${flag} takes on or off`)
    return raw === 'on'
  }
  if (p.type === 'boolean') {
    if (raw === undefined || raw === 'true') return true
    if (raw === 'false') return false
    throw new UsageError(`${flag} takes no value`)
  }
  if (p.type === 'number') {
    const n = Number(raw)
    if (!Number.isFinite(n)) throw new UsageError(`${flag} takes a number`)
    return n
  }
  if (p.type === 'string[]') return String(raw).split(',')
  return raw
}

const hasText = (params: Record<string, ParamSpec>) => Object.values(params).some((p) => p.cli === 'text')

/** Assigns `<task>` and the trailing text, reading `-f <file>`, `-` (stdin) or `$EDITOR` for the text. */
async function withText(cmd: CliCommand, parsed: Parsed, io: Io): Promise<Record<string, unknown>> {
  const params = paramsOf(cmd)
  const p: Record<string, unknown> = { ...parsed.flags }
  const pos = [...parsed.positionals]
  const taskParam = Object.keys(params).find((k) => params[k]!.cli === 'task')
  const textParam = Object.keys(params).find((k) => params[k]!.cli === 'text')
  if (taskParam && pos.length) p[taskParam] = pos.shift()
  if (textParam) {
    if (pos.length > 1) throw new UsageError('give the text as one argument (quote it), -f <file> or -')
    let text = pos.shift()
    if (parsed.file !== undefined) {
      if (text !== undefined) throw new UsageError('give the text either as an argument or with -f, not both')
      text = readFileSync(resolve(io.cwd ?? process.cwd(), parsed.file), 'utf8')
    } else if (text === '-') text = await readAll(io.stdin ?? process.stdin)
    else if (text === undefined && (io.stdin ?? process.stdin).isTTY) text = editText(io.env)
    if (text !== undefined) p[textParam] = text
  }
  if (pos.length) throw new UsageError(`unexpected argument '${pos[0]}'`)
  for (const [k, spec] of Object.entries(params))
    if ((spec.required || cmd.require?.includes(k)) && (p[k] === undefined || p[k] === ''))
      throw new UsageError(spec.cli === 'task' ? 'needs a <task>' : spec.cli === 'text' ? 'needs the text' : `needs --${kebab(k)}`)
  return p
}

function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((ok, fail) => {
    let s = ''
    stream.setEncoding('utf8')
    stream.on('data', (d: string) => (s += d))
    stream.on('end', () => ok(s))
    stream.on('error', fail)
  })
}

/** Opens `$EDITOR` on an empty file and returns what was saved. */
function editText(env: NodeJS.ProcessEnv): string {
  const editor = env.VISUAL || env.EDITOR || 'vi'
  const dir = mkdtempSync(join(tmpdir(), 'ccscx-edit-'))
  const file = join(dir, 'TEXT.md')
  writeFileSync(file, '')
  try {
    const r = spawnSync('/bin/sh', ['-c', `${editor} "$1"`, 'sh', file], { stdio: 'inherit', env })
    if (r.status !== 0) throw new UsageError(`${editor} exited ${r.status}; nothing sent`)
    return readFileSync(file, 'utf8')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const clockOf = (io: Io): Clock => io.clock ?? systemClock

/**
 * `list`'s human table (spec §12): the `status()` columns, then the branch and the Task's age.
 * `--json` stays the tool's result.
 */
function withBranchAndAge(lines: string[], registry: Registry, now: number): string[] {
  const docs = new Map(registry.list().flatMap((e) => (e.state === 'ok' ? [[e.id, e.doc] as const] : [])))
  return lines.map((line) => {
    const doc = docs.get(line.split(' · ')[0]!)
    return doc ? `${line} · ${doc.worktree.branch} · age ${durationText(now - Date.parse(doc.createdAt))}` : line
  })
}

/** A full Task id, a unique prefix, or a Codex session ID (spec §12). */
export function resolveTask(registry: Registry, ref: string, anyTask = false): string {
  const docs = registry.list().flatMap((e) => (e.state === 'ok' ? [e.doc] : []))
  const ids = registry.list().map((e) => e.id)
  if (ids.includes(ref)) return ref
  const bySession = docs.find((d) => d.codexSessionId === ref)
  if (bySession) return bySession.id
  const matches = ids.filter((id) => id.startsWith(ref))
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1) throw new CcscxError('ambiguous-task', `"${ref}" matches ${matches.length} Tasks: ${matches.join(', ')}`)
  if (anyTask) return ref
  throw unknownTask(ref)
}

// ---- human output ----

/** `CODEX_HOME=<home> <pinned-bin> resume <session-id>` (spec §12 `show`): the Task's session in Codex's own TUI. */
function resumeCommand(env: NodeJS.ProcessEnv, session: string): string {
  const home = resolveHome(env).home
  let bin: string
  try {
    bin = findCodexBinary(env, home) ?? installedCodexPath(home)
  } catch {
    bin = installedCodexPath(home)
  }
  return `CODEX_HOME=${ccscxPaths(home, '').codexHome} ${bin} resume ${session}`
}

/**
 * The ended last Turn as the Registry records it and its `finished` push says it (spec §7.4): a
 * hook-fix chain as one Turn with its `Hooks:` line, the manual-changes commit made before it, and
 * the files it left uncommitted.
 */
function lastTurnLines(doc: TaskDoc): string[] {
  const last = doc.turns.at(-1)!
  const root = chainRoot(doc, last)
  const out = [`last turn: ${lastTurnLine(last, root)}`]
  if (root.hookFixResult && root !== last) {
    const [first, ...tail] = hooksText(root.hookFixResult, last).split('\n')
    out.push(`hooks: ${first}`, ...tail.map((l) => `  ${l}`))
  }
  if (root.preTurnCommit) out.push(`manual commit: ${short(root.preTurnCommit)} (changes before turn ${root.n})`)
  if (last.commitError && last.filesTouched.length) out.push('uncommitted:', ...fileLines(last.filesTouched, STATUS_FILES).map((l) => `  ${l}`))
  return out
}

function showText(r: TaskStatusView, doc: TaskDoc | null, files: FileStat[], env: NodeJS.ProcessEnv): string {
  const out: string[] = [`${r.task} "${r.title}" · ${r.status}${r.attached ? ' · attached' : ''}`]
  const line = (k: string, v: unknown) => {
    if (v === undefined || v === null) return
    if (Array.isArray(v)) {
      out.push(`${k}:`)
      for (const x of v) out.push(`  ${x}`)
    } else out.push(`${k}: ${v}`)
  }
  line('branch', r.branch)
  if (doc) {
    const base = doc.worktree.baseBranch ? `${doc.worktree.baseBranch} @ ${doc.worktree.baseCommit.slice(0, 7)}` : doc.worktree.baseCommit.slice(0, 7)
    line('base', base)
    line('diff', `git diff ${doc.worktree.baseCommit.slice(0, 7)}...${r.branch}`)
    if (files.length) line('task files', fileLines(files, STATUS_FILES))
  }
  line('worktree', r.worktree)
  line('codex session', r.codexSession)
  if (r.codexSession) {
    line('resume', resumeCommand(env, r.codexSession))
    // Spec §12: resuming while ccscx drives the session would put two clients on one thread.
    if (doc && ACTIVE_TURN_STATUSES.includes(doc.status)) {
      const n = doc.turns.at(-1)?.n ?? 1
      out.push(`warning: turn ${n} is running; resuming the session in Codex now would compete with it (ccscx interrupt ${r.task} first)`)
    }
  }
  if (r.failure) {
    line('failed', `${r.failure.stage}: ${r.failure.message}`)
    if (r.failure.logTail) out.push(r.failure.logTail)
  }
  line('turn', r.turn)
  line('installing', r.installing)
  line('plan', r.plan)
  line('files touched', r.filesTouched)
  line('latest', r.latest)
  line('last command', r.lastCommand)
  line('tokens', r.tokens)
  line('retrying', r.retrying)
  line('open asks', r.openAsks)
  line('recent notifies', r.notifies)
  if (r.notifiesSinceLastCheck) line('notifies since last check', r.notifiesSinceLastCheck)
  // A hold with nothing queued still makes the next send wait (spec §6.2), so say so where the items would be.
  if (r.queue?.held && !r.queue.items.length) line('queue', `held ${r.queue.held}: new sends wait until ccscx queue ${r.task} --resume`)
  else if (r.queue) line(r.queue.held ? `queue (held ${r.queue.held})` : 'queue', r.queue.items)
  if (r.lastTurn && doc?.turns.at(-1)?.endedAt) out.push(...lastTurnLines(doc))
  else line('last turn', r.lastTurn)
  line('recent items', r.recentItems)
  line('task diff', r.diffStat)
  line('fix-up message', r.fixUpMessage)
  if (r.summary) out.push('', r.summary)
  if (doc) {
    const c = doc.config
    out.push(`config: network ${doc.options.network ? 'on' : 'off'} · setup ${c.setup.command ?? 'none'} · shared paths ${c.sharedPaths.length ? c.sharedPaths.join(', ') : 'none'}`)
  }
  return out.join('\n')
}
