import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ccscxPaths } from '../../src/core/paths'
import { resolveRepo } from '../../src/core/repo'
import { bundleScript } from './bundle'
import { git, makeRepo, shortTempDir, tempDir } from './git'

export const readPid = (file: string) => (JSON.parse(readFileSync(file, 'utf8')) as { pid: number }).pid

export function stopFakeCodexProcesses(pidFiles: string[]) {
  for (const file of pidFiles.splice(0)) {
    try { process.kill(readPid(file), 'SIGKILL') } catch {}
  }
}

export async function fakeCodexProcess(script: string, pidFiles: string[], options: { state?: string; timings?: object } = {}) {
  const fakeBin = await bundleScript(fileURLToPath(new URL('../fake-app-server/bin.ts', import.meta.url)))
  const cwd = makeRepo()
  git(cwd, 'config', 'user.name', 'Repo Person')
  git(cwd, 'config', 'user.email', 'repo.person@example.invalid')
  const home = shortTempDir()
  const wrapper = join(tempDir(), 'codex')
  const state = options.state ? `CCSCX_FAKE_STATE='${options.state}' ` : ''
  writeFileSync(wrapper, `#!/bin/sh\nCCSCX_FAKE_SCRIPT='${script}' ${state}exec '${process.execPath}' '${fakeBin}' "$@"\n`)
  chmodSync(wrapper, 0o755)
  const env: NodeJS.ProcessEnv = {
    ...process.env, CCSCX_HOME: home, CCSCX_CODEX_PATH: wrapper,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  }
  delete env.CCSCX_TEST_CRASH_AT
  delete env.CCSCX_TEST_TIMINGS
  if (options.timings) env.CCSCX_TEST_TIMINGS = JSON.stringify(options.timings)
  const repo = await resolveRepo(cwd, env)
  const paths = ccscxPaths(home, repo.hash)
  pidFiles.push(paths.supervisorLock, paths.appServerPid)
  return { cwd, env, repo, paths }
}
