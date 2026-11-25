// The git steps of cleanup (spec §5.5). Each one is idempotent: run again after a crash, it finds
// its work done and does nothing, so startup can finish a half-done cleanup from its intent.
import { existsSync, rmSync } from 'node:fs'
import { relative } from 'node:path'
import { type GitOptions, runGit, tryGit } from './git'

/** The commit a branch points at, or null if there is no such branch. */
export async function branchTip(branch: string, g: GitOptions): Promise<string | null> {
  return (await tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], g))?.trim() || null
}

/**
 * How many of the branch's commits are not in `base` (spec §5.5): none if the tip is reachable from
 * it, else the commits `git cherry` finds no equivalent patch for. A squash-merge of several commits
 * isn't detected. Null when `base` isn't a branch here.
 */
export async function unmergedCommits(tip: string, base: string, g: GitOptions): Promise<number | null> {
  const baseRef = `refs/heads/${base}`
  if (!(await tryGit(['rev-parse', '--verify', '--quiet', baseRef], g))) return null
  if ((await tryGit(['merge-base', '--is-ancestor', tip, baseRef], g)) !== null) return 0
  const out = await runGit(['cherry', baseRef, tip], g)
  return out.split('\n').filter((l) => l.startsWith('+')).length
}

/**
 * `git worktree unlock`, then `git worktree remove --force`. A Worktree whose directory or metadata
 * is already gone gets `git worktree prune` instead; a directory git no longer knows is removed if it
 * lies under ccscx's own worktrees dir. Run with `g.cwd` in the repo, not in the Worktree.
 */
export async function removeWorktree(path: string, worktreesDir: string, g: GitOptions): Promise<void> {
  await tryGit(['worktree', 'unlock', path], g) // not locked (any more) is fine
  const removed = existsSync(path) && (await tryGit(['worktree', 'remove', '--force', path], g)) !== null
  if (!removed) await runGit(['worktree', 'prune'], g) // it leaves locked Worktrees (other Tasks') alone
  const rel = relative(worktreesDir, path)
  if (existsSync(path) && rel && !rel.startsWith('..')) rmSync(path, { recursive: true, force: true })
}

/** Deletes the branch if it is still there. */
export async function deleteBranch(branch: string, g: GitOptions): Promise<void> {
  if (await branchTip(branch, g)) await runGit(['branch', '-D', branch], g)
}
