import type { EngineInterface, On, RenderElement, RenderSurface, Timer } from 'claude-code'
import { marks, pollTask, visibleRows, type ObservedTask, type VisibleRow } from './rows'
import { ccscxServer, readOwners, registryTasksDir } from './tasks'

const paneId = 'ccscx-tasks'
const membershipPollMs = 10_000
const rowPollMs = 1000
const rowBackground = 'subtle'

const filters = ['all', 'progress', 'completed', 'failed'] as const
type Filter = typeof filters[number]
const filterLabels = { all: 'Tasks', progress: 'in progress', completed: 'completed', failed: 'failed' } as const
const filterColors = { all: undefined, progress: 'suggestion', completed: undefined, failed: 'error' } as const
const rowStates = {
  live: { bucket: 'progress', label: 'in progress' },
  ask: { bucket: 'progress', label: 'in progress · waiting on your reply' },
  ended: { bucket: 'completed', label: 'ended' },
  turnFailed: { bucket: 'completed', label: 'ended · last Turn failed' },
  failed: { bucket: 'failed', label: 'failed' },
  unknown: { bucket: undefined, label: 'unknown' },
} as const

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
  filter: Filter
  selected?: string
  view?: ReturnType<typeof paneView>
  rendered: Map<RenderSurface, { tree: RenderElement; columns: number; key: string; buttons: ReturnType<typeof paneButtons> }>
}

function statusLine(row: VisibleRow) {
  const branch = row.branch === `ccscx/${row.id}` ? row.branch : `${row.branch || 'no branch'} · ${row.id}`
  return `${rowStates[row.mark].label} · ${row.time} working · ${row.tokens || 'no tokens yet'} · ${branch}`
}

function paneView(state: PaneState) {
  const counts = { all: state.rows.length, progress: 0, completed: 0, failed: 0 }
  for (const row of state.rows) {
    const bucket = rowStates[row.mark].bucket
    if (bucket) counts[bucket]++
  }
  const allDone = counts.all > 0 && counts.completed === counts.all
  if (allDone || !counts.all) state.filter = 'all'
  const { filter, unowned } = state
  const rows = filter === 'all' ? state.rows : state.rows.filter((row) => rowStates[row.mark].bucket === filter)
  const selected = rows.find((row) => row.id === state.selected) ?? rows[0]
  if (selected) state.selected = selected.id
  const status = selected ? statusLine(selected) : undefined
  const key = JSON.stringify([filter, counts, unowned, selected?.id, status,
    rows.map(({ id, title, mark, activity, time, tokens }) => [id, title, mark, activity, time, tokens])])
  return { key, filter, unowned, counts, rows, allDone, selected, status }
}

async function updateView($: EngineInterface, state: PaneState, drawing = false) {
  const view = paneView(state)
  const previous = state.view
  if (previous?.key === view.key) return
  state.view = view
  if (!drawing && [...state.rendered.values()].some(({ columns }) =>
    !previous || paneLayout(previous, columns).key !== paneLayout(view, columns).key)) {
    await $.ui.invalidate('ui.render')
  }
}

function stop(state: PaneState) {
  state.open?.membershipPoll.cancel()
  state.open?.rowPoll.cancel()
  state.open = undefined
  state.rows = []
  state.unowned = 0
  state.filter = 'all'
  state.selected = undefined
  state.view = undefined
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
  state.rows = visibleRows(current.tasks, now)
  state.unowned = current.unowned
  await updateView($, state, drawing)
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

function paneLayout(view: ReturnType<typeof paneView>, columns: number) {
  const rows = view.rows.map(({ id, title, activity, mark, time, tokens }) => {
    const metrics = clip(`  ${time}${tokens ? `  ${tokens}` : ''}`, columns - 2)
    const labelWidth = columns - 2 - Array.from(metrics).length
    const label = clip(activity ? `${title} (${activity})` : title, labelWidth)
    const padding = ' '.repeat(Math.max(0, labelWidth - Array.from(label).length))
    return { id, mark, label, right: `${padding}${metrics}` }
  })
  const title = view.selected ? clip(`── ${view.selected.title} `, columns) : ''
  const rule = view.selected ? title + '─'.repeat(columns - Array.from(title).length) : undefined
  const key = JSON.stringify([view.filter, view.counts, view.unowned, view.selected?.id, rule, view.status, rows])
  return { key, rows, rule }
}

export function register(on: On) {
  const state: PaneState = { rendered: new Map(), rows: [], unowned: 0, filter: 'all' }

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
    const current = state.open
    await current.initial
    const columns = event.props.bodyColumns
    const view = state.view ??= paneView(state)
    const { key: layoutKey, rows, rule } = paneLayout(view, columns)
    const cached = state.rendered.get(event.surface)
    if (cached?.columns === columns && cached.key === layoutKey) return cached.tree

    const { Box, Button, Text } = $.ui.resolve(event)
    const buttons = paneButtons()
    const { unowned, counts, filter, allDone, selected, status } = view
    const setFilter = (next: Filter) => async () => {
      if (state.open !== current) return
      state.filter = state.filter === next ? 'all' : next
      await updateView($, state)
    }
    const select = (id: string) => async () => {
      if (state.open !== current || !state.view?.rows.some((row) => row.id === id)) return
      state.selected = id
      await updateView($, state)
    }
    const unownedText = unowned > 0
      ? <Text dimColor>{`${unowned} ${unowned === 1 ? 'Task in this repo has' : 'Tasks in this repo have'} no attached owner — ask Claude to attach them`}</Text>
      : null
    const overview = allDone ? (
      <Box flexDirection="row">
        <Text inverse bold color="success">{' ✓ All completed '}</Text>
        <Text dimColor>{`  ${counts.all} ${counts.all === 1 ? 'Task' : 'Tasks'}`}</Text>
      </Box>
    ) : (
      <Box flexDirection="row" flexWrap="wrap">
        {filters.map((name) => {
          const key = `filter-${name}`
          const hover = { scope: key, backgroundColor: rowBackground }
          const active = name === filter
          return (
            <Button key={key} plain hover={hover} onPress={buttons.bind(key, setFilter(name))}>
              <Text inverse={active} bold={active} color={filterColors[name]} dimColor={counts[name] === 0} hover={hover}>
                {` ${counts[name]} ${filterLabels[name]} `}
              </Text>
            </Button>
          )
        })}
      </Box>
    )

    const tree = (
      <Box flexDirection="column">
        {counts.all ? overview : <Text dimColor>0 Tasks</Text>}
        {counts.all === 0 ? (
          <Box flexDirection="column" paddingY={1}>
            <Text>No Tasks owned by this session.</Text>
            {unownedText}
          </Box>
        ) : (
          <Box flexDirection="column">
            {rows.length === 0 && <Text dimColor>{`No ${filterLabels[filter]} Tasks.`}</Text>}
            {rows.map(({ id, mark, label, right }) => {
              const { glyph, color, dim } = marks[mark]
              const key = `row-${id}`
              const hover = { scope: key, backgroundColor: rowBackground }
              const isSelected = selected?.id === id
              const style = { backgroundColor: isSelected ? rowBackground : undefined, hover }
              return (
                <Button key={key} plain hover={hover} onPress={buttons.bind(key, select(id))}>
                  <Text color={color} dimColor={dim} {...style}>{clip(`${glyph} `, columns)}</Text>
                  <Text bold={isSelected} dimColor={dim && !isSelected} {...style}>{label}</Text>
                  <Text dimColor={!isSelected} {...style}>{right}</Text>
                </Button>
              )
            })}
            {unownedText}
            {selected && (
              <>
                <Text dimColor>{rule}</Text>
                <Text dimColor>{status}</Text>
              </>
            )}
          </Box>
        )}
      </Box>
    )
    state.rendered.set(event.surface, { tree, columns, key: layoutKey, buttons })
    return tree
  })
}
