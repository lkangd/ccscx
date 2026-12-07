// The command table (spec §13.4): each command is defined once, with its param schema, handler,
// result and errors with structured hints. The MCP server (src/mcp/server.ts) generates its tool
// schemas from it, and the CLI (src/cli/main.ts) its flags. Both run the same handler, so CLI
// `--json` prints exactly the tool's result.
import type { Clock } from '../core/clock'
import { CcscxError } from '../core/errors'
import type { TaskListFacts, TaskStatusFacts } from '../task/status'
import { listView, statusView, type TaskStatusView } from './status-view'

export type ParamType = 'string' | 'boolean' | 'number' | 'string[]'

export type ParamSpec = {
  type: ParamType
  description: string
  required?: boolean
  /**
   * The CLI form. Default: a `--kebab-case` flag. `task` is the `<task>` argument, `text` the trailing
   * text (an argument, `-f <file>` or `-` for stdin), `onOff` a flag taking `on|off`, `mcpOnly` none.
   */
  cli?: 'task' | 'text' | 'onOff' | 'mcpOnly'
}

/** Everything a handler may use. The MCP server and the CLI each provide one. */
export type CommandContext = {
  surface: 'mcp' | 'cli'
  /** The caller's checkout: the MCP server's cwd, or the CLI's cwd / `-C`. */
  checkout: string
  clock: Clock
  /** Calls a Supervisor method, starting the Supervisor if needed. */
  request<T>(method: string, params: unknown): Promise<T>
  /** `status` facts: the MCP server asks the Supervisor; the CLI asks one only if it is already running. */
  statusFacts(p: { task?: string; verbose?: boolean }): Promise<TaskStatusFacts | { usage?: string; tasks: TaskListFacts[] }>
  /**
   * The Planning session's inbox socket path, or null when it has none; `launch` passes it on for
   * preflight's warning (spec §7.2 check 6). MCP only: undefined skips the check.
   */
  inboxSocket?: string | null
  claudeConfigDir?: string | null
  /** The `wait` buffer. MCP only. */
  wait?(p: { tasks?: string[]; timeout?: number }): Promise<WaitResult>
}

export type WaitResult = { events: string[]; note?: string }

export type CommandSpec = {
  name: string
  /** The tool description: the single source of truth for its params and errors (spec §7.5). */
  description: string
  params: Record<string, ParamSpec>
  /** Exposed as an MCP tool. */
  mcp: boolean
  run(p: Record<string, unknown>, ctx: CommandContext): Promise<unknown>
}

export const DEFAULT_WAIT_S = 60
export const MAX_WAIT_S = 1_800

const launch: CommandSpec = {
  name: 'launch',
  description:
    'Delegate a Task to Codex. Creates a git Worktree on branch ccscx/<id> from your checkout (or `base`) and starts ' +
    'Codex on `prompt`. Returns at once with {task, status: "starting", branch, base, worktree, warnings?, note}; ' +
    'the end of each Turn arrives later as a [ccscx] message (or from wait() when push is off). You own the Task. ' +
    'Errors: bad-params, bad-base, not-a-repo, codex-not-installed, codex-version-mismatch, codex-config-invalid, ' +
    'codex-not-logged-in (the hint has the one-time login command), codex-home-mismatch, model-unknown (the hint suggests the closest ID).',
  params: {
    title: { type: 'string', required: true, description: 'A short title; its first words make the Task id.' },
    prompt: { type: 'string', required: true, cli: 'text', description: 'What Codex should do: goal, context, scope, acceptance criteria.' },
    base: { type: 'string', description: 'A commit-ish to branch from, e.g. ccscx/<other-id> to stack Tasks. Default: HEAD of your checkout.' },
    cwd: { type: 'string', description: "A subpath of the Worktree for Codex's working directory (monorepos)." },
    network: { type: 'boolean', cli: 'onOff', description: 'Let Codex use the network. Default: off.' },
    model: { type: 'string', description: 'The Codex model. Default: .ccscx.json, then ~/.codex/config.toml.' },
    reasoning: { type: 'string', description: 'The reasoning effort. Default: .ccscx.json, then ~/.codex/config.toml.' },
  },
  mcp: true,
  async run(p, ctx) {
    return ctx.request('launch', {
      ...p, checkout: ctx.checkout,
      ...(ctx.claudeConfigDir !== undefined ? { claudeConfigDir: ctx.claudeConfigDir } : {}),
      ...(ctx.inboxSocket !== undefined ? { inboxSocket: ctx.inboxSocket } : {}),
    })
  },
}

const status: CommandSpec = {
  name: 'status',
  description:
    'Without `task`: the Codex usage header (`usage`, omitted under API-key auth), then one line per Task in this repo (id · status, with ' +
    'awaiting-slot (2nd) for a place in the repo queue for a slot · turn · owner: you / another Planning session (attached/gone) / nobody · open Asks · queued). With `task`: ' +
    'its progress (turn, plan, files touched, latest commentary, last command, tokens), the last Turn when idle, open Asks, ' +
    'notifiesSinceLastCheck, the queue (held?, items) and the Worktree path. `verbose` adds the full summary and the Task’s config snapshot. Errors: unknown-task.',
  params: {
    task: { type: 'string', cli: 'task', description: 'A Task id.' },
    verbose: { type: 'boolean', description: 'Add the last Turn’s full summary and the config snapshot.' },
  },
  mcp: true,
  async run(p, ctx) {
    const task = p.task as string | undefined
    const verbose = p.verbose === true
    const facts = await ctx.statusFacts(task === undefined ? {} : { task, ...(verbose ? { verbose } : {}) })
    if ('tasks' in facts) return listView(facts, { surface: ctx.surface })
    return statusView(facts, { now: ctx.clock.now(), verbose }) satisfies TaskStatusView
  },
}

const wait: CommandSpec = {
  name: 'wait',
  description:
    'Block until a [ccscx] event for your Tasks is pending, then return {events: [...]} (the message texts), draining ' +
    'them. On timeout: {events: [], note}. Needed when push is off; with push on, events arrive as messages anyway.',
  params: {
    tasks: { type: 'string[]', description: 'Only events for these Task ids. Default: all.' },
    timeout: { type: 'number', description: `Seconds to wait (default ${DEFAULT_WAIT_S}, at most ${MAX_WAIT_S}). 0 returns at once.` },
  },
  mcp: true,
  async run(p, ctx) {
    if (!ctx.wait) throw new CcscxError('bad-params', 'wait is only available as an MCP tool')
    const timeout = p.timeout as number | undefined
    if (timeout !== undefined && (timeout < 0 || timeout > MAX_WAIT_S))
      throw new CcscxError('bad-params', `timeout must be between 0 and ${MAX_WAIT_S} seconds`)
    return ctx.wait({ tasks: p.tasks as string[] | undefined, timeout })
  },
}

const attach: CommandSpec = {
  name: 'attach',
  description:
    'Take over a Task, from its previous owner or from nobody (a Task launched from the CLI, or one whose session ended). ' +
    '`task` is a Task id or a Codex session ID, so this is also how to resume by Codex session. Returns the catch-up: ' +
    '{task, title, status, turn, openAsks, turnsWhileAway (each Turn that ended unseen: outcome · commit · one-line summary), ' +
    'notifies: {new, last}, queue, previousOwner?, next?}. A previous owner that is still open is told the Task moved. ' +
    'Errors: unknown-task, cleaned-up.',
  params: {
    task: { type: 'string', required: true, cli: 'task', description: 'A Task id or a Codex session ID.' },
  },
  mcp: true,
  async run(p, ctx) {
    return ctx.request('attach', { task: p.task })
  },
}

const send: CommandSpec = {
  name: 'send',
  description:
    'Send a follow-up Turn to a Task you own. Idle: it starts at once, {started: true, turn}. Busy: it is queued, never refused: ' +
    '{queued: true, item, position, startsAfter}, or {…, held} while the queue is held (queue(resume) runs it). Queued Turns run in order, ' +
    'each after the previous one completes, each with its own commit and [ccscx] message. After any Turn ends other than completed, the ' +
    'queue is held even when empty, so a send waits for queue(resume) too. Errors: worktree-missing (the Worktree is gone; the Task fails), ' +
    'not-owner (attach first), task-failed, cleaned-up, unknown-task.',
  params: {
    task: { type: 'string', required: true, cli: 'task', description: 'A Task id.' },
    prompt: { type: 'string', required: true, cli: 'text', description: 'What Codex should do next.' },
  },
  mcp: true,
  async run(p, ctx) {
    return ctx.request('send', { task: p.task, prompt: p.prompt })
  },
}

const steer: CommandSpec = {
  name: 'steer',
  description:
    'Tell Codex something while it works on a Task you own: a correction or extra context for the running Turn. Returns ' +
    '{delivered: "steered", turn} (with a note if Codex is waiting on an Ask: a Steer does not answer it, reply does). If the Turn ' +
    'has already ended, the Steer becomes a new Turn: {delivered: "follow-up-turn", turn}, or {delivered: "queued-follow-up-turn", item, held} ' +
    'while the queue is held. Errors: worktree-missing (the Worktree is gone; the Task fails), not-owner (attach first), task-failed, ' +
    'cleaned-up, unknown-task.',
  params: {
    task: { type: 'string', required: true, cli: 'task', description: 'A Task id.' },
    text: { type: 'string', required: true, cli: 'text', description: 'What Codex should know or change.' },
  },
  mcp: true,
  async run(p, ctx) {
    return ctx.request('steer', { task: p.task, text: p.text })
  },
}

const reply: CommandSpec = {
  name: 'reply',
  description:
    'Answer an Ask: Codex is blocked until you do, and gets `text` as the answer. `ask` names the Ask, needed only when several are ' +
    'open. Returns {answered, status, stillOpen?}. Errors: ambiguous-ask (several open; the hint names each), ask-closed (answered ' +
    'already, or its Turn ended), no-open-ask, unknown-ask, not-owner (attach first), unknown-task.',
  params: {
    task: { type: 'string', required: true, cli: 'task', description: 'A Task id.' },
    ask: { type: 'string', description: 'The Ask id, from the [ccscx] asks message. Needed when several are open.' },
    text: { type: 'string', required: true, cli: 'text', description: 'The answer.' },
  },
  mcp: true,
  async run(p, ctx) {
    return ctx.request('reply', { task: p.task, text: p.text, ...(p.ask !== undefined ? { ask: p.ask } : {}) })
  },
}

const interrupt: CommandSpec = {
  name: 'interrupt',
  description:
    'Stop the running Turn of a Task you own and wait for it to end. Returns {interrupted: true, turnEnded, queue}: turnEnded is the ' +
    'Turn-ended summary (outcome, commit, files, what happens next), so no [ccscx] message follows. The work so far is committed. ' +
    'Queued Turns, and any sent later, are held until queue(resume=true). If Codex does not stop within 30 s its app-server is killed, every Turn on it ' +
    'ends interrupted (lost), and the result has a note. Errors: no-active-turn, not-owner (attach first), task-failed, cleaned-up, unknown-task.',
  params: {
    task: { type: 'string', required: true, cli: 'task', description: 'A Task id.' },
  },
  mcp: true,
  async run(p, ctx) {
    return ctx.request('interrupt', { task: p.task })
  },
}

const queue: CommandSpec = {
  name: 'queue',
  description:
    'Show or change the Queued Turns of a Task you own. `drop` removes one item (q1, q2, … as status and send show them) or "all". ' +
    '`resume: true` lifts the hold an interrupted or failed Turn left, and starts the next Turn if the Task is idle. Returns ' +
    '{dropped?, started?, queue: {held, items}}. Errors: unknown-item, worktree-missing (resume; the Worktree is gone and the Task fails), ' +
    'not-owner (attach first), task-failed (resume), cleaned-up, unknown-task.',
  params: {
    task: { type: 'string', required: true, cli: 'task', description: 'A Task id.' },
    resume: { type: 'boolean', description: 'Lift the hold and run the next Queued Turn.' },
    drop: { type: 'string', description: 'A queue item id, or "all".' },
  },
  mcp: true,
  async run(p, ctx) {
    return ctx.request('queue', { task: p.task, ...(p.resume !== undefined ? { resume: p.resume } : {}), ...(p.drop !== undefined ? { drop: p.drop } : {}) })
  },
}

const cleanup: CommandSpec = {
  name: 'cleanup',
  description:
    'Finish a Task you own: commit any stray changes (with hooks), remove its Worktree and keep its branch, so you can still review ' +
    'and merge it. Works on an idle, failed or awaiting-slot Task; `force` first interrupts a running one. `deleteBranch` also deletes the ' +
    'branch, but only once its work is in the base branch (merged, or every commit cherry-picked); `force` deletes it anyway. With `force`, ' +
    'changes the hooks refuse are committed with --no-verify as a WIP commit. Returns {cleanedUp, worktreeRemoved, branch: "… kept at <sha>" ' +
    'or "… deleted"}. Errors: task-busy (interrupt first, or force), unmerged (nothing removed), uncommitted (hook-failed: the hooks refused ' +
    'the final commit; nothing removed), force-without-refusal (call without force first), not-owner (attach first), cleaned-up, unknown-task.',
  params: {
    task: { type: 'string', required: true, cli: 'task', description: 'A Task id.' },
    deleteBranch: { type: 'boolean', description: 'Also delete the branch, if its work is in the base branch.' },
    force: { type: 'boolean', description: 'Only after `cleanup` refused (task-busy, unmerged, uncommitted) and the user agreed to override it, or to stop a running Turn the user called off.' },
  },
  mcp: true,
  async run(p, ctx) {
    return ctx.request('cleanup', {
      task: p.task,
      ...(p.deleteBranch !== undefined ? { deleteBranch: p.deleteBranch } : {}),
      ...(p.force !== undefined ? { force: p.force } : {}),
    })
  },
}

/** Every command, by name. */
export const COMMANDS: Record<string, CommandSpec> = { launch, status, send, steer, reply, interrupt, queue, cleanup, wait, attach }

export const MCP_TOOLS = Object.values(COMMANDS).filter((c) => c.mcp)

/** The MCP tool definition (`tools/list`), generated from the table. */
export function toolDefinition(c: CommandSpec) {
  const properties: Record<string, unknown> = {}
  for (const [name, p] of Object.entries(c.params)) {
    properties[name] = p.type === 'string[]' ? { type: 'array', items: { type: 'string' }, description: p.description } : { type: p.type, description: p.description }
  }
  const required = Object.entries(c.params)
    .filter(([, p]) => p.required)
    .map(([n]) => n)
  return {
    name: c.name,
    description: c.description,
    inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false },
  }
}

/** Checks params against the table. Throws `bad-params` naming the param. */
export function validateParams(c: CommandSpec, raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) raw = {}
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new CcscxError('bad-params', `${c.name}: params must be an object`)
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const spec = c.params[k]
    if (!spec) throw new CcscxError('bad-params', `${c.name}: unknown param '${k}'`)
    if (v === undefined || v === null) continue
    const ok =
      spec.type === 'string[]'
        ? Array.isArray(v) && v.every((x) => typeof x === 'string')
        : spec.type === 'number'
          ? typeof v === 'number' && Number.isFinite(v)
          : typeof v === spec.type
    if (!ok) throw new CcscxError('bad-params', `${c.name}: '${k}' must be ${spec.type === 'string[]' ? 'an array of strings' : `a ${spec.type}`}`)
    out[k] = v
  }
  for (const [k, spec] of Object.entries(c.params))
    if (spec.required && (out[k] === undefined || out[k] === '')) throw new CcscxError('bad-params', `${c.name} needs '${k}'`)
  return out
}
