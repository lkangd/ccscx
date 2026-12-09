import type { CommandRunInput, On, PaneOpenArgs } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { ProgressSnapshot, TaskDoc, Turn } from '../../src/registry/types'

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

function taskEngine(on: On, owners: OwnerEntry[], docs: Record<string, object | string>, textResult = false, customHome = false) {
  const clock = mock.clock(on, { now: Date.parse('2026-12-09T12:00:00Z') })
  const registry = customHome ? '/repo/.git/ccscx-123456abcdef/registry/tasks' : '/repo/.git/ccscx/registry/tasks'
  mock.env(on, customHome ? { CCSCX_HOME: '/custom-home', CCSCX_NODE: '/custom-node' } : {})
  const calls: unknown[] = []
  const reads: string[] = []
  const stats: string[] = []
  const processes: Array<readonly string[]> = []
  const mtimes = new Map<string, number>()
  let shown = true
  let available = true
  const paneQueries: unknown[] = []
  on('ui.panes', (_, event) => {
    paneQueries.push(event)
    return { value: shown ? [{ id: pane.requestId, title: 'CCSCX', isShown: true, isFocused: false, isPlaced: true }] : [] }
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('mcp.call', (_, event) => {
    calls.push(event)
    if (!available) return { value: { content: [], isError: true } }
    const snapshot = { owners: [...owners] }
    return { value: textResult
      ? { content: [{ type: 'text', text: JSON.stringify(snapshot) }], isError: false }
      : { content: [], isError: false, structuredContent: snapshot } }
  })
  on('process.run', (_, { argv }) => {
    processes.push(argv)
    const stdout = argv[0] === 'git' ? '/repo/.git' : argv[0] === '/custom-node' ? registry.slice(0, -'/tasks'.length) : ''
    return { value: { exitCode: 0, stdout: `${stdout}\n`, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const taskId = (path: string) => path.startsWith(`${registry}/`) ? path.slice(registry.length + 1, -5) : ''
  on('fs.stat', (_, { path }) => {
    stats.push(path)
    const id = taskId(path)
    return { value: { kind: available && docs[id] !== undefined ? 'file' : 'other', size: 100, mtimeMs: mtimes.get(id) ?? 0, isLink: false } }
  })
  on('fs.read', (_, { path }) => {
    reads.push(path)
    const id = taskId(path)
    const doc = docs[id]
    return { value: typeof doc === 'string' ? doc : JSON.stringify({ schemaVersion: 1, status: 'idle', id, turns: [], ...doc }) }
  })
  for (const tool of ['launch', 'attach', 'cleanup', 'status']) {
    on('tool.call', { tool: `mcp__plugin_ccscx_ccscx__${tool}` }, () => ({ result: {} }))
  }
  return {
    clock, calls, reads, stats, processes, paneQueries, registry,
    write(id: string, doc: object | string) {
      docs[id] = doc
      mtimes.set(id, (mtimes.get(id) ?? 0) + 1)
    },
    show: (visible: boolean) => { shown = visible },
    disconnect: () => { available = false },
  }
}

function turn(overrides: Partial<Turn> = {}): Turn {
  return {
    n: 1, kind: 'initial', codexTurnId: null, prompt: '', steers: [], startedAt: '2026-12-09T11:00:00Z',
    endedAt: '2026-12-09T11:00:05Z', outcome: 'completed', finalMessage: 'Committed updates\nFull summary',
    filesTouched: [], preTurnCommit: null, commit: null, commitError: null, hookFix: null, ...overrides,
  }
}

function progress(overrides: Partial<ProgressSnapshot> = {}): ProgressSnapshot {
  return {
    writtenAt: '', turn: null, plan: [], filesTouched: [], commentary: null, lastCommand: null,
    tokens: null, notifiesSinceCheck: 0, retrying: null, installing: null, lastActivityAt: '', ...overrides,
  }
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`counts, filters and selects Task rows without reordering them (${surface})`, async ($, on) => {
    const docs = {
      'active-aaaa': { title: 'Active work', status: 'awaiting-reply' },
      'ended-bbbb': {
        title: 'Ended work', turns: [turn({ tokens: { total: 2700, contextPct: 0 } })],
        worktree: { branch: 'ccscx/ended-bbbb' },
      },
      'error-cccc': { title: 'Turn error', turns: [turn({ outcome: 'failed' })] },
      'failed-dddd': { title: 'Failed setup', status: 'failed' },
    }
    const owners: OwnerEntry[] = [
      ...Object.keys(docs).map((task) => ({ task, owner: 'you' as const })),
      { task: 'other-eeee', owner: 'gone' },
    ]
    taskEngine(on, owners, docs)
    const ui = await $.ui.mount({ ...pane, surface, props: { ...pane.props, bodyColumns: 80 } })
    const rows = async () => (await ui.findAll({ type: 'Button' }))
      .filter((node) => node.key?.startsWith('row-')).map((node) => node.key)
    const chip = (text: string) => ui.find({ type: 'Text', text: ` ${text} ` })
    const rule = () => ui.find({ type: 'Text', text: /^── / })
    const allRows = ['row-active-aaaa', 'row-ended-bbbb', 'row-error-cccc', 'row-failed-dddd']

    expect(await rows()).toEqual(allRows)
    expect((await chip('4 Tasks'))?.props.inverse).toBe(true)
    for (const label of ['1 in progress', '2 completed', '1 failed']) expect(await chip(label)).toBeTruthy()
    expect((await rule())?.text).toMatch(/^── Active work ─/)

    await ui.press({ key: 'row-ended-bbbb' })
    expect(await rows()).toEqual(allRows)
    const selected = await ui.find({ type: 'Button', key: 'row-ended-bbbb' })
    expect(selected?.text).toMatch(/^● Ended work/)
    expect(selected?.text.length).toBe(80)
    expect(selected?.text).not.toContain('ended-bbbb')
    expect(selected?.props.hotkey).toBeUndefined()
    const tree = await ui.drawn()
    const overview = tree.type === 'Box' ? tree.children?.[0] : undefined
    const list = tree.type === 'Box' ? tree.children?.[1] : undefined
    expect(overview).toMatchObject({ type: 'Box', props: { flexDirection: 'row' } })
    const rowNodes = typeof list === 'object' && list.type === 'Box' ? list.children : []
    const hover = { scope: 'row-ended-bbbb', backgroundColor: 'subtle' }
    expect(rowNodes?.[1]).toMatchObject({
      type: 'Button', props: { key: 'row-ended-bbbb' }, hover,
      children: Array.from({ length: 3 }, () => ({ type: 'Text', props: { backgroundColor: 'subtle' }, hover })),
    })
    expect((await rule())?.text).toMatch(/^── Ended work ─/)
    const lines = (await ui.findAll({ type: 'Text' })).map((node) => node.text)
    const status = 'ended · 5s working · ↓2.7k · ccscx/ended-bbbb'
    const statusIndex = lines.indexOf(status)
    expect(lines[statusIndex - 1]).toMatch(/^── Ended work ─/)
    expect(lines[statusIndex - 2]).toMatch(/^1 Task in this repo has no attached owner/)
    expect(lines[statusIndex + 1]).toBeUndefined()

    await ui.press({ key: 'filter-completed' })
    expect(await rows()).toEqual(['row-ended-bbbb', 'row-error-cccc'])
    expect((await chip('2 completed'))?.props.inverse).toBe(true)
    expect((await rule())?.text).toMatch(/^── Ended work ─/)
    await ui.press({ key: 'filter-failed' })
    expect(await rows()).toEqual(['row-failed-dddd'])
    expect((await rule())?.text).toMatch(/^── Failed setup ─/)
    await ui.press({ key: 'filter-failed' })
    expect(await rows()).toEqual(allRows)
    expect((await chip('4 Tasks'))?.props.inverse).toBe(true)
    expect((await rule())?.text).toMatch(/^── Failed setup ─/)
    await ui.press({ key: 'filter-progress' })
    expect(await rows()).toEqual(['row-active-aaaa'])
    await ui.press({ key: 'filter-completed' })
    expect(await rows()).toEqual(['row-ended-bbbb', 'row-error-cccc'])
    expect((await rule())?.text).toMatch(/^── Ended work ─/)
    await ui.unmount()
  })

  test(`shows a dim zero count, an empty filter and the all-completed overview (${surface})`, async ($, on) => {
    const { clock, write } = taskEngine(on, [
      { task: 'active-aaaa', owner: 'you' }, { task: 'ended-bbbb', owner: 'you' },
    ], {
      'active-aaaa': { title: 'Active work', status: 'running' },
      'ended-bbbb': { title: 'Ended work', turns: [turn({ outcome: 'failed' })] },
    })
    const ui = await $.ui.mount({ ...pane, surface, props: { ...pane.props, bodyColumns: 80 } })
    expect((await ui.find({ type: 'Text', text: ' 0 failed ' }))?.props.dimColor).toBe(true)
    await ui.press({ key: 'filter-failed' })
    expect((await ui.find({ type: 'Text', text: ' 0 failed ' }))?.props.inverse).toBe(true)
    expect(await ui.find({ type: 'Text', text: 'No failed Tasks.' })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^── / })).toBeFalsy()
    await ui.press({ key: 'filter-failed' })
    expect(await ui.find({ key: 'row-active-aaaa' })).toBeTruthy()

    await ui.press({ key: 'filter-failed' })
    write('active-aaaa', { title: 'Active work', turns: [turn()] })
    await clock.advance(1000)
    expect((await ui.find({ type: 'Text', text: ' ✓ All completed ' }))?.props)
      .toMatchObject({ inverse: true, color: 'success' })
    expect((await ui.find({ type: 'Text', text: /^\s+2 Tasks$/ }))?.props.dimColor).toBe(true)
    expect(await ui.find({ type: 'Button', key: 'filter-failed' })).toBeFalsy()
    expect(await ui.find({ key: 'row-active-aaaa' })).toBeTruthy()
    expect(await ui.find({ key: 'row-ended-bbbb' })).toBeTruthy()
    await ui.unmount()
  })

  test(`runs a Button by key when a redraw retires its press handle (${surface})`, async ($, on) => {
    const { clock, write } = taskEngine(on, [
      { task: 'active-aaaa', owner: 'you' }, { task: 'ended-bbbb', owner: 'you' },
    ], { 'active-aaaa': { status: 'running' }, 'ended-bbbb': { title: 'Ended work' } })
    on('ui.press', { element: 'filter-completed' }, async () => {
      write('active-aaaa', { title: 'Updated work', status: 'running' })
      await clock.advance(1000)
      throw new Error('retired Button handle')
    })
    const ui = await $.ui.mount({ ...pane, surface })
    expect(await ui.press({ key: 'filter-completed' })).toMatchObject({ element: 'filter-completed' })
    expect(await ui.find({ key: 'row-active-aaaa' })).toBeFalsy()
    expect(await ui.find({ key: 'row-ended-bbbb' })).toBeTruthy()
    await ui.unmount()
  })

  test(`does not redraw for hidden or clipped row changes (${surface})`, async ($, on) => {
    const ended = { title: 'Ended work', worktree: { branch: 'ccscx/ended-bbbb' } }
    const { clock, write } = taskEngine(on, [
      { task: 'active-aaaa', owner: 'you' }, { task: 'ended-bbbb', owner: 'you' },
    ], { 'active-aaaa': { title: 'Active work', status: 'running' }, 'ended-bbbb': ended })
    let redraws = 0
    on('ui.invalidate', (_, event, next) => {
      if (event.event === 'ui.render') redraws++
      return next(event)
    })
    const ui = await $.ui.mount({ ...pane, surface })
    await ui.press({ key: 'filter-completed' })
    const before = redraws
    const drawing = await ui.drawn()
    write('active-aaaa', { title: 'Updated work', status: 'running' })
    await clock.advance(1000)
    expect(redraws).toBe(before)
    await ui.redraw()
    expect(await ui.drawn()).toEqual(drawing)

    write('ended-bbbb', { ...ended, worktree: { branch: 'feature/updated-branch' } })
    await clock.advance(1000)
    expect(await ui.find({ type: 'Text', text: /feature\/updated-branch.*ended-bbbb/ })).toBeTruthy()
    await ui.press({ key: 'filter-completed' })
    expect(await ui.find({ type: 'Text', text: /^Updated work/ })).toBeTruthy()

    const clipped = 'A long activity that does not fit in the narrow pane'
    write('active-aaaa', { title: 'Updated work', status: 'running', progress: progress({ commentary: `${clipped} before` }) })
    await clock.advance(1000)
    const after = redraws
    write('active-aaaa', { title: 'Updated work', status: 'running', progress: progress({ commentary: `${clipped} after` }) })
    await clock.advance(1000)
    expect(redraws).toBe(after)
    await ui.redraw({ ...pane.props, bodyColumns: 100 })
    expect(await ui.find({ type: 'Text', text: /narrow pane after\)/ })).toBeTruthy()
    await ui.unmount()
  })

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
    const { clock, calls, reads, write } = taskEngine(on, owners, docs, surface === 'terminal')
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

    write('middle-cccc', { ...docs['middle-cccc'], status: 'cleaned-up' })
    await $.tool.call({ tool: 'mcp__plugin_ccscx_ccscx__cleanup', tool_use_id: 'cleanup-result' })
    await clock.settle()
    expect(await titles()).toEqual(['First title', 'last-aaaa', 'New title'])
    await ui.unmount()
  })

  test(`folds every Registry status and activity (${surface})`, async ($, on) => {
    const resetsAt = new Date(2026, 11, 9, 14, 20).toISOString()
    const busy = progress({
      plan: [{ step: 'Pending step', status: 'pending' }, { step: 'Build feature\nDetails', status: 'inProgress' }],
      commentary: 'Latest commentary\nAnother line', lastCommand: { command: 'npm test\nNext command', exitCode: null },
    })
    const cases: [Partial<TaskDoc>, string, string, string?, true?][] = [
      [{ status: 'awaiting-reply', asks: [
        { id: 'old', turn: 1, question: 'Old Ask', askedAt: '', delivered: true, state: 'answered' },
        { id: 'open', turn: 1, question: 'Which branch?\nMore details', askedAt: '', delivered: true, state: 'open' },
      ], progress: { ...busy, retrying: 'Retry text' } }, 'asks: Which branch?', '?', 'permission'],
      [{ status: 'awaiting-slot', slotWait: { reason: 'cap', requestedAt: '' }, progress: busy }, 'waiting for a slot', '●', 'suggestion'],
      [{ status: 'awaiting-slot', slotWait: { reason: 'codex-upgrade', requestedAt: '' } }, 'waiting for codex upgrade', '●', 'suggestion'],
      [{ status: 'starting', progress: { ...busy, installing: 'installing codex 1.0', retrying: 'Retry text' } }, 'installing codex 1.0', '●', 'suggestion'],
      [{ status: 'starting' }, 'starting', '●', 'suggestion'],
      [{ status: 'running', progress: { ...busy, retrying: 'attempt 2/5 (rate limit)' } }, 'attempt 2/5 (rate limit)', '●', 'suggestion'],
      [{ status: 'running', progress: busy }, 'Build feature', '●', 'suggestion'],
      [{ status: 'running', progress: { ...busy, plan: busy.plan.slice(0, 1) } }, 'Latest commentary', '●', 'suggestion'],
      [{ status: 'running', progress: progress({ lastCommand: busy.lastCommand }) }, 'npm test', '●', 'suggestion'],
      [{ status: 'running' }, 'working', '●', 'suggestion'],
      [{ status: 'idle', turns: [turn()], progress: busy }, 'Committed updates', '●', undefined, true],
      [{ status: 'idle', turns: [turn({ outcome: 'interrupted' })], queue: { held: { reason: 'interrupted', atTurn: 1 }, items: [] } }, 'interrupted · queue held', '●', undefined, true],
      [{ status: 'idle', turns: [turn(), turn({ n: 2, outcome: 'failed', failureCause: 'usage-limit', resetsAt })] }, 'usage limit, resets 14:20', '!', 'warning'],
      [{ status: 'idle', turns: [turn({ outcome: 'failed', failureCause: 'usage-limit' })] }, 'usage limit', '!', 'warning'],
      [{ status: 'idle', turns: [turn({ outcome: 'failed', failureCause: 'rate-limit' })] }, 'rate limit', '!', 'warning'],
      [{ status: 'idle', turns: [turn({ outcome: 'failed', failureCause: 'model-not-found' })] }, 'model not found', '!', 'warning'],
      [{ status: 'idle', turns: [turn({ outcome: 'failed', failureCause: 'error', failureMessage: 'Unknown failure\nStack trace' })] }, 'Unknown failure', '!', 'warning'],
      [{ status: 'failed', failure: { stage: 'setup', message: 'npm ci exited 1\nLogs' } }, 'failed at setup: npm ci exited 1', '✗', 'error'],
    ]
    const id = 'feature-aaaa'
    const { clock, write } = taskEngine(on, [{ task: id, owner: 'you' }], { [id]: { ...cases[0]?.[0], title: 'Feature' } })
    const ui = await $.ui.mount({ ...pane, surface, props: { ...pane.props, bodyColumns: 100 } })
    for (const [index, [doc, activity, glyph, color, dim]] of cases.entries()) {
      if (index > 0) {
        write(id, { ...doc, title: 'Feature' })
        await clock.advance(1000)
      }
      expect(await ui.find({ type: 'Text', text: `Feature (${activity})` })).toBeTruthy()
      const mark = await ui.find({ type: 'Text', text: `${glyph} ` })
      expect(mark).toBeTruthy()
      expect(mark?.props.color).toBe(color)
      expect(Boolean(mark?.props.dimColor)).toBe(Boolean(dim))
    }
    write(id, { status: 'cleaned-up' })
    await clock.advance(1000)
    expect(await ui.find({ type: 'Text', text: /No Tasks owned by this session/ })).toBeTruthy()
    await ui.unmount()
  })

  test(`ticks working time, sums tokens and reads only changed owned Registry files (${surface})`, async ($, on) => {
    const id = 'working-aaaa'
    const owners: OwnerEntry[] = [{ task: id, owner: 'you' }, { task: 'other-bbbb', owner: 'attached' }]
    const { clock, stats, reads, registry, processes, calls, show, write, disconnect } = taskEngine(on, owners, { [id]: { title: 'Work', status: 'starting' } }, false, surface === 'desktop')
    const path = `${registry}/${id}.json`
    const ui = await $.ui.mount({ ...pane, surface })
    expect(await ui.find({ type: 'Text', text: /\b0s$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /↓/ })).toBeFalsy()
    expect(stats).toEqual([path])
    expect(reads).toEqual([path])
    expect(processes.filter(([command]) => command === 'git')).toEqual([['git', 'rev-parse', '--path-format=absolute', '--git-common-dir']])
    expect(processes).toHaveLength(surface === 'desktop' ? 2 : 1)

    const ended = [turn(), turn({ n: 2, kind: 'hook-fix', startedAt: '2026-12-09T11:30:00Z', endedAt: '2026-12-09T11:31:05Z', tokens: { total: 24_300, contextPct: 0 } })]
    const active = turn({ n: 3, startedAt: new Date(clock.now()).toISOString(), endedAt: null, outcome: null, finalMessage: null })
    const running = { title: 'Work', status: 'running', turns: [...ended, active], progress: progress({ tokens: { total: 3000, contextPct: 0 } }) }
    write(id, running)
    await clock.advance(999)
    expect(reads).toEqual([path])
    await clock.advance(1)
    expect(await ui.find({ type: 'Text', text: /\b1m 11s\s+↓27\.3k$/ })).toBeTruthy()
    await clock.advance(1000)
    expect(await ui.find({ type: 'Text', text: /\b1m 12s\s+↓27\.3k$/ })).toBeTruthy()
    expect(stats).toEqual([path, path, path])
    expect(reads).toEqual([path, path])

    write(id, { ...running, status: 'awaiting-reply' })
    await clock.advance(1000)
    expect(await ui.find({ type: 'Text', text: /\b1m 13s\s+↓27\.3k$/ })).toBeTruthy()
    write(id, { ...running, status: 'idle', turns: [...ended, { ...active, endedAt: new Date(clock.now()).toISOString(), outcome: 'completed', tokens: { total: 1_175_700, contextPct: 0 } }] })
    await clock.advance(1000)
    expect(await ui.find({ type: 'Text', text: /\b1m 13s\s+↓1\.2M$/ })).toBeTruthy()

    disconnect()
    owners.shift()
    await clock.advance(10_000)
    expect(await ui.find({ type: 'Text', text: /\b1m 13s\s+↓1\.2M$/ })).toBeTruthy()
    expect(reads).toEqual([path, path, path, path])
    expect(new Set(stats)).toEqual(new Set([path]))

    show(false)
    await ui.unmount()
    const counts = [stats.length, reads.length, calls.length, processes.length]
    await clock.advance(20_000)
    expect([stats.length, reads.length, calls.length, processes.length]).toEqual(counts)
  })

  test(`keeps the last usable row on invalid Registry versions and clips it to pane width (${surface})`, async ($, on) => {
    const id = 'narrow-aaaa'
    const { clock, reads, write } = taskEngine(on, [{ task: id, owner: 'you' }], { [id]: { title: 'A title', status: 'running', progress: progress({ commentary: 'Busy doing important work' }) } })
    const ui = await $.ui.mount({ ...pane, surface, props: { ...pane.props, bodyColumns: 22 } })
    const row = await ui.find({ key: `row-${id}`, type: 'Button' })
    expect(row?.text).toMatch(/^● A title \(Busy.*…\s+0s$/)
    expect(row?.text.length).toBeLessThanOrEqual(22)
    for (const [index, bad] of ['{"title":"missing version"}', { schemaVersion: 999, title: 'future version' }, '{ malformed JSON'].entries()) {
      write(id, bad)
      await clock.advance(2000)
      expect((await ui.find({ key: `row-${id}`, type: 'Button' }))?.text).toBe(row?.text)
      expect(reads).toHaveLength(index + 2)
    }
    write(id, { title: 'Recovered' })
    await clock.advance(1000)
    expect(await ui.find({ type: 'Text', text: 'Recovered' })).toBeTruthy()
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
