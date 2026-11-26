// What test:live needs before it spends any quota: an explicit opt-in, a Codex login it can use
// under a ccscx Codex home, and the pinned binary. Each refusal says what to run.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { installedCodexPath } from '../../src/codex/install'
import { CODEX_VERSION } from '../../src/codex/pin'
import { resolveHome } from '../../src/core/paths'

/** The cheapest model at low reasoning, as in research 16's run B. */
export const LIVE_DEFAULTS = { model: 'gpt-5.4-mini', reasoning: 'low' }

export type LiveSetup = {
  /** The pinned binary, or null when it has to be installed into `installHome` first. */
  bin: string | null
  /** The user's ccscx home, where the Supervisor would install Codex too. */
  installHome: string
  /** The auth.json the scenarios' temp Codex homes link to (spec §4.2): the ccscx Codex home's, else ~/.codex's. */
  login: string
  model: string
  reasoning: string
}

export class LiveNotReady extends Error {
  override name = 'LiveNotReady'
}

export function liveSetup(env: NodeJS.ProcessEnv): LiveSetup {
  const model = env.CCSCX_LIVE_MODEL || LIVE_DEFAULTS.model
  const reasoning = env.CCSCX_LIVE_REASONING || LIVE_DEFAULTS.reasoning
  if (env.CCSCX_LIVE !== '1') {
    throw new LiveNotReady(
      `test:live is opt-in: it runs 7 real Codex Turns (model ${model}, reasoning ${reasoning}) and spends your Codex quota.\n` +
        'Run it with: CCSCX_LIVE=1 npm run test:live',
    )
  }
  const installHome = resolveHome(env).home
  const codexHome = join(installHome, 'codex-home')
  const installed = installedCodexPath(installHome, CODEX_VERSION)

  const override = env.CCSCX_CODEX_PATH
  if (override && !existsSync(override)) throw new LiveNotReady(`CCSCX_CODEX_PATH does not exist: ${override}`)
  const bin = override || (existsSync(installed) ? installed : null)

  const candidates = [join(codexHome, 'auth.json'), join(env.HOME || homedir(), '.codex', 'auth.json')]
  const login = candidates.find((p) => existsSync(p))
  if (!login) {
    throw new LiveNotReady(
      `not logged in to Codex: no ${candidates[0]} and no ${candidates[1]}.\n` +
        `Log in once under the ccscx Codex home: CODEX_HOME=${codexHome} ${bin ?? installed} login\n` +
        '(any codex can run that login; a keyring-only login is not visible to test:live)',
    )
  }
  return { bin, installHome, login, model, reasoning }
}
