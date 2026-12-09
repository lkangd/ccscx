import type { CommandRunInput, On, PaneOpenArgs } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const pane = {
  plugin: 'ccscx',
  component: 'Pane',
  requestId: 'ccscx-tasks',
  props: {
    title: 'CCSCX',
    isFocused: false,
    bodyColumns: 40,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

test('the empty Task pane draws on terminal and desktop', async ($) => {
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...pane, surface })
    expect((await ui.find({ type: 'Text', text: /^0 Tasks$/ }))?.text).toBe('0 Tasks')
    expect((await ui.find({ type: 'Text', text: /^No Tasks owned by this session\.$/ }))?.text)
      .toBe('No Tasks owned by this session.')
    expect(await ui.findAll({ type: 'Button' })).toHaveLength(0)
    await ui.unmount()
  }
})

test('/ccscx-tasks opens and focuses the same pane each time', async ($, on) => {
  const commands: string[] = []
  const opens: PaneOpenArgs[] = []
  on('command.register', (_, { name }) => {
    commands.push(name)
    return { value: { command: name } }
  })
  on('session.start', (_, { cwd }) => ({ cwd }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.open', (_, { id, title, backgroundColor, focus }) => {
    opens.push({ id, title, backgroundColor, focus })
    return { value: { isPlaced: true } }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(commands).toEqual(['ccscx-tasks'])
  expect(opens).toHaveLength(0)
  const command: CommandRunInput = {
    command: 'ccscx-tasks',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 144 },
  }
  await $.command.run(command)
  await $.command.run(command)
  expect(opens).toEqual([
    { id: pane.requestId, title: 'CCSCX', backgroundColor: 'transparent', focus: true },
    { id: pane.requestId, title: 'CCSCX', backgroundColor: 'transparent', focus: true },
  ])
})

test('reload refreshes an existing pane without taking focus', async ($, on) => {
  const opens: PaneOpenArgs[] = []
  on('command.register', (_, { name }) => ({ value: { command: name } }))
  on('session.start', (_, { cwd }) => ({ cwd }))
  on('ui.panes', () => ({
    value: [{ id: pane.requestId, title: 'Old title', isShown: true, isFocused: false, isPlaced: true }],
  }))
  on('ui.open', (_, { id, title, backgroundColor, focus }) => {
    opens.push({ id, title, backgroundColor, focus })
    return { value: { isPlaced: true } }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(opens).toEqual([{ id: pane.requestId, title: 'CCSCX', backgroundColor: 'transparent', focus: undefined }])
})

type OwnerEntry = { task: string; owner: 'you' | 'attached' | 'gone' | 'nobody' }

function taskEngine(on: On, owners: OwnerEntry[], docs: Record<string, object>, textResult = false) {
  const clock = mock.clock(on)
  mock.env(on, {})
  const calls: unknown[] = []
  const reads: string[] = []
  let shown = true
  const paneQueries: unknown[] = []
  on('ui.panes', (_, event) => {
    paneQueries.push(event)
    return { value: shown ? [{ id: pane.requestId, title: 'CCSCX', isShown: true, isFocused: false, isPlaced: true }] : [] }
  })
  on('mcp.call', (_, event) => {
    calls.push(event)
    const snapshot = { owners: [...owners] }
    return { value: textResult
      ? { content: [{ type: 'text', text: JSON.stringify(snapshot) }], isError: false }
      : { content: [], isError: false, structuredContent: snapshot } }
  })
  on('process.run', () => ({ value: { exitCode: 0, stdout: '/repo/.git\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('fs.read', (_, { path }) => {
    reads.push(path)
    const task = path.split('/').at(-1)?.replace(/\.json$/, '') ?? ''
    return { value: JSON.stringify(docs[task] ?? {}) }
  })
  for (const tool of ['launch', 'attach', 'cleanup', 'status']) {
    on('tool.call', { tool: `mcp__plugin_ccscx_ccscx__${tool}` }, () => ({ result: {} }))
  }
  return { clock, calls, reads, paneQueries, show: (visible: boolean) => { shown = visible } }
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`lists owned titles in launch order and refreshes after ccscx tool results (${surface})`, async ($, on) => {
    const owners: OwnerEntry[] = [
      { task: 'last-aaaa', owner: 'you' },
      { task: 'first-bbbb', owner: 'you' },
      { task: 'middle-cccc', owner: 'gone' },
      { task: 'unowned-dddd', owner: 'nobody' },
      { task: 'other-eeee', owner: 'attached' },
    ]
    const docs: Record<string, object> = {
      'first-bbbb': { title: 'First title', createdAt: '2026-12-01T00:00:00.000Z' },
      'middle-cccc': { title: 'Middle title', createdAt: '2026-12-02T00:00:00.000Z' },
      'last-aaaa': { createdAt: '2026-12-03T00:00:00.000Z' },
      'new-ffff': { title: 'New title', createdAt: '2026-12-04T00:00:00.000Z' },
    }
    const { clock, calls, reads } = taskEngine(on, owners, docs, surface === 'terminal')
    const ui = await $.ui.mount({ ...pane, surface })
    await clock.settle()
    const titles = async () => (await ui.findAll({ type: 'Text', text: /^(First title|Middle title|last-aaaa|New title)$/ })).map((node) => node.text)
    expect(reads.sort()).toEqual(['/repo/.git/ccscx/registry/tasks/first-bbbb.json', '/repo/.git/ccscx/registry/tasks/last-aaaa.json'])
    expect(await titles()).toEqual(['First title', 'last-aaaa'])
    expect(await ui.find({ type: 'Text', text: /2 Tasks in this repo have no attached owner.*ask Claude/ })).toBeTruthy()
    expect(calls).toEqual([{ server: 'plugin:ccscx:ccscx', tool: 'status', args: {} }])

    owners[2] = { task: 'middle-cccc', owner: 'you' }
    await $.tool.call({ tool: 'mcp__plugin_ccscx_ccscx__attach', tool_use_id: 'attach-result', task: 'middle-cccc' })
    await clock.settle()
    expect(await titles()).toEqual(['First title', 'Middle title', 'last-aaaa'])
    expect(await ui.find({ type: 'Text', text: /1 Task in this repo has no attached owner/ })).toBeTruthy()

    owners.push({ task: 'new-ffff', owner: 'you' })
    await $.tool.call({ tool: 'mcp__plugin_ccscx_ccscx__launch', tool_use_id: 'launch-result' })
    await clock.settle()
    expect(await titles()).toEqual(['First title', 'Middle title', 'last-aaaa', 'New title'])

    docs['middle-cccc'] = { ...docs['middle-cccc'], status: 'cleaned-up' }
    await $.tool.call({ tool: 'mcp__plugin_ccscx_ccscx__cleanup', tool_use_id: 'cleanup-result' })
    await clock.settle()
    expect(await titles()).toEqual(['First title', 'last-aaaa', 'New title'])
    await ui.unmount()
  })
}

test('polls membership every ten seconds only while the pane is open', async ($, on) => {
  const owners: OwnerEntry[] = [{ task: 'last-aaaa', owner: 'you' }, { task: 'unowned-bbbb', owner: 'nobody' }]
  const { clock, calls, paneQueries, show } = taskEngine(on, owners, { 'last-aaaa': { title: 'Last title' } })
  await clock.advance(20_000)
  expect(calls).toHaveLength(0)
  const ui = await $.ui.mount({ ...pane, surface: 'terminal' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^Last title$/ })).toBeTruthy()
  expect(calls).toHaveLength(1)
  owners.shift()
  await clock.advance(9_999)
  expect(calls).toHaveLength(1)
  await clock.advance(1)
  expect(calls).toHaveLength(2)
  expect(await ui.find({ type: 'Text', text: /^Last title$/ })).toBeFalsy()
  expect(await ui.find({ type: 'Text', text: /No Tasks owned by this session/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /1 Task in this repo has no attached owner/ })).toBeTruthy()

  show(false)
  await ui.unmount()
  await $.tool.call({ tool: 'mcp__plugin_ccscx_ccscx__attach', tool_use_id: 'while-closed' })
  const queriesAtClose = paneQueries.length
  await clock.advance(20_000)
  expect(calls).toHaveLength(2)
  expect(paneQueries).toHaveLength(queriesAtClose)

  show(true)
  const reopened = await $.ui.mount({ ...pane, surface: 'terminal' })
  expect(calls).toHaveLength(3)
  await reopened.unmount()
})

test('a stored ccscx moved push refreshes membership', async ($, on) => {
  const owners: OwnerEntry[] = [{ task: 'moved-aaaa', owner: 'you' }]
  const { clock, calls } = taskEngine(on, owners, { 'moved-aaaa': { title: 'Moving Task' } })
  const ui = await $.ui.mount({ ...pane, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^Moving Task$/ })).toBeTruthy()
  owners[0] = { task: 'moved-aaaa', owner: 'attached' }
  await $.session.append({
    door: 'delivery', origin: { kind: 'peer' }, uuid: 'ccscx-moved',
    message: { type: 'user', content: [{ type: 'text', text: '[ccscx] Task moved-aaaa "Moving Task" moved: another Planning session attached.' }] },
  })
  await clock.settle()
  expect(calls).toHaveLength(2)
  expect(await ui.find({ type: 'Text', text: /^Moving Task$/ })).toBeFalsy()
  await ui.unmount()
})
