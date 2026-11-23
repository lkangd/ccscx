// The ccscx Codex home (spec §4.2, ADR 0002): `CODEX_HOME=$CCSCX_HOME/codex-home/`, one per
// CCSCX_HOME, shared across repos. Codex owns everything in it (config.toml, sessions) except the
// login link: when `~/.codex/auth.json` exists, ccscx symlinks it in, so the user's login and its
// token refreshes are shared safely (Codex writes through the link to its target). Otherwise the
// home's own `auth.json` is used, which a keyring-credential user creates by logging in once.
import { existsSync, lstatSync, mkdirSync, readlinkSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'

/**
 * How the home is logged in: `linked` to the user's auth.json, its `own` auth.json, or `missing`
 * (no file; `account/read` decides, spec §7.2 check 4).
 */
export type CodexHomeLogin = 'linked' | 'own' | 'missing'

/** Creates the home if needed and applies the `auth.json` link rules. `userHome` is `$HOME`. */
export function prepareCodexHome(o: { codexHome: string; userHome: string }): CodexHomeLogin {
  mkdirSync(o.codexHome, { recursive: true })
  const userAuth = join(o.userHome, '.codex', 'auth.json')
  const homeAuth = join(o.codexHome, 'auth.json')
  const link = linkTarget(homeAuth)
  const userLoggedIn = existsSync(userAuth)

  if (link === undefined) {
    // A regular file: a login made under the ccscx home. It is never replaced.
    return 'own'
  }
  if (userLoggedIn) {
    if (link !== userAuth) {
      if (link !== null) rmSync(homeAuth, { force: true })
      symlinkSync(userAuth, homeAuth)
    }
    return 'linked'
  }
  // No user login. A link left from earlier would make Codex write a new login into ~/.codex
  // through it, and ccscx never touches the user's Codex, so it goes.
  if (link !== null) rmSync(homeAuth, { force: true })
  return 'missing'
}

/** The symlink's target; null when nothing is there; undefined for a regular file. */
function linkTarget(p: string): string | null | undefined {
  let st
  try {
    st = lstatSync(p)
  } catch {
    return null
  }
  return st.isSymbolicLink() ? readlinkSync(p) : undefined
}
