// Where ccscx keeps things (spec §2.2, §10.1).
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { registryPathParts } from '../registry/layout'

/** The resolved `$CCSCX_HOME`. A non-default home isolates a dev build, Registry included. */
export type Home = { home: string; isDefault: boolean }

/** A short hash used in paths: the first 12 hex chars of sha256. Unix socket paths are capped at 104 bytes on macOS. */
export function shortHash(s: string): string {
  return createHash('sha256').update(s).digest('hex').slice(0, 12)
}

/**
 * The canonical form of a path that may not exist yet: the realpath of its deepest existing
 * ancestor, with the rest appended.
 */
export function canonicalPath(p: string): string {
  const abs = resolve(p)
  try {
    return realpathSync(abs)
  } catch {
    const parent = dirname(abs)
    if (parent === abs) return abs
    return join(canonicalPath(parent), basename(abs))
  }
}

/** The user's home directory: `$HOME`, else the OS's idea of it. */
export function userHome(env: NodeJS.ProcessEnv): string {
  return env.HOME || homedir()
}

/** `$CCSCX_HOME`, defaulting to `~/.ccscx`, canonicalised. */
export function resolveHome(env: NodeJS.ProcessEnv): Home {
  const defaultHome = canonicalPath(join(userHome(env), '.ccscx'))
  const home = env.CCSCX_HOME ? canonicalPath(env.CCSCX_HOME) : defaultHome
  return { home, isDefault: home === defaultHome }
}

/** The per-home and per-repo paths of spec §2.2. */
export function ccscxPaths(home: string, repoHash: string) {
  const runDir = join(home, 'run', repoHash)
  return {
    home,
    runDir,
    supervisorSock: join(runDir, 'supervisor.sock'),
    supervisorLock: join(runDir, 'supervisor.lock'),
    appServerSock: join(runDir, 'app-server.sock'),
    appServerPid: join(runDir, 'app-server.pid'),
    logsDir: join(home, 'logs', repoHash),
    worktreesDir: join(home, 'worktrees', repoHash),
    codexHome: join(home, 'codex-home'),
    /** The account's Codex usage (spec §8.3), shared by every repo's Supervisor. */
    usage: join(home, 'usage.json'),
    shim: join(home, 'bin', 'ccscx'),
  }
}

export type CcscxPaths = ReturnType<typeof ccscxPaths>

/** The Registry directory: `<git-common-dir>/ccscx/registry`, or `ccscx-<home-hash>/registry` for a non-default home. */
export function registryDir(gitCommonDir: string, home: Home): string {
  return join(gitCommonDir, ...registryPathParts(home.isDefault ? undefined : `ccscx-${shortHash(home.home)}`))
}
