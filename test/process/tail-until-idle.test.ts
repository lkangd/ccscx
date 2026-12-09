// The script idiom of spec §12: `ccscx launch … && ccscx tail <id> -f --until-idle`, with the bundle
// and a bundled Supervisor that runs the fake app-server bin. It exits 0 once the Turn completes,
// and 1 when the Task fails.
import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { bundlePath, bundleScript } from '../helpers/bundle'
import { fakeCodexProcess, stopFakeCodexProcesses } from '../helpers/fake-codex-process'
import { git } from '../helpers/git'

let fakeScript: string
beforeAll(async () => {
  fakeScript = await bundleScript(fileURLToPath(new URL('./fixtures/fake-script-slow.ts', import.meta.url)))
})

const pidFiles: string[] = []
afterEach(() => stopFakeCodexProcesses(pidFiles))

async function fixture() {
  const { cwd, env, paths } = await fakeCodexProcess(fakeScript, pidFiles)
  return { repoDir: cwd, env: { ...env, NODE: process.execPath, BUNDLE: bundlePath }, paths }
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
