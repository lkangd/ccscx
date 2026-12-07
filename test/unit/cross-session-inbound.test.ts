import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { inboundWarning, settingsLocations } from '../../src/mcp/cross-session-inbound'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ccscx-inbound-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

it.each([
  [undefined, undefined, undefined, undefined, undefined],
  ['accept', undefined, undefined, undefined, undefined],
  ['refuse', 'accept', undefined, undefined, undefined],
  ['refuse', 'hold', 'accept', 'accept', 'hold'],
  ['accept', 'accept', 'refuse', 'hold', 'refuse'],
  [undefined, undefined, undefined, 'hold', 'hold'],
  ['invalid', 'accept', undefined, undefined, 'hold'],
  ['invalid', 'refuse', undefined, undefined, 'refuse'],
  [undefined, 'invalid', undefined, undefined, 'refuse'],
  ['accept', undefined, null, undefined, 'hold'],
])('resolves user=%s managed=%s project=%s local=%s to warning=%s', (user, managed, project, local, expected) => {
  const paths = settingsLocations({ CLAUDE_CONFIG_DIR: root }, join(root, 'session'), join(root, 'main'), root)
  for (const [dir, file, value] of [
    [root, 'settings.json', user], [root, 'managed-settings.json', managed],
    [join(root, 'session/.claude'), 'settings.json', project], [join(root, 'main/.claude'), 'settings.local.json', local],
  ] as const) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, file), JSON.stringify({ crossSessionInbound: value }))
  }
  if (expected) expect(inboundWarning(paths)).toContain(`is ${expected};`)
  else expect(inboundWarning(paths)).toBeUndefined()
})

it('merges visible managed JSON drop-ins in alphabetical order after the base policy', () => {
  const paths = settingsLocations({ HOME: root }, root, root, root)
  const dir = join(root, 'managed-settings.d')
  mkdirSync(dir)
  writeFileSync(join(root, 'managed-settings.json'), '{"crossSessionInbound":"refuse"}')
  for (const [name, value] of [['20-policy.json', 'hold'], ['10-first.json', 'accept'], ['.hidden.json', 'refuse'], ['unused.txt', 'accept']] as const)
    writeFileSync(join(dir, name), JSON.stringify({ crossSessionInbound: value }))
  expect(inboundWarning(paths)).toContain('is hold;')
})
