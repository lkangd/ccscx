// `<bin> app-server --print-startup-config` (spec §7.2 check 3): the binary's version and a config
// check of the ccscx Codex home, without starting a server. Codex 0.168 prints
// `{"appServerVersion":"0.168.0",…}` and exits 0, or prints `{"error":{"message",…}}` and exits 1
// when the config doesn't load.
import { execFile } from 'node:child_process'
import { CcscxError } from '../core/errors'

const TIMEOUT_MS = 30_000

/**
 * Checks that `bin` is exactly `version` and that its config under `codexHome` loads. `shownHome`
 * names the home in messages when `codexHome` is a stand-in for it (doctor's temp copy).
 */
export async function checkStartupConfig(o: { bin: string; codexHome: string; env: NodeJS.ProcessEnv; version: string; shownHome?: string }): Promise<void> {
  const { stdout, error } = await run(o.bin, { ...o.env, CODEX_HOME: o.codexHome })
  const parsed = lastJsonLine(stdout) as { appServerVersion?: unknown; error?: { message?: unknown } } | null
  if (parsed?.error) {
    const shown = o.shownHome ?? o.codexHome
    const message = (typeof parsed.error.message === 'string' ? parsed.error.message : JSON.stringify(parsed.error)).replaceAll(o.codexHome, shown)
    throw new CcscxError('codex-config-invalid', `Codex config under ${shown} is invalid: ${message}`)
  }
  const reported = typeof parsed?.appServerVersion === 'string' ? parsed.appServerVersion : null
  if (reported === null) {
    const why = error ? `: ${error}` : ''
    throw new CcscxError('codex-version-mismatch', `${o.bin} did not report a Codex version (app-server --print-startup-config)${why}`)
  }
  if (reported !== o.version) {
    throw new CcscxError('codex-version-mismatch', `${o.bin} is Codex ${reported}, but ccscx needs exactly ${o.version}`)
  }
}

function run(bin: string, env: NodeJS.ProcessEnv): Promise<{ stdout: string; error: string | null }> {
  return new Promise((resolve) => {
    execFile(bin, ['app-server', '--print-startup-config'], { env, timeout: TIMEOUT_MS, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ stdout, error: err ? (stderr.trim().split('\n').at(-1) ?? err.message) || err.message : null })
    })
  })
}

function lastJsonLine(out: string): unknown {
  for (const line of out.trim().split('\n').reverse()) {
    try {
      return JSON.parse(line)
    } catch {
      // not JSON; keep looking
    }
  }
  return null
}
