// The one Codex version ccscx drives. scripts/gen-codex-protocol.mjs regenerates the protocol
// types (src/codex/generated/) and the JSON schema (test/fixtures/codex/<version>/schema/) for it,
// and writes the schema hash below.
export const CODEX_VERSION = '0.168.0'

/** schemaHash() of `codex app-server generate-json-schema --experimental` for CODEX_VERSION. */
export const CODEX_SCHEMA_SHA256 = '475b03bda1164a0bc820d2aa832f4dbef1c377b8b6c643336fb9114c04568f00'
