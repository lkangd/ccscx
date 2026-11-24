// The queue order (spec §6.2): a hook-fix Turn first, then late Steers in the order they came,
// then follow-ups FIFO; and how results show the queue (spec §7.1).
import { describe, expect, it } from 'vitest'
import { enqueue, heldText, queueView } from '../../src/task/messaging'
import { makeTaskDoc } from '../helpers/task-doc'

const AT = '2026-01-01T00:00:00.000Z'

describe('enqueue', () => {
  it('puts hook-fix first, then late Steers in order, then follow-ups FIFO', () => {
    const doc = makeTaskDoc({})
    enqueue(doc, 'follow-up', 'f1', 'owner', AT)
    enqueue(doc, 'late-steer', 's1', 'owner', AT)
    enqueue(doc, 'follow-up', 'f2', 'cli', AT)
    enqueue(doc, 'late-steer', 's2', 'cli', AT)
    enqueue(doc, 'hook-fix', 'h1', 'supervisor', AT)
    expect(doc.queue.items.map((q) => [q.id, q.prompt])).toEqual([
      ['q5', 'h1'],
      ['q2', 's1'],
      ['q4', 's2'],
      ['q1', 'f1'],
      ['q3', 'f2'],
    ])
  })
})

describe('queueView', () => {
  it('shows the hold and a one-line preview of each item', () => {
    const doc = makeTaskDoc({ id: 'fix-k3f9' })
    enqueue(doc, 'follow-up', 'Then document the fix\nin docs/auth.md, with an example of the redirect it now does.', 'owner', AT)
    expect(queueView(doc)).toEqual({ held: null, items: ['q1 follow-up: "Then document the fix in docs/auth.md, with an ex…"'] })
    expect(heldText(doc)).toBeNull()
    doc.queue.held = { reason: 'interrupted', atTurn: 2 }
    expect(queueView(doc).held).toBe('after turn 2 (interrupted)')
    expect(heldText(doc)).toBe('the queue is held after turn 2 (interrupted); queue(task=fix-k3f9, resume=true) runs it')
  })
})
