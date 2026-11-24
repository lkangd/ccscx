// Commits (spec §5.4): the message rules, staging with the Shared-path excludes, and the commit
// itself, made outside Codex's sandbox with the user's git identity and signing off.
import type { ProgressSnapshot } from '../registry/types'
import { GitError, runGit, tryGit } from './git'

export type FileStat = { path: string; added: number; removed: number }

/** How a Turn ended, as the `Ccscx-Outcome` trailer and a WIP subject spell it. */
export type OutcomeLabel = 'completed' | 'interrupted (requested)' | 'interrupted (lost)' | 'failed'

export type CodexCommitInput = {
  taskId: string
  n: number
  outcome: OutcomeLabel
  codexSessionId: string
  finalMessage: string | null
  /** For the WIP body when there is no final message. */
  plan: ProgressSnapshot['plan']
  files: FileStat[]
}

const SUBJECT_MAX = 72
const BODY_MAX = 4_000

/** The commit message of a Codex Turn's end-of-Turn commit. */
export function codexCommitMessage(i: CodexCommitInput): string {
  const trailers = [
    'Ccscx-Source: codex',
    `Ccscx-Task: ${i.taskId}`,
    `Ccscx-Turn: ${i.n}`,
    `Ccscx-Outcome: ${i.outcome}`,
    `Codex-Session: ${i.codexSessionId}`,
  ].join('\n')
  const final = i.finalMessage?.trim() ?? ''
  const subject = final ? subjectOf(final) : null
  if (subject) {
    const body = final === subject ? '' : capBody(final)
    return [subject, body, trailers].filter(Boolean).join('\n\n') + '\n'
  }
  return [`WIP: turn ${i.n} ${i.outcome}`, wipBody(i.plan, i.files), trailers].filter(Boolean).join('\n\n') + '\n'
}

/**
 * The first line or sentence of a message, markdown stripped, at most 72 chars. Null if nothing
 * readable is left.
 */
export function subjectOf(message: string): string | null {
  const line = message
    .split('\n')
    .map((l) => stripMarkdown(l))
    .find((l) => /[\p{L}\p{N}]/u.test(l)) // rules, fences and stray markup carry no words
  if (!line) return null
  const sentence = /^(.+?[.!?])(?=\s|$)/.exec(line)?.[1] ?? line
  const subject = sentence.replace(/\.$/, '').trim()
  if (subject.length <= SUBJECT_MAX) return subject || null
  const cut = subject.slice(0, SUBJECT_MAX - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > SUBJECT_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`
}

function stripMarkdown(line: string): string {
  return line
    .replace(/^\s*(#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])\*([^*\s][^*]*)\*(?!\w)/g, '$1$2')
    .replace(/`+([^`]*)`+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function capBody(text: string): string {
  return text.length <= BODY_MAX ? text : `${text.slice(0, BODY_MAX).trimEnd()}\n\n[… cut by ccscx; the full message is in the Task's Turn record]`
}

const PLAN_MARK = { completed: '✓', inProgress: '▸', pending: '·' } as const

function wipBody(plan: ProgressSnapshot['plan'], files: FileStat[]): string {
  const parts: string[] = []
  if (plan.length) parts.push(['Plan:', ...plan.map((s) => `${PLAN_MARK[s.status]} ${s.step}`)].join('\n'))
  if (files.length) parts.push(['Files:', ...files.map(fileLine)].join('\n'))
  return parts.join('\n\n')
}

export function fileLine(f: FileStat): string {
  return `${f.path} (+${f.added} −${f.removed})`
}

// ---- git ----

export type CommitContext = {
  worktree: string
  env: NodeJS.ProcessEnv
  /** Every Shared path the Task recorded, linked or unshared: never staged. */
  excludes: string[]
  timeoutMs: number
}

export type CommitResult = { commit: string | null; commitError: string | null }

/**
 * Stages everything but the Shared paths and commits it with hooks. An empty stage makes no
 * commit. Failures are returned as `commitError`, never thrown.
 */
export async function commitWorktree(ctx: CommitContext, message: (staged: FileStat[]) => string): Promise<CommitResult> {
  const g = { cwd: ctx.worktree, env: ctx.env }
  try {
    await runGit(['add', '-A', '--', '.', ...(await unignored(ctx.excludes, g)).map((p) => `:(exclude,literal)${p}`)], g)
    const staged = parseNumstat(await runGit(['diff', '--cached', '--numstat', '--no-renames', '-z'], g))
    if (staged.length === 0) return { commit: null, commitError: null }
    await runGit(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--cleanup=whitespace', '-F', '-'], {
      ...g,
      input: message(staged),
      timeoutMs: ctx.timeoutMs,
    })
    return { commit: (await runGit(['rev-parse', 'HEAD'], g)).trim(), commitError: null }
  } catch (e) {
    if (!(e instanceof GitError)) throw e
    return { commit: null, commitError: e.message.slice(0, 2_000) }
  }
}

/**
 * The excludes git doesn't ignore already. `git add` fails on an exclude that names an ignored
 * path (an unshared `node_modules/` directory, say), and `-A` never stages an ignored one anyway.
 * A symlink is never matched by a `dir/` pattern, so a linked path always stays excluded.
 */
async function unignored(paths: string[], g: { cwd: string; env: NodeJS.ProcessEnv }): Promise<string[]> {
  if (!paths.length) return paths
  const out = await tryGit(['check-ignore', '--stdin', '-z'], { ...g, input: paths.join('\0') + '\0' })
  const ignored = new Set((out ?? '').split('\0').filter(Boolean))
  return paths.filter((p) => !ignored.has(p))
}

/**
 * The Turn record's `filesTouched` (spec §5.4 step 4): `--numstat` over the Turn's commit plus
 * whatever is still staged or unstaged in the Worktree.
 */
export async function filesTouched(worktree: string, env: NodeJS.ProcessEnv, commit: string | null): Promise<FileStat[]> {
  const g = { cwd: worktree, env }
  const parts: FileStat[][] = []
  if (commit) parts.push(parseNumstat(await runGit(['show', '--numstat', '--no-renames', '-z', '--format=', commit], g)))
  parts.push(parseNumstat(await runGit(['diff', 'HEAD', '--numstat', '--no-renames', '-z'], g)))
  const byPath = new Map<string, FileStat>()
  for (const f of parts.flat()) {
    const seen = byPath.get(f.path)
    if (seen) {
      seen.added += f.added
      seen.removed += f.removed
    } else byPath.set(f.path, { ...f })
  }
  return [...byPath.values()]
}

/** `git … --numstat -z` output. Binary files count as 0/0. */
export function parseNumstat(out: string): FileStat[] {
  const stats: FileStat[] = []
  for (const entry of out.split('\0')) {
    const m = /^\s*(\d+|-)\t(\d+|-)\t(.+)$/s.exec(entry)
    if (!m) continue
    stats.push({ path: m[3]!, added: m[1] === '-' ? 0 : Number(m[1]), removed: m[2] === '-' ? 0 : Number(m[2]) })
  }
  return stats
}
