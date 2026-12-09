import { expect, it } from 'vitest'
import { type Buffered, frameBytes, payload, TranscriptQueue, TRANSCRIPT_QUEUE_LIMIT } from '../../src/task/transcript-queue'

const append = (id: string, text: string): Buffered => ({ frame: { type: 'append', id, turn: 1, field: 'text', text } })
const item = (id: string, text: string): Buffered => ({ complete: true, frame: { type: 'item', id, turn: 1, kind: 'message', text } })

it('holds one batched append per item until the batch is ready', () => {
  const queue = new TranscriptQueue()
  for (const [id, text] of [['first', 'a'], ['second', 'z'], ['first', 'b']] as const) {
    expect(queue.push(append(id, text), TRANSCRIPT_QUEUE_LIMIT)).toBe(true)
  }
  expect(queue.shift()).toBeUndefined()
  queue.flushBatch()
  expect(queue.shift()).toEqual(append('first', 'ab'))
  expect(queue.shift()).toEqual(append('second', 'z'))
  expect(queue.shift()).toBeUndefined()
})

it('counts JSON escaping toward the byte limit and reports losses between reliable frames', () => {
  const queue = new TranscriptQueue()
  const before = item('before', 'Started')
  const completed = item('flood', 'Done')
  expect(queue.push(before, TRANSCRIPT_QUEUE_LIMIT)).toBe(true)
  expect(queue.push(append('flood', '\0'.repeat(100_000)), TRANSCRIPT_QUEUE_LIMIT)).toBe(true)
  expect(queue.push(append('flood', '\0'.repeat(100_000)), TRANSCRIPT_QUEUE_LIMIT)).toBe(true)
  expect(queue.push(completed, TRANSCRIPT_QUEUE_LIMIT)).toBe(true)
  expect([...queue.events()].map(payload)).toEqual([
    payload(before), { type: 'overflow', ids: ['flood'] }, payload(completed),
  ])
})

it('rejects a reliable frame that cannot fit without discarding previously queued reliable frames', () => {
  const queue = new TranscriptQueue()
  const before = item('before', 'Started')
  const capacity = frameBytes(payload(before))
  expect(queue.push(before, capacity)).toBe(true)
  expect(queue.push(item('after', 'Done'), capacity)).toBe(false)
  expect(queue.shift()).toEqual(before)
})
