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
      'Set `needsPlanner` only when the Planning session may need to act before your turn ends: you found the brief is wrong or out of date, you are about to leave the agreed scope, or a risk the user must hear about now. Otherwise leave it false; ccscx delivers the note with your turn\'s result. Send findings you have verified.',
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string' }, needsPlanner: { type: 'boolean', default: false } },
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
  subjects: string[]
  /** Shared paths linked into the Worktree, relative to its root. */
  sharedPaths: string[]
}

const reportingRule = 'Report outcomes, decisions, deviations from the brief, open risks, and what the planner should check or decide. Omit one-off steps that do not affect later work or decisions: temporary scripts, environment workarounds, retries, and removed scratch files.'

function commitInstruction(subjects: string[]): string {
  return [
    'End your final message with `Commit: <subject>`, a short subject for the whole change in the repository’s style.',
    ...(subjects.length ? ['Recent base branch subjects:', ...subjects.map((subject) => `  - ${subject}`)] : []),
  ].join('\n')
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
    '- Start your final message with a one-line summary for the Planning session, then give the details.',
    `- ${reportingRule}`,
    `- ${commitInstruction(ctx.subjects)}`,
    '- Call `ask` when you are blocked on a decision only the Planning session can make; it waits for the answer. Call `notify` for news that needs no answer; it returns at once.',
    shared,
  ].join('\n')
}

/** A late Steer's Turn input (spec §4.4): the Steer reached Codex after the Turn it was meant for. */
export function lateSteerText(text: string): string {
  return `Correction meant for your previous Turn, which has already ended: ${text.trim()}\n\nCheck your work against it.`
}

/** The hook output a fix-up prompt carries (spec §8.4: about 8k), from the end. */
export const HOOK_OUTPUT_MAX = 8_000

/** The last `max` chars of a hook's output, starting at a line, with a marker when cut. */
export function hookOutputTail(output: string, max = HOOK_OUTPUT_MAX): string {
  const text = output.trimEnd()
  if (text.length <= max) return text
  const cut = text.slice(-max)
  const nl = cut.indexOf('\n')
  return `[… earlier output cut by ccscx]\n${nl >= 0 && nl < max / 2 ? cut.slice(nl + 1) : cut}`
}

const hookName = (hook: string | null) => (hook ? `the \`${hook}\` hook` : 'a commit hook')

/**
 * A fix-up Turn's input (spec §4.4): the hook output and what to do about it.
 */
export function hookFixText(i: { hook: string | null; output: string; timedOut: boolean; attempt: number; of: number; subjects: string[] }): string {
  const what = i.timedOut ? `${hookName(i.hook)} did not finish within the commit timeout` : `${hookName(i.hook)} failed`
  return [
    `ccscx could not commit your work: ${what} (fix-up attempt ${i.attempt} of ${i.of}). The output:`,
    '',
    '```',
    hookOutputTail(i.output) || '(no output)',
    '```',
    '',
    "Fix it, or use `ask` to coordinate with the Planning session if you can't. Fix your work, not the hook: the repo's hooks and git config are not yours to change, and ccscx commits nothing while they differ from when your turn started. Your changes are still uncommitted in the worktree; when this turn ends, ccscx commits all of them with the hooks again.",
    'If the hook rejected the commit message itself, give a compliant subject that includes the earlier turn’s work.',
    reportingRule,
    commitInstruction(i.subjects),
  ].join('\n')
}

/** The hook a `hookFixText` prompt names, or null. */
export function hookOfFixText(prompt: string): string | null {
  return /^ccscx could not commit your work: the `([^`]+)` hook/.exec(prompt)?.[1] ?? null
}

/** A Turn's input when the pre-Turn commit took edits made in the Worktree since the last Turn (spec §4.4). */
export function manualChangesText(text: string, i: { commit: string; files: string[] }): string {
  const files = i.files.length ? `: ${i.files.slice(0, 10).join(', ')}${i.files.length > 10 ? ', …' : ''}` : ''
  return `${text}\n\n---\nNote from ccscx: since your last turn, someone edited the worktree. ccscx committed those changes as ${i.commit.slice(0, 7)} ("Manual changes")${files}. Take them into account.`
}

/** A Turn's input when the pre-Turn commit's hooks refused the edits made since the last Turn (spec §4.4, §5.4). */
export function manualHookFailedText(text: string, i: { hook: string | null; output: string }): string {
  return [
    text,
    '',
    '---',
    `Note from ccscx: the worktree has uncommitted manual changes that failed ${i.hook ? `\`${i.hook}\`` : 'a commit hook'}:`,
    '```',
    hookOutputTail(i.output, 2_000) || '(no output)',
    '```',
    'They will be part of this turn’s commit, which runs the hooks again.',
  ].join('\n')
}

/** A Turn's prompt with the Steers sent while it waited to start (spec §6.1), appended in order. */
export function withSteers(prompt: string, steers: string[]): string {
  return [prompt.trim(), ...steers.map((s) => s.trim())].join('\n\n')
}

export function textInput(text: string): UserInput[] {
  return [{ type: 'text', text, text_elements: [] }]
}
