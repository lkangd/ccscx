// How a Turn ended, in words (spec §3.2, §5.4). The one source of the outcome wording: the
// `Ccscx-Outcome` trailer, a WIP subject and the logs use `outcomeLabel`; the pushes and results
// refine it with `outcomeText` (src/push/render.ts), which adds who interrupted and why it failed.
import type { Turn } from '../registry/types'

/** How a Turn ended, as the `Ccscx-Outcome` trailer and a WIP subject spell it. */
export type OutcomeLabel = 'completed' | 'interrupted (requested)' | 'interrupted (lost)' | 'failed'

export function outcomeLabel(turn: Pick<Turn, 'outcome' | 'interruptCause'>): OutcomeLabel {
  if (turn.outcome === 'interrupted') return `interrupted (${turn.interruptCause ?? 'lost'})`
  return turn.outcome === 'completed' ? 'completed' : 'failed'
}
