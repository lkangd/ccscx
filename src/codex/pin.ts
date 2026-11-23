// The one Codex version ccscx drives (spec §4.1). scripts/gen-codex-protocol.mjs regenerates the
// protocol types (src/codex/generated/) and the JSON schema (test/fixtures/codex/<version>/schema/)
// for it, and writes the schema hash below. The package hashes come from downloading the release
// assets and hashing them (`shasum -a 256`), never from the published SHA256SUMS. To bump the pin,
// change all three together; the probe tier (npm run test:probe) checks them against the release.
export const CODEX_VERSION = '0.168.0'

/** schemaHash() of `codex app-server generate-json-schema --experimental` for CODEX_VERSION. */
export const CODEX_SCHEMA_SHA256 = '475b03bda1164a0bc820d2aa832f4dbef1c377b8b6c643336fb9114c04568f00'

/** The SHA256 of `codex-package-<target>.tar.gz` for CODEX_VERSION, per `<process.platform>-<process.arch>`. */
export const CODEX_PACKAGES = {
  'darwin-arm64': { target: 'aarch64-apple-darwin', sha256: '2795694bb5b89234e3da0dd0c2c9e7a71764521080caed17bf12c1e0458058ca' },
  'darwin-x64': { target: 'x86_64-apple-darwin', sha256: '67993fcb3051a1261c68751e1171f9c5a01662dfa42268cc58ea39cd175981a5' },
} as const

export const CODEX_RELEASE_URL = `https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}`
