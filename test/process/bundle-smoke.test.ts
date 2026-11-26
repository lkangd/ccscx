import { readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { bundlePath, moduleReferences, runBundle } from '../helpers/bundle'
import { tempDir } from '../helpers/git'

const pluginJson = JSON.parse(
  readFileSync(new URL('../../plugin/.claude-plugin/plugin.json', import.meta.url), 'utf8'),
) as { version: string }

describe('bundle smoke', () => {
  it('prints the plugin.json version for --version', async () => {
    const r = await runBundle(['--version'])
    expect(r.code).toBe(0)
    expect(r.stdout).toBe(`${pluginJson.version}\n`)
  })

  it('runs doctor outside a repo: the repo check fails (exit 3), the rest is still reported', async () => {
    const dir = tempDir('ccscx-smoke-')
    const r = await runBundle(['doctor', '--json'], { cwd: dir, env: { PATH: '/usr/bin:/bin', HOME: dir, CCSCX_HOME: join(dir, 'ccscx') } })
    expect(r.code).toBe(3)
    const report = JSON.parse(r.stdout) as { ok: boolean; checks: { check: string; status: string }[] }
    expect(report.ok).toBe(false)
    expect(report.checks[0]).toMatchObject({ check: 'git repo', status: 'fail' })
    expect(report.checks.map((c) => c.check)).toContain('codex binary')
  })

  it('loads nothing but Node built-ins, and never imports dynamically', () => {
    const { specifiers, dynamicImports } = moduleReferences(readFileSync(bundlePath, 'utf8'))
    expect(specifiers.filter((s) => !isBuiltin(s))).toEqual([])
    expect(dynamicImports).toBe(0)
  })

  it('finds non-built-in and dynamic references (guard for the check above)', () => {
    const refs = moduleReferences(
      `const a = require("node:fs"); const b = require('left-pad'); import x from "zod"; await import('./y.js')`,
    )
    expect(refs.specifiers.filter((s) => !isBuiltin(s))).toEqual(['left-pad', 'zod', './y.js'])
    expect(refs.dynamicImports).toBe(1)
  })
})
