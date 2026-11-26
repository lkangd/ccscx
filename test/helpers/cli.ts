// Runs CLI commands in-process through the bundle's dispatcher, as `ccscx <args>` would.
import { PassThrough } from 'node:stream'
import type { Clock } from '../../src/core/clock'
import { run } from '../../src/dispatch'

export type CliRun = { code: number; stdout: string; stderr: string; json: () => any }

export async function cli(env: NodeJS.ProcessEnv, args: string[], opts: { cwd?: string; stdin?: string; clock?: Clock } = {}): Promise<CliRun> {
  let stdout = ''
  let stderr = ''
  const stdin = new PassThrough()
  stdin.end(opts.stdin ?? '')
  const code = await run(args, {
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
    env,
    cwd: opts.cwd,
    stdin,
    ...(opts.clock ? { clock: opts.clock } : {}),
  })
  return { code, stdout, stderr, json: () => JSON.parse(stdout) }
}
