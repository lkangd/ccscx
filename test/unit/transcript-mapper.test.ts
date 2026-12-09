import { expect, it } from 'vitest'
import type { ThreadItem } from '../../src/codex/protocol'
import { codexItem, codexNotification } from '../../src/task/transcript-mapper'

it('passes through saved command output, including Codex’s middle-truncation marker', () => {
  const output = `${'a'.repeat(32_768)}\n... command output truncated for persistence ...\n${'z'.repeat(32_768)}`
  const item: ThreadItem = {
    type: 'commandExecution', id: 'codex-command', pluginId: null, scriptPath: null,
    command: 'npm test', cwd: '/worktree', processId: null, source: 'agent',
    status: 'failed', commandActions: [], aggregatedOutput: output, exitCode: 7, durationMs: 42,
  }
  expect(codexItem(3, item)?.frame).toEqual({
    type: 'item', turn: 3, id: 'codex-command', kind: 'command',
    command: 'npm test', cwd: '/worktree', status: 'failed', exitCode: 7, output,
  })
})

it('maps raw command deltas to output appends without changing their text or id', () => {
  expect(codexNotification(2, {
    method: 'item/commandExecution/outputDelta',
    params: { threadId: 'thread', turnId: 'turn', itemId: 'codex-command', delta: 'first\nsecond\r\n' },
  })).toEqual({ frame: { type: 'append', turn: 2, id: 'codex-command', field: 'output', text: 'first\nsecond\r\n' } })
})
