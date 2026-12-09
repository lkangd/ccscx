import type { EngineInterface, On, RenderElement, RenderSurface, Timer } from 'claude-code'
import { drawFull, fullTitle, FullTranscript } from './full'
import { clip, columnsOf, drawOutput, latestOutput, noticeRows, problemRows, type TranscriptRow } from './latest'
import { marks, pollTask, visibleRows, type ObservedTask, type VisibleRow } from './rows'
import { ccscxServer, readOwners, registryTasksDir } from './tasks'
import { TranscriptFollower, type TaskTranscript } from './transcript'
import type { TranscriptRange } from '../supervisor/transcript-protocol'
import type { TurnDiffRequest } from './turn-diff'

const paneId = 'ccscx-tasks'
const membershipPollMs = 10_000
const rowPollMs = 1000
const rowBackground = 'subtle'
const frozenBanners = {
  moved: 'Moved to another Planning session · frozen at what it last showed',
  'cleaned-up': 'Cleaned up',
}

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
  full?: FullTranscript
  frozen?: keyof typeof frozenBanners
  follower: TranscriptFollower
  rendered: Map<RenderSurface, { tree: RenderElement; columns: number; bodyRows: number; key: string; buttons: ReturnType<typeof paneButtons> }>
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
  return { filter, unowned, counts, rows, allDone, selected, status }
}

async function invalidateView($: EngineInterface, state: PaneState) {
  const { view, follower } = state
  if (view && [...state.rendered.values()].some(({ columns, bodyRows, key }) => {
    const full = fullLayout(state, view, columns, bodyRows)
    return key !== (full?.key ?? paneLayout(view, follower.transcript, columns, bodyRows, state.frozen).key)
  })) {
    await $.ui.invalidate('ui.render')
  }
}

async function updateView($: EngineInterface, state: PaneState, drawing = false) {
  if (state.frozen) return
  const view = state.view = paneView(state)
  state.follower.select(view.selected?.id, (task) => spawnTranscript($, task), () => invalidateView($, state))
  if (state.full?.transcript !== state.follower.transcript) state.full = undefined
  if (!drawing) await invalidateView($, state)
}

function spawnTranscript($: EngineInterface, task: string, range?: TranscriptRange) {
  return $.process.spawn({ argv: ['sh', `${$.plugin.root}/run.sh`, 'transcript', task,
    ...(range ? ['--turns', `${range.from}-${range.to}`] : ['--follow']), '--json'] })
}

function stop(state: PaneState) {
  state.follower.stop()
  state.open?.membershipPoll.cancel()
  state.open?.rowPoll.cancel()
  state.open = undefined
  state.rows = []
  state.unowned = 0
  state.filter = 'all'
  state.selected = undefined
  state.view = undefined
  state.full = undefined
  state.frozen = undefined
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
  const selected = state.view?.selected
  if (selected && !state.frozen) {
    const observed = current.tasks.get(selected.id)
    const reason = observed?.row === null ? 'cleaned-up' : !observed ? 'moved' : undefined
    if (reason) {
      state.frozen = reason
      state.follower.freeze()
      if (!drawing) await invalidateView($, state)
      return
    }
  }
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

function overviewRows(view: ReturnType<typeof paneView>, columns: number) {
  if (view.allDone) return 1
  let rows = 1
  let used = 0
  for (const name of filters) {
    const width = Math.min(columns, ` ${view.counts[name]} ${filterLabels[name]} `.length)
    if (used + width > columns) {
      rows++
      used = 0
    }
    used += width
  }
  return rows
}

function paneLayout(view: ReturnType<typeof paneView>, transcript: TaskTranscript | undefined, columns: number, bodyRows: number,
  frozen?: PaneState['frozen']) {
  const rows = view.rows.map(({ id, title, activity, mark, time, tokens }) => {
    const metrics = clip(`  ${time}${tokens ? `  ${tokens}` : ''}`, columns - 2)
    const labelWidth = columns - 2 - columnsOf(metrics)
    const label = clip(activity ? `${title} (${activity})` : title, labelWidth)
    const padding = ' '.repeat(Math.max(0, labelWidth - columnsOf(label)))
    return { id, mark, label, right: `${padding}${metrics}` }
  })
  const title = view.selected ? clip(`── ${view.selected.title} `, columns) : ''
  const rule = view.selected ? title + '─'.repeat(columns - columnsOf(title)) : undefined
  const room = bodyRows - overviewRows(view, columns) - rows.length - Number(view.unowned > 0) - 2
  const header: TranscriptRow[] = frozen ? [
    ...noticeRows(frozenBanners[frozen], columns, Math.max(1, room - 2)),
    { action: 'back', line: [{ text: clip('‹ Back to list', columns), color: 'suggestion' }] },
  ] : []
  const output = transcript && view.selected
    ? latestOutput(transcript, view.selected.turns, columns, room - header.length, view.selected.worktreePath, Boolean(frozen)) : []
  const key = JSON.stringify([view.filter, view.counts, view.unowned, view.selected?.id, rule, view.status, rows, header, output])
  return { key, rows, rule, header, output }
}

function fullLayout(state: PaneState, view: ReturnType<typeof paneView>, columns: number, bodyRows: number) {
  const { full } = state
  const { selected, status } = view
  if (!full || !selected || full.transcript.task !== selected.id) return
  const headerRoom = Math.max(0, bodyRows - 3)
  const header = state.frozen ? noticeRows(frozenBanners[state.frozen], columns, headerRoom) : []
  header.push(...problemRows(full.transcript, columns, Math.max(0, headerRoom - header.length - 1), Boolean(state.frozen)))
  const layout = full.layout(selected.turns, columns, bodyRows - header.length, selected.worktreePath, Boolean(state.frozen))
  const { top, maxTop, visible } = layout.window
  const title = fullTitle(selected.title, status ?? '', columns)
  const key = JSON.stringify(['full', selected.id, title, header, top, maxTop, visible, layout.total, layout.following, layout.rows])
  return { full, layout, key, selected, title, header }
}

export function register(on: On) {
  const state: PaneState = { rendered: new Map(), rows: [], unowned: 0, filter: 'all', follower: new TranscriptFollower() }

  on('session.start', async ($, event, next) => {
    await $.command.register({ name: 'ccscx-tasks', description: 'Open the CCSCX Task pane' })
    if ((await $.ui.panes()).some((pane) => pane.id === paneId)) await openPane($)
    return next(event)
  })

  on('command.run', { command: 'ccscx-tasks' }, async ($) => {
    await openPane($, true)
    return {}
  })

  on('ui.close', { id: paneId }, async (_, event, next) => {
    const result = await next(event)
    stop(state)
    return result
  })

  on('session.end', (_, event, next) => {
    stop(state)
    return next(event)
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

  on('ui.scroll', { component: 'Pane', requestId: paneId }, async ($, event, next) => {
    if (!state.full || event.origin.kind !== 'person') return next(event)
    state.full.move(event.by)
    await invalidateView($, state)
    return {}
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
    const bodyRows = event.props.scroll.bodyRows
    const view = state.view ??= paneView(state)
    const transcript = state.follower.transcript
    const drawnFull = fullLayout(state, view, columns, bodyRows)
    const split = drawnFull ? undefined : paneLayout(view, transcript, columns, bodyRows, state.frozen)
    const layoutKey = drawnFull?.key ?? split!.key
    if (drawnFull) drawnFull.full.window = drawnFull.layout.window
    const cached = state.rendered.get(event.surface)
    if (cached?.columns === columns && cached.bodyRows === bodyRows && cached.key === layoutKey) return cached.tree

    const elements = $.ui.resolve(event)
    const { Box, Button, Text } = elements
    const buttons = paneButtons()
    const { unowned, counts, filter, allDone, selected, status } = view
    const setFilter = (next: Filter) => async () => {
      if (state.open !== current || state.frozen) return
      state.filter = state.filter === next ? 'all' : next
      await updateView($, state)
    }
    const select = (id: string) => async () => {
      if (state.open !== current || state.frozen || !state.view?.rows.some((row) => row.id === id)) return
      state.selected = id
      await updateView($, state)
    }
    const fold = (turn: number) => async () => {
      if (!transcript || transcript !== state.follower.transcript || state.frozen) return
      if (transcript.folded.has(turn)) transcript.folded.delete(turn)
      else transcript.folded.add(turn)
      await invalidateView($, state)
    }
    const toggleDiff = async (request: TurnDiffRequest) => {
      if (!transcript || transcript !== state.follower.transcript) return
      await transcript.diffs.toggle((argv, init) => $.process.run(argv, init), request, () => invalidateView($, state))
    }
    const back = async () => {
      if (state.open !== current || (!state.full && !state.frozen)) return
      state.full = undefined
      if (state.frozen) {
        state.frozen = undefined
        state.selected = undefined
        state.follower.stop()
        await updateView($, state)
      } else await invalidateView($, state)
    }
    const loadEarlier = async (range: TranscriptRange) => {
      if (!transcript) return
      await state.follower.loadEarlier(transcript, range, (task) => spawnTranscript($, task, range)).catch(() => undefined)
      await invalidateView($, state)
    }
    const retry = async () => {
      const target = transcript?.problem?.retry
      if (!transcript || !target || state.frozen) return
      if (target !== true) await loadEarlier(target)
      else {
        state.follower.retry(transcript, (task) => spawnTranscript($, task), () => invalidateView($, state))
        await invalidateView($, state)
      }
    }
    if (drawnFull) {
      const { full, layout, key, selected, title, header } = drawnFull
      const act = (action: () => void) => async () => {
        if (state.full !== full) return
        action()
        await invalidateView($, state)
      }
      const page = (direction: number) => act(() => full.move(direction * Math.max(1, (full.window?.visible ?? 0) - 2)))
      const actions = {
        toggleDiff,
        back,
        retry,
        pgup: page(-1),
        pgdn: page(1),
        follow: act(() => full.follow()),
        earlier: async () => {
          const range = full.transcript.earlierRange()
          if (state.full !== full || state.frozen || !range || !full.window) return
          full.hold(full.window.top, full.window)
          await loadEarlier(range)
        },
      }
      const tree = drawFull(elements, title, columns, bodyRows, layout, selected.id, header, fold, buttons.bind, actions)
      state.rendered.set(event.surface, { tree, columns, bodyRows, key, buttons })
      return tree
    }

    const { rows, rule, header, output } = split!
    const openFull = async () => {
      if (!transcript || transcript !== state.follower.transcript || state.full || state.frozen) return
      state.full = new FullTranscript(transcript)
      await invalidateView($, state)
    }
    const unownedText = unowned > 0
      ? <Text dimColor wrap="truncate-end">{`${unowned} ${unowned === 1 ? 'Task in this repo has' : 'Tasks in this repo have'} no attached owner — ask Claude to attach them`}</Text>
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
              <Text wrap="truncate-end" inverse={active} bold={active} color={filterColors[name]} dimColor={counts[name] === 0} hover={hover}>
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
                <Text dimColor wrap="truncate-end">{status}</Text>
                <Box flexDirection="column">{drawOutput(elements, [...header, ...output], selected.id, fold, buttons.bind,
                  { full: openFull, toggleDiff, back, retry })}</Box>
              </>
            )}
          </Box>
        )}
      </Box>
    )
    state.rendered.set(event.surface, { tree, columns, bodyRows, key: layoutKey, buttons })
    return tree
  })
}
