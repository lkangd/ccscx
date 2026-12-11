import type { CommandRunInput, On, PaneOpenArgs } from 'claude-code'
import { expect, mock, test, type TestOptions } from 'claude-code/testing'
import type { ProgressSnapshot, TaskDoc, Turn } from '../../src/registry/types'
import type { TranscriptFrame } from '../../src/supervisor/transcript-protocol'
import { goldens } from './transcript-goldens.js'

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

const closePane = {
  command: 'close-test-pane', args: '', origin: { kind: 'composer' },
  presentation: { isFullscreen: true, columns: 144 },
} as const satisfies CommandRunInput

const paneCloser = {
  plugins: [{ name: 'test-pane-closer', register(on) {
    on('command.run', { command: 'close-test-pane' }, async ($) => {
      await $.ui.close({ id: 'ccscx-tasks' })
      return {}
    })
  } }],
} satisfies TestOptions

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
  on('tool.call', { tool: 'mcp__plugin_ccscx_ccscx__launch' }, () => ({ result: {}, text: 'ok' }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(opens).toEqual([{ id: pane.requestId, title: 'CCSCX', backgroundColor: 'transparent', focus: undefined }])
  await $.tool.call({ tool: 'mcp__plugin_ccscx_ccscx__launch', tool_use_id: 'after-reload' })
  expect(opens).toHaveLength(1)
})

test('the first successful launch or attach opens the pane once, unfocused', async ($, on) => {
  const opens: PaneOpenArgs[] = []
  on('command.register', (_, { name }) => ({ value: { command: name } }))
  on('session.start', (_, { cwd }) => ({ cwd }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.open', (_, { id, title, backgroundColor, focus }) => {
    opens.push({ id, title, backgroundColor, focus })
    return { value: { isPlaced: false, reason: 'narrow' } }
  })
  let failing = true
  for (const tool of ['launch', 'attach', 'cleanup']) {
    on('tool.call', { tool: `mcp__plugin_ccscx_ccscx__${tool}` }, () => (
      failing ? { result: {}, text: 'refused', isError: true } : { result: {}, text: 'ok' }))
  }
  const call = (tool: string) => $.tool.call({ tool: `mcp__plugin_ccscx_ccscx__${tool}`, tool_use_id: tool })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await call('launch')
  expect(opens).toHaveLength(0)
  failing = false
  await call('cleanup')
  expect(opens).toHaveLength(0)
  await call('attach')
  expect(opens).toEqual([{ id: pane.requestId, title: 'CCSCX', backgroundColor: 'transparent', focus: undefined }])
  await call('launch')
  await call('attach')
  expect(opens).toHaveLength(1)
})

test('a launch after the person opened or closed the pane leaves it alone', paneCloser, async ($, on) => {
  const opens: Pick<PaneOpenArgs, 'focus'>[] = []
  on('command.register', (_, { name }) => ({ value: { command: name } }))
  on('session.start', (_, { cwd }) => ({ cwd }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.open', (_, { focus }) => {
    opens.push({ focus })
    return { value: { isPlaced: true } }
  })
  on('ui.close', () => ({ value: undefined }))
  on('tool.call', { tool: 'mcp__plugin_ccscx_ccscx__launch' }, () => ({ result: {}, text: 'ok' }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({ ...closePane, command: 'ccscx-tasks' })
  await $.command.run(closePane)
  await $.tool.call({ tool: 'mcp__plugin_ccscx_ccscx__launch', tool_use_id: 'after-close' })
  expect(opens).toEqual([{ focus: true }])
})

type Drawn = { type: string; props?: Record<string, unknown>; children?: Drawn[] }

/** The full Transcript view's lines: its controls row, then each line inside its frame. */
function fullLines(tree: unknown, framed = true) {
  const { type, children = [] } = tree as Drawn
  if (type !== 'Box') throw new Error(`Expected a pane Box, got ${type}`)
  const [controls, frame] = children
  expect(frame?.props?.borderStyle).toBe(framed ? 'single' : undefined)
  return [controls, ...(frame?.children ?? [])]
}

/** How many rows a drawn tree takes: a column Box stacks its children, a border adds two. */
function drawnRows(node: Drawn): number {
  // A wrapping row Box counts as one row: keep the pane wide enough for that.
  if (node.type !== 'Box' || node.props?.flexDirection !== 'column') return 1
  const inside = (node.children ?? []).reduce((sum, child) => sum + drawnRows(child), 0)
  return inside + (node.props?.borderStyle ? 2 : 0)
}

type OwnerEntry = { task: string; owner: 'you' | 'attached' | 'gone' | 'nobody' }

function taskEngine(on: On, owners: OwnerEntry[], docs: Record<string, object | string>, textResult = false, customHome = false, follow = false) {
  const clock = mock.clock(on, { now: Date.parse('2026-12-09T12:00:00Z') })
  const registry = customHome ? '/repo/.git/ccscx-123456abcdef/registry/tasks' : '/repo/.git/ccscx/registry/tasks'
  mock.env(on, customHome ? { CCSCX_HOME: '/custom-home', CCSCX_NODE: '/custom-node' } : {})
  const calls: unknown[] = []
  const reads: string[] = []
  const stats: string[] = []
  const processes: Array<readonly string[]> = []
  const diffRequests: { argv: readonly string[]; cwd: string | undefined }[] = []
  const diffOutput = new Map<string, string>()
  const repoCommits = new Set<string>()
  const mtimes = new Map<string, number>()
  let shown = true
  let available = true
  const paneQueries: unknown[] = []
  on('ui.panes', (_, event) => {
    paneQueries.push(event)
    return { value: shown ? [{ id: pane.requestId, title: 'CCSCX', isShown: true, isFocused: false, isPlaced: true }] : [] }
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  if (!follow) on('process.spawn', async function* (_, { argv }) {
    const task = argv.at(-3)
    yield { stream: 'stdout', text: [
      { type: 'hello', seq: 1, v: 1, task }, { type: 'end', seq: 2, reason: 'failed' },
    ].map((frame) => `${JSON.stringify(frame)}\n`).join('') }
    return { value: { code: 0, signal: null } }
  })
  on('mcp.call', (_, event) => {
    calls.push(event)
    if (!available) return { value: { content: [], isError: true } }
    const snapshot = { owners: [...owners] }
    return { value: textResult
      ? { content: [{ type: 'text', text: JSON.stringify(snapshot) }], isError: false }
      : { content: [], isError: false, structuredContent: snapshot } }
  })
  on('process.run', (_, { argv, init }) => {
    processes.push(argv)
    if (argv[0] === 'git' && argv[1] === 'cat-file') {
      const exitCode = repoCommits.has(argv[3]!.replace(/\^\{commit\}$/, '')) ? 0 : 1
      return { value: { exitCode, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (argv[0] === 'git' && argv[1] === 'diff') {
      diffRequests.push({ argv, cwd: init?.cwd })
      const stdout = diffOutput.get(argv.slice(2).join(' ')) ?? ''
      return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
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
    clock, calls, reads, stats, processes, paneQueries, registry, diffRequests, diffOutput, repoCommits,
    write(id: string, doc: object | string) {
      docs[id] = doc
      mtimes.set(id, (mtimes.get(id) ?? 0) + 1)
    },
    show: (visible: boolean) => { shown = visible },
    disconnect: () => { available = false },
  }
}

function transcriptEngine(on: On, earlier?: (argv: readonly string[]) => readonly TranscriptFrame[]) {
  const active = new Set<string>()
  const requests: (readonly string[])[] = []
  const stopped: string[] = []
  const writers = new Map<string, (text: string | number) => void>()
  on('ui.close', () => ({ value: undefined }))
  on('session.end', (_, { sessionId }) => ({ sessionId }))
  on('process.spawn', async function* (_, { argv }, next) {
    requests.push(argv)
    if (argv.includes('--turns')) {
      for (const frame of earlier?.(argv) ?? []) yield { stream: 'stdout', text: `${JSON.stringify(frame)}\n` }
      return { value: { code: 0, signal: null } }
    }
    const task = argv.at(-3)!
    expect(active.size).toBe(0)
    active.add(task)
    const queue: (string | number)[] = []
    let wake: (() => void) | undefined
    const abort = () => wake?.()
    next.signal.addEventListener('abort', abort)
    writers.set(task, (text) => { queue.push(text); wake?.() })
    try {
      yield { stream: 'stderr', text: 'Transcript launcher diagnostic\n' }
      while (!next.signal.aborted) {
        const text = queue.shift()
        if (text === undefined) await new Promise<void>((resolve) => { wake = resolve })
        else if (typeof text === 'number') return { value: { code: text, signal: null } }
        else yield { stream: 'stdout', text }
      }
      return { value: { code: null, signal: 'SIGTERM' } }
    } finally {
      next.signal.removeEventListener('abort', abort)
      active.delete(task)
      writers.delete(task)
      stopped.push(task)
    }
  })
  return {
    active, requests, stopped,
    exit(task: string, code: number) { writers.get(task)!(code) },
    send(task: string, frames: readonly TranscriptFrame[]) {
      const write = writers.get(task)!
      const ndjson = frames.map((frame) => JSON.stringify(frame)).join('\n') + '\n'
      write(ndjson.slice(0, 13))
      const chunkSize = 256 * 1024
      for (let offset = 13; offset < ndjson.length; offset += chunkSize) write(ndjson.slice(offset, offset + chunkSize))
    },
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
  test(`marks a gap in place and refills without losing held items (${surface})`, paneCloser, async ($, on) => {
    const id = 'gap-aaaa'
    const { clock } = taskEngine(on, [{ task: id, owner: 'you' }], { [id]: { status: 'running' } }, false, false, true)
    const stream = transcriptEngine(on)
    const ui = await $.ui.mount({ ...pane, surface })
    await clock.settle()
    const hello = { type: 'hello', v: 1, seq: 1, task: id } as const
    const partial = { type: 'item', kind: 'message', seq: 2, id: 'saved', turn: 2, text: 'Before' } as const
    stream.send(id, [hello, partial, { ...partial, seq: 3, id: 'held', text: 'Held live only' },
      { type: 'live', seq: 4 }, { type: 'gap', seq: 5 }])
    await clock.settle()
    const output = async () => (await ui.findAll({ type: 'Text', text: /^\s*(?:Before.*|Held live only|— live output missed —|Saved during outage)$/ }))
      .map(({ text }) => text?.trim())
    expect(await output()).toEqual(['Before', 'Held live only', '— live output missed —'])
    stream.send(id, [{ ...partial, seq: 6, text: 'Stale data' }, hello, { ...partial, text: 'Before (saved)' },
      { ...partial, seq: 3, id: 'new', text: 'Saved during outage' }, { type: 'live', seq: 4 }])
    await clock.settle()
    const expected = ['Before (saved)', 'Held live only', '— live output missed —', 'Saved during outage']
    expect(await output()).toEqual(expected)
    await ui.press({ key: 'full' })
    expect(await output()).toEqual(expected)
    expect(await ui.find({ type: 'Text', text: /Stale data/ })).toBeFalsy()
    await $.command.run(closePane)
    await ui.unmount()
  })

  test(`marks only skipped streams and heals on completion (${surface})`, paneCloser, async ($, on) => {
    const id = 'overflow-aaaa'
    const { clock } = taskEngine(on, [{ task: id, owner: 'you' }], { [id]: { status: 'running' } }, false, false, true)
    const stream = transcriptEngine(on)
    const ui = await $.ui.mount({ ...pane, surface })
    await clock.settle()
    const command = { type: 'item', kind: 'command', seq: 2, turn: 2, id: 'command', command: 'npm test', cwd: '/repo',
      status: 'inProgress', exitCode: null, output: 'Partial output', outputLinesCut: 0, outputBytesCut: 0 } as const
    stream.send(id, [{ type: 'hello', v: 1, seq: 1, task: id }, command,
      { type: 'item', kind: 'message', seq: 3, turn: 2, id: 'other', text: 'Unaffected item' }, { type: 'live', seq: 4 },
      { type: 'overflow', seq: 5, ids: ['command'] }, { ...command, seq: 6, output: 'Still partial' }])
    await clock.settle()
    const marker = () => ui.findAll({ type: 'Text', text: /… streaming output skipped/ })
    expect(await marker()).toHaveLength(1)
    await ui.press({ key: 'full' })
    expect(await marker()).toHaveLength(1)
    expect(await ui.find({ type: 'Text', text: /Unaffected item/ })).toBeTruthy()
    stream.send(id, [{ ...command, seq: 7, status: 'completed', exitCode: 0, output: 'Complete output' }])
    await clock.settle()
    expect(await marker()).toHaveLength(0)
    expect(await ui.find({ type: 'Text', text: /Complete output/ })).toBeTruthy()
    await ui.press({ key: 'back' })
    expect(await marker()).toHaveLength(0)
    expect(await ui.find({ type: 'Text', text: /Complete output/ })).toBeTruthy()
    await $.command.run(closePane)
    await ui.unmount()
  })

  for (const problem of ['unavailable', 'error', 'exit'] as const) {
    test(`reports ${problem} without losing Registry Turns (${surface})`, paneCloser, async ($, on) => {
      const id = 'degraded-aaaa'
      const { clock } = taskEngine(on, [{ task: id, owner: 'you' }], { [id]: { turns: [turn({ n: 2 })] } }, false, false, true)
      const stream = transcriptEngine(on)
      const ui = await $.ui.mount({ ...pane, surface, props: { ...pane.props, bodyColumns: 100 } })
      await clock.settle()
      stream.send(id, [{ type: 'hello', v: 1, seq: 1, task: id },
        { type: 'item', kind: 'message', seq: 2, id: 'saved', turn: 2, text: 'Already held' }, { type: 'live', seq: 3 }])
      await clock.settle()
      const message = problem === 'unavailable'
        ? "Transcript available once this repo's Supervisor restarts (after its running Turns end)"
        : problem === 'error' ? 'Reliable Transcript queue is full' : 'Transcript process exited unexpectedly (exit 7)'
      if (problem === 'unavailable') stream.send(id, [{ type: 'gap', seq: 4 }, { type: 'unavailable', seq: 5, reason: 'supervisor-outdated' }])
      if (problem === 'error') stream.send(id, [{ type: 'error', seq: 4, code: 'transcript-queue-full', message }])
      if (problem === 'exit') stream.exit(id, 7)
      await clock.settle()
      const notice = () => ui.find({ type: 'Text', text: message })
      const header = () => ui.find({ type: 'Button', text: /^▾ Turn 2 completed/ })
      expect(await notice()).toBeTruthy()
      expect(await header()).toBeTruthy()
      expect(await ui.find({ type: 'Text', text: /loading…/ })).toBeFalsy()
      if (problem === 'exit') expect(await ui.find({ type: 'Text', text: 'Transcript launcher diagnostic' })).toBeTruthy()
      await ui.press({ key: 'full' })
      expect(await notice()).toBeTruthy()
      expect(await header()).toBeTruthy()
      if (problem !== 'unavailable') {
        if (problem === 'exit') await ui.press({ key: 'back' })
        await ui.press({ key: 'retry' })
        await clock.settle()
        expect(stream.requests).toHaveLength(2)
        stream.send(id, [{ type: 'hello', v: 1, seq: 1, task: id },
          { type: 'item', kind: 'message', seq: 2, id: 'saved', turn: 2, text: 'Saved output after retry' }, { type: 'live', seq: 3 }])
        await clock.settle()
        expect(await notice()).toBeFalsy()
        expect(await ui.find({ type: 'Text', text: /Saved output after retry/ })).toBeTruthy()
      } else expect(await ui.find({ key: 'retry' })).toBeFalsy()
      await $.command.run(closePane)
      await ui.unmount()
    })
  }

  test(`shows an old Supervisor's notice even before hello (${surface})`, paneCloser, async ($, on) => {
    const id = 'old-aaaa'
    const { clock } = taskEngine(on, [{ task: id, owner: 'you' }], { [id]: { turns: [turn()] } }, false, false, true)
    const stream = transcriptEngine(on)
    const ui = await $.ui.mount({ ...pane, surface })
    await clock.settle()
    stream.send(id, [{ type: 'unavailable', seq: 1, reason: 'supervisor-outdated' }])
    await clock.settle()
    const warning = (await ui.findAll({ type: 'Text' })).filter(({ props }) => props.color === 'warning')
    expect(warning.map(({ text }) => text).join('')).toBe("Transcript available once this repo's Supervisor restarts (after its running Turns end)")
    expect(await ui.find({ type: 'Button', text: /^▾ Turn 1 completed/ })).toBeTruthy()
    expect(stream.stopped).toEqual([id])
    await $.command.run(closePane)
    await ui.unmount()
  })

  for (const mode of ['split', 'full'] as const) {
    test(`${mode} handles the auto-selected Task moving to another Planning session (${surface})`, paneCloser, async ($, on) => {
      const id = 'frozen-aaaa'
      const owners: OwnerEntry[] = [{ task: id, owner: 'you' }]
      const { clock, write } = taskEngine(on, owners, { [id]: { title: 'Original title', status: 'running' } }, false, false, true)
      const stream = transcriptEngine(on)
      const ui = await $.ui.mount({ ...pane, surface, props: { ...pane.props, bodyColumns: 100 } })
      await clock.settle()
      stream.send(id, [{ type: 'hello', v: 1, seq: 1, task: id },
        { type: 'item', kind: 'message', seq: 2, id: 'held', turn: 2, text: 'Last visible output' }, { type: 'live', seq: 3 }])
      await clock.settle()
      if (mode === 'full') await ui.press({ key: 'full' })
      owners[0] = { task: id, owner: 'attached' }
      await $.tool.call({ tool: 'mcp__plugin_ccscx_ccscx__attach', tool_use_id: 'refresh-result' })
      await clock.settle()
      const banner = 'Moved to another Planning session · frozen at what it last showed'
      expect(stream.stopped).toEqual([id])
      if (mode === 'full') {
        const lines = fullLines(await ui.drawn())
        expect(lines).toHaveLength(18)
        expect(JSON.stringify(lines[2])).toContain(banner)
      } else {
        expect(await ui.find({ key: `row-${id}` })).toBeFalsy()
        expect(await ui.find({ type: 'Text', text: /^0 Tasks$/ })).toBeTruthy()
        expect(await ui.find({ type: 'Text', text: 'No Tasks owned by this session.' })).toBeTruthy()
        expect(await ui.find({ key: 'back' })).toBeFalsy()
      }
      const next = 'next-bbbb'
      owners.push({ task: next, owner: 'you' }, { task: 'available-cccc', owner: 'gone' })
      write(next, { title: 'Next Task', status: 'idle' })
      await clock.advance(10_000)
      if (mode === 'full') {
        expect(await ui.find({ type: 'Text', text: /Original title/ })).toBeTruthy()
        expect(await ui.find({ type: 'Text', text: /Last visible output/ })).toBeTruthy()
        expect(await ui.find({ type: 'Text', text: banner })).toBeTruthy()
        expect(stream.requests).toHaveLength(1)
        await ui.press({ key: 'back' })
      }
      await clock.settle()
      expect(await ui.find({ key: `row-${id}` })).toBeFalsy()
      expect(await ui.find({ type: 'Text', text: banner })).toBeFalsy()
      expect(await ui.find({ type: 'Text', text: /All ended/ })).toBeTruthy()
      expect(await ui.find({ type: 'Text', text: /1 Task in this repo has no attached owner/ })).toBeTruthy()
      expect(await ui.find({ key: `row-${next}` })).toBeTruthy()
      expect([...stream.active]).toEqual([next])
      await $.command.run(closePane)
      await ui.unmount()
    })
  }

  test(`expands the latest Turn and shares explicit fold choices across views (${surface})`, paneCloser, async ($, on) => {
    const id = 'folds-aaaa'
    const turns = [2, 3].map((n) => turn({ n, finalMessage: null }))
    const { clock, write } = taskEngine(on, [{ task: id, owner: 'you' }], { [id]: { turns } }, false, false, true)
    const stream = transcriptEngine(on)
    const ui = await $.ui.mount({ ...pane, surface, props: { ...pane.props, bodyColumns: 80 } })
    const headers = async () => (await ui.findAll({ type: 'Button', text: /^[▸▾] Turn / })).map(({ text }) => text.split(' ').slice(0, 3).join(' '))
    await clock.settle()
    expect(await headers()).toEqual(['▸ Turn 2', '▾ Turn 3'])
    await ui.redraw({ ...pane.props, bodyColumns: 80, scroll: { offset: 0, bodyRows: 7 } })
    expect(await ui.find({ key: 'full' })).toBeTruthy()
    await ui.redraw({ ...pane.props, bodyColumns: 80 })
    stream.send(id, [{ type: 'hello', v: 1, seq: 1, task: id },
      { type: 'item', kind: 'message', seq: 2, id: 'two', turn: 2, text: 'Earlier output' }, { type: 'live', seq: 3 }])
    await clock.settle()
    expect(await ui.find({ type: 'Text', text: /Earlier output/ })).toBeFalsy()
    await ui.press({ key: `fold-${id}:2` })
    await ui.press({ key: 'full' })
    expect(await headers()).toEqual(['▾ Turn 2', '▾ Turn 3'])
    expect(await ui.find({ type: 'Text', text: /Earlier output/ })).toBeTruthy()
    stream.send(id, [{ type: 'item', kind: 'message', seq: 4, id: 'four', turn: 4, text: 'Newest output' }])
    await clock.settle()
    expect(await headers()).toEqual(['▾ Turn 2', '▸ Turn 3', '▾ Turn 4'])
    await ui.press({ key: `fold-${id}:4` })
    await ui.press({ key: 'back' })
    expect(await headers()).toEqual(['▾ Turn 2', '▸ Turn 3', '▸ Turn 4'])
    expect(await ui.find({ type: 'Text', text: /Newest output/ })).toBeFalsy()
    await ui.press({ key: `fold-${id}:4` })
    write(id, { turns: [...turns, turn({ n: 4 }), turn({ n: 5, endedAt: null, finalMessage: null })] })
    await clock.advance(1000)
    expect(await headers()).toEqual(['▾ Turn 2', '▸ Turn 3', '▾ Turn 4', '▾ Turn 5'])
    await $.command.run(closePane)
    await ui.unmount()
  })

  test(`keeps the selected Transcript and available commit diffs after cleanup (${surface})`, paneCloser, async ($, on) => {
    const id = 'archived-aaaa'
    const owners: OwnerEntry[] = [{ task: id, owner: 'you' }, { task: 'live-bbbb', owner: 'you' }, { task: 'gone-cccc', owner: 'gone' }]
    const doc = { title: 'Archived work', worktree: { path: '/worktrees/archive', baseCommit: 'base' },
      turns: [turn({ n: 2, commit: 'kept' }), turn({ n: 3, commit: 'missing' }), turn({ n: 4 })] }
    const { clock, write, processes, repoCommits, diffRequests, diffOutput } = taskEngine(on, owners, {
      [id]: doc, 'live-bbbb': { status: 'running' },
    }, false, false, true)
    repoCommits.add('kept')
    diffOutput.set('base kept', '+Kept edit')
    const stream = transcriptEngine(on)
    const ui = await $.ui.mount({ ...pane, surface, props: { ...pane.props, bodyColumns: 100, scroll: { offset: 0, bodyRows: 36 } } })
    await clock.settle()
    stream.send(id, [{ type: 'hello', v: 1, seq: 1, task: id },
      { type: 'item', kind: 'message', seq: 2, id: 'saved', turn: 2, text: 'Retained output' }, { type: 'live', seq: 3 }])
    await clock.settle()
    await ui.press({ key: 'full' })
    await ui.press({ key: `fold-${id}:2` })
    await ui.press({ key: `fold-${id}:3` })
    write(id, { ...doc, status: 'cleaned-up' })
    await $.tool.call({ tool: 'mcp__plugin_ccscx_ccscx__cleanup', tool_use_id: 'cleanup-result' })
    stream.send(id, [{ type: 'end', seq: 4, reason: 'cleaned-up' }])
    await clock.settle()
    expect(await ui.find({ type: 'Text', text: /ended · cleaned up/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /Retained output/ })).toBeTruthy()
    expect(await ui.find({ key: 'retry' })).toBeFalsy()
    expect(await ui.find({ key: `diff-${id}:3` })).toBeFalsy()
    expect(await ui.find({ key: `diff-${id}:4` })).toBeFalsy()
    await ui.press({ key: `diff-${id}:2` })
    expect(await ui.find({ type: 'Text', text: /\+Kept edit/ })).toBeTruthy()
    expect(diffRequests).toEqual([{ argv: ['git', 'diff', 'base', 'kept'], cwd: '.' }])
    await ui.press({ key: 'back' })
    await ui.press({ key: 'filter-ended' })
    expect(await ui.find({ key: `row-${id}` })).toBeTruthy()
    expect(await ui.find({ key: 'row-live-bbbb' })).toBeFalsy()
    expect(await ui.find({ type: 'Text', text: /ended · cleaned up/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /Retained output/ })).toBeTruthy()
    expect(await ui.find({ key: `diff-${id}:3` })).toBeFalsy()
    expect(await ui.find({ type: 'Text', text: /1 Task in this repo has no attached owner/ })).toBeTruthy()
    await clock.advance(10_000)
    expect(processes.filter((argv) => argv[1] === 'cat-file')).toEqual([
      ['git', 'cat-file', '-e', 'kept^{commit}'], ['git', 'cat-file', '-e', 'missing^{commit}'],
    ])
    owners.shift() // prune removed the record
    await clock.advance(10_000)
    expect(await ui.find({ key: `row-${id}` })).toBeFalsy()
    await $.command.run(closePane)
    await ui.unmount()
  })

  test(`waits for lazy startup when opening an ended Task's Transcript (${surface})`, paneCloser, async ($, on) => {
    const id = 'ended-aaaa'
    const { clock } = taskEngine(on, [{ task: id, owner: 'you' }], { [id]: { turns: [turn({ n: 2 })] } }, false, false, true)
    const stream = transcriptEngine(on)
    const ui = await $.ui.mount({ ...pane, surface })
    await clock.advance(10_000)
    expect(stream.requests[0]?.slice(-4)).toEqual(['transcript', id, '--follow', '--json'])
    expect(await ui.find({ type: 'Text', text: /loading…/ })).toBeTruthy()
    expect(await ui.find({ key: 'retry' })).toBeFalsy()
    stream.send(id, [{ type: 'hello', v: 1, seq: 1, task: id },
      { type: 'item', kind: 'message', seq: 2, id: 'saved', turn: 2, text: 'Saved after lazy startup' }, { type: 'live', seq: 3 }])
    await clock.settle()
    expect(await ui.find({ type: 'Text', text: /Saved after lazy startup/ })).toBeTruthy()
    await ui.press({ key: 'full' })
    expect(await ui.find({ type: 'Text', text: /Saved after lazy startup/ })).toBeTruthy()
    expect(await ui.find({ key: 'retry' })).toBeFalsy()
    await $.command.run(closePane)
    await ui.unmount()
  })

  test(`scrolls a fitting full Transcript under a fixed header, follows and returns to the selection (${surface})`, paneCloser, async ($, on) => {
    const first = 'first-aaaa'
    const id = 'transcript-bbbb'
    const { clock } = taskEngine(on, [{ task: first, owner: 'you' }, { task: id, owner: 'you' }], {
      [first]: { title: 'First' }, [id]: { title: 'Full Transcript Task', status: 'running',
        turns: [turn({ endedAt: null, outcome: null, finalMessage: null })] },
    }, false, false, true)
    const stream = transcriptEngine(on)
    let engineMoves = 0
    on('ui.scroll', () => { engineMoves++; return {} })
    const bodyRows = 12
    const props = { ...pane.props, scroll: { offset: 0, bodyRows } }
    const ui = await $.ui.mount({ ...pane, surface, props })
    const scroll = (by: number) => $.ui.scroll({ component: 'Pane', requestId: pane.requestId, offset: 0,
      by, bodyRows, contentRows: bodyRows, origin: { kind: 'person' } })
    const position = async () => (await ui.find({ type: 'Text', text: /\d+–\d+ of \d+/ }))?.text?.match(/(\d+)–(\d+) of (\d+)/)?.slice(1).map(Number)
    const message = (line: string) => ui.find({ type: 'Text', text: `  ${line}` })
    const assertHeader = async (height: number) => {
      const framed = height >= 5
      const lines = fullLines(await ui.drawn(), framed)
      expect(lines).toHaveLength(framed ? height - 2 : height)
      expect(JSON.stringify(lines[0])).toContain('‹ Back to list')
      expect(JSON.stringify(lines[1])).toContain('Full Transcript Task')
      for (const row of lines) {
        if (typeof row === 'object' && row && row.type === 'Box') expect(row.props?.position).not.toBe('absolute')
      }
    }
    await ui.press({ key: `row-${id}` })
    await clock.settle()
    const lines = Array.from({ length: 32 }, (_, index) => `Line ${index + 1}`).join('\n')
    stream.send(id, [{ type: 'hello', v: 1, seq: 1, task: id },
      { type: 'item', kind: 'message', seq: 2, id: 'body', turn: 1, text: lines }, { type: 'live', seq: 3 }])
    await clock.settle()
    await ui.press({ key: 'full' })
    await assertHeader(bodyRows)
    expect(await position()).toEqual([27, 33, 33])
    expect(await message('Line 32')).toBeTruthy()
    await $.ui.scroll({ component: 'Pane', requestId: pane.requestId, offset: 0, by: -2,
      bodyRows, contentRows: bodyRows, origin: { kind: 'plugin', name: 'ccscx' } })
    expect(engineMoves).toBe(1)
    expect(await position()).toEqual([27, 33, 33])
    await scroll(-2)
    expect(engineMoves).toBe(1)
    expect(await position()).toEqual([25, 31, 33])
    await assertHeader(bodyRows)
    expect((await ui.find({ key: 'follow' }))?.text).toBe('⤓ follow')
    stream.send(id, [{ type: 'append', seq: 4, id: 'body', turn: 1, field: 'text', text: '\nNew output' }])
    await clock.settle()
    expect(await position()).toEqual([25, 31, 34])
    expect(await message('New output')).toBeFalsy()
    await scroll(100)
    expect((await ui.find({ key: 'follow' }))?.text).toBe('⤓ following')
    expect(await message('New output')).toBeTruthy()
    stream.send(id, [{ type: 'append', seq: 5, id: 'body', turn: 1, field: 'text', text: '\nFollowed output' }])
    await clock.settle()
    expect(await message('Followed output')).toBeTruthy()
    await ui.press({ key: 'pgup' })
    expect((await position())?.[0]).toBeLessThan(29)
    expect(await message('Followed output')).toBeFalsy()
    await ui.press({ key: 'pgdn' })
    expect(await position()).toEqual([29, 35, 35])
    await scroll(-100)
    const fold = await ui.find({ type: 'Button', text: /^▾ Turn 1 / })
    expect(await message('Line 1')).toBeTruthy()
    await ui.press({ key: fold!.key! })
    expect(await message('Line 1')).toBeFalsy()
    expect(await ui.find({ type: 'Button', text: /^▸ Turn 1 / })).toBeTruthy()
    await assertHeader(bodyRows)
    await ui.press({ key: fold!.key! })
    await ui.press({ key: 'follow' })
    expect(await message('Followed output')).toBeTruthy()
    await ui.redraw({ ...props, scroll: { offset: 0, bodyRows: 2 } })
    await assertHeader(2)
    await ui.press({ key: 'back' })
    expect((await ui.find({ type: 'Text', text: 'Full Transcript Task' }))?.props.backgroundColor).toBe('subtle')
    expect(stream.requests.filter((argv) => argv.includes('--follow')).at(-1)?.at(-3)).toBe(id)
    await $.command.run(closePane)
    await ui.unmount()
  })

  test(`scrolls the split view's details in place and opens the full view where they are (${surface})`, paneCloser, async ($, on) => {
    const first = 'first-aaaa'
    const id = 'transcript-bbbb'
    const { clock } = taskEngine(on, [{ task: first, owner: 'you' }, { task: id, owner: 'you' }], {
      [first]: { title: 'First' }, [id]: { title: 'Scrolled Task', status: 'running',
        turns: [turn({ endedAt: null, outcome: null, finalMessage: null })] },
    }, false, false, true)
    const stream = transcriptEngine(on)
    let engineMoves = 0
    on('ui.scroll', () => { engineMoves++; return {} })
    const bodyRows = 20
    // Wide enough for the filter Buttons to stay on one row, which `drawnRows` assumes.
    const ui = await $.ui.mount({ ...pane, surface, props: { ...pane.props, bodyColumns: 60, scroll: { offset: 0, bodyRows } } })
    const scroll = (by: number) => $.ui.scroll({ component: 'Pane', requestId: pane.requestId, offset: 0,
      by, bodyRows, contentRows: bodyRows, origin: { kind: 'person' } })
    const position = async () => (await ui.find({ type: 'Text', text: /\d+–\d+ of \d+/ }))?.text?.match(/(\d+)–(\d+) of (\d+)/)?.slice(1).map(Number)
    const message = (line: string) => ui.find({ type: 'Text', text: `  ${line}` })
    await ui.press({ key: `row-${id}` })
    await clock.settle()
    expect(drawnRows(await ui.drawn() as Drawn)).toBe(bodyRows)
    stream.send(id, [{ type: 'hello', v: 1, seq: 1, task: id },
      ...Array.from({ length: 32 }, (_, index) => ({ type: 'item', kind: 'message', seq: index + 2, id: `line-${index + 1}`, turn: 1,
        text: `Line ${index + 1}` }) as const), { type: 'live', seq: 40 }])
    await clock.settle()
    expect(await message('Line 32')).toBeTruthy()
    expect(await position()).toBeUndefined()

    expect(drawnRows(await ui.drawn() as Drawn)).toBe(bodyRows)
    await scroll(-3)
    expect(drawnRows(await ui.drawn() as Drawn)).toBe(bodyRows)
    expect(engineMoves).toBe(0)
    const [top, end, total] = (await position())!
    expect(end).toBeLessThan(total!)
    expect(await message('Line 32')).toBeFalsy()
    expect(await ui.find({ key: `row-${first}` })).toBeTruthy()
    const frame = (await ui.drawn() as Drawn).children![1]!.children!.at(-1)!
    expect(frame.props?.borderStyle).toBe('single')
    expect(JSON.stringify(frame)).not.toContain('Scrolled Task')
    const status = await ui.find({ type: 'Text', text: /^in progress .*… +\d+–\d+ of \d+$/ })
    expect(status?.text.length).toBe(56)
    expect(JSON.stringify(frame.children![0])).toContain(status!.text)
    await scroll(-100)
    expect(await message('Line 1')).toBeTruthy()
    expect((await position())?.[0]).toBe(1)
    await scroll(100)
    expect(await position()).toBeUndefined()
    expect(await message('Line 32')).toBeTruthy()

    await scroll(-3)
    expect((await position())?.[0]).toBe(top)
    await ui.press({ key: 'full' })
    expect(await ui.find({ key: 'back' })).toBeTruthy()
    const [fullTop, fullEnd] = (await position())!
    expect(fullTop).toBeLessThanOrEqual(top!)
    expect(fullEnd).toBeGreaterThanOrEqual(top!)
    expect((await ui.find({ key: 'follow' }))?.text).toBe('⤓ follow')
    await ui.press({ key: 'back' })
    expect(await position()).toBeUndefined()
    expect(await message('Line 32')).toBeTruthy()

    await scroll(-3)
    await ui.press({ key: `row-${first}` })
    await ui.press({ key: `row-${id}` })
    await clock.settle()
    expect(await position()).toBeUndefined()
    await $.command.run(closePane)
    await ui.unmount()
  })

  test(`prepends a one-shot range without moving the backfilled Turn on screen (${surface})`, paneCloser, async ($, on) => {
    const id = 'earlier-aaaa'
    const { clock } = taskEngine(on, [{ task: id, owner: 'you' }], {
      [id]: { status: 'idle', turns: [1, 2, 3, 4, 5].map((n) => turn({ n, finalMessage: null })) },
    }, false, false, true)
    const hello = { type: 'hello', v: 1, task: id, seq: 1 } as const
    const item = (number: number, text: string) => ({ type: 'item', kind: 'message', id: `item-${number}`, turn: number, seq: number + 1, text } as const)
    const stream = transcriptEngine(on, () => [hello, item(1, 'First historical line'), item(2, 'Second historical line')])
    const bodyRows = 11
    const ui = await $.ui.mount({ ...pane, surface, props: { ...pane.props, scroll: { offset: 0, bodyRows } } })
    await clock.settle()
    stream.send(id, [hello, item(3, 'Backfilled line'), item(4, 'Fourth line'), item(5, 'Fifth line'), { type: 'live', seq: 7 }])
    await clock.settle()
    await ui.press({ key: 'full' })
    const top = () => $.ui.scroll({ component: 'Pane', requestId: pane.requestId, offset: 0,
      by: -100, bodyRows, contentRows: bodyRows, origin: { kind: 'person' } })
    const backfilledRow = async () => {
      return fullLines(await ui.drawn()).findIndex((row) => JSON.stringify(row).includes('Backfilled line'))
    }
    await top()
    await ui.press({ key: `fold-${id}:3` })
    await top()
    const load = await ui.find({ type: 'Button', text: 'Load earlier Turns' })
    expect(load).toBeTruthy()
    expect(await ui.find({ type: 'Button', text: /^▾ Turn 1 / })).toBeFalsy()
    expect(await ui.find({ type: 'Text', text: '  Backfilled line' })).toBeTruthy()
    const screenRow = await backfilledRow()
    await ui.press({ key: load!.key! })
    await clock.settle()
    expect(stream.requests[1]).toEqual(['sh', expect.stringMatching(/\/run\.sh$/), 'transcript', id, '--turns', '1-2', '--json'])
    expect(await backfilledRow()).toBe(screenRow)
    expect(await ui.find({ type: 'Text', text: '  First historical line' })).toBeFalsy()
    await top()
    await ui.press({ key: `fold-${id}:1` })
    await ui.press({ key: `fold-${id}:2` })
    expect(await ui.find({ type: 'Text', text: '  First historical line' })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: '  Second historical line' })).toBeTruthy()
    expect(await ui.find({ type: 'Button', text: 'Load earlier Turns' })).toBeFalsy()
    await $.command.run(closePane)
    await ui.unmount()
  })

  test(`pre-wraps wide diff lines in color without a Code block (${surface})`, paneCloser, async ($, on) => {
    const id = 'diff-aaaa'
    const { clock } = taskEngine(on, [{ task: id, owner: 'you' }], { [id]: { status: 'running' } }, false, false, true)
    const stream = transcriptEngine(on)
    const bodyRows = 11
    const ui = await $.ui.mount({ ...pane, surface, props: { ...pane.props, bodyColumns: 28, scroll: { offset: 0, bodyRows } } })
    await clock.settle()
    stream.send(id, [
      { type: 'hello', v: 1, seq: 1, task: id },
      { type: 'item', kind: 'fileChange', seq: 2, id: 'patch', turn: 1,
        changes: [{ path: 'file', kind: { type: 'update', move_path: null }, diff: `-old\n+${'界'.repeat(14)}finish` }] },
      { type: 'item', kind: 'message', seq: 3, id: 'hidden', turn: 1, text: 'hidden\n'.repeat(8) },
      { type: 'live', seq: 4 },
    ])
    await clock.settle()
    await ui.press({ key: 'full' })
    await $.ui.scroll({ component: 'Pane', requestId: pane.requestId, offset: 0,
      by: -100, bodyRows, contentRows: bodyRows, origin: { kind: 'person' } })
    const lines = (await ui.findAll({ type: 'Text' })).filter(({ props }) => props.color === 'diffAdded' || props.color === 'diffRemoved')
    expect(lines.map(({ text }) => text)).toEqual(['  ✎ ', '  -old', `  +${'界'.repeat(10)}`, `${'界'.repeat(4)}finish`])
    expect(fullLines(await ui.drawn())).toHaveLength(bodyRows - 2)
    await $.command.run(closePane)
    await ui.unmount()
  })

  test(`opens and pages a per-Turn diff in the full Transcript using the split cache (${surface})`, paneCloser, async ($, on) => {
    const id = 'full-diff-aaaa'
    const worktree = '/worktrees/full-diff-aaaa'
    const { clock, diffRequests, diffOutput } = taskEngine(on, [{ task: id, owner: 'you' }], {
      [id]: { worktree: { path: worktree }, turns: [
        turn({ preTurnCommit: 'base', commit: 'first', finalMessage: null }),
        turn({ n: 2, preTurnCommit: 'first', commit: 'second', finalMessage: null }),
      ] },
    }, false, false, true)
    const stream = transcriptEngine(on)
    diffOutput.set('first second', Array.from({ length: 15 }, (_, index) => `+Second edit ${index + 1}\n`).join(''))
    diffOutput.set('base first', `+${'界'.repeat(19)}finish\n`)
    const bodyRows = 13
    const ui = await $.ui.mount({ ...pane, surface, props: { ...pane.props, bodyColumns: 44, scroll: { offset: 0, bodyRows } } })
    await clock.settle()
    stream.send(id, [{ type: 'hello', v: 1, seq: 1, task: id }, { type: 'live', seq: 2 }])
    await clock.settle()
    await ui.press({ key: `fold-${id}:1` })
    const splitDiffs = await ui.findAll({ type: 'Button', text: /▸ git diff/ })
    expect(splitDiffs).toHaveLength(2)
    await ui.press({ key: splitDiffs[1]!.key! })
    expect(await ui.find({ type: 'Button', text: 'Full transcript ›' })).toBeTruthy()
    await ui.press({ key: 'full' })
    expect(await ui.find({ type: 'Text', text: '    +Second edit 15' })).toBeTruthy()
    await $.ui.scroll({ component: 'Pane', requestId: pane.requestId, offset: 0,
      by: -100, bodyRows, contentRows: bodyRows, origin: { kind: 'person' } })
    const firstDiff = await ui.find({ type: 'Button', text: /▸ git diff/ })
    await ui.press({ key: firstDiff!.key! })
    expect((await ui.find({ type: 'Text', text: `    +${'界'.repeat(17)}` }))?.props.color).toBe('diffAdded')
    expect((await ui.find({ type: 'Text', text: '界界finish' }))?.props.color).toBe('diffAdded')
    expect(await ui.find({ type: 'Text', text: /1–8 of 21/ })).toBeTruthy()
    expect(await ui.findAll({ type: 'Code' })).toHaveLength(0)
    await ui.press({ key: firstDiff!.key! })
    await ui.press({ key: firstDiff!.key! })
    expect(diffRequests).toEqual([
      { argv: ['git', 'diff', 'first', 'second'], cwd: worktree },
      { argv: ['git', 'diff', 'base', 'first'], cwd: worktree },
    ])
    await ui.press({ key: 'back' })
    expect(await ui.find({ type: 'Button', text: 'Full transcript ›' })).toBeTruthy()
    await $.command.run(closePane)
    await ui.unmount()
  })

  test(`follows only the selected Task and stops on close and session end (${surface})`, paneCloser, async ($, on) => {
    const first = 'first-aaaa'
    const second = 'second-bbbb'
    const { clock } = taskEngine(on, [{ task: first, owner: 'you' }, { task: second, owner: 'you' }], {
      [first]: { title: 'First', status: 'running' }, [second]: { title: 'Second' },
    }, false, false, true)
    const stream = transcriptEngine(on)
    await clock.advance(20_000)
    expect(stream.requests).toHaveLength(0)
    const ui = await $.ui.mount({ ...pane, surface })
    await clock.settle()
    expect(stream.requests[0]).toEqual(['sh', expect.stringMatching(/^\/.*\/run\.sh$/), 'transcript', first, '--follow', '--json'])
    await ui.redraw()
    await ui.press({ key: `row-${first}` })
    expect(stream.requests).toHaveLength(1)
    await ui.press({ key: `row-${second}` })
    await clock.settle()
    expect(stream.stopped).toEqual([first])
    expect(stream.requests.map((argv) => argv.at(-3))).toEqual([first, second])
    await $.command.run(closePane)
    await ui.unmount()
    await clock.settle()
    expect(stream.stopped).toEqual([first, second])
    const reopened = await $.ui.mount({ ...pane, surface })
    await clock.settle()
    expect(stream.requests).toHaveLength(3)
    await $.session.end({ reason: 'other', sessionId: 'test', resume: { id: 'test' } })
    await reopened.unmount()
    await clock.settle()
    expect(stream.stopped).toEqual([first, second, first])
  })

  test(`draws Registry Turns immediately and refuses an unknown transcript version (${surface})`, async ($, on) => {
    const id = 'live-aaaa'
    const { clock, write } = taskEngine(on, [{ task: id, owner: 'you' }], {
      [id]: { turns: [turn({ prompt: 'Original prompt', finalMessage: 'Registry summary' })] },
    }, false, false, true)
    const stream = transcriptEngine(on)
    const ui = await $.ui.mount({ ...pane, surface, props: { ...pane.props, bodyColumns: 100 } })
    const find = (text: RegExp) => ui.find({ type: 'Text', text })
    expect(await ui.find({ type: 'Button', text: /^▾ Turn 1 completed · initial/ })).toBeTruthy()
    expect(await find(/Original prompt/)).toBeTruthy()
    expect(await find(/Registry summary/)).toBeTruthy()
    expect(await find(/loading…/)).toBeTruthy()
    write(id, { turns: [turn({ prompt: 'Updated prompt', finalMessage: 'Updated Registry summary' })] })
    await clock.advance(1000)
    expect(await find(/Updated prompt/)).toBeTruthy()
    expect(await find(/Updated Registry summary/)).toBeTruthy()
    stream.send(id, [{ type: 'hello', seq: 1, v: 2 as 1, task: id },
      { type: 'item', seq: 2, kind: 'message', id: 'future', turn: 1, text: 'Unknown frame body' }])
    await clock.settle()
    expect(await find(/Unsupported transcript version: 2/)).toBeTruthy()
    expect(await find(/Unknown frame body/)).toBeFalsy()
    expect(stream.stopped).toEqual([id])
    await ui.unmount()
  })

  for (const [live, backfill] of [['live', 'backfill'], ['exchanges-live', 'exchanges-backfill']] as const) {
    test(`draws and folds ${live} and upserts ${backfill} after a gap (${surface})`, async ($, on) => {
      const id = 'golden-aaaa'
      const frames = (name: string): TranscriptFrame[] => goldens[name]!
        .trimEnd().split('\n').map((line: string) => {
          const frame: TranscriptFrame = JSON.parse(line)
          return frame.type === 'hello' ? { ...frame, task: id } : frame
        })
      const liveFrames = frames(live)
      const backfillFrames = frames(backfill)
      const { clock } = taskEngine(on, [{ task: id, owner: 'you' }], { [id]: { status: 'running' } }, false, false, true)
      const stream = transcriptEngine(on)
      const props = { ...pane.props, bodyColumns: 100, scroll: { offset: 0, bodyRows: 75 } }
      const ui = await $.ui.mount({ ...pane, surface, props })
      await clock.settle()
      const find = (text: RegExp) => ui.find({ type: 'Text', text })
      const count = async (text: RegExp) => (await ui.findAll({ type: 'Text', text })).length
      const footer = () => ui.find({ type: 'Button', text: /^Full transcript ›/ })
      const stopAt = liveFrames.findIndex((frame) => frame.type === 'append' && frame.field === 'output')
      const append = liveFrames[stopAt]
      if (append?.type === 'append') {
        stream.send(id, liveFrames.slice(0, stopAt))
        await clock.settle()
        expect(await find(/Checking the tests\./)).toBeTruthy()
        expect(await find(/Checking now\./)).toBeTruthy()
        stream.send(id, [append, { ...append, text: 'Replaced delta' }])
        await clock.settle()
        expect(await find(/^\s+one$/)).toBeTruthy()
        expect(await find(/Replaced delta/)).toBeTruthy()
        stream.send(id, [...liveFrames.slice(stopAt + 1).filter((frame) => frame.type !== 'end'),
          { ...append, text: 'Late delta' }])
      } else stream.send(id, liveFrames.filter((frame) => frame.type !== 'end'))
      await clock.settle()
      expect(await find(/loading…/)).toBeFalsy()
      expect(await find(/Replaced delta/)).toBeFalsy()
      expect(await find(/Late delta/)).toBeFalsy()
      await ui.press({ key: `fold-${id}:1` })
      if (live === 'live') {
        for (const text of [/Checking now\./, /∴ Checking the tests\./, /npm test/, /exit 1/, /^\s+one$/, /^\s+two$/, /✓ Run checks/, /web search: "test runner"/, /context compacted/, /future action/, /result.txt/, /old.txt/]) expect(await find(text), String(text)).toBeTruthy()
        expect((await find(/^\s*\+done$/))?.props.color).toBe('diffAdded')
        expect((await find(/^\s*-old$/))?.props.color).toBe('diffRemoved')
        expect(await count(/Checking now\./)).toBe(1)
        const command = liveFrames.find((frame) => frame.type === 'item' && frame.kind === 'command' && frame.status === 'failed')!
        const clipped = { ...command, outputLinesCut: 12, outputBytesCut: 800 }
        stream.send(id, [clipped])
        await clock.settle()
        expect(await find(/… 12 lines earlier not shown/)).toBeTruthy()
        const partialLine = { ...clipped, outputLinesCut: 0 }
        stream.send(id, [partialLine])
        await clock.settle()
        expect(await find(/… earlier output not shown/)).toBeTruthy()
      } else {
        for (const text of [/Before the Ask\./, /\? Ask/, /Which option\?/, /Use the default.*CLI/, /✉ Notify: Checked the options\./, /» Steer: Use the fallback\./]) expect(await find(text), String(text)).toBeTruthy()
      }
      expect(await footer()).toBeFalsy()
      stream.send(id, [{ type: 'gap', seq: 100 }, ...backfillFrames.filter((frame) => frame.type !== 'end')])
      await clock.settle()
      expect(await count(live === 'live' ? /Checking now\./ : /Before the Ask\./)).toBe(1)
      expect(await find(/(?:lines earlier not shown|earlier output not shown)/)).toBeFalsy()
      const second = await ui.find({ type: 'Button', text: /^▾ Turn 2 completed/ })
      expect(second).toBeTruthy()
      await ui.press({ key: second!.key! })
      expect(await ui.find({ type: 'Button', text: /^▸ Turn 2 completed.*Done 2\./ })).toBeTruthy()
      expect(await footer()).toBeFalsy()
      await ui.press({ key: second!.key! })
      expect(await ui.find({ type: 'Button', text: /^▾ Turn 2 completed/ })).toBeTruthy()

      await ui.redraw({ ...props, scroll: { offset: 0, bodyRows: 12 } })
      const button = await footer()
      const earlier = new Set([...liveFrames, ...backfillFrames].flatMap((frame) =>
        frame.type === 'item' && frame.kind !== 'turn' && frame.turn < 2 ? [frame.id] : []))
      expect(button?.text).toBe(`Full transcript › · ${earlier.size} earlier items`)
      expect(await ui.find({ type: 'Button', text: /^▾ Turn 2 completed/ })).toBeTruthy()
      expect(await find(/^\s+Done 2\.$/)).toBeTruthy()
      expect(await find(/— live output missed —/)).toBeTruthy()
      expect(await find(live === 'live' ? /Checking now\./ : /Before the Ask\./)).toBeFalsy()
      await ui.press({ key: button!.key! })
      expect(await ui.find({ key: 'back' })).toBeTruthy()
      await ui.press({ key: 'back' })
      expect(await footer()).toBeTruthy()
      await ui.redraw(props)
      expect(await footer()).toBeFalsy()
      stream.send(id, [{ type: 'end', seq: 100, reason: 'cleaned-up' }])
      await clock.settle()
      expect(await ui.find({ key: 'retry' })).toBeFalsy()
      await ui.unmount()
    })
  }

  test(`shows Registry diff counts and opens and caches each ended Turn's diff (${surface})`, async ($, on) => {
    const id = 'diff-aaaa'
    const worktree = '/worktrees/diff-aaaa'
    const first = turn({ commit: 'first', finalMessage: null,
      filesTouched: [{ path: 'shell.txt', added: 7, removed: 2 }, { path: 'other.txt', added: 3, removed: 4 }] })
    const second = turn({ n: 2, kind: 'follow-up', commit: 'second', finalMessage: null,
      filesTouched: [{ path: 'second.txt', added: 1, removed: 0 }] })
    const manual = turn({ n: 3, kind: 'follow-up', preTurnCommit: 'manual', finalMessage: null })
    const hookFix = turn({ n: 4, kind: 'hook-fix', commit: 'fixed', finalMessage: null })
    const doc = { worktree: { path: worktree, baseCommit: 'base' }, turns: [first, second, manual, hookFix, turn({ n: 5, endedAt: null, outcome: null })] }
    const { clock, diffRequests, diffOutput, write } = taskEngine(on, [{ task: id, owner: 'you' }], {
      [id]: { ...doc, turns: [first, second, { ...manual, preTurnCommit: null, endedAt: null, outcome: null }] },
    }, false, false, true)
    const stream = transcriptEngine(on)
    diffOutput.set('base first', '--- a/shell.txt\n+++ b/shell.txt\n@@ -1 +1,2 @@\n-old content\n+Shell edit\n+++ hunk content\n')
    diffOutput.set('first second', '+Second edit\n')
    const ui = await $.ui.mount({ ...pane, surface, props: { ...pane.props, bodyColumns: 100 } })
    await clock.settle()
    stream.send(id, [
      { type: 'hello', v: 1, task: id, seq: 1 },
      { type: 'item', kind: 'turn', id: 'turn-1', turn: 1, seq: 2, turnKind: first.kind, prompt: first.prompt,
        startedAt: first.startedAt, endedAt: first.endedAt, outcome: first.outcome, finalMessage: first.finalMessage,
        preTurnCommit: first.preTurnCommit, commit: first.commit },
      { type: 'item', kind: 'turn', id: 'turn-3', turn: 3, seq: 3, turnKind: manual.kind, prompt: manual.prompt,
        startedAt: manual.startedAt, endedAt: manual.endedAt, outcome: manual.outcome, finalMessage: manual.finalMessage,
        preTurnCommit: manual.preTurnCommit, commit: manual.commit },
      { type: 'live', seq: 4 },
    ])
    await clock.settle()
    await ui.press({ key: `fold-${id}:1` })
    await ui.press({ key: `fold-${id}:2` })
    const firstDiff = await ui.find({ type: 'Button', text: /^\s*▸ git diff · 2 files \+10 −6$/ })
    const secondDiff = await ui.find({ type: 'Button', text: /^\s*▸ git diff · 1 file \+1 −0$/ })
    expect(firstDiff).toBeTruthy()
    expect(secondDiff).toBeTruthy()
    expect(await ui.findAll({ type: 'Button', text: /git diff/ })).toHaveLength(3)
    const added = () => ui.find({ type: 'Text', text: /^\s+\+Shell edit$/ })
    expect(await added()).toBeFalsy()
    expect(diffRequests).toEqual([])

    await ui.press({ key: firstDiff!.key! })
    expect(diffRequests).toEqual([{ argv: ['git', 'diff', 'base', 'first'], cwd: worktree }])
    expect((await added())?.props.color).toBe('diffAdded')
    expect((await ui.find({ type: 'Text', text: /^\s+\+\+\+ hunk content$/ }))?.props.color).toBe('diffAdded')
    expect((await ui.find({ type: 'Text', text: /^\s+-old content$/ }))?.props.color).toBe('diffRemoved')
    expect(await ui.findAll({ type: 'Code' })).toHaveLength(0)
    await ui.press({ key: firstDiff!.key! })
    expect(await added()).toBeFalsy()
    await ui.press({ key: firstDiff!.key! })
    expect(await added()).toBeTruthy()
    expect(diffRequests).toHaveLength(1)

    await ui.press({ key: secondDiff!.key! })
    expect(await ui.find({ type: 'Text', text: /^\s+\+Second edit$/ })).toBeTruthy()
    expect(diffRequests[1]).toEqual({ argv: ['git', 'diff', 'first', 'second'], cwd: worktree })
    await ui.press({ key: `diff-${id}:3` })
    write(id, doc)
    await clock.advance(1000)
    await ui.press({ key: `fold-${id}:3` })
    await ui.press({ key: `fold-${id}:4` })
    expect(await ui.findAll({ type: 'Button', text: /git diff/ })).toHaveLength(4)
    await ui.press({ key: `diff-${id}:4` })
    expect(diffRequests.slice(2)).toEqual([
      { argv: ['git', 'diff', 'manual'], cwd: worktree },
      { argv: ['git', 'diff', 'manual', 'fixed'], cwd: worktree },
    ])
    await ui.unmount()
  })

  for (const commit of [null, 'after'] as const) {
    test(`caps an oversized ${commit === null ? 'Worktree' : 'commit'} diff at 2,000 lines (${surface})`, async ($, on) => {
      const id = 'large-diff-aaaa'
      const worktree = '/worktrees/large-diff-aaaa'
      const { clock, diffRequests, diffOutput } = taskEngine(on, [{ task: id, owner: 'you' }], {
        [id]: { worktree: { path: worktree }, turns: [turn({ preTurnCommit: 'before', commit, finalMessage: null })] },
      })
      const args = ['git', 'diff', 'before', ...(commit === null ? [] : [commit])]
      diffOutput.set(args.slice(2).join(' '), Array.from({ length: 2002 }, (_, index) => `+diff line ${index + 1}\n`).join(''))
      const props = { ...pane.props, bodyColumns: 100, scroll: { offset: 0, bodyRows: 2020 } }
      const ui = await $.ui.mount({ ...pane, surface, props })
      await clock.settle()
      const button = await ui.find({ type: 'Button', text: /^\s*▸ git diff/ })
      expect(button).toBeTruthy()
      expect(diffRequests).toEqual([])
      await ui.press({ key: button!.key! })
      expect(diffRequests).toEqual([{ argv: args, cwd: worktree }])
      const lines = await ui.findAll({ type: 'Text', text: /^\s+\+diff line \d+$/ })
      expect(lines).toHaveLength(2000)
      expect(lines.at(-1)?.text.trim()).toBe('+diff line 2000')
      expect((await ui.find({ type: 'Text', text: /diff cut at 2,000 lines/ }))?.text.trim())
        .toBe(`… diff cut at 2,000 lines: ${args.join(' ')}`)
      await ui.redraw({ ...props, scroll: pane.props.scroll })
      expect(await ui.find({ type: 'Button', text: /^Full transcript ›$/ })).toBeTruthy()
      expect(await ui.find({ type: 'Text', text: /^\s+\+diff line 2000$/ })).toBeFalsy()
      await ui.unmount()
    })
  }

  test(`windows the Task list and reserves split output on resize (${surface})`, async ($, on) => {
    const ids = Array.from({ length: 12 }, (_, index) => `task-${String(index).padStart(2, '0')}`)
    const selected = ids[6]!
    const { clock } = taskEngine(on, ids.map((task) => ({ task, owner: 'you' })),
      Object.fromEntries(ids.map((id) => [id, { title: id, status: 'running' }])), false, false, true)
    transcriptEngine(on)
    const props = { ...pane.props, bodyColumns: 100 }
    const ui = await $.ui.mount({ ...pane, surface, props })
    await clock.settle()
    await ui.press({ key: `row-${selected}` })
    await ui.redraw({ ...props, scroll: { offset: 0, bodyRows: 10 } })
    expect(await ui.find({ key: `row-${selected}` })).toBeTruthy()
    expect(await ui.find({ key: `row-${ids[0]}` })).toBeFalsy()
    expect((await ui.find({ type: 'Text', text: /^↑ \d+ more$/ }))?.props.dimColor).toBe(true)
    expect((await ui.find({ type: 'Text', text: /^↓ \d+ more$/ }))?.props.dimColor).toBe(true)
    expect(await ui.find({ type: 'Text', text: ' task-06 ' })).toBeFalsy()
    expect(await ui.find({ type: 'Text', text: /working · no tokens yet/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: 'loading…' })).toBeTruthy()
    expect((await ui.findAll({ type: 'Button' })).filter((button) => button.key?.startsWith('row-'))).toHaveLength(3)
    expect(JSON.stringify(await ui.drawn())).toContain('"borderStyle":"single"')
    await ui.redraw({ ...props, scroll: { offset: 0, bodyRows: 3 } })
    expect(await ui.find({ type: 'Text', text: /^── task-06 ─+$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /working · no tokens yet/ })).toBeTruthy()
    expect(JSON.stringify(await ui.drawn())).not.toContain('borderStyle')
    await ui.redraw({ ...props, scroll: { offset: 0, bodyRows: 1 } })
    expect((await ui.findAll({ type: 'Button' })).map(({ key }) => key)).toEqual([`row-${selected}`])
    expect(await ui.find({ type: 'Text', text: ' task-06 ' })).toBeFalsy()
    await ui.unmount()
  })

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
    const title = (text: string) => ui.find({ type: 'Text', text })
    const allRows = ['row-active-aaaa', 'row-ended-bbbb', 'row-error-cccc', 'row-failed-dddd']

    expect(await rows()).toEqual(allRows)
    expect((await chip('4 Tasks'))?.props.inverse).toBe(true)
    expect((await chip('4 Tasks'))?.props.color).toBe('text')
    expect((await chip('1 in progress'))?.props.color).toBe('success')
    expect((await chip('2 ended'))?.props.color).toBe('suggestion')
    expect((await chip('1 failed'))?.props.color).toBe('error')
    expect((await title('Ended work'))?.props.bold).toBe(false)
    expect((await title('Ended work'))?.props.dimColor).toBeFalsy()
    expect((await title('Active work'))?.props.bold).toBe(true)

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
      children: [
        { color: 'suggestion', dimColor: true }, { bold: true }, { dimColor: true },
        { color: 'suggestion' }, { color: 'permission' },
      ].map((props) => ({ type: 'Text', props: { ...props, backgroundColor: 'subtle' }, hover })),
    })
    expect((await title('Ended work'))?.props.bold).toBe(true)
    const lines = (await ui.findAll({ type: 'Text' })).map((node) => node.text)
    const status = 'ended · 5s working · ↓2.7k · ccscx/ended-bbbb'
    const statusIndex = lines.indexOf(status)
    expect((await title('Ended work'))?.props.color).toBeUndefined()
    expect(lines[statusIndex - 1]).toMatch(/^1 Task in this repo has no attached owner/)

    await ui.press({ key: 'filter-ended' })
    expect(await rows()).toEqual(['row-ended-bbbb', 'row-error-cccc'])
    expect((await chip('2 ended'))?.props.inverse).toBe(true)
    expect((await title('Ended work'))?.props.bold).toBe(true)
    await ui.press({ key: 'filter-failed' })
    expect(await rows()).toEqual(['row-failed-dddd'])
    expect((await title('Failed setup'))?.props.bold).toBe(true)
    await ui.press({ key: 'filter-failed' })
    expect(await rows()).toEqual(allRows)
    expect((await chip('4 Tasks'))?.props.inverse).toBe(true)
    expect((await title('Failed setup'))?.props.bold).toBe(true)
    await ui.press({ key: 'filter-progress' })
    expect(await rows()).toEqual(['row-active-aaaa'])
    await ui.press({ key: 'filter-ended' })
    expect(await rows()).toEqual(['row-ended-bbbb', 'row-error-cccc'])
    expect((await title('Ended work'))?.props.bold).toBe(true)
    await ui.unmount()
  })

  test(`shows a dim zero count, an empty filter and the all-ended overview only without a failed Turn (${surface})`, async ($, on) => {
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
    expect(await ui.find({ type: 'Text', text: 'Active work' })).toBeFalsy()
    await ui.press({ key: 'filter-failed' })
    expect(await ui.find({ key: 'row-active-aaaa' })).toBeTruthy()

    await ui.press({ key: 'filter-failed' })
    write('active-aaaa', { title: 'Active work', turns: [turn()] })
    await clock.advance(1000)
    expect(await ui.find({ type: 'Text', text: /All ended/ })).toBeFalsy()
    expect((await ui.find({ type: 'Text', text: ' 2 ended ' }))?.props.dimColor).toBe(false)
    expect((await ui.find({ type: 'Text', text: ' 0 failed ' }))?.props.inverse).toBe(true)

    write('ended-bbbb', { title: 'Ended work', turns: [turn({ outcome: 'interrupted' })] })
    await clock.advance(1000)
    expect((await ui.find({ type: 'Text', text: ' ✓ All ended ' }))?.props)
      .toMatchObject({ inverse: true, color: 'suggestion' })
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
    on('ui.press', { element: 'filter-ended' }, async () => {
      write('active-aaaa', { title: 'Updated work', status: 'running' })
      await clock.advance(1000)
      throw new Error('retired Button handle')
    })
    const ui = await $.ui.mount({ ...pane, surface })
    expect(await ui.press({ key: 'filter-ended' })).toMatchObject({ element: 'filter-ended' })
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
    await ui.press({ key: 'filter-ended' })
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
    await ui.press({ key: 'filter-ended' })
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
    expect(await titles()).toEqual(['First title', 'Middle title', 'last-aaaa', 'New title'])
    write('first-bbbb', { ...docs['first-bbbb'], status: 'cleaned-up' })
    await clock.advance(1000)
    expect(await titles()).toEqual(['First title', 'Middle title', 'last-aaaa', 'New title'])
    expect(await ui.find({ type: 'Text', text: /ended · cleaned up/ })).toBeTruthy()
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
      [{ status: 'awaiting-slot', slotWait: { reason: 'cap', requestedAt: '' }, progress: busy }, 'waiting for a slot', '●', 'success'],
      [{ status: 'awaiting-slot', slotWait: { reason: 'codex-upgrade', requestedAt: '' } }, 'waiting for codex upgrade', '●', 'success'],
      [{ status: 'starting', progress: { ...busy, installing: 'installing codex 1.0', retrying: 'Retry text' } }, 'installing codex 1.0', '●', 'success'],
      [{ status: 'starting' }, 'starting', '●', 'success'],
      [{ status: 'running', progress: { ...busy, retrying: 'attempt 2/5 (rate limit)' } }, 'attempt 2/5 (rate limit)', '●', 'success'],
      [{ status: 'running', progress: busy }, 'Build feature', '●', 'success'],
      [{ status: 'running', progress: { ...busy, plan: busy.plan.slice(0, 1) } }, 'Latest commentary', '●', 'success'],
      [{ status: 'running', progress: progress({ lastCommand: busy.lastCommand }) }, 'npm test', '●', 'success'],
      [{ status: 'running' }, 'working', '●', 'success'],
      [{ status: 'idle', turns: [turn()], progress: busy }, 'Committed updates', '●', 'suggestion', true],
      [{ status: 'idle', turns: [turn({ outcome: 'interrupted' })], queue: { held: { reason: 'interrupted', atTurn: 1 }, items: [] } }, 'interrupted · queue held', '●', 'suggestion', true],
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
      expect(await ui.find({ type: 'Text', text: ` (${activity})` })).toBeTruthy()
      const mark = await ui.find({ type: 'Text', text: `${glyph} ` })
      expect(mark).toBeTruthy()
      expect(mark?.props.color).toBe(color)
      expect(Boolean(mark?.props.dimColor)).toBe(Boolean(dim))
    }
    write(id, { status: 'cleaned-up', turns: [turn({ outcome: 'failed' })] })
    await clock.advance(1000)
    expect((await ui.find({ type: 'Text', text: '● ' }))?.props.dimColor).toBe(true)
    expect(await ui.find({ type: 'Text', text: /ended · cleaned up/ })).toBeTruthy()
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
    expect(await ui.find({ type: 'Button', text: /\b1m 11s\s+↓27\.3k$/ })).toBeTruthy()
    await clock.advance(1000)
    expect(await ui.find({ type: 'Button', text: /\b1m 12s\s+↓27\.3k$/ })).toBeTruthy()
    expect(stats).toEqual([path, path, path])
    expect(reads).toEqual([path, path])

    write(id, { ...running, status: 'awaiting-reply' })
    await clock.advance(1000)
    expect(await ui.find({ type: 'Button', text: /\b1m 13s\s+↓27\.3k$/ })).toBeTruthy()
    write(id, { ...running, status: 'idle', turns: [...ended, { ...active, endedAt: new Date(clock.now()).toISOString(), outcome: 'completed', tokens: { total: 1_175_700, contextPct: 0 } }] })
    await clock.advance(1000)
    expect(await ui.find({ type: 'Button', text: /\b1m 13s\s+↓1\.2M$/ })).toBeTruthy()

    disconnect()
    owners.shift()
    await clock.advance(10_000)
    expect(await ui.find({ type: 'Button', text: /\b1m 13s\s+↓1\.2M$/ })).toBeTruthy()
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

test('evicts whole oldest Turns when the transcript grows past 16 MiB and can reload them', { ...paneCloser, timeoutMs: 15_000 }, async ($, on) => {
  const id = 'large-aaaa'
  const { clock } = taskEngine(on, [{ task: id, owner: 'you' }], { [id]: {} }, false, false, true)
  const hello = { type: 'hello', v: 1, task: id, seq: 1 } as const
  const older = { type: 'item', kind: 'message', id: 'sibling', turn: 1, seq: 2, text: 'Old sibling' } as const
  const command = 'é'.repeat(4_500_000)
  const large = { type: 'item', kind: 'command', id: 'first', turn: 1, seq: 3, command, cwd: '/repo',
    status: 'completed', exitCode: 0, output: '', outputBytesCut: 0, outputLinesCut: 0 } as const
  const stream = transcriptEngine(on, () => [hello, large, older])
  const ui = await $.ui.mount({ ...pane, surface: 'terminal', props: { ...pane.props, bodyColumns: 100 } })
  await clock.settle()
  const newer = { ...large, id: 'second', turn: 2, seq: 4 }
  stream.send(id, [
    hello,
    older,
    large,
    newer,
    { type: 'live', seq: 5 },
  ])
  await clock.settle()
  expect(await ui.find({ type: 'Button', text: /^▾ Turn 2 / })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /Old sibling/ })).toBeFalsy()
  expect(await ui.find({ type: 'Button', text: /^▾ Turn 1 / })).toBeFalsy()
  expect(await ui.find({ type: 'Button', text: 'Full transcript › · 2 earlier items' })).toBeTruthy()
  await ui.press({ key: 'full' })
  expect(await ui.find({ type: 'Text', text: /Old sibling/ })).toBeFalsy()
  await ui.press({ key: 'earlier' })
  expect(stream.requests[1]?.slice(-3)).toEqual(['--turns', '1-1', '--json'])
  await ui.press({ key: `fold-${id}:1` })
  expect(await ui.find({ type: 'Text', text: /Old sibling/ })).toBeTruthy()
  expect(await ui.find({ type: 'Button', text: /^▾ Turn 2 / })).toBeFalsy()
  await ui.press({ key: 'back' })
  stream.send(id, [{ ...large, turn: 3, seq: 6 }, { ...older, turn: 3, seq: 7, text: 'Newest output' }])
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /Newest output/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /Old sibling/ })).toBeFalsy()
  await $.command.run(closePane)
  await ui.unmount()
})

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

for (const surface of ['terminal', 'desktop'] as const) {
  for (const change of ['moved', 'cleaned up']) {
    test(`a prefaced ccscx ${change} push refreshes membership (${surface})`, async ($, on) => {
      const owners: OwnerEntry[] = [{ task: 'moved-aaaa', owner: 'you' }]
      const { clock, calls, write } = taskEngine(on, owners, { 'moved-aaaa': { title: 'Moving Task' } })
      const ui = await $.ui.mount({ ...pane, surface })
      expect(await ui.find({ type: 'Text', text: /^Moving Task$/ })).toBeTruthy()
      if (change === 'moved') owners[0] = { task: 'moved-aaaa', owner: 'attached' }
      else write('moved-aaaa', { title: 'Moving Task', status: 'cleaned-up' })
      await $.session.append({
        door: 'delivery', origin: { kind: 'peer' }, uuid: 'ccscx-moved',
        message: { type: 'user', content: [{ type: 'text', text: `Another Claude session sent a message:\n[ccscx] Task moved-aaaa "Moving Task" ${change}: details.` }] },
      })
      await clock.settle()
      expect(calls).toHaveLength(2)
      expect(Boolean(await ui.find({ type: 'Text', text: /^Moving Task$/ }))).toBe(change === 'cleaned up')
      await ui.unmount()
    })
  }
}
