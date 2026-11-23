// Structured hints (spec §7.1, §12): the call that gets past an error, rendered in tool form for
// the MCP server (`queue(task=x, resume=true)`) and as a command for the CLI (`ccscx queue x --resume`).
import type { Hint, HintCall } from '../core/errors'

export function toolHint(h: Hint | undefined): string | undefined {
  return h?.length ? h.map((p) => (typeof p === 'string' ? p : toolCall(p))).join('') : undefined
}

export function cliHint(h: Hint | undefined): string | undefined {
  return h?.length ? h.map((p) => (typeof p === 'string' ? p : cliCall(p))).join('') : undefined
}

/** `name(k=v, …)`, strings unquoted, as in the push `→` lines. */
export function toolCall(c: HintCall): string {
  const args = Object.entries(c.args ?? {}).map(([k, v]) => `${k}=${v}`)
  return `${c.call}(${args.join(', ')})`
}

/** Text params go last as the trailing argument (spec §12 "Text"). */
const TEXT_PARAMS = new Set(['prompt', 'text'])

/** The CLI name of a tool's twin, for the few that differ. A tool without a twin keeps its tool form. */
const CLI_TWIN: Record<string, (args: HintCall['args']) => string | null> = {
  status: (a) => (a?.task !== undefined ? 'show' : 'list'),
  wait: () => 'tail',
  attach: () => null,
}

/** `ccscx <command> <task> --flag value … <text>`: the MCP params in kebab-case (spec §12 "Flags"). */
export function cliCall(c: HintCall): string {
  const args = c.args ?? {}
  const name = CLI_TWIN[c.call] ? CLI_TWIN[c.call]!(args) : c.call
  if (name === null) return toolCall(c)
  const words = ['ccscx', name]
  if (args.task !== undefined) words.push(String(args.task))
  for (const [k, v] of Object.entries(args)) {
    if (k === 'task' || TEXT_PARAMS.has(k)) continue
    if (v === false) continue
    words.push(`--${kebab(k)}`)
    if (v !== true) words.push(String(v))
  }
  for (const [k, v] of Object.entries(args)) if (TEXT_PARAMS.has(k)) words.push(String(v))
  if (c.call === 'wait') words.push('--follow')
  return words.join(' ')
}

export function kebab(name: string): string {
  return name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)
}
