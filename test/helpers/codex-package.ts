// Stand-ins for the Codex release assets (spec §4.1): a `codex-package-<target>.tar.gz` laid out like
// the real one (`bin/codex`, `codex-package.json`), whose `bin/codex` is a shell script answering
// `app-server --print-startup-config`, and a local HTTP server to download it from.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { CODEX_VERSION } from '../../src/codex/pin'
import type { CodexPin } from '../../src/codex/install'
import { tempDir } from './git'

/** A `bin/codex` script whose `app-server --print-startup-config` reports `version`. */
export function fakeCodexScript(version: string): string {
  return [
    '#!/bin/sh',
    'if [ "$1" = "app-server" ] && [ "$2" = "--print-startup-config" ]; then',
    `  echo '{"appServerVersion":"${version}","configRequirements":{"requirements":null}}'`,
    '  exit 0',
    'fi',
    `echo "fake codex ${version}: $*" >&2`,
    'exit 64',
    '',
  ].join('\n')
}

/** Builds a package tarball. Returns its bytes and their SHA256. */
export function makeCodexPackage(opts: { version?: string } = {}): { bytes: Buffer; sha256: string } {
  const version = opts.version ?? CODEX_VERSION
  const dir = tempDir('ccscx-pkg-')
  const root = join(dir, 'root')
  mkdirSync(join(root, 'bin'), { recursive: true })
  writeFileSync(join(root, 'bin', 'codex'), fakeCodexScript(version))
  chmodSync(join(root, 'bin', 'codex'), 0o755)
  writeFileSync(join(root, 'codex-package.json'), JSON.stringify({ layoutVersion: 1, version, entrypoint: 'bin/codex' }))
  const tarball = join(dir, 'pkg.tar.gz')
  execFileSync('tar', ['-czf', tarball, '-C', root, 'bin', 'codex-package.json'])
  const bytes = readFileSync(tarball)
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') }
}

export type PackageServer = {
  url: string
  /** How many times the package was requested. */
  requests(): number
  close(): Promise<void>
}

/** Serves `bytes` at `<url>`, slowly enough (`chunkDelayMs` between 64 KiB chunks) for downloads to overlap. */
export async function servePackage(bytes: Buffer, opts: { chunkDelayMs?: number } = {}): Promise<PackageServer> {
  let requests = 0
  const server = createServer(async (_req, res) => {
    requests++
    res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': bytes.length })
    for (let i = 0; i < bytes.length; i += 65536) {
      res.write(bytes.subarray(i, i + 65536))
      if (opts.chunkDelayMs) await new Promise((r) => setTimeout(r, opts.chunkDelayMs))
    }
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/codex-package.tar.gz`,
    requests: () => requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

/** A pin for this machine's platform that downloads from `url` and expects `sha256`. */
export function testPin(url: string, sha256: string, version = CODEX_VERSION): CodexPin {
  return { version, packages: { [`${process.platform}-${process.arch}`]: { asset: 'codex-package-test.tar.gz', url, sha256 } } }
}
