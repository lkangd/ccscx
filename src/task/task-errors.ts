// The Task service's user-visible errors that need more than one line to build (spec §7.1): each
// with its code and the hint that names the call that gets past it.
import { CcscxError, type Hint } from '../core/errors'
import type { TaskDoc } from '../registry/types'
import type { CommitResult } from './commit'

/** `no-active-turn` (spec §7.1); a Task waiting for a slot has a waiting Turn to drop instead. */
export function noActiveTurn(doc: TaskDoc): CcscxError {
  const hint: Hint | undefined =
    doc.status === 'awaiting-slot' ? [{ call: 'queue', args: { task: doc.id, drop: '…' } }, ' drops the waiting Turn'] : undefined
  return new CcscxError('no-active-turn', `Task ${doc.id} has no active Turn (status: ${doc.status})`, hint)
}

export function notLoaded(doc: TaskDoc): CcscxError {
  return new CcscxError('task-not-loaded', `Task ${doc.id} was started by an earlier Supervisor; resuming its Codex session is not built yet`)
}

export function beingCleanedUp(doc: TaskDoc): CcscxError {
  return new CcscxError('task-busy', `Task ${doc.id} is being cleaned up`)
}

/** `deleteBranch` with no base branch to check against (a detached base, or one deleted since). */
export function noBaseBranch(doc: TaskDoc): CcscxError {
  const base = doc.worktree.baseBranch
  const why = base ? `its base branch ${base} is gone` : 'it was launched from a commit, not a branch'
  return new CcscxError('unmerged', `${doc.worktree.branch} can't be checked for unmerged work: ${why}. Nothing was removed.`, [
    { call: 'cleanup', args: { task: doc.id } },
    ' keeps the branch, or ',
    { call: 'cleanup', args: { task: doc.id, deleteBranch: true, force: true } },
    ' deletes it anyway',
  ])
}

/** `unmerged: N commits` (spec §5.5), in the 09 prototype's words. */
export function unmergedError(doc: TaskDoc, n: number): CcscxError {
  return new CcscxError('unmerged', `${n} commit(s) on ${doc.worktree.branch} are not in ${doc.worktree.baseBranch}. Nothing was removed.`, [
    `merge it into ${doc.worktree.baseBranch} first, `,
    { call: 'cleanup', args: { task: doc.id } },
    ' keeps the branch, or ',
    { call: 'cleanup', args: { task: doc.id, deleteBranch: true, force: true } },
    ' deletes it anyway',
  ])
}

/** `worktree-missing` (spec §3.1, §11): the Task has just failed; its work stays on its branch. */
export function worktreeMissingError(doc: TaskDoc, why: string): CcscxError {
  return new CcscxError('worktree-missing', `Task ${doc.id} failed: ${why}; its work is on ${doc.worktree.branch}`, [
    { call: 'cleanup', args: { task: doc.id } },
    ' removes it',
  ])
}

/** `uncommitted: hook-failed` (spec §5.5), listing the paths the hooks refused. */
export function uncommittedHookFailed(doc: TaskDoc, r: Extract<CommitResult, { kind: 'hook-failed' }>): CcscxError {
  const paths = r.staged.map((f) => f.path).join(', ')
  const hook = r.hook ?? 'a commit hook'
  return new CcscxError('uncommitted', `hook-failed: ${hook} refused the cleanup commit of ${paths}. Nothing was removed.`, [
    'fix it in the Worktree, ',
    { call: 'send', args: { task: doc.id, prompt: '…' } },
    ' to have Codex fix it, or ',
    { call: 'cleanup', args: { task: doc.id, force: true } },
    ' to commit it with --no-verify',
  ])
}
