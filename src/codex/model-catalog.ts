import { DEFAULT_TIMINGS, type Timings } from '../core/timings'
import type { Clock, Timer } from '../core/clock'
import { CcscxError } from '../core/errors'
import type { CodexConnection } from './adapter'
import type { ClientResponses } from './protocol'

export async function readModelIds(conn: Pick<CodexConnection, 'request'>): Promise<string[]> {
  const ids: string[] = []
  const cursors = new Set<string>()
  let cursor: string | null = null
  do {
    const page: ClientResponses['model/list'] = await conn.request('model/list', { cursor, limit: null, includeHidden: true })
    for (const model of page.data) ids.push(model.id)
    cursor = page.nextCursor
    if (cursor === null) break
    if (cursors.has(cursor)) throw new Error('repeated model/list cursor')
    cursors.add(cursor)
  } while (true)
  return ids
}

function tokens(name: string): Set<string> {
  return new Set(name.toLowerCase().split(/[-\s]+/).filter(Boolean))
}

function closest(model: string, ids: string[]): string | undefined {
  const wanted = tokens(model)
  let best: string | undefined
  let bestScore = -1
  for (const id of ids) {
    const parts = tokens(id)
    const overlap = [...parts].filter((part) => wanted.has(part)).length
    const score = overlap / (wanted.size + parts.size - overlap || 1)
    if (score > bestScore) {
      best = id
      bestScore = score
    }
  }
  return best
}

type CatalogResult = { ids: string[]; expires: number } | { warning: string; expires: number }

export class ModelCatalog {
  private cached?: CatalogResult
  private pending?: Promise<CatalogResult>

  constructor(
    private clock: Clock,
    private read: () => Promise<string[]>,
    private timings: Pick<Timings, 'modelListTimeoutMs' | 'modelListBackoffMs'> = DEFAULT_TIMINGS,
  ) {}

  async check(model: string | null | undefined): Promise<string[]> {
    if (!model) return []
    let result = this.cached
    if (!result || result.expires <= this.clock.now()) {
      this.pending ??= this.refresh().finally(() => { this.pending = undefined })
      result = await this.pending
    }
    if ('warning' in result) return [`Model '${model}' not checked: ${result.warning}; launching anyway`]
    const { ids } = result
    if (ids.includes(model)) return []
    const match = closest(model, ids)
    throw new CcscxError('model-unknown', `Unknown Codex model '${model}'. Available IDs: ${ids.join(', ') || '(none)'}`, match ? [`Did you mean ${match}?`] : undefined)
  }

  private async refresh(): Promise<CatalogResult> {
    let timer: Timer
    const timeout = new Promise<never>((_, reject) => {
      timer = this.clock.setTimeout(() => reject(new Error('request timed out')), this.timings.modelListTimeoutMs)
    })
    try {
      const ids = await Promise.race([this.read(), timeout])
      this.cached = { ids, expires: this.clock.now() + 5 * 60_000 }
    } catch (error) {
      const now = this.clock.now()
      const time = new Date(now).toISOString().slice(11, 16)
      const reason = error instanceof Error ? error.message : String(error)
      this.cached = { warning: `model/list failed at ${time} UTC (${reason})`, expires: now + this.timings.modelListBackoffMs }
    } finally {
      this.clock.clearTimeout(timer!)
    }
    return this.cached
  }
}
