// `.ccscx.json` through `launch` (spec §4.3, §4.5, §9.2, §9.3): validated at launch, layered under
// the launch params, snapshotted into the Task, and sent to Codex on every thread and Turn call.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineScript } from '../fake-app-server/fake'
import { git, tempDir } from '../helpers/git'
import { type TaskHarness, taskHarness } from '../helpers/tasks'

const harnesses: TaskHarness[] = []
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.close()
})

const gated = defineScript({
  async onTurn(turn) {
    await turn.waitFor('go')
    await turn.message('Done.', 'final_answer')
  },
})

async function harness(opts: { config?: unknown; env?: Record<string, string> } = {}) {
  const h = await taskHarness({ script: gated, env: opts.env, fake: { modelIds: () => ['from-main', 'gpt-cfg', 'gpt-launch'] } })
  harnesses.push(h)
  if (opts.config !== undefined) commitConfig(h, opts.config)
  return h
}

function commitConfig(h: TaskHarness, config: unknown) {
  writeFileSync(join(h.fx.repoDir, '.ccscx.json'), JSON.stringify(config))
  git(h.fx.repoDir, 'add', '.ccscx.json')
  git(h.fx.repoDir, 'commit', '-q', '-m', 'ccscx config')
}

type Sent = { params: Record<string, any> }
function sent(h: TaskHarness, method: string): Sent | undefined {
  return h.fake().wire.find((w) => w.dir === 'in' && 'method' in w.msg && w.msg.method === method)?.msg as Sent | undefined
}

async function started(h: TaskHarness) {
  await vi.waitFor(() => expect(sent(h, 'turn/start')).toBeDefined(), { timeout: 15_000, interval: 10 })
  return { thread: sent(h, 'thread/start')!.params, turn: sent(h, 'turn/start')!.params }
}

/** Writes the user's `~/.codex/config.toml` under the harness's temp HOME. */
function userCodexConfig(h: TaskHarness, toml: string) {
  mkdirSync(join(h.fx.env.HOME!, '.codex'), { recursive: true })
  writeFileSync(join(h.fx.env.HOME!, '.codex', 'config.toml'), toml)
}

describe('launch with .ccscx.json', () => {
  it('fails with config-invalid naming the key path, and creates no Task', async () => {
    const h = await harness({ config: { commit: { timeoutMinutes: 'ten' } } })
    await expect(h.launch({ title: 'Do X', prompt: 'x' })).rejects.toMatchObject({
      code: 'config-invalid',
      message: expect.stringMatching(/commit\.timeoutMinutes/),
    })
    expect(h.sup.registry.list()).toEqual([])
  })

  it('warns about an unknown key and launches anyway', async () => {
    const h = await harness({ config: { sharedPath: ['.env'] } })
    const r = await h.launch({ title: 'Do X', prompt: 'x' })
    expect(r.warnings).toEqual(['.ccscx.json: unknown key sharedPath (ignored)'])
    expect(h.doc(r.task).status).toBe('starting')
  })

  it('rejects a writable root inside the Main checkout', async () => {
    const h = await harness()
    commitConfig(h, { writableRoots: [join(h.fx.repoDir, 'node_modules')] })
    await expect(h.launch({ title: 'Do X', prompt: 'x' })).rejects.toMatchObject({
      code: 'config-invalid',
      message: expect.stringMatching(/writableRoots\[0\]: must not be inside the Main checkout/),
    })
  })

  it('reads the Main checkout working tree even when launched from another worktree', async () => {
    const h = await harness()
    const other = join(tempDir(), 'other')
    git(h.fx.repoDir, 'worktree', 'add', '-q', '-b', 'side', other)
    writeFileSync(join(other, '.ccscx.json'), JSON.stringify({ defaults: { model: 'from-side' } }))
    writeFileSync(join(h.fx.repoDir, '.ccscx.json'), JSON.stringify({ defaults: { model: 'from-main' } })) // uncommitted
    const r = await h.launch({ title: 'Do X', prompt: 'x', checkout: other })
    expect(h.doc(r.task).options.model).toBe('from-main')
  })

  it('snapshots the config at launch and sends it to Codex; editing the file afterwards changes nothing', async () => {
    const extra = tempDir()
    const h = await harness({
      config: {
        defaults: { network: true, model: 'gpt-cfg', reasoning: 'high' },
        env: { NODE_ENV: 'test', CLAUDE_LEAK: 'no' },
        pathPrepend: ['node_modules/.bin'],
        writableRoots: [extra],
        commit: { timeoutMinutes: 3 },
        limits: { maxActiveTurns: 2 },
      },
      env: { PATH: '/usr/bin:/bin', CLAUDE_CODE_SESSION: 'x', CCSCX_INTERNAL: 'y' },
    })
    const r = await h.launch({ title: 'Do X', prompt: 'x' })
    writeFileSync(join(h.fx.repoDir, '.ccscx.json'), JSON.stringify({ defaults: { network: false, model: 'edited' }, writableRoots: [] }))

    const doc = h.doc(r.task)
    expect(doc.options).toEqual({ network: true, model: 'gpt-cfg', reasoning: 'high' })
    expect(doc.config).toEqual({
      sharedPaths: [],
      setup: { command: null, timeoutMinutes: 10 },
      commit: { timeoutMinutes: 3, hookFixAttempts: 2, fixUpEnvFailures: false },
      env: { NODE_ENV: 'test', CLAUDE_LEAK: 'no' },
      pathPrepend: ['node_modules/.bin'],
      shell: 'inherit',
      writableRoots: [extra],
    })

    const { thread, turn } = await started(h)
    expect(thread.model).toBe('gpt-cfg')
    expect(thread.config['model_reasoning_effort']).toBe('high')
    expect(thread.config['sandbox_workspace_write.network_access']).toBe(true)
    expect(thread.config['sandbox_workspace_write.writable_roots']).toEqual([r.worktree, extra])
    const env = thread.config['shell_environment_policy.set']
    expect(env.NODE_ENV).toBe('test')
    expect(env.PATH).toBe(`${join(r.worktree, 'node_modules/.bin')}:/usr/bin:/bin`)
    expect(Object.keys(env).filter((k) => /^(CLAUDE|CCSCX)_/.test(k))).toEqual([])
    expect(turn).toMatchObject({
      model: 'gpt-cfg',
      effort: 'high',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: [r.worktree, extra], networkAccess: true },
    })
    h.fake().release('go')
  })

  it('lets launch params override network, model and reasoning, and nothing else', async () => {
    const h = await harness({ config: { defaults: { network: true, model: 'gpt-cfg', reasoning: 'high' } } })
    const r = await h.launch({ title: 'Do X', prompt: 'x', network: false, model: 'gpt-launch', reasoning: 'low', env: { X: '1' }, writableRoots: ['/tmp'] })
    const doc = h.doc(r.task)
    expect(doc.options).toEqual({ network: false, model: 'gpt-launch', reasoning: 'low' })
    expect(doc.config.env).toEqual({})
    expect(doc.config.writableRoots).toEqual([])
  })

  it('rejects launch params of the wrong type', async () => {
    const h = await harness()
    await expect(h.launch({ title: 'Do X', prompt: 'x', network: 'yes' })).rejects.toMatchObject({ code: 'bad-params' })
    await expect(h.launch({ title: 'Do X', prompt: 'x', model: 5 })).rejects.toMatchObject({ code: 'bad-params' })
  })
})

describe('model and reasoning precedence (spec §4.5)', () => {
  it('1. launch params beat everything', async () => {
    const h = await harness({ config: { defaults: { model: 'gpt-cfg', reasoning: 'medium' } } })
    userCodexConfig(h, 'model = "gpt-user"\nmodel_reasoning_effort = "low"\n')
    const r = await h.launch({ title: 'Do X', prompt: 'x', model: 'gpt-launch', reasoning: 'xhigh' })
    expect(h.doc(r.task).options).toMatchObject({ model: 'gpt-launch', reasoning: 'xhigh' })
    const { thread, turn } = await started(h)
    expect([thread.model, thread.config.model_reasoning_effort, turn.model, turn.effort]).toEqual(['gpt-launch', 'xhigh', 'gpt-launch', 'xhigh'])
    h.fake().release('go')
  })

  it('2. .ccscx.json defaults beat the user config, each key falling through on its own', async () => {
    const h = await harness({ config: { defaults: { model: 'gpt-cfg', reasoning: null } } })
    userCodexConfig(h, 'model = "gpt-user"\nmodel_reasoning_effort = "low"\n')
    const r = await h.launch({ title: 'Do X', prompt: 'x' })
    expect(h.doc(r.task).options).toMatchObject({ model: 'gpt-cfg', reasoning: 'low' })
  })

  it("3. then model and model_reasoning_effort from the user's ~/.codex/config.toml, top level only", async () => {
    const h = await harness()
    userCodexConfig(
      h,
      [
        '# my codex setup',
        "model = 'gpt-user' # trailing comment",
        'model_reasoning_effort = "medium"',
        'approval_policy = "on-request"',
        '',
        '[profiles.fast]',
        'model = "gpt-profile"',
        '[projects."/x"]',
        'trust_level = "trusted"',
      ].join('\n'),
    )
    const r = await h.launch({ title: 'Do X', prompt: 'x' })
    expect(h.doc(r.task).options).toEqual({ network: false, model: 'gpt-user', reasoning: 'medium' })
  })

  it("4. else nothing is sent, and the pinned Codex's built-in default applies", async () => {
    const h = await harness()
    const r = await h.launch({ title: 'Do X', prompt: 'x' })
    expect(h.doc(r.task).options).toEqual({ network: false, model: null, reasoning: null })
    const { thread, turn } = await started(h)
    expect(thread).not.toHaveProperty('model')
    expect(thread.config).not.toHaveProperty('model_reasoning_effort')
    expect(turn).not.toHaveProperty('model')
    expect(turn).not.toHaveProperty('effort')
    h.fake().release('go')
  })

  it("ignores a user config.toml it can't parse", async () => {
    const h = await harness()
    userCodexConfig(h, 'model = "unterminated\n')
    const r = await h.launch({ title: 'Do X', prompt: 'x' })
    expect(h.doc(r.task).options.model).toBeNull()
  })
})

describe('verbose status', () => {
  it("includes the Task's snapshot; plain status doesn't", async () => {
    const h = await harness({ config: { defaults: { model: 'gpt-cfg' }, env: { A: 'b' } } })
    const r = await h.launch({ title: 'Do X', prompt: 'x' })
    const plain = await h.status(r.task)
    expect(plain.options).toBeUndefined()
    expect(plain.config).toBeUndefined()
    const verbose = await h.status(r.task, { verbose: true })
    expect(verbose.options).toEqual({ network: false, model: 'gpt-cfg', reasoning: null })
    expect(verbose.config).toMatchObject({ env: { A: 'b' }, shell: 'inherit' })
  })
})
