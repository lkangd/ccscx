import type { ThreadItem, Turn } from '../../src/codex/protocol'
import type { ThreadItemsListParams } from '../../src/codex/generated/v2/ThreadItemsListParams'
import type { ThreadItemsListResponse } from '../../src/codex/generated/v2/ThreadItemsListResponse'
import { RpcError } from '../../src/codex/rpc'

const COMMAND_OUTPUT_LIMIT = 64 * 1024
const TRUNCATION_MARKER = '\n... command output truncated for persistence ...\n'

function truncateCommandOutput(output: string): string {
  if (Buffer.byteLength(output) <= COMMAND_OUTPUT_LIMIT) return output
  const bytes = Buffer.from(output)
  const retained = COMMAND_OUTPUT_LIMIT - Buffer.byteLength(TRUNCATION_MARKER)
  let headEnd = Math.floor(retained / 2)
  let tailStart = bytes.length - (retained - headEnd)
  const isContinuation = (index: number) => (bytes[index]! & 0xc0) === 0x80
  while (isContinuation(headEnd)) headEnd--
  while (isContinuation(tailStart)) tailStart++
  return bytes.toString('utf8', 0, headEnd) + TRUNCATION_MARKER + bytes.toString('utf8', tailStart)
}

export function listSavedItems(turns: readonly Pick<Turn, 'id' | 'items'>[], params: ThreadItemsListParams): ThreadItemsListResponse {
  const { threadId, turnId, cursor, sortDirection } = params
  const entries = turns
    .filter((turn) => turnId == null || turn.id === turnId)
    .flatMap((turn) => turn.items.map((item) => ({ turnId: turn.id, item })))
  if (sortDirection === 'desc') entries.reverse()

  const encode = (entry: { turnId: string; item: ThreadItem }) =>
    Buffer.from(JSON.stringify([threadId, turnId ?? null, entry.turnId, entry.item.id])).toString('base64url')
  let start = 0
  if (cursor != null) {
    if (typeof cursor !== 'string' && !turnId) throw new RpcError(-32602, 'turnId is required when cursor is an item anchor')
    const index = entries.findIndex((entry) => typeof cursor === 'string' ? encode(entry) === cursor : entry.item.id === cursor.itemId)
    if (index < 0) throw new RpcError(-32602, 'invalid thread/items/list cursor')
    start = index + 1
  }

  const limit = Math.min(100, Math.max(1, params.limit ?? 25))
  const page = entries.slice(start, start + limit)
  const data = page.map(({ turnId, item }) => ({
    turnId,
    startedAtMs: item.startedAtMs ?? null,
    completedAtMs: item.completedAtMs ?? null,
    item: item.type === 'commandExecution' && item.aggregatedOutput != null
      ? { ...item, aggregatedOutput: truncateCommandOutput(item.aggregatedOutput) }
      : item,
  }))
  return {
    data,
    nextCursor: start + page.length < entries.length ? encode(page.at(-1)!) : null,
    backwardsCursor: page[0] ? encode(page[0]) : null,
  }
}
