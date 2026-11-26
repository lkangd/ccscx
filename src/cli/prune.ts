// `ccscx prune [--older-than <dur>] [--dry-run] [--yes]` (spec §12), through the Supervisor. It
// asks for the plan first (a dry run), then, unless that is all it was asked for, confirms on a
// TTY (or takes `--yes`) and has the Supervisor remove exactly what was shown.
import { CcscxError } from '../core/errors'
import type { PruneResult } from '../task/prune'

export type PruneCli = {
  olderThan?: string
  dryRun: boolean
  yes: boolean
  request(params: Record<string, unknown>): Promise<PruneResult>
  /** Asks on a TTY; null when there is none. */
  confirm: ((question: string) => Promise<boolean>) | null
  /** Where the confirmation's plan goes (stderr). */
  note(text: string): void
}

export async function prune(o: PruneCli): Promise<PruneResult> {
  const base: Record<string, string> = o.olderThan === undefined ? {} : { olderThan: o.olderThan }
  const plan = await o.request({ ...base, dryRun: true })
  if (o.dryRun || isEmpty(plan)) return plan
  if (!o.yes) {
    if (!o.confirm)
      throw new CcscxError('needs-confirmation', `prune would remove ${summary(plan)}; off a terminal it needs --yes`, [
        { call: 'prune', args: { ...base, yes: true } },
      ])
    o.note(pruneText(plan, 'will remove'))
    if (!(await o.confirm('Go ahead? [y/N] '))) throw new CcscxError('not-confirmed', 'nothing pruned')
  }
  return o.request({ ...base, tasks: plan.records, codexVersions: plan.codexVersions })
}

const isEmpty = (r: PruneResult) => !r.records.length && !r.rollouts.length && !r.codexVersions.length

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function summary(r: PruneResult): string {
  const parts = [count(r.records.length, 'cleaned-up record'), count(r.rollouts.length, 'Codex rollout'), count(r.codexVersions.length, 'Codex version')]
  return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`
}

/** The human result: one line per kind of thing removed. */
export function pruneText(r: PruneResult, verb = r.dryRun ? 'would remove' : 'removed'): string {
  if (isEmpty(r)) return 'nothing to prune'
  const out: string[] = []
  if (r.records.length) out.push(`${verb} ${count(r.records.length, 'cleaned-up record')}: ${r.records.join(', ')}`)
  if (r.rollouts.length) out.push(`${verb} ${count(r.rollouts.length, 'Codex rollout')}`)
  if (r.codexVersions.length) out.push(`${verb} ${count(r.codexVersions.length, 'Codex version')}: ${r.codexVersions.join(', ')}`)
  return out.join('\n')
}
