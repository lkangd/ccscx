// Forward-only Registry migrations (spec §10.1). Each step takes a document at version n and
// returns it at version n + 1. When TaskDoc changes, bump CURRENT_SCHEMA_VERSION, add the step to
// STEPS, and add a frozen fixture of the old version to the migration tests.
import { CcscxError } from '../core/errors'
import type { TaskDoc } from './types'

export const CURRENT_SCHEMA_VERSION = 1

type Raw = Record<string, unknown>
export type MigrationStep = (doc: Raw) => Raw

/** Steps keyed by the version they migrate from. v1 is the first version, so there are none yet. */
const STEPS: Record<number, MigrationStep> = {}

export const TOO_NEW_MESSAGE = 'ccscx is older than this Registry; upgrade'

export type MigrateOptions = { current: number; steps: Record<number, MigrationStep> }

export function parseTaskDoc(id: string, text: string): ReturnType<typeof migrateDoc> {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new CcscxError('task-unreadable', `Registry document for ${id} is not valid JSON`)
  }
  return migrateDoc(raw)
}

/** The schemaVersion of a parsed document. Throws `task-unreadable` if it has none. */
export function schemaVersionOf(raw: unknown): number {
  const v = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Raw).schemaVersion : undefined
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1)
    throw new CcscxError('task-unreadable', 'Registry document has no valid schemaVersion')
  return v
}

/**
 * Brings a parsed document up to the current schemaVersion. Throws `registry-too-new` for a
 * newer document and `task-unreadable` for one without a valid schemaVersion.
 */
export function migrateDoc(
  raw: unknown,
  opts: MigrateOptions = { current: CURRENT_SCHEMA_VERSION, steps: STEPS },
): { doc: TaskDoc; migrated: boolean } {
  let version = schemaVersionOf(raw)
  if (version > opts.current) throw new CcscxError('registry-too-new', TOO_NEW_MESSAGE)
  let doc = raw as Raw
  const migrated = version < opts.current
  while (version < opts.current) {
    const step = opts.steps[version]
    if (!step) throw new Error(`no migration from schemaVersion ${version}`)
    doc = step(doc)
    version = schemaVersionOf(doc)
  }
  return { doc: doc as unknown as TaskDoc, migrated }
}
