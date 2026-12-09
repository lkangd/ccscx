import { expect, it } from 'vitest'
import type { ThreadItem } from '../../src/codex/protocol'
import { appendToSnapshot, codexItem, codexNotification, completeSnapshot } from '../../src/task/transcript-mapper'

it('passes through saved command output, including Codex’s middle-truncation marker', () => {
  const marker = '\n... command output truncated for persistence ...\n'
  const output = 'a'.repeat(32_768) + marker + 'z'.repeat(32_768 - Buffer.byteLength(marker))
  const item: ThreadItem = {
    type: 'commandExecution', id: 'codex-command', pluginId: null, scriptPath: null,
    command: 'npm test', cwd: '/worktree', processId: null, source: 'agent',
    status: 'failed', commandActions: [], aggregatedOutput: output, exitCode: 7, durationMs: 42,
  }
  expect(codexItem(3, item)?.frame).toEqual({
    type: 'item', turn: 3, id: 'codex-command', kind: 'command',
    command: 'npm test', cwd: '/worktree', status: 'failed', exitCode: 7, output, outputBytesCut: 0, outputLinesCut: 0,
  })
})

it('maps raw command deltas to output appends without changing their text or id', () => {
  expect(codexNotification(2, {
    method: 'item/commandExecution/outputDelta',
    params: { threadId: 'thread', turnId: 'turn', itemId: 'codex-command', delta: 'first\nsecond\r\n' },
  })).toEqual({ frame: { type: 'append', turn: 2, id: 'codex-command', field: 'output', text: 'first\nsecond\r\n' } })
})

it('streams only reasoning summaries and preserves paragraph boundaries', () => {
  const params = { threadId: 'thread', turnId: 'turn', itemId: 'reason' }
  const item = { type: 'reasoning' as const, id: 'reason', summary: ['First.'], content: ['Private reasoning.'] }
  const start = codexItem(1, item, false)!
  const nextPart = codexNotification(1, { method: 'item/reasoning/summaryPartAdded', params: { ...params, summaryIndex: 1 } })!
  const delta = codexNotification(1, { method: 'item/reasoning/summaryTextDelta', params: { ...params, summaryIndex: 1, delta: 'Second.' } })!
  expect(start.frame).toEqual({ type: 'item', id: 'reason', turn: 1, kind: 'reasoning', summary: 'First.' })
  expect(nextPart.frame).toEqual({ type: 'append', id: 'reason', turn: 1, field: 'summary', text: '\n\n' })
  expect(delta.frame).toEqual({ type: 'append', id: 'reason', turn: 1, field: 'summary', text: 'Second.' })
  if (nextPart.frame.type !== 'append' || delta.frame.type !== 'append') throw new Error('expected appends')
  expect(appendToSnapshot(appendToSnapshot(start, nextPart.frame), delta.frame).frame)
    .toEqual(codexItem(1, { ...item, summary: ['First.', 'Second.'] })!.frame)
  expect(codexNotification(1, { method: 'item/reasoning/textDelta', params: { ...params, contentIndex: 0, delta: 'Private delta.' } })).toBeNull()
})

it('maps file patch updates and retains per-path kinds and unified diffs', () => {
  const changes = [
    { path: 'new.txt', kind: { type: 'add' as const }, diff: '--- /dev/null\n+++ new.txt\n@@ -0,0 +1 @@\n+new\n' },
    { path: 'old.txt', kind: { type: 'update' as const, move_path: 'renamed.txt' }, diff: '@@ -1 +1 @@\n-old\n+new\n' },
  ]
  const frame = { type: 'item', id: 'patch', turn: 1, kind: 'fileChange', changes }
  expect(codexNotification(1, {
    method: 'item/fileChange/patchUpdated', params: { threadId: 'thread', turnId: 'turn', itemId: 'patch', changes },
  })).toEqual({ frame, complete: false })
  expect(codexItem(1, { type: 'fileChange', id: 'patch', status: 'completed', changes })).toEqual({ frame, complete: true })
})

it('maps successive live checklists to the same id without replaying a saved plan item', () => {
  const checklist = (status: 'pending' | 'completed') => codexNotification(1, {
    method: 'turn/plan/updated', params: { threadId: 'thread', turnId: 'turn', explanation: 'Not a step.', plan: [{ step: 'Check', status }] },
  })
  expect(checklist('pending')).toEqual({ frame: { type: 'item', id: 'plan:1', turn: 1, kind: 'plan', steps: [{ step: 'Check', status: 'pending' }] }, complete: false })
  expect(checklist('completed')).toEqual({ frame: { type: 'item', id: 'plan:1', turn: 1, kind: 'plan', steps: [{ step: 'Check', status: 'completed' }] }, complete: false })
  expect(codexItem(1, { type: 'plan', id: 'saved-plan', text: 'A proposed plan.' })).toBeNull()
})

it('labels known and future items without leaking extra payload or line breaks', () => {
  const unknown = { type: 'futureAction', id: 'future', arguments: { secret: 'not shown' } } as unknown as ThreadItem
  expect(codexItem(1, unknown)?.frame).toEqual({ type: 'item', id: 'future', turn: 1, kind: 'other', label: 'future action' })
  expect(codexItem(1, { type: 'contextCompaction', id: 'context' })?.frame).toMatchObject({ kind: 'other', label: 'context compacted' })
  expect(codexItem(1, { type: 'webSearch', id: 'search', query: 'one\ntwo', action: null, results: null })?.frame)
    .toMatchObject({ kind: 'other', label: 'web search: "one two"' })
  expect(codexItem(1, { type: 'userMessage', id: 'user', clientId: null, content: [] })).toBeNull()
})

it('keeps whole UTF-8 characters and counts every command output byte cut from the front', () => {
  const command: ThreadItem = {
    type: 'commandExecution', id: 'command', command: 'check', cwd: '/repo', status: 'inProgress',
    exitCode: null, durationMs: null, processId: null, commandActions: [], pluginId: null, scriptPath: null, source: 'agent',
    aggregatedOutput: `💡\n\n${'x'.repeat(65533)}`,
  }
  const started = codexItem(1, command)!
  expect(started.frame).toMatchObject({ output: `\n\n${'x'.repeat(65533)}`, outputBytesCut: 4, outputLinesCut: 0 })

  const streamed = appendToSnapshot(started, { type: 'append', id: 'command', turn: 1, field: 'output', text: 'é' })
  expect(streamed.frame).toMatchObject({ output: `\n${'x'.repeat(65533)}é`, outputBytesCut: 5, outputLinesCut: 1 })

  const next = appendToSnapshot(streamed, { type: 'append', id: 'command', turn: 1, field: 'output', text: '\n!' })
  expect(next.frame).toMatchObject({ output: `${'x'.repeat(65532)}é\n!`, outputBytesCut: 7, outputLinesCut: 2 })

  const completed = codexItem(1, { ...command, status: 'completed', exitCode: 0, aggregatedOutput: null })!
  expect(completeSnapshot(completed, next).frame).toMatchObject({
    status: 'completed', exitCode: 0, output: `${'x'.repeat(65532)}é\n!`, outputBytesCut: 7, outputLinesCut: 2,
  })
})
