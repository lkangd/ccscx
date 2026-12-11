// Shared paths through a real Task (spec §4.4, §5.2, §5.4): linked into the Worktree at start,
// never staged (linked or unshared, whatever .gitignore says), unshared by the `unshare` tool or
// detected at the end of a Turn, and a tracked one fails the Task.
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineScript, type FakeScript, textOf } from '../fake-app-server/fake'
import { git } from '../helpers/git'
import { type TaskHarness, taskHarness } from '../helpers/tasks'

const harnesses: TaskHarness[] = []
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.close()
})

const done = defineScript({
  async onTurn(turn) {
    await turn.message('Done.', 'final_answer')
  },
})

/**
 * A repo whose `.ccscx.json` shares `sharedPaths`, with an untracked `node_modules/` and `.env` in
 * the Main checkout. Its `.gitignore` says `node_modules/`, which doesn't match a symlink
 * (research 03 §6), and nothing about `.env`.
 */
async function harness(sharedPaths: string[], script: FakeScript = done) {
  const h = await taskHarness({ script })
  harnesses.push(h)
  const main = h.fx.repoDir
  writeFileSync(join(main, '.ccscx.json'), JSON.stringify({ sharedPaths }))
  writeFileSync(join(main, '.gitignore'), 'node_modules/\n')
  git(main, 'add', '.ccscx.json', '.gitignore')
  git(main, 'commit', '-q', '-m', 'ccscx config')
  mkdirSync(join(main, 'node_modules/left-pad'), { recursive: true })
  writeFileSync(join(main, 'node_modules/left-pad/index.js'), 'module.exports = 1\n')
  writeFileSync(join(main, '.env'), 'TOKEN=main\n')
  return h
}

async function idle(h: TaskHarness, id: string) {
  await vi.waitFor(() => expect(h.doc(id).status).toMatch(/^(idle|failed)$/), { timeout: 15_000, interval: 10 })
  return h.doc(id)
}

/** The paths in the Turn's commit. */
function committed(h: TaskHarness, id: string): string[] {
  const doc = h.doc(id)
  return git(doc.worktree.path, 'show', '--name-only', '--format=', doc.turns.at(-1)!.commit!).trim().split('\n')
}

describe('Shared paths', () => {
  it.each(['missing', 'husky', 'shared'])('reports ignored dependencies at launch: %s', async (scenario) => {
    const h = await harness(scenario === 'shared' ? ['node_modules'] : [])
    if (scenario === 'husky') writeFileSync(join(h.fx.repoDir, '.git/hooks/commit-msg'), '#!/bin/sh\nhusky-run commit-msg "$@"\n', { mode: 0o755 })
    const result = await h.launch({ title: 'Check dependencies', prompt: 'x' })
    const hint = result.warnings?.find((warning) => warning.includes('gitignored node_modules'))
    if (scenario === 'shared') expect(hint).toBeUndefined()
    else {
      expect(hint).toContain('.ccscx.json')
      expect(hint).toContain('"sharedPaths": ["node_modules"]')
      expect(hint?.includes('commits will fail')).toBe(scenario === 'husky')
    }
    await idle(h, result.task)
  })

  it('links each one to the Main checkout and records it, and the first Turn is told about them', async () => {
    const h = await harness(['node_modules', '.env'])
    const r = await h.launch({ title: 'Link', prompt: 'x' })
    const doc = await idle(h, r.task)
    expect(doc.status).toBe('idle')
    expect(doc.worktree.sharedPaths).toEqual([
      { path: '.env', state: 'linked' },
      { path: 'node_modules', state: 'linked' },
    ])
    expect(lstatSync(join(doc.worktree.path, 'node_modules')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(doc.worktree.path, 'node_modules'))).toBe(join(h.fx.repoDir, 'node_modules'))
    expect(readFileSync(join(doc.worktree.path, '.env'), 'utf8')).toBe('TOKEN=main\n')
    const turnStart = h.fake().wire.find((w) => w.dir === 'in' && 'method' in w.msg && w.msg.method === 'turn/start')!
    expect(JSON.stringify(turnStart.msg)).toContain('read-only links into the main checkout: .env, node_modules')
  })

  it('skips a path missing from the Main checkout, with a warning in the launch result', async () => {
    // .env is untracked in the Main checkout, but linked, so the dirty-base warning leaves it out.
    const h = await harness(['node_modules', '.env', '.env.local', 'logs/*.log'])
    const r = await h.launch({ title: 'Skip', prompt: 'x' })
    expect(r.warnings).toEqual([
      'Shared path .env.local is not in the Main checkout; skipped',
      'Shared path logs/*.log is not in the Main checkout; skipped',
    ])
    const doc = await idle(h, r.task)
    expect(doc.status).toBe('idle')
    expect(doc.worktree.sharedPaths).toEqual([
      { path: '.env', state: 'linked' },
      { path: 'node_modules', state: 'linked' },
      { path: '.env.local', state: 'skipped' },
      { path: 'logs/*.log', state: 'skipped' },
    ])
  })

  it('fails the Task (shared-paths) when git tracks a Shared path', async () => {
    const h = await harness(['node_modules', 'config'])
    mkdirSync(join(h.fx.repoDir, 'config'))
    writeFileSync(join(h.fx.repoDir, 'config/app.json'), '{}')
    git(h.fx.repoDir, 'add', 'config')
    git(h.fx.repoDir, 'commit', '-q', '-m', 'config')
    const r = await h.launch({ title: 'Tracked', prompt: 'x' })
    const doc = await idle(h, r.task)
    expect(doc.status).toBe('failed')
    expect(doc.failure).toEqual({
      stage: 'shared-paths',
      message: 'Shared path config is tracked by git; Shared paths must be untracked (fix sharedPaths in .ccscx.json)',
    })
    expect(doc.codexSessionId).toBeNull()
  })

  it('never stages a linked path, even where .gitignore misses it', async () => {
    const h = await harness(
      ['node_modules', '.env'],
      defineScript({
        async onTurn(turn) {
          writeFileSync(join(turn.cwd, 'app.js'), 'console.log(1)\n')
          await turn.message('Added app.js.', 'final_answer')
        },
      }),
    )
    const r = await h.launch({ title: 'Stage', prompt: 'x' })
    await idle(h, r.task)
    expect(committed(h, r.task)).toEqual(['app.js'])
    expect(git(h.doc(r.task).worktree.path, 'status', '--porcelain')).toBe('?? .env\n?? node_modules')
  })

  it('records a link replaced during the Turn as unshared (detected), and never stages it', async () => {
    const script = defineScript({
      async onTurn(turn) {
        // What a package manager does: drop the link, write a real one in its place.
        unlinkSync(join(turn.cwd, '.env'))
        writeFileSync(join(turn.cwd, '.env'), 'TOKEN=local\n')
        writeFileSync(join(turn.cwd, 'app.js'), 'x\n')
        await turn.message('Rewrote .env.', 'final_answer')
      },
    })
    const h = await harness(['node_modules', '.env'], script)
    const r = await h.launch({ title: 'Detect', prompt: 'x' })
    const doc = await idle(h, r.task)
    expect(doc.worktree.sharedPaths).toEqual([
      { path: '.env', state: 'unshared', unsharedAt: expect.stringMatching(/^\d{4}-/), by: 'detected' },
      { path: 'node_modules', state: 'linked' },
    ])
    expect(committed(h, r.task)).toEqual(['app.js'])
    expect(readFileSync(join(h.fx.repoDir, '.env'), 'utf8')).toBe('TOKEN=main\n')
  })
})

describe('unshare', () => {
  type Seen = { success: boolean; text: string }

  /** A Turn that unshares `paths`, then writes through each of them. */
  function unsharing(paths: string[], seen: Seen[]) {
    return defineScript({
      async onTurn(turn) {
        for (const path of paths) {
          const r = await turn.callTool('unshare', { path })
          seen.push({ success: r.success, text: textOf(r) })
        }
        writeFileSync(join(turn.cwd, '.env'), 'TOKEN=task\n')
        writeFileSync(join(turn.cwd, 'node_modules/left-pad/index.js'), 'module.exports = 2\n')
        writeFileSync(join(turn.cwd, 'app.js'), 'x\n')
        await turn.message('Changed the local copies.', 'final_answer')
      },
    })
  }

  it('replaces the link with a real copy, leaves the Main checkout unchanged, and records it', async () => {
    const seen: Seen[] = []
    const h = await harness(['node_modules', '.env'], unsharing(['node_modules', './.env'], seen))
    const r = await h.launch({ title: 'Unshare', prompt: 'x' })
    const doc = await idle(h, r.task)
    expect(seen.map((s) => s.success)).toEqual([true, true])
    expect(seen[0]!.text).toMatch(/^node_modules is now a local copy/)

    const wt = doc.worktree.path
    expect(lstatSync(join(wt, 'node_modules')).isDirectory()).toBe(true)
    expect(lstatSync(join(wt, '.env')).isFile()).toBe(true)
    expect(readFileSync(join(wt, 'node_modules/left-pad/index.js'), 'utf8')).toBe('module.exports = 2\n')
    expect(readFileSync(join(h.fx.repoDir, 'node_modules/left-pad/index.js'), 'utf8')).toBe('module.exports = 1\n')
    expect(readFileSync(join(h.fx.repoDir, '.env'), 'utf8')).toBe('TOKEN=main\n')

    const at = expect.stringMatching(/^\d{4}-/)
    expect(doc.worktree.sharedPaths).toEqual([
      { path: '.env', state: 'unshared', unsharedAt: at, by: 'tool' },
      { path: 'node_modules', state: 'unshared', unsharedAt: at, by: 'tool' },
    ])
    // The unshared .env isn't ignored by .gitignore, and still isn't committed.
    expect(committed(h, r.task)).toEqual(['app.js'])
    // No temp clone is left next to the Worktree.
    expect(readdirSync(dirname(wt)).filter((n) => n.startsWith('.'))).toEqual([])
  })

  it('refuses a path that is not a Shared path, and says which ones are', async () => {
    const seen: Seen[] = []
    const script = defineScript({
      async onTurn(turn) {
        const r = await turn.callTool('unshare', { path: 'src' })
        seen.push({ success: r.success, text: textOf(r) })
        await turn.message('Done.', 'final_answer')
      },
    })
    const h = await harness(['node_modules', '.env'], script)
    const r = await h.launch({ title: 'Refuse', prompt: 'x' })
    await idle(h, r.task)
    expect(seen).toEqual([{ success: false, text: 'src is not a Shared path of this Task. Its Shared paths: .env, node_modules' }])
  })
})
