import type { CommandRunInput, PaneOpenArgs } from 'claude-code'
import { expect, test } from 'claude-code/testing'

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
