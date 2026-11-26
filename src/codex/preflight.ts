// Preflight (spec §7.2): what the first `launch` in a Supervisor's lifetime checks about Codex. A
// pass is cached until the Supervisor exits; a failure isn't, so the fix (logging in, say) works on
// the next launch. Check 1 (inside a git repo) is `launch`'s own checkout check.
//
//   2. binary: the pinned Codex is installed, or installable on this platform  codex-not-installed
//   3. `<bin> app-server --print-startup-config` reports the pin, config loads   codex-version-mismatch, codex-config-invalid
//   4. login: an auth.json in the ccscx home, then `account/read`                codex-not-logged-in
//   5. `initialize.codexHome` is the ccscx home                                   codex-home-mismatch
//   6. the inbox socket is there (a warning only)
//
// When the binary isn't installed yet, `launch` runs 2, 4 (by file) and 6, and the Task's
// `starting` runs the rest once it has installed Codex.
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import type { Clock } from '../core/clock'
import { CcscxError } from '../core/errors'
import type { Logger } from '../core/log'
import type { CcscxPaths } from '../core/paths'
import { type AppServerHost, findCodexBinary } from './app-server'
import { type CodexHomeLogin, prepareCodexHome } from './home'
import { type CodexPin, installCodex, installedCodexPath, PINNED_CODEX, platformPackage } from './install'
import { checkStartupConfig } from './startup-config'

export type PreflightOptions = {
  paths: CcscxPaths
  env: NodeJS.ProcessEnv
  host: AppServerHost
  clock: Clock
  log: Logger
  pin?: CodexPin
}

export class CodexPreflight {
  private _passed = false
  readonly pin: CodexPin

  /** Whether checks 2 to 5 passed in this Supervisor's lifetime (the cached result `doctor` reuses). */
  get passed(): boolean {
    return this._passed
  }

  constructor(private o: PreflightOptions) {
    this.pin = o.pin ?? PINNED_CODEX
  }

  /** The binary to run, if usable now. Throws `codex-not-installed` when it can't be installed here either. */
  binary(): string | null {
    const bin = findCodexBinary(this.o.env, this.o.paths.home, this.pin.version)
    if (bin) return bin
    if (!platformPackage(this.pin)) {
      throw new CcscxError(
        'codex-not-installed',
        `Codex ${this.pin.version} is not installed and ccscx has no package for ${process.platform}-${process.arch} (macOS arm64 and x64 only)`,
        ['set CCSCX_CODEX_PATH to a Codex', this.pin.version, 'binary'],
      )
    }
    return null
  }

  /** What `launch` checks before it creates a Task. Returns warnings. */
  async atLaunch(p: { inboxSocket?: string | null }): Promise<string[]> {
    const warnings: string[] = []
    if (p.inboxSocket !== undefined && (!p.inboxSocket || !existsSync(p.inboxSocket))) {
      warnings.push('no inbox socket: [ccscx] pushes cannot reach this session, so use wait(task) to hear back')
    }
    if (this._passed) return warnings
    const login = this.prepareHome()
    const bin = this.binary()
    if (bin) await this.complete(bin, login)
    else if (login === 'missing') throw this.notLoggedIn(null)
    return warnings
  }

  /** Installs the pinned Codex if needed (spec §4.1), returning its path. */
  async install(onInstalling: () => void): Promise<string> {
    return this.binary() ?? installCodex({ home: this.o.paths.home, pin: this.pin, clock: this.o.clock, log: this.o.log, onInstalling })
  }

  /** Checks 3 to 5 against `bin`, unless they already passed. */
  async complete(bin: string, login: CodexHomeLogin = this.prepareHome()): Promise<void> {
    if (this._passed) return
    const { paths, env } = this.o
    await checkStartupConfig({ bin, codexHome: paths.codexHome, env, version: this.pin.version })
    const conn = await this.o.host.any()
    const account = await conn.request('account/read', {})
    if (account.account === null && account.requiresOpenaiAuth) throw this.notLoggedIn(bin)
    const want = realpathSync(paths.codexHome)
    const got = conn.serverInfo.codexHome
    if (got !== want) {
      throw new CcscxError(
        'codex-home-mismatch',
        `the app-server on ${paths.appServerSock} runs under CODEX_HOME=${got}, not the ccscx Codex home ${want}`,
        ['stop that app-server (its pid is in', paths.appServerPid, ') and launch again'],
      )
    }
    this._passed = true
    this.o.log.info('preflight.passed', { bin, login })
  }

  private prepareHome(): CodexHomeLogin {
    return prepareCodexHome({ codexHome: this.o.paths.codexHome, userHome: this.o.env.HOME || homedir() })
  }

  /** `bin` null: not installed yet, so the command names where it will be. */
  private notLoggedIn(bin: string | null): CcscxError {
    const codexHome = this.o.paths.codexHome
    const command = `CODEX_HOME=${codexHome} ${bin ?? installedCodexPath(this.o.paths.home, this.pin.version)} login`
    const notYet = bin ? '' : ` (ccscx installs that binary on the first launch; until then any codex can run the login: CODEX_HOME=${codexHome} codex login)`
    return new CcscxError('codex-not-logged-in', `Codex is not logged in for ccscx. Log in once under the ccscx Codex home: ${command}${notYet}`, [
      'log in once with ',
      command,
    ])
  }
}
