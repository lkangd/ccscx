// Installing the pinned Codex (spec §4.1). The bundle embeds one version and the SHA256 of its
// darwin packages. On demand, the Supervisor downloads the package to a temp dir, verifies the
// hash, extracts it and renames it into `$CCSCX_HOME/codex/<version>/`. A file lock in
// `$CCSCX_HOME/codex/` serialises installs across repos, so concurrent Supervisors download once.
// Nothing ever lands under `codex/<version>/` unless it was verified.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { type Clock, systemClock } from '../core/clock'
import { CcscxError } from '../core/errors'
import type { Logger } from '../core/log'
import { acquireLock } from '../supervisor/lock'
import { VERSION } from '../version'
import { CODEX_PACKAGES, CODEX_RELEASE_URL, CODEX_VERSION } from './pin'

export type CodexPackage = { asset: string; url: string; sha256: string }

/** A Codex version and its packages, keyed by `<process.platform>-<process.arch>`. */
export type CodexPin = { version: string; packages: Record<string, CodexPackage> }

/** The pin this bundle was built with. */
export const PINNED_CODEX: CodexPin = {
  version: CODEX_VERSION,
  packages: Object.fromEntries(
    Object.entries(CODEX_PACKAGES).map(([key, p]) => {
      const asset = `codex-package-${p.target}.tar.gz`
      return [key, { asset, url: `${CODEX_RELEASE_URL}/${asset}`, sha256: p.sha256 }]
    }),
  ),
}

/** The package's entry point inside its directory (`codex-package.json` `entrypoint`). */
const ENTRYPOINT = join('bin', 'codex')
const LOCK_POLL_MS = 200
const DOWNLOAD_ATTEMPTS = 3

/** Where the pinned binary lives once installed. */
export function installedCodexPath(home: string, version = CODEX_VERSION): string {
  return join(home, 'codex', version, ENTRYPOINT)
}

/** The package for this machine, or null when the pin has none (spec §7.2 check 2). */
export function platformPackage(pin: CodexPin, platform: string = process.platform, arch: string = process.arch): CodexPackage | null {
  return pin.packages[`${platform}-${arch}`] ?? null
}

export type InstallOptions = {
  home: string
  pin?: CodexPin
  clock?: Clock
  log?: Logger
  /** Called once, when this call is about to download (not when the binary is already there). */
  onInstalling?: () => void
}

/**
 * The absolute path of the pinned binary, installing it first if needed. Throws
 * `codex-not-installed` for an unsupported platform and `codex-install-failed` for a failed
 * download, a hash mismatch or a bad package.
 */
export async function installCodex(o: InstallOptions): Promise<string> {
  const pin = o.pin ?? PINNED_CODEX
  const clock = o.clock ?? systemClock
  const bin = installedCodexPath(o.home, pin.version)
  if (existsSync(bin)) return bin
  const pkg = platformPackage(pin)
  if (!pkg) {
    throw new CcscxError(
      'codex-not-installed',
      `no pinned Codex ${pin.version} package for ${process.platform}-${process.arch}; ccscx supports macOS on arm64 and x64`,
    )
  }
  const codexDir = join(o.home, 'codex')
  mkdirSync(codexDir, { recursive: true })
  const lockPath = join(codexDir, 'install.lock')
  let announced = false
  for (;;) {
    const lock = await acquireLock(lockPath, { version: VERSION, clock })
    if (!lock.ok) {
      if (!announced) o.onInstalling?.()
      announced = true
      await new Promise<void>((r) => clock.setTimeout(r, LOCK_POLL_MS))
      continue
    }
    try {
      if (existsSync(bin)) return bin // another repo installed it while we waited
      if (!announced) o.onInstalling?.()
      await download(o, pin, pkg, codexDir)
      return bin
    } finally {
      lock.release()
    }
  }
}

async function download(o: InstallOptions, pin: CodexPin, pkg: CodexPackage, codexDir: string): Promise<void> {
  const clock = o.clock ?? systemClock
  const started = clock.now()
  // Temp dirs left by an installer that died; only the lock holder touches them.
  for (const f of readdirSync(codexDir)) if (f.startsWith('.tmp-')) rmSync(join(codexDir, f), { recursive: true, force: true })
  const tmp = join(codexDir, `.tmp-${process.pid}-${clock.now().toString(36)}`)
  mkdirSync(tmp)
  const fail = (why: string) => new CcscxError('codex-install-failed', `installing Codex ${pin.version} failed: ${why}`)
  try {
    o.log?.info('codex.install-start', { version: pin.version, url: pkg.url })
    const tarball = join(tmp, pkg.asset)
    let sha256 = ''
    for (let attempt = 1; ; attempt++) {
      try {
        sha256 = await fetchTo(pkg.url, tarball)
        break
      } catch (e) {
        // A dropped connection is worth another try; a server that answers an error is not.
        const why = (e as Error).message
        if (attempt === DOWNLOAD_ATTEMPTS || why.startsWith('HTTP ')) throw fail(`downloading ${pkg.url}: ${why}`)
        o.log?.warn('codex.download-retry', { attempt, err: e })
      }
    }
    if (sha256 !== pkg.sha256) throw fail(`hash mismatch for ${pkg.asset}: expected ${pkg.sha256}, got ${sha256}`)
    const extracted = join(tmp, 'package')
    mkdirSync(extracted)
    await promisify(execFile)('tar', ['-xzf', tarball, '-C', extracted]).catch((e: Error) => {
      throw fail(`extracting ${pkg.asset}: ${e.message}`)
    })
    try {
      accessSync(join(extracted, ENTRYPOINT), constants.X_OK)
    } catch {
      throw fail(`${pkg.asset} has no executable ${ENTRYPOINT}`)
    }
    renameSync(extracted, join(codexDir, pin.version))
    o.log?.info('codex.installed', { version: pin.version, durationMs: clock.now() - started })
  } catch (e) {
    o.log?.error('codex.install-failed', { version: pin.version, err: e })
    throw e
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** Downloads `url` to `path`, returning the SHA256 of the bytes written. */
async function fetchTo(url: string, path: string): Promise<string> {
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
  const hash = createHash('sha256')
  const tap = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk)
      cb(null, chunk)
    },
  })
  await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), tap, createWriteStream(path))
  return hash.digest('hex')
}
