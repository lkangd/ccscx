// What Codex is told about its environment (spec §4.4): the dynamic tools declared at
// `thread/start`, and the wrapper around each Turn's input.
import type { DynamicToolSpec, UserInput } from '../codex/protocol'

/** Declared on every `thread/start`. ccscx answers them through `item/tool/call` (tickets 07 and 10). */
export const DYNAMIC_TOOLS: DynamicToolSpec[] = [
  {
    type: 'function',
    name: 'ask',
    description:
      'Ask the Planning session that delegated this task a question, and wait for the answer. Use it when you are blocked on a decision you should not make alone. The call returns the reply.',
    inputSchema: {
      type: 'object',
      properties: { question: { type: 'string', description: 'The question, with the context needed to answer it.' } },
      required: ['question'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'notify',
    description:
      'Tell the Planning session something worth knowing that needs no answer (a finding, a change of plan, a milestone). Returns at once.',
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string' } },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'unshare',
    description:
      'Make a Shared path writable: replaces its read-only link into the main checkout with a local copy in this worktree.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'The Shared path, relative to the worktree root.' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
]

export type FirstTurnContext = {
  branch: string
  /** Shared paths linked into the Worktree, relative to its root. */
  sharedPaths: string[]
}

/** The first Turn's input: the Task prompt plus the facts of spec §4.4. */
export function firstTurnText(prompt: string, ctx: FirstTurnContext): string {
  const shared = ctx.sharedPaths.length
    ? `- These Shared paths are read-only links into the main checkout: ${ctx.sharedPaths.join(', ')}. To write to one, call \`unshare\` with its path first; that gives you a local, writable copy.`
    : '- Shared paths, if any, are read-only links into the main checkout. To write to one, call `unshare` with its path first; that gives you a local, writable copy.'
  return [
    prompt.trim(),
    '',
    '---',
    'How this task runs (from ccscx):',
    `- You are in a git worktree on branch ${ctx.branch}. ccscx commits your changes after every turn, so run no git commands that write (commit, add, stash, checkout, rebase...). They fail in the sandbox anyway.`,
    '- Your final message becomes the commit message and the summary the Planning session reads. Start it with a one-line summary of what you did, then give the details.',
    '- Call `ask` when you are blocked on a decision only the Planning session can make; it waits for the answer. Call `notify` for news that needs no answer; it returns at once.',
    shared,
  ].join('\n')
}

/** A late Steer's Turn input (spec §4.4): the Steer reached Codex after the Turn it was meant for. */
export function lateSteerText(text: string): string {
  return `Correction meant for your previous Turn, which has already ended: ${text.trim()}\n\nCheck your work against it.`
}

/** A Turn's prompt with the Steers sent while it waited to start (spec §6.1), appended in order. */
export function withSteers(prompt: string, steers: string[]): string {
  return [prompt.trim(), ...steers.map((s) => s.trim())].join('\n\n')
}

export function textInput(text: string): UserInput[] {
  return [{ type: 'text', text, text_elements: [] }]
}
