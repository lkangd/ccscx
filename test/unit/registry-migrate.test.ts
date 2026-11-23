import { describe, expect, it } from 'vitest'
import { CURRENT_SCHEMA_VERSION, migrateDoc } from '../../src/registry/migrate'
import { makeTaskDoc } from '../helpers/task-doc'

describe('Registry migrations', () => {
  it('leaves a current document as it is', () => {
    const doc = makeTaskDoc()
    expect(CURRENT_SCHEMA_VERSION).toBe(1)
    expect(migrateDoc(doc)).toEqual({ doc, migrated: false })
  })

  it('applies each step from the document version up to the current one, in order', () => {
    // A hypothetical future: v1 renamed a field in v2, and v3 added one.
    const steps = {
      1: (d: Record<string, unknown>) => {
        const { title, ...rest } = d
        return { ...rest, schemaVersion: 2, name: title }
      },
      2: (d: Record<string, unknown>) => ({ ...d, schemaVersion: 3, tags: [] }),
    }
    const out = migrateDoc({ schemaVersion: 1, id: 'a-1111', title: 'T' }, { current: 3, steps })
    expect(out).toEqual({ doc: { schemaVersion: 3, id: 'a-1111', name: 'T', tags: [] }, migrated: true })
  })

  it('refuses a newer document', () => {
    expect(() => migrateDoc({ schemaVersion: 2, id: 'a-1111' })).toThrow(
      expect.objectContaining({ code: 'registry-too-new', message: 'ccscx is older than this Registry; upgrade' }),
    )
  })

  it('treats a document without an integer schemaVersion as unreadable', () => {
    for (const bad of [{ id: 'x' }, { schemaVersion: '1' }, { schemaVersion: 0 }, null, [], 'text'])
      expect(() => migrateDoc(bad)).toThrow(expect.objectContaining({ code: 'task-unreadable' }))
  })

  it('fails loudly when a step is missing', () => {
    expect(() => migrateDoc({ schemaVersion: 1 }, { current: 3, steps: { 1: (d) => ({ ...d, schemaVersion: 2 }) } })).toThrow(
      /no migration from schemaVersion 2/,
    )
  })
})
