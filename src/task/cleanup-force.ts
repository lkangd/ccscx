import { CcscxError } from '../core/errors'
import type { TaskStatus } from '../registry/types'

export class CleanupForceGuard {
  private readonly refusals = new Map<string, number>()

  constructor(private now: () => number) {}

  async run<Result>(
    params: { task: string; deleteBranch?: boolean; force?: boolean },
    ownerId: string | null,
    status: TaskStatus,
    cleanup: (force: boolean) => Promise<Result>,
  ): Promise<Result> {
    if (ownerId === null) return cleanup(params.force === true)
    const now = this.now()
    for (const [key, expires] of this.refusals) if (expires < now) this.refusals.delete(key)
    const key = JSON.stringify([ownerId, params.task])
    const guarded = params.force === true && status !== 'running' && !this.refusals.has(key)
    try {
      const result = await cleanup(params.force === true && !guarded)
      this.refusals.delete(key)
      return result
    } catch (err) {
      if (err instanceof CcscxError && ['task-busy', 'unmerged', 'uncommitted'].includes(err.code)) {
        if (guarded)
          throw new CcscxError('force-without-refusal', `Task ${params.task} needs an override: ${err.message}`, [
            'Call ',
            { call: 'cleanup', args: { task: params.task, ...(params.deleteBranch ? { deleteBranch: true } : {}) } },
            ' without force first.',
          ])
        if (!params.force) this.refusals.set(key, this.now() + 10 * 60_000)
      }
      throw err
    }
  }
}
