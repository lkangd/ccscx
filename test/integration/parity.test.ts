// The command-table parity test (spec §13.4): in the same scenario, CLI `--json` deep-equals the
// MCP tool's structured result, and each error's hint maps to its CLI form. Ticket 16 extends the
// table to all 9 twins.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { socketInbox } from '../../src/mcp/inbox'
import { cli } from '../helpers/cli'
import { inboxPath, startFakeInbox } from '../helpers/inbox'
import { mcpHarness } from '../helpers/mcp'
import { taskHarness } from '../helpers/tasks'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

async function scenario() {
  const h = await taskHarness()
  cleanups.push(() => h.close())
  const path = inboxPath()
  const inbox = await startFakeInbox(path)
  cleanups.push(() => inbox.close())
  const m = await mcpHarness(h, { inbox: socketInbox(path, null, h.clock) })
  cleanups.push(() => m.close())
  const ccscx = (...args: string[]) => cli(h.fx.env, [...args, '--json', '-C', h.fx.repoDir])
  const idle = (id: string) => vi.waitFor(() => expect(h.doc(id).status).toBe('idle'), { timeout: 5_000, interval: 10 })
  return { h, m, ccscx, idle }
}

/** The same result with a Task's id (and so its branch and Worktree path) masked. */
const masked = (r: Record<string, unknown>) => JSON.parse(JSON.stringify(r).replaceAll(String(r.task), '<id>'))

describe('CLI --json and the MCP tools', () => {
  it('launch returns the same result', async () => {
    const { m, ccscx, idle } = await scenario()
    const viaMcp = await m.call('launch', { title: 'Same thing', prompt: 'Do it.', network: true })
    const viaCli = await ccscx('launch', '--title', 'Same thing', '--network', 'on', 'Do it.')
    expect(viaCli.code).toBe(0)
    expect(masked(viaCli.json())).toEqual(masked(viaMcp))
    await idle(viaMcp.task as string)
    await idle(viaCli.json().task)
  })

  it('status(task) equals show, and status() equals list', async () => {
    const { m, ccscx, idle } = await scenario()
    const { task } = await m.call<{ task: string }>('launch', { title: 'Look at me', prompt: 'Do it.' })
    const unowned = (await ccscx('launch', '--title', 'Unowned one', 'Do it too.')).json().task as string
    await idle(task)
    await idle(unowned) // else its line races from starting to running between the two calls

    const viaMcp = await m.call('status', { task, verbose: true })
    expect(viaMcp).toMatchObject({ task, status: 'idle', attached: true, lastTurn: '1 completed · no commit', summary: 'Done.' })
    expect(viaMcp).toMatchObject({ options: { network: false }, config: { shell: 'inherit' } })
    const viaCli = await ccscx('show', task, '--verbose')
    expect(viaCli.code).toBe(0)
    expect(viaCli.json()).toEqual(viaMcp)

    // The owner column is the viewer's (spec §7.1, §12): the owning session reads `you` where the
    // CLI, which owns nothing, reads `attached`. Everything else is the same.
    const all = await m.call<{ tasks: string[] }>('status')
    expect(all.tasks).toHaveLength(2)
    expect(all.tasks.find((l) => l.startsWith(task))).toMatch(/ · owner: you$/)
    const asCli = { tasks: all.tasks.map((l) => l.replace(' · owner: you', ' · owner: attached')) }
    expect((await ccscx('list')).json()).toEqual(asCli)
  })

  it('errors carry the same code and message, with the hint in each surface’s form', async () => {
    const { m, ccscx } = await scenario()
    const viaMcp = await m.call('status', { task: 'nope-0000' })
    const viaCli = await ccscx('show', 'nope-0000')
    expect(viaCli.code).toBe(1)
    expect(viaMcp).toEqual({ error: 'unknown-task', message: 'no Task "nope-0000" in this repo', hint: 'status() lists every Task' })
    expect(viaCli.json()).toEqual({ ...viaMcp, hint: 'ccscx list lists every Task' })
  })
})
