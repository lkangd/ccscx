import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
  )
}

/**
 * The hash of a `generate-json-schema` output directory: sha256 over `<relative path>\0<sha256 of
 * the file>\n` for every file, sorted by path. scripts/gen-codex-protocol.mjs computes the same.
 */
export function schemaHash(dir: string): string {
  const outer = createHash('sha256')
  for (const rel of files(dir).map((f) => relative(dir, f).split(sep).join('/')).sort()) {
    const inner = createHash('sha256').update(readFileSync(join(dir, rel))).digest('hex')
    outer.update(`${rel}\0${inner}\n`)
  }
  return outer.digest('hex')
}
