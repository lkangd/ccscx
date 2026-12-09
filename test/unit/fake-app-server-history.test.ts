import { expect, it } from 'vitest'
import type { ThreadItem } from '../../src/codex/protocol'
import { listSavedItems } from '../fake-app-server/history'

const message = (id: string): ThreadItem => ({
  id, type: 'agentMessage', text: id, phase: 'commentary', memoryCitation: null, delivery: null, questions: null,
})

it('pages saved items within a Turn, across Turns, and in reverse', () => {
  const turns = [
    { id: 'first', items: ['one', 'two', 'three', 'four'].map(message) },
    { id: 'second', items: [message('five')] },
  ]
  const filter = { threadId: 'thread', turnId: 'first', limit: 2 }
  const first = listSavedItems(turns, filter)
  expect(first.data).toEqual(['one', 'two'].map((id) => ({
    turnId: 'first', item: message(id), startedAtMs: null, completedAtMs: null,
  })))
  expect(first.nextCursor).toEqual(expect.any(String))
  const last = listSavedItems(turns, { ...filter, cursor: first.nextCursor })
  expect(last.data.map(({ item }) => item.id)).toEqual(['three', 'four'])
  expect(last.nextCursor).toBeNull()
  expect(last.backwardsCursor).toEqual(expect.any(String))
  const reversed = listSavedItems(turns, { ...filter, cursor: last.backwardsCursor, sortDirection: 'desc' })
  expect(reversed.data.map(({ item }) => item.id)).toEqual(['two', 'one'])
  expect(listSavedItems(turns, { threadId: 'thread', sortDirection: 'desc', limit: 2 }).data.map(({ turnId }) => turnId))
    .toEqual(['second', 'first'])

  const anchored = listSavedItems(turns, { ...filter, cursor: { type: 'item', itemId: 'three' } })
  expect(anchored.data.map(({ item }) => item.id)).toEqual(['four'])
  expect(() => listSavedItems(turns, { ...filter, turnId: 'second', cursor: first.nextCursor })).toThrow(/cursor/)
})

it('middle-truncates saved command output to 64 KiB without splitting Unicode characters', () => {
  const oversized = `HEAD${'€'.repeat(15_000)}MIDDLE${'😀'.repeat(10_000)}TAIL`
  const exact = '😀'.repeat(16_384)
  const command = (id: string, aggregatedOutput: string): ThreadItem => ({
    type: 'commandExecution', id, command: 'test', cwd: '/tmp', pluginId: null, scriptPath: null,
    commandActions: [], processId: null, source: 'agent', status: 'completed', exitCode: 0, durationMs: 1,
    startedAtMs: 100, completedAtMs: 101, aggregatedOutput,
  })
  const items = [command('big', oversized), command('boundary', exact)]
  const page = listSavedItems([{ id: 'turn', items }], { threadId: 'thread', turnId: 'turn' })
  const saved = page.data[0]!
  expect(saved).toMatchObject({ turnId: 'turn', startedAtMs: 100, completedAtMs: 101 })
  if (saved.item.type !== 'commandExecution') throw new Error('expected a command item')
  const output = saved.item.aggregatedOutput!
  expect(output).toMatch(/^HEAD€+\n\.\.\. command output truncated for persistence \.\.\.\n(?:😀)+TAIL$/u)
  expect(Buffer.byteLength(output)).toBeLessThanOrEqual(65_536)
  expect(Buffer.byteLength(output)).toBeGreaterThan(65_530)
  expect(items[0]).toMatchObject({ aggregatedOutput: oversized })
  expect(page.data[1]?.item).toEqual(items[1])
})
