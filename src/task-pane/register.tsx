import type { EngineInterface, On, RenderElement, RenderSurface, Timer } from 'claude-code'
import { ccscxServer, readOwners, registryTasksDir, taskRow, type TaskRow } from './tasks'

const paneId = 'ccscx-tasks'
const pollMs = 10_000

type OpenPane = { poll: Timer; revision: number; initial?: Promise<void>; registry?: string }

function openPane($: EngineInterface, focus?: true) {
  return $.ui.open({ id: paneId, title: 'CCSCX', backgroundColor: 'transparent', focus })
}

function paneButtons() {
  const actions = new Map<string, () => unknown>()
  return {
    bind(key: string, action: () => unknown) {
      actions.set(key, action)
      return action
    },
    get: (key: string) => actions.get(key),
  }
}

type PaneState = {
  open?: OpenPane
  rows: TaskRow[]
  unowned: number
  rendered: Map<RenderSurface, { tree: RenderElement; buttons: ReturnType<typeof paneButtons> }>
}

function stop(state: PaneState) {
  state.open?.poll.cancel()
  state.open = undefined
  state.rows = []
  state.unowned = 0
  state.rendered.clear()
}

async function refresh($: EngineInterface, state: PaneState, drawing = false) {
  const current = state.open
  if (!current) return
  try {
    if (!drawing) {
      const pane = (await $.ui.panes()).find((pane) => pane.id === paneId)
      if (state.open !== current) return
      if (!pane) return stop(state)
      if (!pane.isShown) return
    }
    const revision = ++current.revision
    const valid = () => state.open === current && current.revision === revision
    const owners = readOwners(await $.mcp.call(ccscxServer, 'status', {}))
    if (!valid() || !owners) return
    const owned = new Set<string>()
    let unattached = 0
    for (const [id, owner] of owners) {
      if (owner === 'you') owned.add(id)
      else if (owner === 'gone' || owner === 'nobody') unattached++
    }
    if (owned.size && !current.registry) {
      const registry = await registryTasksDir($, valid).catch(() => undefined)
      if (!valid()) return
      current.registry = registry
    }
    const nextRows = (await Promise.all([...owned].map((id) => taskRow($, current.registry, id))))
      .filter((row) => row !== undefined)
      .sort((first, second) => first.createdAt - second.createdAt || first.id.localeCompare(second.id))
    if (!valid()) return
    const changed = unattached !== state.unowned || nextRows.length !== state.rows.length
      || nextRows.some((row, index) => row.id !== state.rows[index]?.id || row.title !== state.rows[index]?.title)
    state.rows = nextRows
    state.unowned = unattached
    if (!changed) return
    state.rendered.clear()
    if (!drawing) await $.ui.invalidate('ui.render')
  } catch {
    return
  }
}

export function register(on: On) {
  const state: PaneState = { rendered: new Map(), rows: [], unowned: 0 }

  on('session.start', async ($, event, next) => {
    await $.command.register({ name: 'ccscx-tasks', description: 'Open the CCSCX Task pane' })
    if ((await $.ui.panes()).some((pane) => pane.id === paneId)) await openPane($)
    return next(event)
  })

  on('command.run', { command: 'ccscx-tasks' }, async ($) => {
    await openPane($, true)
    return {}
  })

  on('ui.close', { id: paneId }, async ($, event, next) => {
    const result = await next(event)
    stop(state)
    return result
  })

  for (const tool of ['launch', 'attach', 'cleanup']) {
    on('tool.call', { tool: `mcp__plugin_ccscx_ccscx__${tool}` }, async ($, event, next) => {
      const result = await next(event)
      await refresh($, state)
      return result
    })
  }

  on('session.append', async ($, event, next) => {
    const result = await next(event)
    if (event.message.content.some((block) => block.type === 'text' && typeof block.text === 'string'
      && /^\[ccscx\] Task \S+(?: ".*")? (?:moved|cleaned up):/.test(block.text))) {
      await refresh($, state)
    }
    return result
  })

  on('ui.press', { component: 'Pane', requestId: paneId }, async ($, event, next) => {
    let pressed
    try {
      pressed = await next(event)
    } catch (error) {
      const action = state.rendered.get(event.surface)?.buttons.get(event.element)
      if (!action) throw error
      await action()
      pressed = { element: event.element }
    }

    if (event.surface === 'terminal') {
      const pane = (await $.ui.panes()).find((pane) => pane.id === paneId)
      if (pane?.isShown && !pane.isFocused) await openPane($, true)
    }
    return pressed
  })

  on('ui.render', { component: 'Pane', requestId: paneId }, async ($, event) => {
    if (!state.open) {
      state.open = { poll: $.clock.every(pollMs, () => void refresh($, state)), revision: 0 }
      state.open.initial = refresh($, state, true)
    }
    await state.open.initial
    const cached = state.rendered.get(event.surface)
    if (cached) return cached.tree

    const { Box, Text } = $.ui.resolve(event)
    const buttons = paneButtons()
    const { unowned, rows } = state
    const unownedText = unowned > 0
      ? <Text dimColor>{`${unowned} ${unowned === 1 ? 'Task in this repo has' : 'Tasks in this repo have'} no attached owner — ask Claude to attach them`}</Text>
      : null
    const tree = (
      <Box flexDirection="column">
        <Text dimColor>{`${rows.length} ${rows.length === 1 ? 'Task' : 'Tasks'}`}</Text>
        {rows.length ? (
          <Box flexDirection="column">
            {rows.map(({ id, title }) => <Text key={id}>{title}</Text>)}
            {unownedText}
          </Box>
        ) : (
          <Box flexDirection="column" paddingY={1}>
            <Text>No Tasks owned by this session.</Text>
            {unownedText}
          </Box>
        )}
      </Box>
    )
    state.rendered.set(event.surface, { tree, buttons })
    return tree
  })
}
