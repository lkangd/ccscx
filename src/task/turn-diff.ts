import type { TaskDoc } from '../registry/types'

/** Each Turn starts at its manual-edits commit, or the last recorded HEAD before the Turn. */
export function* turnDiffBases(task: TaskDoc) {
  let head = task.worktree?.baseCommit
  for (const turn of task.turns) {
    const base = turn.preTurnCommit ?? head
    yield { turn, base }
    head = turn.commit ?? base
  }
}
