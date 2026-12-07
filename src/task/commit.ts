// Commits (spec §5.4): the message rules, staging with the Shared-path excludes, and the commit
// itself, made outside Codex's sandbox with the user's git identity and signing off.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { Clock } from '../core/clock'
import type { ProgressSnapshot, TaskConfigSnapshot } from '../registry/types'
import { shellArgv } from './env'
import type { OutcomeLabel } from './outcome'
import { GitError, runGit, tryGit } from './git'
import { hooksChanged, hooksChangedError, type HooksSnapshot, hooksSnapshot } from './hooks-guard'

export type FileStat = { path: string; added: number; removed: number }

export type { OutcomeLabel }

export type CodexCommitInput = {
  taskId: string
  n: number
  outcome: OutcomeLabel
  codexSessionId: string
  finalMessage: string | null
  subject?: string | null
  /** For the WIP body when there is no final message. */
  plan: ProgressSnapshot['plan']
  files: FileStat[]
}

const SUBJECT_MAX = 72
const BODY_MAX = 2_000

export function splitCommitSubject(message: string | null): { summary: string | null; subject: string | null } {
  const text = message?.trimEnd() ?? ''
  const lastLine = text.lastIndexOf('\n') + 1
  const marker = /^Commit:[ \t]+(.+)$/.exec(text.slice(lastLine))
  if (!marker) return { summary: text || null, subject: null }
  return { summary: text.slice(0, lastLine).trimEnd() || null, subject: marker[1]!.trim() }
}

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
  const subject = i.subject ?? subjectOf(final)
  if (subject) {
    const body = final.slice(0, BODY_MAX).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
    return [subject, body, `Full summary: ccscx show ${i.taskId} --verbose`, trailers].filter(Boolean).join('\n\n') + '\n'
  }
  return [`WIP: turn ${i.n} ${i.outcome}`, wipBody(i.plan, i.files), trailers].filter(Boolean).join('\n\n') + '\n'
}

/**
 * The pre-Turn commit of edits made in the Worktree between Turns (spec §5.4). It carries the
 * Turn it came before, so recovery can find it by `Ccscx-Source: manual` + Turn n (spec §11).
 */
export function manualCommitMessage(i: { taskId: string; n: number; files: FileStat[] }): string {
  const trailers = ['Ccscx-Source: manual', `Ccscx-Task: ${i.taskId}`, `Ccscx-Turn: ${i.n}`].join('\n')
  return [`Manual changes before turn ${i.n}`, filesBody(i.files), trailers].filter(Boolean).join('\n\n') + '\n'
}

/**
 * Cleanup's final commit of stray changes (spec §5.5). `hooksSkipped`: the forced commit made with
 * `--no-verify` after the hooks refused it, the only commit ccscx ever makes without hooks.
 */
export function cleanupCommitMessage(i: { taskId: string; files: FileStat[]; hooksSkipped?: boolean }): string {
  const trailers = ['Ccscx-Source: cleanup', `Ccscx-Task: ${i.taskId}`, ...(i.hooksSkipped ? ['Ccscx-Hooks: skipped'] : [])].join('\n')
  const subject = i.hooksSkipped ? 'WIP (hooks skipped): changes at cleanup' : 'Changes at cleanup'
  return [subject, filesBody(i.files), trailers].filter(Boolean).join('\n\n') + '\n'
}

function filesBody(files: FileStat[]): string {
  return files.length ? ['Files:', ...files.map(fileLine)].join('\n') : ''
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
  /** The Task branch (`ccscx/<id>`). A commit needs HEAD to be on it. */
  branch: string
  /** The merged environment (spec §9.3): git and its hooks run with it. */
  env: NodeJS.ProcessEnv
  /** Every Shared path the Task recorded, linked or unshared: never staged. */
  excludes: string[]
  /** `commit.timeoutMinutes`, hooks included. Running past it counts as a hook failure. */
  timeoutMs: number
  clock: Clock
  /** `login` runs the commit, and so its hooks, under `$SHELL -lc` (spec §9.3). */
  shell: TaskConfigSnapshot['shell']
  /** `--no-verify`. Only cleanup's forced commit skips hooks (spec §5.5). */
  noVerify?: boolean
  /**
   * What git ran at commit time when the Turn started (`hooks-guard.ts`). If the hooks or their
   * config differ now, nothing is staged or run and the result is `hooks-changed`.
   */
  hooksBaseline?: HooksSnapshot
}

/**
 * What one commit point came to (spec §5.4). `hook-failed`: a hook exited non-zero or the commit
 * timed out; `hook` names it when git said which, and `output` is what git and the hooks printed.
 * `staged` is what the commit took, or would have.
 */
export type CommitResult =
  | { kind: 'committed'; commit: string; staged: FileStat[] }
  | { kind: 'empty' }
  | { kind: 'hook-failed'; hook: string | null; exitCode?: number; output: string; timedOut: boolean; staged: FileStat[] }
  | { kind: 'branch-switched'; head: string | null }
  | { kind: 'worktree-missing'; message: string }
  | { kind: 'hooks-changed'; changed: string[] }
  | { kind: 'error'; message: string }

/**
 * One commit point (spec §5.4): checks that the Worktree exists and HEAD is on the Task branch,
 * stages everything but the Shared paths and commits it with hooks, outside the sandbox. An empty
 * stage makes no commit. Nothing is thrown for a git failure; it comes back as a result.
 */
export async function commitWorktree(ctx: CommitContext, message: (staged: FileStat[]) => string): Promise<CommitResult> {
  const missing = worktreeMissing(ctx.worktree)
  if (missing) return { kind: 'worktree-missing', message: missing }
  const g = { cwd: ctx.worktree, env: ctx.env }
  try {
    const head = (await tryGit(['symbolic-ref', '--quiet', 'HEAD'], g))?.trim() || null
    if (head !== `refs/heads/${ctx.branch}`) return { kind: 'branch-switched', head: head?.replace(/^refs\/heads\//, '') ?? null }
    // Before `git add`, which runs filters and fsmonitor too: nothing a Turn changed may run.
    if (ctx.hooksBaseline) {
      const changed = hooksChanged(ctx.hooksBaseline, await hooksSnapshot(ctx.worktree, ctx.env))
      if (changed.length) return { kind: 'hooks-changed', changed }
    }
    await runGit(['add', '-A', '--', '.', ...(await unignored(ctx.excludes, g)).map((p) => `:(exclude,literal)${p}`)], g)
    const staged = parseNumstat(await runGit(['diff', '--cached', '--numstat', '--no-renames', '-z'], g))
    if (staged.length === 0) return { kind: 'empty' }
    const r = await runCommit(ctx, message(staged))
    if (r.code === 0 && !r.timedOut) return { kind: 'committed', commit: (await runGit(['rev-parse', 'HEAD'], g)).trim(), staged }
    if (r.timedOut || r.failedHook) return { kind: 'hook-failed', hook: r.failedHook?.name ?? r.runningHook, exitCode: r.failedHook?.code, output: r.output, timedOut: r.timedOut, staged }
    return { kind: 'error', message: gitMessage(r.output || `git commit exited ${r.code}`) }
  } catch (e) {
    if (!(e instanceof GitError)) throw e
    return { kind: 'error', message: gitMessage(e.stderr || e.message) }
  }
}

/** The Turn record's `commitError` for a commit point's result (spec §10.2). */
export function commitErrorOf(r: CommitResult): string | null {
  switch (r.kind) {
    case 'committed':
    case 'empty':
      return null
    case 'hook-failed':
    case 'branch-switched':
    case 'worktree-missing':
      return r.kind
    case 'hooks-changed':
      return hooksChangedError(r.changed)
    case 'error':
      return r.message
  }
}

/**
 * Why the Worktree can't be committed to: its directory, or git's worktree metadata, is gone
 * (spec §3.1 `worktree-missing`). Null when both are there.
 */
export function worktreeMissing(worktree: string): string | null {
  if (!existsSync(worktree)) return `the Worktree directory ${worktree} is gone`
  let dotGit: string
  try {
    dotGit = readFileSync(join(worktree, '.git'), 'utf8')
  } catch {
    return `the Worktree ${worktree} has no .git file`
  }
  const m = /^gitdir: (.+)$/m.exec(dotGit)
  const gitdir = m ? resolve(worktree, m[1]!.trim()) : null
  if (!gitdir || !existsSync(join(gitdir, 'HEAD'))) return `git's worktree metadata for ${worktree} is gone${gitdir ? ` (${gitdir})` : ''}`
  return null
}

/** The line of git's output that says what went wrong: its first `fatal:`/`error:` line, else its first line. */
function gitMessage(out: string): string {
  const lines = out.split('\n').map((l) => l.trim()).filter(Boolean)
  const line = lines.find((l) => /^(fatal|error):/.test(l)) ?? lines[0] ?? 'git failed'
  return line.length > 500 ? `${line.slice(0, 499)}…` : line
}

type HookTrace = { failedHook: { name: string; code?: number } | null; runningHook: string | null }
type CommitRun = { code: number | null; timedOut: boolean; output: string } & HookTrace

const OUTPUT_KEPT = 64 * 1024

/**
 * `git commit`, with the hooks it runs. Detached, so a timeout kills the hooks too, as a group.
 * git's trace2 events say which hook ran and which one failed.
 */
async function runCommit(ctx: CommitContext, message: string): Promise<CommitRun> {
  const traceDir = mkdtempSync(join(tmpdir(), 'ccscx-commit-'))
  const trace = join(traceDir, 'trace2.json')
  const args = ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--cleanup=whitespace', ...(ctx.noVerify ? ['--no-verify'] : []), '-F', '-']
  const [file, ...argv] = ctx.shell === 'login' ? shellArgv('login', `exec git ${args.join(' ')}`, ctx.env) : ['git', ...args]
  try {
    const run = await new Promise<Omit<CommitRun, 'failedHook' | 'runningHook'>>((done) => {
      const child = spawn(file, argv, { cwd: ctx.worktree, env: { ...ctx.env, GIT_TRACE2_EVENT: trace }, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
      let output = ''
      const keep = (b: Buffer) => {
        output += b.toString('utf8')
        if (output.length > OUTPUT_KEPT) output = output.slice(-OUTPUT_KEPT)
      }
      child.stdout!.on('data', keep)
      child.stderr!.on('data', keep)
      child.stdin!.on('error', () => {}) // a hook that fails before git reads the message
      child.stdin!.end(message)
      let exit: number | null | undefined
      let timedOut = false
      let settled = false
      const settle = (code: number | null) => {
        if (settled) return
        settled = true
        ctx.clock.clearTimeout(timer)
        done({ code, timedOut, output })
      }
      const timer = ctx.clock.setTimeout(() => {
        if (exit !== undefined) return settle(exit) // git is done; something it left behind holds the pipes
        timedOut = true
        try {
          process.kill(-child.pid!, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }, ctx.timeoutMs)
      child.once('error', (e) => {
        output += `\nfatal: could not run git: ${e.message}`
        settle(null)
      })
      child.once('exit', (code) => {
        exit = code
        if (timedOut) settle(code)
      })
      child.once('close', (code) => settle(code))
    })
    return { ...run, ...hooksIn(trace) }
  } finally {
    rmSync(traceDir, { recursive: true, force: true })
  }
}

/** From git's trace2 events: the hook that exited non-zero, and one that started but never ended. */
function hooksIn(trace: string): HookTrace {
  let text = ''
  try {
    text = readFileSync(trace, 'utf8')
  } catch {
    return { failedHook: null, runningHook: null }
  }
  const hooks = new Map<number, string>()
  const ended = new Set<number>()
  let failedHook: HookTrace['failedHook'] = null
  for (const line of text.split('\n')) {
    let e: { event?: string; child_id?: number; child_class?: string; hook_name?: string; argv?: string[]; code?: number }
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (e.event === 'child_start' && e.child_class === 'hook' && typeof e.child_id === 'number')
      hooks.set(e.child_id, e.hook_name ?? basename(e.argv?.[0] ?? 'hook'))
    if (e.event === 'child_exit' && typeof e.child_id === 'number' && hooks.has(e.child_id)) {
      ended.add(e.child_id)
      if (e.code !== 0) failedHook ??= { name: hooks.get(e.child_id)!, code: e.code }
    }
  }
  const running = [...hooks].find(([id]) => !ended.has(id))
  return { failedHook, runningHook: running?.[1] ?? null }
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

/**
 * A commit ccscx made on the Task's branch for Turn `n` (`Ccscx-Source` codex or manual, with its
 * `Ccscx-Task` and `Ccscx-Turn` trailers), newest first; null if there is none. Recovery adopts it
 * instead of committing again when a crash came between the commit and its Registry write (spec §11).
 */
export async function findTurnCommit(o: {
  worktree: string
  env: NodeJS.ProcessEnv
  branch: string
  base: string
  taskId: string
  n: number
  source: 'codex' | 'manual'
}): Promise<string | null> {
  const field = (key: string) => `%(trailers:key=${key},valueonly,separator=%x2c)`
  const format = `%H%x1f${field('Ccscx-Source')}%x1f${field('Ccscx-Task')}%x1f${field('Ccscx-Turn')}%x1e`
  const out = await tryGit(['log', `--format=${format}`, `${o.base}..refs/heads/${o.branch}`], { cwd: o.worktree, env: o.env })
  for (const rec of (out ?? '').split('\x1e')) {
    const [sha, source, task, turn] = rec.trim().split('\x1f').map((s) => s.trim())
    if (sha && source === o.source && task === o.taskId && turn === String(o.n)) return sha
  }
  return null
}

/** The paths a commit changed. */
export async function commitPaths(worktree: string, env: NodeJS.ProcessEnv, commit: string): Promise<string[]> {
  const out = await runGit(['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', commit], { cwd: worktree, env })
  return out.split('\0').filter(Boolean)
}
