// Running git for the Task service. Every call is outside Codex's sandbox (spec §5.4), in a given
// checkout, with a given environment. Failures carry git's stderr.
import { execFile } from 'node:child_process'
import { CcscxError } from '../core/errors'

export type GitOptions = {
  cwd: string
  env: NodeJS.ProcessEnv
  /** Kills git (and its hooks) after this long. */
  timeoutMs?: number
  input?: string
}

export class GitError extends CcscxError {
  constructor(
    readonly args: string[],
    readonly exitCode: number | null,
    readonly stderr: string,
    readonly timedOut: boolean,
  ) {
    super('git-failed', `git ${args.join(' ')} ${timedOut ? 'timed out' : `failed (${exitCode})`}${stderr ? `: ${stderr.trim()}` : ''}`)
  }
}

/** Runs git and resolves with its stdout, untrimmed. Rejects with GitError. */
export function runGit(args: string[], opts: GitOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      args,
      { cwd: opts.cwd, env: opts.env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: opts.timeoutMs ?? 0, killSignal: 'SIGKILL' },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout)
        const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean }
        reject(new GitError(args, typeof e.code === 'number' ? e.code : null, stderr || e.message, !!e.killed))
      },
    )
    if (opts.input !== undefined) child.stdin?.end(opts.input)
  })
}

/** Like runGit, but resolves to null instead of rejecting when git exits non-zero. */
export async function tryGit(args: string[], opts: GitOptions): Promise<string | null> {
  try {
    return await runGit(args, opts)
  } catch (e) {
    if (e instanceof GitError) return null
    throw e
  }
}

export async function currentBranch(g: { cwd: string; env: NodeJS.ProcessEnv }): Promise<string | null> {
  return (await tryGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], g))?.trim() || null
}

export async function recentSubjects(worktree: { baseCommit: string; path: string }, env: NodeJS.ProcessEnv): Promise<string[]> {
  const log = await tryGit(['log', '--date-order', '--no-merges', '-5', '--format=%s', worktree.baseCommit, '--'], { cwd: worktree.path, env })
  return log?.trimEnd().split('\n').filter(Boolean) ?? []
}

export async function branchOf(commitish: string, g: { cwd: string; env: NodeJS.ProcessEnv }): Promise<string | null> {
  const full = (await tryGit(['rev-parse', '--symbolic-full-name', commitish], g))?.trim()
  return full?.startsWith('refs/heads/') ? full.slice('refs/heads/'.length) : null
}

/** The paths in `git status --porcelain=v1 -z` output. A rename or copy entry is followed by its source path. */
export function porcelainPaths(out: string): string[] {
  const entries = out.split('\0')
  const paths: string[] = []
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!
    if (e.length < 4) continue
    paths.push(e.slice(3))
    if (e[0] === 'R' || e[0] === 'C') i++
  }
  return paths
}
