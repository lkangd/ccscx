import { readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { describe, expect, it } from 'vitest'
import { bundlePath, moduleReferences, runBundle } from '../helpers/bundle'

const pluginJson = JSON.parse(
  readFileSync(new URL('../../plugin/.claude-plugin/plugin.json', import.meta.url), 'utf8'),
) as { version: string }

describe('bundle smoke', () => {
  it('prints the plugin.json version for --version', async () => {
    const r = await runBundle(['--version'])
    expect(r.code).toBe(0)
    expect(r.stdout).toBe(`${pluginJson.version}\n`)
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
