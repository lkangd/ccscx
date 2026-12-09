import type { EngineInterface, On, RenderElement, RenderSurface, Timer } from 'claude-code'
import { marks, pollTask, visibleRows, type ObservedTask, type VisibleRow } from './rows'
import { ccscxServer, readOwners, registryTasksDir } from './tasks'

const paneId = 'ccscx-tasks'
const membershipPollMs = 10_000
const rowPollMs = 1000

type OpenPane = {
  membershipPoll: Timer
  rowPoll: Timer
  revision: number
  initial?: Promise<void>
  registry?: Promise<string | undefined>
  tasks: Map<string, ObservedTask>
  unowned: number
}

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
  rows: VisibleRow[]
  unowned: number
  rendered: Map<RenderSurface, { tree: RenderElement; columns: number; buttons: ReturnType<typeof paneButtons> }>
}

function stop(state: PaneState) {
  state.open?.membershipPoll.cancel()
  state.open?.rowPoll.cancel()
  state.open = undefined
  state.rows = []
  state.unowned = 0
  state.rendered.clear()
}

async function isShown($: EngineInterface, state: PaneState, current: OpenPane) {
  const pane = (await $.ui.panes()).find((pane) => pane.id === paneId)
  if (state.open !== current) return false
  if (!pane) stop(state)
  return pane?.isShown === true
}

async function refreshRows($: EngineInterface, state: PaneState, current: OpenPane, drawing = false) {
  const registry = await current.registry
  if (state.open !== current) return
  if (registry) {
    await Promise.all([...current.tasks].map(([id, task]) => pollTask($, registry, id, task,
      () => state.open === current && current.tasks.get(id) === task)))
  }
  if (state.open !== current) return
  const now = current.tasks.size ? await $.clock.now() : 0
  if (state.open !== current) return
  const rows = visibleRows(current.tasks, now)
  const changed = current.unowned !== state.unowned || rows.length !== state.rows.length || rows.some((row, index) => {
    const previous = state.rows[index]
    return !previous || row.id !== previous.id || row.title !== previous.title || row.mark !== previous.mark
      || row.activity !== previous.activity || row.time !== previous.time || row.tokens !== previous.tokens
  })
  if (!changed) return
  state.rows = rows
  state.unowned = current.unowned
  state.rendered.clear()
  if (!drawing) await $.ui.invalidate('ui.render')
}

async function pollRows($: EngineInterface, state: PaneState) {
  const current = state.open
  if (!current) return
  try {
    if (await isShown($, state, current)) await refreshRows($, state, current)
  } catch {
    return
  }
}

async function refreshMembership($: EngineInterface, state: PaneState, drawing = false) {
  const current = state.open
  if (!current) return
  try {
    if (!drawing && !await isShown($, state, current)) return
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
    for (const id of current.tasks.keys()) if (!owned.has(id)) current.tasks.delete(id)
    for (const id of owned) if (!current.tasks.has(id)) current.tasks.set(id, {})
    current.unowned = unattached
    if (owned.size) current.registry ??= registryTasksDir($, () => state.open === current).catch(() => undefined)
    await refreshRows($, state, current, drawing)
  } catch {
    return
  }
}

function clip(text: string, columns: number) {
  if (columns <= 0) return ''
  const characters = Array.from(text)
  return characters.length <= columns ? text : `${characters.slice(0, columns - 1).join('')}…`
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
      await refreshMembership($, state)
      return result
    })
  }

  on('session.append', async ($, event, next) => {
    const result = await next(event)
    if (event.message.content.some((block) => block.type === 'text' && typeof block.text === 'string'
      && /^\[ccscx\] Task \S+(?: ".*")? (?:moved|cleaned up):/.test(block.text))) {
      await refreshMembership($, state)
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
      state.open = {
        membershipPoll: $.clock.every(membershipPollMs, () => void refreshMembership($, state)),
        rowPoll: $.clock.every(rowPollMs, () => void pollRows($, state)),
        revision: 0, tasks: new Map(), unowned: 0,
      }
      state.open.initial = refreshMembership($, state, true)
    }
    await state.open.initial
    const columns = event.props.bodyColumns
    const cached = state.rendered.get(event.surface)
    if (cached?.columns === columns) return cached.tree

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
            {rows.map(({ id, title, activity, mark, time, tokens }) => {
              const { glyph, color, dim } = marks[mark]
              const metrics = clip(`  ${time}${tokens ? `  ${tokens}` : ''}`, columns - 2)
              const label = clip(activity ? `${title} (${activity})` : title, columns - 2 - metrics.length)
              return (
                <Box key={id} flexDirection="row" width={columns} height={1}>
                  <Text color={color} dimColor={dim}>{`${glyph} `}</Text>
                  <Box flexGrow={1} flexShrink={1} height={1}><Text dimColor={dim} wrap="truncate-end">{label}</Text></Box>
                  <Text dimColor>{metrics}</Text>
                </Box>
              )
            })}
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
    state.rendered.set(event.surface, { tree, columns, buttons })
    return tree
  })
}
