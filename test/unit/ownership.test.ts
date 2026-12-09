// Ownership as a caller sees it, the not-owner guard and the catch-up shape (spec §3.4, §7.1).
import { describe, expect, it } from 'vitest'
import type { CcscxError } from '../../src/core/errors'
import type { Turn } from '../../src/registry/types'
import { acknowledgeTurns, catchUp, catchUpTurn, ownerLabel, ownerView, requireOwner, turnLine, undelivered } from '../../src/task/ownership'
import { renderCatchUp } from '../../src/push/render'
import { finishedEvent } from '../../src/push/supervisor'
import { NOTIFY_STORED_MAX, storeNotify, turnNotifies } from '../../src/task/messaging'
import { statusView } from '../../src/commands/status-view'
import { taskStatus } from '../../src/task/status'
import { makeTaskDoc } from '../helpers/task-doc'

const ended = (n: number, o: Partial<Turn> = {}): Turn => ({
  n,
  kind: 'follow-up',
  codexTurnId: `t${n}`,
  prompt: 'p',
  steers: [],
  startedAt: '2026-01-01T00:00:00.000Z',
  endedAt: '2026-01-01T00:01:00.000Z',
  outcome: 'completed',
  finalMessage: null,
  filesTouched: [],
  preTurnCommit: null,
  commit: null,
  commitError: null,
  hookFix: null,
  ...o,
})

describe('the owner as a caller sees it', () => {
  const doc = makeTaskDoc({ id: 'fix-k3f9', ownerId: 'a' })
  it('is you for the owner, another Planning session otherwise, nobody when unowned', () => {
    expect(ownerLabel(ownerView(doc, { ownerId: 'a' }, true))).toBe('you')
    expect(ownerLabel(ownerView(doc, { ownerId: 'b' }, true))).toBe('another Planning session (attached)')
    expect(ownerLabel(ownerView(doc, { ownerId: 'b' }, false))).toBe('another Planning session (gone)')
    expect(ownerView(doc, { ownerId: null }, true)).toBe('attached')
    expect(ownerLabel(ownerView(makeTaskDoc({ ownerId: null }), { ownerId: 'a' }, false))).toBe('nobody')
  })
})

describe('the not-owner guard', () => {
  it('lets the owner and the human CLI through', () => {
    const doc = makeTaskDoc({ id: 'fix-k3f9', ownerId: 'a' })
    expect(() => requireOwner(doc, { ownerId: 'a' }, true)).not.toThrow()
    expect(() => requireOwner(doc, { ownerId: null }, true)).not.toThrow()
  })

  it('refuses another session, with the attach hint, even for an unowned Task', () => {
    let err: CcscxError | null = null
    try {
      requireOwner(makeTaskDoc({ id: 'fix-k3f9', ownerId: null }), { ownerId: 'b' }, false)
    } catch (e) {
      err = e as CcscxError
    }
    expect(err).toMatchObject({ code: 'not-owner', message: 'Task fix-k3f9 belongs to nobody.' })
    expect(err!.hint).toEqual([{ call: 'attach', args: { task: 'fix-k3f9' } }, ' takes it over first'])
  })
})

describe('the catch-up', () => {
  it('lists only the ended Turns past the watermark, hook-fix Turns folded into their root', () => {
    const doc = makeTaskDoc({
      id: 'fix-k3f9',
      status: 'idle',
      turns: [
        ended(1, { commit: 'aaaaaaa1111', finalMessage: 'Did the first thing.' }),
        ended(2, {
          finalMessage: 'Added the feature.',
          commitError: 'hook-failed',
          hookFixResult: { attempts: 1, result: 'committed', hookOutputTail: '' },
        }),
        ended(3, { kind: 'hook-fix', hookFix: { rootTurn: 2, attempt: 1 }, commit: 'bbbbbbb2222', finalMessage: 'Fixed lint.' }),
        ended(4, { outcome: 'interrupted', interruptCause: 'lost', commitError: 'hook-failed' }),
        ended(5, { outcome: 'failed', failureCause: 'rate-limit', failureMessage: 'Too many requests' }),
      ],
      delivery: { turnsDelivered: 1, notifiesDelivered: 0 },
    })
    expect(catchUp(doc).turnsWhileAway).toEqual([
      'turn 2 + fix-up turn 3 completed · commit bbbbbbb · Added the feature',
      'turn 4 interrupted (lost) · NOT committed (hook-failed) · (no final message)',
      'turn 5 failed (rate limit) · no commit · Too many requests',
    ])
  })

  it('leaves out a root Turn while its hook-fix chain still runs', () => {
    const root = ended(1, { commitError: 'hook-failed' })
    const queued = makeTaskDoc({
      status: 'running',
      turns: [root],
      queue: { held: null, items: [{ id: 'q1', kind: 'hook-fix', prompt: 'fix', enqueuedAt: 'x', by: 'supervisor' }] },
    })
    expect(undelivered(queued)).toBeNull()
    const running = makeTaskDoc({ status: 'running', turns: [root, { ...ended(2, { kind: 'hook-fix', hookFix: { rootTurn: 1, attempt: 1 } }), endedAt: null }] })
    expect(undelivered(running)).toBeNull()
  })

  it('keeps held Notes with their chain across attach and catch-up, separate from urgent acknowledgments', () => {
    const root = ended(1, { finalMessage: 'Full root summary.', hookFixResult: { attempts: 1, result: 'committed', hook: 'lint', hookOutputTail: '' } })
    const fix = ended(2, { kind: 'hook-fix', hookFix: { rootTurn: 1, attempt: 1 }, finalMessage: 'Retried lint.' })
    const doc = makeTaskDoc({ status: 'idle', turns: [root, fix] })
    storeNotify(doc, 'first', doc.turns[0]!, 'x')
    storeNotify(doc, 'act now', doc.turns[0]!, 'x', true)
    storeNotify(doc, 'second', doc.turns[1]!, 'x', false)
    expect(catchUp(doc)).toMatchObject({ turnsWhileAway: [expect.stringContaining('Notes during the turn:\n- first\n- second')], notifies: { new: 1, last: ['act now'] } })
    const event = finishedEvent({ task: doc, turn: fix, chainRoot: root, next: { kind: 'idle' }, inResult: false })
    expect(event.notes).toEqual(['first', 'second'])
    expect(JSON.stringify(event)).not.toContain('Retried lint.')
    const opts = { now: 0, attached: true, verbose: true }
    expect(statusView(taskStatus(doc, opts), opts)).toMatchObject({ hooks: 'lint failed, and fix-up turn fixed it.', summary: 'Full root summary.', fixUpMessage: 'Retried lint.', notifies: ['first', 'act now', 'second'] })
    doc.delivery = { turnsDelivered: 2, notifiesDelivered: 1 }
    expect(undelivered(doc)).toBeNull()
  })

  it('acks a single oversized Turn after showing the largest complete prefix of its Notes', () => {
    const heldNotes = Array.from({ length: 12 }, (_, index) => `Note ${index}\n- a detail: ${'x'.repeat(1800)}`)
    const root = ended(1, { finalMessage: 'Full Turn subject.', heldNotes })
    const doc = makeTaskDoc({ turns: [root] })
    const post = renderCatchUp([{ task: { id: doc.id, title: doc.title, ...doc.worktree }, status: 'idle', turns: [catchUpTurn(root, doc)], asks: [], notifies: { new: 0, total: 0, last: [] } }])
    expect(post.text.length).toBeLessThanOrEqual(16_000)
    expect(post.text).toContain('turn 1 completed · no commit · Full Turn subject')
    expect(post.text).toContain(heldNotes[7])
    expect(post.text).not.toContain('Note 8')
    expect(post.text).toContain(`+4 more Notes not shown; status(task=${doc.id}, verbose=true) lists the latest 50`)
    acknowledgeTurns(doc, post.shown[0]!.turns.map((turn) => turn.n))
    expect(undelivered(doc)).toBeNull()
  })

  it('acks only intact catch-up Turns, including when a later hook chain arrives before an older held Note', () => {
    const doc = makeTaskDoc({ turns: [
      ended(1, { heldNotes: ['older ' + 'x'.repeat(9000)] }),
      ended(2, { hookFixResult: { result: 'committed', attempts: 1, hookOutputTail: '' } }),
      ended(3, { kind: 'hook-fix', hookFix: { rootTurn: 2, attempt: 1 }, heldNotes: ['newer ' + 'y'.repeat(9000)] }),
    ] })
    const reconnect = () => {
      const turns = (undelivered(doc)?.turns ?? []).map((root) => catchUpTurn(root, doc))
      const post = renderCatchUp([{ task: { id: doc.id, title: doc.title, ...doc.worktree }, status: 'idle', turns, asks: [], notifies: { new: 0, total: 0, last: [] } }])
      acknowledgeTurns(doc, post.shown[0]!.turns.map((turn) => turn.n))
      return post.text
    }
    const first = reconnect()
    expect(first).toContain('- newer ')
    expect(first).not.toContain('- older ')
    expect(doc.delivery.turnsDelivered).toBe(0)
    const second = reconnect()
    expect(second).toContain('- older ')
    expect(second).not.toContain('- newer ')
    expect(doc.delivery.turnsDelivered).toBe(3)
    expect(undelivered(doc)).toBeNull()
  })

  it('retains the pending urgent message when routine Notes roll out of the recent history', () => {
    const doc = makeTaskDoc({ turns: [ended(1)] })
    storeNotify(doc, 'needs action', doc.turns[0]!, 'x', true)
    for (let index = 0; index < 55; index++) storeNotify(doc, `routine ${index}`, doc.turns[0]!, 'x')
    expect(doc.notifies.recent).toHaveLength(50)
    expect(turnNotifies(doc, doc.turns[0]!)).toHaveLength(56)
    expect(turnNotifies(doc, doc.turns[0]!)[0]?.message).toBe('needs action')
    expect(catchUp(doc).notifies).toEqual({ new: 1, last: ['needs action'] })
    expect(catchUp(doc).turnsWhileAway[0]).toContain('Notes during the turn:\n- routine 0')
  })

  it('preserves the retained legacy Notify order when it records the next Notify', () => {
    const turn = ended(1)
    const doc = makeTaskDoc({ turns: [turn], notifies: { total: 1, recent: [{ turn: 1, at: 'earlier', message: 'Legacy note.' }] } })
    expect(storeNotify(doc, 'New note.', turn, 'later').index).toBe(1)
    expect(turnNotifies(doc, turn)).toEqual([{ message: 'Legacy note.', at: 'earlier' }, { message: 'New note.', at: 'later' }])
  })

  it('caps a Notify the same way in both Registry histories', () => {
    const turn = ended(1)
    const doc = makeTaskDoc({ turns: [turn] })
    const { note } = storeNotify(doc, 'x'.repeat(NOTIFY_STORED_MAX + 1), turn, 'now')
    const expected = { at: 'now', message: 'x'.repeat(NOTIFY_STORED_MAX - 1) + '…' }
    expect(note).toEqual(expected)
    expect(turnNotifies(doc, turn)).toEqual([expected])
    expect(doc.notifies.recent).toEqual([{ turn: 1, ...expected }])
  })

  it('carries open Asks, new Notifies (the last 3), the queue and a reply hint', () => {
    const doc = makeTaskDoc({
      id: 'fix-k3f9',
      status: 'awaiting-reply',
      asks: [
        { id: 'call_1', turn: 1, question: 'A?', askedAt: 'x', delivered: true, state: 'open' },
        { id: 'call_0', turn: 1, question: 'old', askedAt: 'x', delivered: true, state: 'answered' },
      ],
      notifies: { total: 5, recent: ['m1', 'm2', 'm3', 'm4', 'm5'].map((message) => ({ turn: 1, message, at: 'x' })) },
      delivery: { turnsDelivered: 0, notifiesDelivered: 1 },
      queue: {
        held: { reason: 'interrupted', atTurn: 1 },
        items: [{ id: 'q1', kind: 'follow-up', prompt: 'Then document it.', enqueuedAt: 'x', by: 'owner' }],
      },
    })
    expect(catchUp(doc)).toMatchObject({
      openAsks: [{ ask: 'call_1', question: 'A?' }],
      notifies: { new: 4, last: ['m3', 'm4', 'm5'] },
      queue: { held: 'after turn 1 (interrupted)', items: ['q1 follow-up: "Then document it."'] },
      next: 'reply(task=fix-k3f9, text=…)',
    })
    // An Ask already pushed is not undelivered; the new Notifies are.
    expect(undelivered(doc)).toEqual({ turns: [], asks: [], notifies: { new: 4, last: ['m3', 'm4', 'm5'] } })
  })

  it('has nothing undelivered when every watermark is current', () => {
    const doc = makeTaskDoc({ turns: [ended(1)], delivery: { turnsDelivered: 1, notifiesDelivered: 0 } })
    expect(undelivered(doc)).toBeNull()
  })

  it('cuts the summary to its first sentence', () => {
    expect(turnLine(ended(1, { finalMessage: 'Fixed it. Then lots more.\n\nDetails.' }))).toBe('turn 1 completed · no commit · Fixed it')
  })
})
