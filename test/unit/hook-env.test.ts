import { expect, it } from 'vitest'
import { isHookEnvFailure } from '../../src/task/turn-end'

it.each([
  ['pre-commit: lint-staged: command not found', 1, true],
  ['error Command "husky-run" not found.', 1, true],
  ['pre-commit: eslint: not found', 127, true],
  ["Error: Cannot find module 'eslint'", undefined, true],
  ['subject may not be empty', 1, false],
  ['src/a.ts:14 error Missing return type', 1, false],
  ['Required subject prefix not found', 1, false],
  ['subject may not be empty', 127, false],
] as const)('classifies %s (exit %s)', (output, code, expected) => {
  expect(isHookEnvFailure(output, code)).toBe(expected)
})

it('ignores a missing command outside the output tail', () => {
  expect(isHookEnvFailure(`command not found\n${'x'.repeat(8100)}`)).toBe(false)
})
