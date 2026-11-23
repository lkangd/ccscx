import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CODEX_SCHEMA_SHA256, CODEX_VERSION } from '../../src/codex/pin'
import { schemaHash } from '../../src/codex/schema-hash'

describe('the committed Codex protocol schema', () => {
  it('hashes to the pinned schema hash', () => {
    const dir = fileURLToPath(new URL(`../fixtures/codex/${CODEX_VERSION}/schema`, import.meta.url))
    expect(schemaHash(dir)).toBe(CODEX_SCHEMA_SHA256)
  })
})
