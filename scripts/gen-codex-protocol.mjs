// Regenerates the Codex app-server protocol artefacts for the pinned Codex version:
//   src/codex/generated/                         `codex app-server generate-ts --experimental`
//   test/fixtures/codex/<version>/schema/        `codex app-server generate-json-schema --experimental`
//   CODEX_SCHEMA_SHA256 in src/codex/pin.ts      the hash of that schema directory (src/codex/schema-hash.ts)
//
//   node scripts/gen-codex-protocol.mjs [codex-binary]    default: `codex` on PATH
//
// The binary must report exactly the version in src/codex/pin.ts. To change the pin, edit
// CODEX_VERSION there first, then run this with the new binary.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { root } from './build.mjs'

const pinPath = join(root, 'src', 'codex', 'pin.ts')
const codex = process.argv[2] ?? 'codex'

const pinText = readFileSync(pinPath, 'utf8')
const version = /CODEX_VERSION = '([^']+)'/.exec(pinText)?.[1]
if (!version) throw new Error(`no CODEX_VERSION in ${pinPath}`)

const reported = execFileSync(codex, ['--version'], { encoding: 'utf8' }).trim()
if (reported !== `codex-cli ${version}`) {
  console.error(`${codex} reports "${reported}", but the pin is ${version}.`)
  process.exit(1)
}

const tsDir = join(root, 'src', 'codex', 'generated')
const schemaDir = join(root, 'test', 'fixtures', 'codex', version, 'schema')
rmSync(tsDir, { recursive: true, force: true })
rmSync(schemaDir, { recursive: true, force: true })
execFileSync(codex, ['app-server', 'generate-ts', '--experimental', '--out', tsDir], { stdio: 'inherit' })
execFileSync(codex, ['app-server', 'generate-json-schema', '--experimental', '--out', schemaDir], { stdio: 'inherit' })

// Same definition as schemaHash() in src/codex/schema-hash.ts; a unit test keeps the two in step.
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
  )
}
const outer = createHash('sha256')
for (const rel of files(schemaDir).map((f) => relative(schemaDir, f).split(sep).join('/')).sort()) {
  const inner = createHash('sha256').update(readFileSync(join(schemaDir, rel))).digest('hex')
  outer.update(`${rel}\0${inner}\n`)
}
const hash = outer.digest('hex')

writeFileSync(pinPath, pinText.replace(/CODEX_SCHEMA_SHA256 = '[^']*'/, `CODEX_SCHEMA_SHA256 = '${hash}'`))
console.log(`generated the protocol for codex ${version}; schema sha256 ${hash}`)
