// The script idiom of spec §12: `ccscx launch … && ccscx tail <id> -f --until-idle`, with the bundle
// and a bundled Supervisor that runs the fake app-server bin. It exits 0 once the Turn completes,
// and 1 when the Task fails.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { ccscxPaths } from '../../src/core/paths'
import { resolveRepo } from '../../src/core/repo'
import { bundlePath, bundleScript } from '../helpers/bundle'
import { git, makeRepo, shortTempDir, tempDir } from '../helpers/git'

let fakeBin: string
let fakeScript: string
beforeAll(async () => {
  fakeBin = await bundleScript(fileURLToPath(new URL('../fake-app-server/bin.ts', import.meta.url)))
  fakeScript = await bundleScript(fileURLToPath(new URL('./fixtures/fake-script-slow.ts', import.meta.url)))
})

const pidFiles: string[] = []
afterEach(() => {
  for (const f of pidFiles.splice(0)) {
    try {
      process.kill((JSON.parse(readFileSync(f, 'utf8')) as { pid: number }).pid, 'SIGKILL')
    } catch {
      // gone
    }
  }
})

async function fixture() {
  const repoDir = makeRepo()
  git(repoDir, 'config', 'user.name', 'Repo Person')
  git(repoDir, 'config', 'user.email', 'repo.person@example.invalid')
  const home = shortTempDir()
  const wrapper = join(tempDir(), 'codex')
  writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${fakeBin}' "$@"\n`)
  chmodSync(wrapper, 0o755)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CCSCX_HOME: home,
    CCSCX_CODEX_PATH: wrapper,
    CCSCX_FAKE_SCRIPT: fakeScript,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    NODE: process.execPath,
    BUNDLE: bundlePath,
  }
  delete env.CCSCX_TEST_TIMINGS
  delete env.CCSCX_TEST_CRASH_AT
  const paths = ccscxPaths(home, (await resolveRepo(repoDir)).hash)
  pidFiles.push(paths.supervisorLock, paths.appServerPid)
  return { repoDir, env, paths }
}

/** `ccscx launch --title <t> <text> && ccscx tail <id> -f --until-idle`, in a shell, from the repo. */
function launchAndTail(f: Awaited<ReturnType<typeof fixture>>, title: string) {
  const script =
    'id=$("$NODE" "$BUNDLE" launch --title "$1" "Think it over." | head -n 1 | cut -d " " -f 1) && "$NODE" "$BUNDLE" tail "$id" -f --until-idle'
  return spawnSync('/bin/sh', ['-c', script, 'sh', title], { cwd: f.repoDir, env: f.env, encoding: 'utf8', timeout: 25_000 })
}

describe('ccscx launch … && ccscx tail <id> -f --until-idle', () => {
  it('exits 0 when the Turn completes', async () => {
    const f = await fixture()
    const r = launchAndTail(f, 'Slow one')
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
    const out = r.stdout.trim().split('\n')
    expect(out[0]).toMatch(/^\d\d:\d\d:\d\d (slow-one-[a-z0-9]{4}) launched "Slow one" on ccscx\/\1$/)
    expect(out.some((l) => / ended turn 1 completed · no commit · Thought it over$/.test(l))).toBe(true)
    expect(out.at(-1)).toMatch(/^slow-one-[a-z0-9]{4} is idle$/)
  })

  it('exits 1 when the Task fails', async () => {
    const f = await fixture()
    writeFileSync(join(f.repoDir, '.ccscx.json'), JSON.stringify({ setup: { command: 'sleep 1; exit 4' } }))
    git(f.repoDir, 'add', '.ccscx.json')
    git(f.repoDir, 'commit', '-q', '-m', 'ccscx config')
    const r = launchAndTail(f, 'Doomed one')
    expect(r.status).toBe(1)
    expect(r.stdout).toMatch(/ failed setup: setup command `sleep 1; exit 4` exited 4\n(doomed-one-[a-z0-9]{4}) is failed\n$/)
    expect(existsSync(f.paths.supervisorSock)).toBe(true)
  })
})
