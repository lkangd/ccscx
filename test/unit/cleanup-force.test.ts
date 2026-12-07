import { expect, it } from 'vitest'
import { COMMANDS, toolDefinition } from '../../src/commands/table'
import { CcscxError } from '../../src/core/errors'
import { CleanupForceGuard } from '../../src/task/cleanup-force'

it('describes force in the MCP schema', () => {
  expect(toolDefinition(COMMANDS.cleanup!).inputSchema.properties.force).toMatchInlineSnapshot(`
    {
      "description": "Only after \`cleanup\` refused (task-busy, unmerged, uncommitted) and the user agreed to override it, or to stop a running Turn the user called off.",
      "type": "boolean",
    }
  `)
})

it('only unlocks an override for the refusing task and owner, for ten minutes', async () => {
  let now = 0
  const guard = new CleanupForceGuard(() => now)
  const params = { task: 'task-a', deleteBranch: true }
  const run = async (force: boolean) => {
    if (!force) throw new CcscxError('unmerged', 'unmerged branch')
    return 'deleted'
  }
  const blocked = { code: 'force-without-refusal' }
  const forced = { ...params, force: true }
  await expect(guard.run(forced, 'alice', 'idle', run)).rejects.toMatchObject(blocked)
  await expect(guard.run(forced, 'alice', 'idle', run)).rejects.toMatchObject(blocked)
  await expect(guard.run(params, 'alice', 'idle', run)).rejects.toMatchObject({ code: 'unmerged' })
  await expect(guard.run(forced, 'bob', 'idle', run)).rejects.toMatchObject(blocked)
  await expect(guard.run({ ...forced, task: 'task-b' }, 'alice', 'idle', run)).rejects.toMatchObject(blocked)
  now += 600_001
  await expect(guard.run(forced, 'alice', 'idle', run)).rejects.toMatchObject(blocked)
  await expect(guard.run(params, 'alice', 'idle', run)).rejects.toMatchObject({ code: 'unmerged' })
  await expect(guard.run(forced, 'alice', 'idle', run)).resolves.toBe('deleted')
})

it('preserves first-call force for CLI and running tasks; harmless MCP force uses ordinary cleanup', async () => {
  const guard = new CleanupForceGuard(() => 0)
  const params = { task: 'task', force: true }
  const effectiveForce = async (force: boolean) => force
  expect(await guard.run(params, null, 'idle', effectiveForce)).toBe(true)
  expect(await guard.run(params, 'owner', 'running', effectiveForce)).toBe(true)
  expect(await guard.run(params, 'owner', 'idle', effectiveForce)).toBe(false)
})
