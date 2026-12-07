import { expect, it } from 'vitest'
import type { Turn } from '../../src/registry/types'
import { applyOutcome } from '../../src/task/turn-end'

const recordTemplate: Turn = {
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
}

it('keeps structured error info and bounds the stored failure message', () => {
  const record = { ...recordTemplate }
  const codexErrorInfo = { responseTooManyFailedAttempts: { httpStatusCode: 429 } }
  applyOutcome(record, null, { message: 'x'.repeat(600), codexErrorInfo, additionalDetails: null, misalignment: null })
  expect(record).toMatchObject({ failureMessage: 'x'.repeat(499) + '…', failureCause: 'rate-limit', codexErrorInfo })
})

it('uses the system-error fallback only without a Codex error', () => {
  const record = { ...recordTemplate }
  applyOutcome(record, null, null, 'systemError')
  expect(record).toMatchObject({ outcome: 'failed', failureCause: 'error', failureMessage: 'the Codex session hit a system error' })
})
