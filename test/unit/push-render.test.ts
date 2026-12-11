// The `finished` push text (spec §6.5, §7.3, §7.4, §8.4), checked against hand-written golden files
// taken from the 09 prototype (spec §13.3). Never regenerate the golden files from the code.
import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { type FinishedEvent, renderCatchUp, renderPush } from '../../src/push/render'
import { finishedEvent } from '../../src/push/supervisor'
import type { Turn } from '../../src/registry/types'
import { applyOutcome } from '../../src/task/turn-end'
import { statusView } from '../../src/commands/status-view'
import { makeTaskDoc } from '../helpers/task-doc'
import transcript from '../fixtures/model-not-found.json'

const golden = (name: string) => readFileSync(new URL(`../golden/push/${name}`, import.meta.url), 'utf8').replace(/\n$/, '')

const TASK = { id: 'fix-login-redirect-k3f9', title: 'Fix login redirect', branch: 'ccscx/fix-login-redirect-k3f9', baseCommit: '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432' }
const PLAN: FinishedEvent['plan'] = [
  { step: 'Reproduce the problem', status: 'completed' },
  { step: 'Make the change', status: 'inProgress' },
  { step: 'Run the tests', status: 'pending' },
]

function turn(overrides: Partial<Turn>): Turn {
  return {
    n: 1,
    kind: 'initial',
    codexTurnId: 't1',
    prompt: 'Fix it.',
    steers: [],
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:05:00.000Z',
    outcome: 'completed',
    finalMessage: null,
    filesTouched: [],
    preTurnCommit: null,
    commit: null,
    commitError: null,
    hookFix: null,
    ...overrides,
  }
}

function finished(t: Partial<Turn>, plan: FinishedEvent['plan'] = [], earlier: Turn[] = [], chainRoot?: Turn): FinishedEvent {
  const last = turn(t)
  const task = makeTaskDoc({ id: TASK.id, title: TASK.title, turns: [...earlier, last] })
  task.worktree.baseCommit = TASK.baseCommit
  return { ...finishedEvent({ task, turn: last, chainRoot, next: { kind: 'idle' }, inResult: false }), plan }
}

/** The state the Supervisor leaves after a Turn that holds the queue with nothing queued (spec §6.2). */
function heldAfter(e: FinishedEvent, after: string): FinishedEvent {
  return { ...e, next: { kind: 'held-empty', after } }
}

const utc = { formatTime: (iso: string) => iso.slice(11, 16) }

describe('the finished push', () => {
  it.each(['completed', 'failed', 'interrupted'] as const)('includes held Notes in the %s result and respects the post cap', (outcome) => {
    const event = { ...finished({ outcome }), notes: ['first', 'second'] }
    expect(renderPush(event)).toContain('Notes during the turn:\n- first\n- second')
    const large = renderPush({ ...event, notes: ['x'.repeat(20_000)] })
    expect(large.length).toBeLessThanOrEqual(16_000)
    expect(large).toContain('\nTask is idle.\n→ review:')
  })

  it('includes terminal failure Notes within the post cap and keeps the cleanup hint', () => {
    const event = { kind: 'failed' as const, task: TASK, failure: { stage: 'worktree-missing' as const, message: 'gone' }, seq: 1,
      turnNotes: { turn: 1, messages: ['verified', 'x'.repeat(20_000)] } }
    const push = renderPush(event)
    expect(push).toContain('gone\nNotes during the turn:\n- verified')
    expect(renderPush({ ...event, failure: { ...event.failure, logTail: 'x'.repeat(5_000) } })).toContain('Notes during the turn:\n- verified')
    expect(push.length).toBeLessThanOrEqual(16_000)
    expect(push).toContain('\n→ cleanup(')
  })

  it('shows the missing command and a one-line recovery hint for hook-env', () => {
    const output = 'error Command "husky-run" not found.'
    const event = heldAfter(finished({ commitError: 'hook-env' }), 'after turn 1 (hook-fix-gave-up)')
    event.chainRoot = { ...event.turn, hookFixResult: { result: 'hook-env', attempts: 0, hook: 'commit-msg', hookOutputTail: output } }
    const push = renderPush(event)
    expect(push).toContain(`\nHooks: commit-msg is missing a dependency:\n${output}`)
    expect(push).toMatch(/\n→ .*sharedPaths.*setup\.command.*\.ccscx\.json.*new Tasks.*Worktree.*send.*resume.*cleanup.*launch/)
  })

  it('renders the recorded Codex error in the finished push and verbose status', () => {
    const event = finished({})
    const { message, codex_error_info } = transcript.payload.error
    applyOutcome(event.turn, null, { message, codexErrorInfo: codex_error_info, additionalDetails: null, misalignment: null })
    expect.soft(renderPush(event)).toContain(`turn 1 failed (model-not-found): ${message}`)
    expect.soft(renderPush(event)).not.toContain('(no final message)')
    expect.soft(renderPush(event)).toMatch(/→ .*cleanup.*launch.*valid model/)
    const status = statusView({ task: TASK.id, title: TASK.title, status: 'idle', attached: true, codexSession: null, branch: TASK.branch, worktree: '/work', notifiesSinceLastCheck: 0, lastTurn: event.turn }, { now: 0, verbose: true })
    expect(status.lastTurn).toMatchInlineSnapshot(`"1 failed (model-not-found): The 'sol-6.2' model is not supported when using Codex with a ChatGPT account. · no commit"`)
  })

  it('reports a committed Turn with its summary, files and the review/continue/done line', () => {
    const text = renderPush(
      finished({
        outcome: 'completed',
        commit: '9e3779b97f4a7c15f39cc0f5f2c4b1d0e8a7c6b5',
        finalMessage:
          'Fixed the redirect loop: /login now clears a stale returnTo cookie before redirecting. Added a regression test; the auth suite passes.',
        filesTouched: [
          { path: 'src/auth/redirect.test.ts', added: 18, removed: 0 },
          { path: 'src/auth/redirect.ts', added: 31, removed: 4 },
        ],
      }),
    )
    expect(text).toBe(golden('finished-idle.txt'))
  })

  it('reviews a follow-up from the latest recorded commit, including across an empty Turn', () => {
    const first = turn({ commit: 'a1b2c3d4567890' })
    const empty = turn({ n: 2, kind: 'follow-up' })
    for (const earlier of [[first], [first, empty]]) {
      const event = finished({ n: earlier.length + 1, kind: 'follow-up', commit: 'e4f5a6b7890123' }, [], earlier)
      expect(renderPush(event).split('\n').at(-1)).toBe(
        `→ review this turn: git diff a1b2c3d..e4f5a6b · whole task: git diff 9f8e7d6...${TASK.branch} · continue: send(task=${TASK.id}, prompt=…) · done (after merging): cleanup(task=${TASK.id})`,
      )
    }
  })

  it('says the work is in the Worktree when the commit failed, and falls back to the plan without a final message', () => {
    const text = renderPush(
      heldAfter(
        finished(
          {
            n: 2,
            outcome: 'failed',
            failureCause: 'error',
            commitError: "fatal: Unable to create '.git/index.lock': File exists.",
            filesTouched: [{ path: 'src/auth/redirect.ts', added: 12, removed: 9 }],
          },
          PLAN,
        ),
        'after turn 2 (failed)',
      ),
    )
    expect(text).toBe(golden('finished-failed-not-committed.txt'))
  })

  it('names a usage limit with its reset time, and an empty Turn has no Files line', () => {
    const text = renderPush(heldAfter(finished({ outcome: 'failed', failureCause: 'usage-limit', resetsAt: '2026-01-01T14:05:00.000Z' }), 'after turn 1 (failed)'), utc)
    expect(text).toBe(golden('finished-usage-limit.txt'))
  })

  it('names a rate limit that outlasted Codex retries', () => {
    const text = renderPush(heldAfter(finished({ n: 2, kind: 'follow-up', outcome: 'failed', failureCause: 'rate-limit' }), 'after turn 2 (failed)'))
    expect(text).toBe(golden('finished-rate-limit.txt'))
  })

  it('reports a lost Turn as interrupted (lost)', () => {
    const text = renderPush(
      heldAfter(
        finished(
          {
            outcome: 'interrupted',
            interruptCause: 'lost',
            commit: '1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d',
            filesTouched: [{ path: 'src/auth/redirect.ts', added: 31, removed: 4 }],
          },
          PLAN,
        ),
        // A lost Turn holds the queue as interrupted.
        'after turn 1 (interrupted)',
      ),
    )
    expect(text).toBe(golden('finished-lost.txt'))
  })

  it('reads other outcomes as spec §7.4 words them', () => {
    const first = (t: Partial<Turn>) => renderPush(finished(t)).split('\n')[0]
    expect(first({ outcome: 'failed', failureCause: 'rate-limit' })).toContain('finished: turn 1 failed (rate limit) · no changes')
    expect(first({ outcome: 'interrupted', interruptCause: 'requested', interruptedBy: 'cli' })).toContain(
      'turn 1 interrupted (requested by human) ·',
    )
    expect(first({ outcome: 'interrupted', interruptCause: 'requested', interruptedBy: 'owner' })).toContain('turn 1 interrupted (requested) ·')
  })

  it.each([8_000, 8_001])('renders a %i-character summary, marking only an actual cut', (length) => {
    const long = 'x'.repeat(length)
    const summary = renderPush(finished({ finalMessage: long })).split('\n')[1]!
    expect(summary).toBe(`Summary: ${'x'.repeat(8_000)}${length > 8_000 ? '… (full: status(task=fix-login-redirect-k3f9, verbose=true))' : ''}`)
  })

  it('lists at most 15 files, then the rest as a count with their totals', () => {
    const files = Array.from({ length: 18 }, (_, i) => ({ path: `f${i}.ts`, added: i, removed: 1 }))
    const line = renderPush(finished({ filesTouched: files })).split('\n')[2]!
    const shown = files.slice(0, 15).map((f) => `${f.path} (+${f.added} −1)`)
    expect(line).toBe(`Files: ${shown.join(', ')}, …and 3 more (+48 −3 total)`)
  })

  it('caps the complete finished post at 16,000 chars and keeps the → line', () => {
    const files = Array.from({ length: 15 }, (_, i) => ({ path: `${'d/'.repeat(600)}f${i}.ts`, added: 1, removed: 0 }))
    const text = renderPush(finished({ finalMessage: 'y'.repeat(8_000), filesTouched: files }))
    const lines = text.split('\n')
    const header = '[ccscx] Task fix-login-redirect-k3f9 "Fix login redirect" finished: '
    expect(lines[0]!.startsWith(header)).toBe(true)
    const body = text.slice(header.length, text.lastIndexOf('\n→ '))
    expect(text.length).toBeLessThanOrEqual(16_000)
    expect(body).toContain(`Summary: ${'y'.repeat(8_000)}\n`)
    expect(body.endsWith('… (full: status(task=fix-login-redirect-k3f9))')).toBe(true)
    expect(lines.at(-1)).toMatch(/^→ review: git diff 9f8e7d6\.\.\.ccscx\/fix-login-redirect-k3f9 · /)
  })

  it('says when the queue moved on, or is held, with the matching → line', () => {
    const started = renderPush({ ...finished({}), next: { kind: 'started', n: 2, moreQueued: 1 } }).split('\n')
    expect(started.at(-2)).toBe('Next: queued turn 2 started (1 more queued).')
    expect(started.at(-1)).toBe('→ status(task=fix-login-redirect-k3f9) to watch · steer(task=fix-login-redirect-k3f9, text=…) to adjust')
    const held = renderPush({ ...finished({}), next: { kind: 'held', queued: 2 } }).split('\n')
    expect(held.at(-2)).toBe('Queue held: 2 queued turn(s) wait for you.')
    expect(held.at(-1)).toBe('→ queue(task=fix-login-redirect-k3f9, resume=true) to run them · queue(task=fix-login-redirect-k3f9, drop=<item>|"all")')
  })

  it('says the queue is held with nothing queued after an interrupted Turn, and offers send then resume', () => {
    const interrupted = finished(
      {
        n: 2,
        kind: 'follow-up',
        outcome: 'interrupted',
        interruptCause: 'requested',
        interruptedBy: 'cli',
        commit: '1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d',
        filesTouched: [{ path: 'src/auth/redirect.ts', added: 31, removed: 4 }],
      },
      PLAN,
      [turn({ commit: 'a1b2c3d4567890' })],
    )
    expect(renderPush(heldAfter(interrupted, 'after turn 2 (interrupted)'))).toBe(golden('finished-held-interrupted.txt'))
  })

  it('never shows a golden Task idle after an outcome that holds the queue (spec §6.2)', () => {
    // Anything short of a clean `completed`, and a hook-fix chain that gave up, holds the queue, so
    // its push names the hold where `Task is idle.` would be, and the → line resumes after the send.
    const held: string[] = []
    for (const name of readdirSync(new URL('../golden/push/', import.meta.url)).filter((f) => f.startsWith('finished-'))) {
      const lines = golden(name).split('\n')
      const m = /finished: turn (\d+)(?: \+ fix-up turns? (?:\d+–)?(\d+))? (\w+)/.exec(lines[0]!)!
      const [, first, lastFixUp, outcome] = m
      const gaveUp = lines.some((l) => /^Hooks: .* still fails after/.test(l))
      if (outcome === 'completed' && !gaveUp) continue
      held.push(name)
      const reason = gaveUp ? 'hook-fix-gave-up' : outcome
      expect(lines, name).not.toContain('Task is idle.')
      expect(lines.at(-2), name).toBe(`Queue held after turn ${lastFixUp ?? first} (${reason}): new sends wait until you resume it.`)
      expect(lines.at(-1), name).toContain('continue: send(task=fix-login-redirect-k3f9, prompt=…) then queue(task=fix-login-redirect-k3f9, resume=true)')
    }
    expect(held).toEqual(
      expect.arrayContaining([
        'finished-lost.txt',
        'finished-failed-not-committed.txt',
        'finished-usage-limit.txt',
        'finished-rate-limit.txt',
        'finished-hooks-gave-up.txt',
        'finished-held-interrupted.txt',
      ]),
    )
  })

  it('says what the human did from the CLI on a Human: line, just before Next:', () => {
    const lines = (human: FinishedEvent['human']) => renderPush({ ...finished({}), human }).split('\n')
    expect(lines({ steers: 1, queued: [4] }).slice(-3, -1)).toEqual(['Human: steered ×1, queued turn 4', 'Task is idle.'])
    expect(lines({ steers: 0, queued: [3, 4] }).at(-3)).toBe('Human: queued turns 3, 4')
    expect(lines({ steers: 2, queued: [] }).at(-3)).toBe('Human: steered ×2')
    expect(renderPush(finished({}))).not.toContain('Human:')
  })
})

describe('the finished push of a hook-fix chain', () => {
  const ROOT_SUMMARY =
    'Fixed the redirect loop: /login now clears a stale returnTo cookie before redirecting. Added a regression test; the auth suite passes.'
  const TAIL =
    'src/auth/redirect.ts\n  14:10  error  Missing return type on function  @typescript-eslint/explicit-function-return-type\n  2:8    error  "parse" is defined but never used     @typescript-eslint/no-unused-vars'

  /** The chain's last Turn, `n`, with its root (turn 1) carrying the result. */
  function chain(n: number, last: Partial<Turn>, result: NonNullable<Turn['hookFixResult']>): FinishedEvent {
    const root = turn({ finalMessage: ROOT_SUMMARY, commitError: 'hook-failed', hookFixResult: result })
    const fixup = turn({ n, kind: 'hook-fix', hookFix: { rootTurn: 1, attempt: n - 1 }, finalMessage: 'Fixed the two eslint errors.', ...last })
    return finished(fixup, [], [root], root)
  }

  it('is one push for the root Turn and its fix-ups, saying the fix-up made the hooks pass', () => {
    const e = chain(
      2,
      {
        commit: '9e3779b97f4a7c15f39cc0f5f2c4b1d0e8a7c6b5',
        filesTouched: [
          { path: 'src/auth/redirect.test.ts', added: 18, removed: 0 },
          { path: 'src/auth/redirect.ts', added: 31, removed: 4 },
        ],
      },
      { attempts: 1, result: 'committed', hookOutputTail: '', hook: 'pre-commit' },
    )
    expect(renderPush(e)).toBe(golden('finished-hooks-committed.txt'))
    e.chainRoot!.finalMessage = null
    expect(renderPush(e)).not.toContain('Fixed the two eslint errors.')
  })

  it('reviews a follow-up and its fix-up from the manual-edits commit at the chain root', () => {
    const first = turn({ commit: 'a1b2c3d4567890' })
    const root = turn({ n: 2, kind: 'follow-up', preTurnCommit: 'bcdef0123456789', commitError: 'hook-failed' })
    const event = finished({ n: 3, kind: 'hook-fix', hookFix: { rootTurn: 2, attempt: 1 }, commit: 'e4f5a6b7890123' }, [], [first, root], root)
    expect(renderPush(event)).toContain(`→ review this turn: git diff bcdef01..e4f5a6b · whole task: git diff 9f8e7d6...${TASK.branch} · `)
  })

  it('carries the hook output tail when the chain gave up, and names the hold at its last fix-up Turn', () => {
    const e = chain(
      3,
      { commitError: 'hook-failed', filesTouched: [{ path: 'src/auth/redirect.ts', added: 31, removed: 4 }] },
      { attempts: 2, result: 'gave-up', hookOutputTail: TAIL, hook: 'pre-commit' },
    )
    expect(renderPush(heldAfter(e, 'after turn 3 (hook-fix-gave-up)'))).toBe(golden('finished-hooks-gave-up.txt'))
  })

  it('keeps only the end of a long hook output, so the Next: line survives the 4k cap', () => {
    const long = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n')
    const gaveUp = chain(3, { commitError: 'hook-failed' }, { attempts: 2, result: 'gave-up', hookOutputTail: long, hook: 'pre-commit' })
    const lines = renderPush(heldAfter(gaveUp, 'after turn 3 (hook-fix-gave-up)')).split('\n')
    expect(lines).toContain('line 399 ' + 'x'.repeat(40))
    expect(lines).not.toContain('line 0 ' + 'x'.repeat(40))
    expect(lines.at(-2)).toBe('Queue held after turn 3 (hook-fix-gave-up): new sends wait until you resume it.')
  })

  it('says when a chain ended without the hooks running again, and when a fix-up Turn was interrupted', () => {
    const ended = renderPush(chain(2, { outcome: 'failed', failureCause: 'error', commitError: 'branch-switched' }, { attempts: 1, result: 'gave-up', hookOutputTail: '' }))
    expect(ended.split('\n')[0]).toContain('finished: turn 1 + fix-up turn 2 failed · NOT committed (branch-switched)')
    expect(ended).toContain('\nHooks: the hook-fix chain ended after 1 fix-up turn(s) without a commit.\n')
    const interrupted = renderPush(chain(2, { outcome: 'interrupted', interruptCause: 'requested', commitError: 'branch-switched' }, { attempts: 1, result: 'gave-up', hookOutputTail: '' }))
    expect(interrupted.split('\n')[0]).toContain('finished: turn 1 + fix-up turn 2 interrupted (requested) · NOT committed (branch-switched)')
    expect(interrupted).toContain('\nHooks: the hook-fix chain ended when fix-up turn 2 was interrupted.\n')
  })
})

describe('the moved and catch-up pushes', () => {
  it.each([1, 4])('protects %i individually bounded open Asks, even if their frames alone exceed the budget', (count) => {
    const asks = Array.from({ length: count }, (_, index) => ({ ask: `ask-${index}`, question: String(index).repeat(18_000) }))
    const text = renderPush({ kind: 'catch-up', seq: 1, tasks: [{ task: TASK, status: 'idle', turns: [], asks, notifies: { new: 0, total: 0, last: [] } }] })
    const marker = `… (full: status(task=${TASK.id}))`
    for (const ask of asks) expect(text).toContain(`Ask ${ask.ask}: ${ask.question.slice(0, 4000 - marker.length)}${marker}\n`)
    expect(text).toMatch(/^\[ccscx\] Task .* catch-up:/)
    expect(text).toMatch(/\n→ reply\(.*text=…\)$/)
    if (count === 1) expect(text.length).toBeLessThanOrEqual(16_000)
    else expect(text.length).toBeGreaterThan(16_000)
  })

  it('preserves the open Ask, frame and reply instruction when non-Turn text exceeds the cap', () => {
    const text = renderPush({ kind: 'catch-up', seq: 1, tasks: [{ task: TASK, status: 'idle', turns: [], asks: [{ ask: 'ask1', question: 'Ship it?' }], notifies: { new: 1, total: 1, last: ['x'.repeat(18_000)] } }] })
    expect(text.length).toBeLessThanOrEqual(16_000)
    expect(text).toMatch(/^\[ccscx\] Task .* catch-up:/)
    expect(text).toContain('Ask ask1: Ship it?')
    expect(text).toMatch(/\n→ reply\(.*text=…\)$/)
  })

  it('leaves a Notify batch pending if protected Asks crowd it out of the post', () => {
    const asks = Array.from({ length: 5 }, (_, index) => ({ ask: `ask-${index}`, question: 'q'.repeat(4000) }))
    const post = renderCatchUp([{ task: TASK, status: 'idle', turns: [], asks, notifies: { new: 1, total: 1, last: ['urgent detail'] } }])
    expect(post.text).not.toContain('urgent detail')
    expect(post.shown[0]!.notifies.new).toBe(0)
  })

  it('keeps the newest Turn and action line even when hundreds of Turn labels exceed the post budget', () => {
    const turns = Array.from({ length: 600 }, (_, index) => ({ n: index + 1, line: `turn ${index + 1} completed · commit 9e3779b · Review item ${index + 1}` }))
    const text = renderPush({ kind: 'catch-up', seq: 1, tasks: [{ task: TASK, status: 'idle', turns, asks: [], notifies: { new: 0, total: 0, last: [] } }] })
    expect(text.length).toBeLessThanOrEqual(16_000)
    expect(text).toContain(turns.at(-1)!.line)
    expect(text).toMatch(/for the details$/)
  })
  it('budgets three long catch-up subjects across Tasks, cutting the oldest first', () => {
    const tasks = [3, 1, 2].map((day) => ({
      task: { ...TASK, id: `task-${day}` }, status: 'idle', asks: [], notifies: { new: 0, last: [], total: 0 },
      turns: [{ n: 1, endedAt: `2026-12-0${day}T00:00:00Z`, line: `turn 1 completed · no commit · ${String(day).repeat(7_000)}` }],
    }))
    const text = renderPush({ kind: 'catch-up', seq: 1, tasks })
    expect(text.length).toBeLessThanOrEqual(16_000)
    expect(text).toContain('3'.repeat(7_000))
    expect(text).toContain('2'.repeat(7_000))
    expect(text.replace(/([123])\1{10,}/g, '<subject>')).toBe(golden('catch-up-capped.txt'))
  })
  it('tells the previous owner the Task moved, with no → line', () => {
    expect(renderPush({ kind: 'moved', task: TASK, seq: 1 })).toBe(golden('moved.txt'))
  })

  it('posts a reconnect catch-up per Task, with the undelivered Turns as one-liners', () => {
    const text = renderPush({
      kind: 'catch-up',
      seq: 1,
      tasks: [
        {
          task: TASK,
          status: 'idle',
          turns: [{ n: 1, line: 'turn 1 completed · commit 9e3779b · Fixed the redirect loop' }],
          asks: [],
          notifies: { new: 0, last: [], total: 0 },
        },
      ],
    })
    expect(text).toBe(golden('catch-up.txt'))
  })

  it('points a catch-up with open Asks at reply, and joins several Tasks into one post', () => {
    const other = { ...TASK, id: 'add-docs-a1b2', title: 'Add docs' }
    const text = renderPush({
      kind: 'catch-up',
      seq: 2,
      tasks: [
        {
          task: TASK,
          status: 'awaiting-reply',
          turns: [],
          asks: [
            { ask: 'call_1', question: 'Fall back to /?' },
            { ask: 'call_2', question: 'Keep the cookie name?' },
          ],
          notifies: { new: 2, last: ['Found a second loop.', 'Fixing /logout too.'], total: 2 },
        },
        {
          task: other,
          status: 'idle',
          turns: [{ n: 3, line: 'turn 3 failed (rate limit) · no commit · (no final message)' }],
          asks: [],
          notifies: { new: 0, last: [], total: 0 },
        },
      ],
    })
    expect(text).toBe(
      [
        '[ccscx] Task fix-login-redirect-k3f9 "Fix login redirect" catch-up: what you missed while disconnected:',
        'Ask call_1: Fall back to /?',
        'Ask call_2: Keep the cookie name?',
        '2 Notifies',
        '  Found a second loop.',
        '  Fixing /logout too.',
        'Task is awaiting-reply.',
        '→ reply(task=fix-login-redirect-k3f9, ask=…, text=…)',
        '',
        '[ccscx] Task add-docs-a1b2 "Add docs" catch-up: what you missed while disconnected:',
        'turn 3 failed (rate limit) · no commit · (no final message)',
        'Task is idle.',
        '→ status(task=add-docs-a1b2) for the details',
      ].join('\n'),
    )
  })

  it('says the queue is held in a catch-up instead of the idle line, with or without queued Turns', () => {
    const part = (held: { after: string; queued: number }) => ({
      task: TASK,
      status: 'idle',
      turns: [{ n: 2, line: 'turn 2 interrupted (lost) · commit 1c2d3e4 · (no final message)' }],
      asks: [],
      notifies: { new: 0, last: [], total: 0 },
      held,
    })
    const lines = (held: { after: string; queued: number }) => renderPush({ kind: 'catch-up', seq: 3, tasks: [part(held)] }).split('\n')
    expect(lines({ after: 'after turn 2 (interrupted)', queued: 0 }).slice(-2)).toEqual([
      'Queue held after turn 2 (interrupted): new sends wait until you resume it.',
      '→ status(task=fix-login-redirect-k3f9) for the details',
    ])
    expect(lines({ after: 'after turn 2 (interrupted)', queued: 2 }).at(-2)).toBe('Queue held: 2 queued turn(s) wait for you.')
  })
})

describe('the asks, notifies and ask answered pushes', () => {
  it('pushes an Ask with its question and the reply call', () => {
    const text = renderPush({ kind: 'asks', task: TASK, ask: 'call_1', question: 'Should a stale returnTo fall back to / or to the last page visited?', open: 1 })
    expect(text).toBe(golden('asks.txt'))
  })

  it('with several Asks open, starts with the Ask id and count and names ask= in the reply call', () => {
    const text = renderPush({ kind: 'asks', task: TASK, ask: 'call_3', question: 'OK to add msw as a dev dependency for the test?', open: 2 })
    expect(text).toBe(golden('asks-several-open.txt'))
  })

  it('pushes a lone Notify as its message, with the steer → line', () => {
    const text = renderPush({ kind: 'notifies', task: TASK, messages: ['Found a second loop in /logout; fixing that too.'], count: 1, total: 1 })
    expect(text).toBe(golden('notifies.txt'))
  })

  it('shows at most 5 coalesced Notifies of 500 chars each, then how many more', () => {
    const messages = [
      'Found a second loop in /logout; fixing that too.',
      'The auth suite has 2 flaky tests; I left them alone.',
      `Long note: ${'x'.repeat(600)}`,
      'Switched to SameSite=Lax as asked.',
      'Tests pass locally.',
      'Sixth.',
      'Seventh.',
    ]
    expect(renderPush({ kind: 'notifies', task: TASK, messages, count: 7, total: 9 })).toBe(golden('notifies-coalesced.txt'))
  })

  it('counts Notifies no longer stored in the +N more', () => {
    const text = renderPush({ kind: 'notifies', task: TASK, messages: ['a', 'b'], count: 60, total: 60 })
    expect(text).toBe(`[ccscx] Task ${TASK.id} "${TASK.title}" notifies: 60 messages\n- a\n- b\n+58 more\n→ steer(task=${TASK.id}, …) if this changes the plan; otherwise nothing to call`)
  })

  it('tells the owner a human answered an Ask from the CLI', () => {
    const text = renderPush({
      kind: 'ask-answered',
      task: TASK,
      ask: 'call_1',
      question: 'The /logout fix changes a public route. Go ahead?',
      reply: 'Go ahead.',
    })
    expect(text).toBe(golden('ask-answered.txt'))
  })

  it('tells the owner a human cleaned up the Task from the CLI, with the steer → line', () => {
    const text = renderPush({ kind: 'cleaned-up', task: TASK, branch: `${TASK.branch} kept at a1b2c3d`, seq: 1 })
    expect(text).toBe(golden('cleaned-up.txt'))
    expect(renderPush({ kind: 'cleaned-up', task: TASK, branch: `${TASK.branch} deleted`, seq: 2 })).toContain(`branch ${TASK.branch} deleted.`)
  })
})

describe('the failed push', () => {
  it('names the stage, the message and the log tail, and points to cleanup', () => {
    const text = renderPush({
      kind: 'failed',
      task: TASK,
      seq: 1,
      failure: {
        stage: 'setup',
        message: 'setup command `pnpm install --frozen-lockfile` exited 1',
        logTail: 'ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with "frozen-lockfile" because pnpm-lock.yaml is not up to date',
      },
    })
    expect(text).toBe(golden('failed-setup.txt'))
  })

  it('words each start-up stage, and leaves out a missing log tail', () => {
    const text = renderPush({
      kind: 'failed',
      task: TASK,
      seq: 2,
      failure: { stage: 'shared-paths', message: 'Shared path config is tracked by git; Shared paths must be untracked (fix sharedPaths in .ccscx.json)' },
    })
    expect(text).toBe(
      [
        '[ccscx] Task fix-login-redirect-k3f9 "Fix login redirect" failed: linking the Shared paths failed, so Codex never started.',
        'Shared path config is tracked by git; Shared paths must be untracked (fix sharedPaths in .ccscx.json)',
        '→ cleanup(task=fix-login-redirect-k3f9) removes the Worktree. Fix sharedPaths in .ccscx.json, then launch again',
      ].join('\n'),
    )
  })
})
