// `plugin/ccscx.schema.json` is what editors validate `.ccscx.json` against (spec §9.1). It must
// describe the same keys and defaults as the loader.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { DEFAULT_REPO_CONFIG } from '../../src/task/config'

type Schema = { type?: string; properties?: Record<string, Schema>; default?: unknown; additionalProperties?: unknown }
const schema = JSON.parse(readFileSync(new URL('../../plugin/ccscx.schema.json', import.meta.url), 'utf8')) as Schema & { $schema: string }

/** Every leaf key path of the defaults, with its default value. */
function leaves(o: Record<string, unknown>, prefix = ''): [string, unknown][] {
  return Object.entries(o).flatMap(([k, v]) =>
    v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length ? leaves(v as Record<string, unknown>, `${prefix}${k}.`) : [[`${prefix}${k}`, v]],
  )
}

function at(path: string): Schema | undefined {
  let s: Schema | undefined = schema
  for (const k of path.split('.')) s = s?.properties?.[k]
  return s
}

describe('ccscx.schema.json', () => {
  it('makes fix-ups for environment failures opt-in', () => {
    expect(at('commit.fixUpEnvFailures')).toMatchObject({ type: 'boolean', default: false })
    expect(DEFAULT_REPO_CONFIG.commit.fixUpEnvFailures).toBe(false)
  })

  it('is a JSON Schema whose top-level keys are the loader keys plus $schema', () => {
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema')
    expect(Object.keys(schema.properties!).sort()).toEqual(['$schema', ...Object.keys(DEFAULT_REPO_CONFIG)].sort())
  })

  it.each(leaves(DEFAULT_REPO_CONFIG))('documents %s with the loader default', (path, value) => {
    expect(at(path)?.default).toEqual(value)
  })
})
