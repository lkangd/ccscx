import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const plugin = mkdtempSync(join(tmpdir(), 'ccscx-plugin-test-'))
try {
  cpSync(new URL('../plugin/', import.meta.url), plugin, { recursive: true })
  const fixtures = ['live', 'backfill', 'exchanges-live', 'exchanges-backfill']
  const goldens = Object.fromEntries(fixtures.map((name) => [name,
    readFileSync(new URL(`../test/golden/transcript/${name}.ndjson`, import.meta.url), 'utf8')]))
  writeFileSync(join(plugin, 'tests/transcript-goldens.js'), `export const goldens = ${JSON.stringify(goldens)}\n`)
  const result = spawnSync('claude', ['plugin', 'test', plugin], { stdio: 'inherit' })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  rmSync(plugin, { recursive: true, force: true })
}
