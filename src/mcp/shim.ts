// The CLI shim `$CCSCX_HOME/bin/ccscx` (spec §13.1). Every MCP server start writes it atomically,
// but only if its version is ≥ the version the shim records, so an older plugin cache never
// replaces a newer one. The shim records the version, the bundle path and the node path.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compareSemver } from '../core/semver'

export type ShimInfo = { home: string; version: string; bundlePath: string; nodePath: string }

const MARK = '# ccscx-shim version='

/** The version a shim records, or null for anything else. */
export function shimVersion(text: string): string | null {
  const line = text.split('\n').find((l) => l.startsWith(MARK))
  return line ? line.slice(MARK.length).trim() || null : null
}

export function writeShim(s: ShimInfo): 'written' | 'kept-newer' {
  const dir = join(s.home, 'bin')
  const path = join(dir, 'ccscx')
  let recorded: string | null = null
  try {
    recorded = shimVersion(readFileSync(path, 'utf8'))
  } catch {
    // none yet
  }
  if (recorded && compareSemver(s.version, recorded) < 0) return 'kept-newer'
  mkdirSync(dir, { recursive: true })
  const text = [
    '#!/bin/sh',
    `${MARK}${s.version}`,
    `# bundle=${s.bundlePath}`,
    `# node=${s.nodePath}`,
    `exec ${quote(s.nodePath)} ${quote(s.bundlePath)} "$@"`,
    '',
  ].join('\n')
  const tmp = join(dir, `.ccscx.tmp-${process.pid}`)
  writeFileSync(tmp, text)
  chmodSync(tmp, 0o755)
  renameSync(tmp, path)
  return 'written'
}

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`
