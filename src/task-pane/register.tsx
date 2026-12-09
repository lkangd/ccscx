import type { EngineInterface, On, RenderElement, RenderSurface, Timer } from 'claude-code'
import { drawFull, fullTitle, FullTranscript } from './full'
import { clip, columnsOf, drawOutput, latestOutput, noticeRows, problemRows, type TranscriptRow, type Viewport } from './latest'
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

const filters = ['all', 'progress', 'ended', 'failed'] as const
type Filter = typeof filters[number]
const filterLabels = { all: 'Tasks', progress: 'in progress', ended: 'ended', failed: 'failed' } as const
const filterColors = { all: undefined, progress: 'suggestion', ended: undefined, failed: 'error' } as const
const rowStates = {
  live: { bucket: 'progress', label: 'in progress' },
  ask: { bucket: 'progress', label: 'in progress · waiting on your reply' },
  ended: { bucket: 'ended', label: 'ended' },
  turnFailed: { bucket: 'ended', label: 'ended · last Turn failed' },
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

function openPane($: EngineInterface, state: PaneState, focus?: true) {
  state.opened = true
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
  /** The split view's details scrolled back in place; drawn only while it is off the end. */
  peek?: FullTranscript
  follower: TranscriptFollower
  /** Set once the pane was opened or drawn this session; a launch then never opens it unasked. */
  opened?: true
  rendered: Map<RenderSurface, { tree: RenderElement; viewport: Viewport; key: string; buttons: ReturnType<typeof paneButtons> }>
}

function statusLine(row: VisibleRow) {
  const branch = row.branch === `ccscx/${row.id}` ? row.branch : `${row.branch || 'no branch'} · ${row.id}`
  return `${rowStates[row.mark].label} · ${row.time} working · ${row.tokens || 'no tokens yet'} · ${branch}`
}

function paneView(state: PaneState) {
  const counts = { all: state.rows.length, progress: 0, ended: 0, failed: 0 }
  for (const row of state.rows) {
    const bucket = rowStates[row.mark].bucket
    if (bucket) counts[bucket]++
  }
  // A failed last Turn (`!`) is ended but not done: it keeps the green banner away.
  const allDone = counts.all > 0 && counts.ended === counts.all && !state.rows.some((row) => row.mark === 'turnFailed')
  if (allDone || !counts.all) state.filter = 'all'
  const { filter, unowned } = state
  const rows = filter === 'all' ? state.rows : state.rows.filter((row) => rowStates[row.mark].bucket === filter)
  const selected = rows.find((row) => row.id === state.selected) ?? rows[0]
  state.selected = selected?.id
  const status = selected ? statusLine(selected) : undefined
  return { filter, unowned, counts, rows, allDone, selected, status }
}

async function invalidateView($: EngineInterface, state: PaneState) {
  const { view, follower } = state
  if (view && [...state.rendered.values()].some(({ viewport, key }) => {
    const full = fullLayout(state, view, viewport)
    return key !== (full?.key ?? paneLayout(view, follower.transcript, viewport, state.peek).key)
  })) {
    await $.ui.invalidate('ui.render')
  }
}

async function updateView($: EngineInterface, state: PaneState, drawing = false) {
  const view = state.view = paneView(state)
  if (!state.full?.frozen) {
    state.follower.select(view.selected?.id, (task) => spawnTranscript($, task), () => invalidateView($, state))
    if (state.full?.transcript !== state.follower.transcript) state.full = undefined
  }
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
  state.peek = undefined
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
  const selected = state.view?.selected
  const full = state.full
  const member = selected && current.tasks.get(selected.id)
  if (full && !full.frozen && selected && (!member || member.row === null)) {
    let banner = frozenBanners['cleaned-up']
    if (!member) {
      const departed: ObservedTask = {}
      if (registry) await pollTask($, registry, selected.id, departed, () => state.open === current)
      if (state.open !== current) return
      if (departed.row !== null) banner = frozenBanners.moved
    }
    if (state.full === full && !full.frozen && current.tasks.get(selected.id) === member) {
      full.frozen = { row: selected, banner }
      state.follower.freeze()
    }
  }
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
    const planningSessionTasks = new Set<string>()
    let unattached = 0
    for (const [id, owner] of owners) {
      if (owner === 'you') planningSessionTasks.add(id)
      else if (owner === 'gone' || owner === 'nobody') unattached++
    }
    for (const id of current.tasks.keys()) if (!planningSessionTasks.has(id)) current.tasks.delete(id)
    for (const id of planningSessionTasks) if (!current.tasks.has(id)) current.tasks.set(id, {})
    current.unowned = unattached
    if (planningSessionTasks.size) current.registry ??= registryTasksDir($, () => state.open === current).catch(() => undefined)
    await refreshRows($, state, current, drawing)
  } catch {
    return
  }
}

function overviewRows(view: ReturnType<typeof paneView>, columns: number) {
  if (!view.counts.all || view.allDone) return 1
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

function rowWindow(view: ReturnType<typeof paneView>, room: number) {
  const { rows, selected } = view
  if (rows.length <= room) return { rows, above: 0, below: 0 }
  const index = rows.findIndex(({ id }) => id === selected?.id)
  if (room <= 2) return {
    rows: room ? rows.slice(index, index + 1) : [],
    above: room === 2 && index === rows.length - 1 ? index : 0,
    below: room === 2 ? rows.length - index - 1 : 0,
  }
  const start = Math.max(0, Math.min(index - Math.floor((room - 2) / 2), rows.length - room + 1))
  const limit = start + room - Number(start > 0)
  const end = limit < rows.length ? limit - 1 : rows.length
  return { rows: rows.slice(start, end), above: start, below: rows.length - end }
}

function paneLayout(view: ReturnType<typeof paneView>, transcript: TaskTranscript | undefined, { columns, bodyRows }: Viewport,
  peek?: FullTranscript) {
  const overview = overviewRows(view, columns)
  // The details: a frame (two rows) round a title, the status line and at least one output row.
  const reserved = view.selected ? 5 : 0
  const showOverview = bodyRows >= overview + (view.selected ? reserved + 1 : 0)
  let remaining = Math.max(0, bodyRows - (showOverview ? overview : 0))
  const footer = Math.min(Math.max(0, remaining - 1), reserved)
  const showUnowned = view.unowned > 0 && remaining > footer + 1
  remaining -= Number(showUnowned)
  const { rows: window, above, below } = rowWindow(view, remaining - footer)
  const rows = window.map(({ id, title, activity, mark, time, tokens }) => {
    const metrics = clip(`  ${time}${tokens ? `  ${tokens}` : ''}`, columns - 2)
    const labelWidth = columns - 2 - columnsOf(metrics)
    const label = clip(activity ? `${title} (${activity})` : title, labelWidth)
    const padding = ' '.repeat(Math.max(0, labelWidth - columnsOf(label)))
    return { id, mark, label, right: `${padding}${metrics}` }
  })
  // Framed when the border and title fit, its content inset by the border and one column of padding
  // each side; else, in a very short pane, the title as a plain rule.
  const framed = view.selected !== undefined && footer >= 3 && columns > 4
  const inner = framed ? columns - 4 : columns
  const heading = framed ? clip(` ${view.selected!.title} `, inner) : undefined
  const title = view.selected ? clip(`── ${view.selected.title} `, columns) : ''
  const rule = !framed && footer >= 1 ? title + '─'.repeat(columns - columnsOf(title)) : undefined
  const status = footer >= (framed ? 4 : 2) ? view.status : undefined
  const room = remaining - rows.length - Number(above > 0) - Number(below > 0)
    - (framed ? 3 : Number(rule !== undefined)) - Number(!!status)
  const scrolled = transcript && view.selected ? peekOutput(peek, transcript, view.selected, inner, room) : undefined
  const output = scrolled?.rows ?? (transcript && view.selected
    ? latestOutput(transcript, view.selected.turns, inner, room, view.selected.worktreePath) : [])
  const position = scrolled && heading !== undefined ? clip(scrolled.position, inner - columnsOf(heading)) : undefined
  // A framed details section keeps one height, all the rows the list leaves, however much output there is.
  const padding = framed ? Math.max(0, room - output.length) : 0
  const empty = !view.selected && remaining > 0
  const key = JSON.stringify([view.filter, view.counts, showUnowned && view.unowned, view.selected?.id, showOverview, empty,
    heading, position, rule, status, above, below, rows, output, padding])
  return { key, rows, heading, position, rule, status, output, padding, showOverview, showUnowned, empty, above, below }
}

/**
 * The selected Task's whole Transcript in the details, scrolled back by the person, as the full view
 * lays it out; undefined while it follows the end, where the details show the latest output instead.
 */
function peekOutput(peek: FullTranscript | undefined, transcript: TaskTranscript, selected: VisibleRow, columns: number, room: number) {
  if (!peek || peek.transcript !== transcript || transcript.task !== selected.id || room < 2) return
  if (peek.isFollowing && !peek.pending) return
  // `layout` keeps three of its rows for the full view's own header; one more is left for the way
  // into the full view.
  const viewport = { columns, bodyRows: room - 1 + 3 }
  let layout = peek.layout(selected.turns, viewport, selected.worktreePath)
  peek.window = layout.window
  if (peek.pending) {
    peek.move(peek.pending)
    peek.pending = 0
    layout = peek.layout(selected.turns, viewport, selected.worktreePath)
    peek.window = layout.window
  }
  if (layout.following) return
  const { top, visible } = layout.window
  const full: TranscriptRow = { action: 'full', line: [{ text: clip('Full transcript ›', columns), color: 'suggestion' }] }
  return { rows: [...layout.rows, full], position: `  ${top + 1}–${Math.min(layout.total, top + visible)} of ${layout.total}` }
}

function fullLayout(state: PaneState, view: ReturnType<typeof paneView>, { columns, bodyRows }: Viewport) {
  const { full } = state
  const selected = full?.frozen?.row ?? view.selected
  if (!full || !selected || full.transcript.task !== selected.id) return
  // As in the split view, everything under the controls row sits in a frame when it fits: the
  // border takes two rows, and two columns plus a column of padding each side.
  const framed = bodyRows >= 5 && columns > 4
  const inner = framed ? columns - 4 : columns
  const rowsInside = framed ? bodyRows - 2 : bodyRows
  const headerRoom = Math.max(0, rowsInside - 3)
  const header = full.frozen ? noticeRows(full.frozen.banner, inner, headerRoom) : []
  header.push(...problemRows(full.transcript, inner, Math.max(0, headerRoom - header.length - 1), Boolean(full.frozen)))
  const layout = full.layout(selected.turns, { columns: inner, bodyRows: rowsInside - header.length }, selected.worktreePath)
  const { top, maxTop, visible } = layout.window
  const title = fullTitle(selected.title, statusLine(selected), framed ? inner - 2 : inner)
  const key = JSON.stringify(['full', selected.id, framed, title, header, top, maxTop, visible, layout.total, layout.following, layout.rows])
  return { full, layout, key, selected, title, header, framed }
}

function ensureOpen($: EngineInterface, state: PaneState) {
  if (state.open) return state.open
  state.opened = true
  const open: OpenPane = state.open = {
    membershipPoll: $.clock.every(membershipPollMs, () => void refreshMembership($, state)),
    rowPoll: $.clock.every(rowPollMs, () => void pollRows($, state)),
    revision: 0, tasks: new Map(), unowned: 0,
  }
  open.initial = refreshMembership($, state, true)
  return open
}

export function register(on: On) {
  const state: PaneState = { rendered: new Map(), rows: [], unowned: 0, filter: 'all', follower: new TranscriptFollower() }

  on('session.start', async ($, event, next) => {
    await $.command.register({ name: 'ccscx-tasks', description: 'Open the CCSCX Task pane' })
    if ((await $.ui.panes()).some((pane) => pane.id === paneId)) await openPane($, state)
    return next(event)
  })

  on('command.run', { command: 'ccscx-tasks' }, async ($) => {
    await openPane($, state, true)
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
      // The first Task this session takes on opens the pane once, unfocused. Unasked, it waits
      // undrawn below 144 columns; a pane the person already opened or closed is left alone.
      if (tool !== 'cleanup' && !state.opened && !result.deny && !result.isError) {
        await openPane($, state).catch(() => undefined)
      }
      await refreshMembership($, state)
      return result
    })
  }

  on('session.append', async ($, event, next) => {
    const result = await next(event)
    if (event.message.content.some((block) => block.type === 'text' && typeof block.text === 'string'
      && /^\[ccscx\] Task \S+(?: ".*")? (?:moved|cleaned up):/m.test(block.text))) {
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
      if (pane?.isShown && !pane.isFocused) await openPane($, state, true)
    }
    return pressed
  })

  on('ui.scroll', { component: 'Pane', requestId: paneId }, async ($, event, next) => {
    if (event.origin.kind !== 'person') return next(event)
    if (state.full) {
      state.full.move(event.by)
      await invalidateView($, state)
    } else {
      // The split view scrolls the selected Task's details in place; the list itself never scrolls.
      const transcript = state.follower.transcript
      if (!transcript || transcript.task !== state.view?.selected?.id) return {}
      if (state.peek?.transcript !== transcript) state.peek = new FullTranscript(transcript)
      state.peek.scroll(event.by)
      await invalidateView($, state)
    }
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: paneId }, async ($, event) => {
    const current = ensureOpen($, state)
    await current.initial
    const viewport = { columns: event.props.bodyColumns, bodyRows: event.props.scroll.bodyRows }
    const view = state.view ??= paneView(state)
    const full = fullLayout(state, view, viewport)
    const split = full ? undefined : paneLayout(view, state.follower.transcript, viewport, state.peek)
    const key = full?.key ?? split!.key
    if (full) full.full.window = full.layout.window
    const cached = state.rendered.get(event.surface)
    if (cached?.viewport.columns === viewport.columns && cached.viewport.bodyRows === viewport.bodyRows && cached.key === key) return cached.tree

    const elements = $.ui.resolve(event)
    const buttons = paneButtons()
    const actions = paneActions($, state, current)
    const tree = full ? drawFull(elements, full.title, viewport, full.framed, full.layout, full.selected.id, full.header,
      actions.fold, buttons.bind, actions.forFull(full.full)) : drawSplit(elements, view, split!, viewport.columns, buttons, actions)
    state.rendered.set(event.surface, { tree, viewport, key, buttons })
    return tree
  })
}

function paneActions($: EngineInterface, state: PaneState, current: OpenPane) {
  const transcript = state.follower.transcript
  const setFilter = (next: Filter) => async () => {
    if (state.open !== current || state.full) return
    state.peek = undefined
    state.filter = state.filter === next ? 'all' : next
    await updateView($, state)
  }
  const select = (id: string) => async () => {
    if (state.open !== current || state.full || !state.view?.rows.some((row) => row.id === id)) return
    if (state.selected !== id) state.peek = undefined
    state.selected = id
    await updateView($, state)
  }
  const fold = (turn: number) => async () => {
    if (!transcript || transcript !== state.follower.transcript || state.full?.frozen) return
    if (transcript.folded.has(turn)) transcript.folded.delete(turn)
    else transcript.folded.add(turn)
    await invalidateView($, state)
  }
  const toggleDiff = async (request: TurnDiffRequest) => {
    if (!transcript || transcript !== state.follower.transcript) return
    await transcript.diffs.toggle((argv, init) => $.process.run(argv, init), request, () => invalidateView($, state))
  }
  const back = async () => {
    if (state.open !== current || !state.full) return
    state.follower.leaveFullView()
    if (state.full.frozen) state.follower.stop()
    state.full = undefined
    await updateView($, state)
  }
  const loadEarlier = async (range: TranscriptRange) => {
    if (!transcript) return
    await state.follower.loadEarlier(transcript, range, (task) => spawnTranscript($, task, range)).catch(() => undefined)
    await invalidateView($, state)
  }
  const retry = async () => {
    const target = transcript?.problem?.retry
    if (!transcript || !target || state.full?.frozen) return
    if (target.kind === 'earlier') await loadEarlier(target.range)
    else {
      state.follower.retry(transcript, (task) => spawnTranscript($, task), () => invalidateView($, state))
      await invalidateView($, state)
    }
  }
  const forFull = (full: FullTranscript) => {
    const act = (action: () => void) => async () => {
      if (state.full !== full) return
      action()
      await invalidateView($, state)
    }
    const page = (direction: number) => act(() => full.move(direction * Math.max(1, (full.window?.visible ?? 0) - 2)))
    return {
      toggleDiff,
      back,
      retry,
      pgup: page(-1),
      pgdn: page(1),
      follow: act(() => full.follow()),
      earlier: async () => {
        const range = full.transcript.earlierRange()
        if (state.full !== full || full.frozen || !range || !full.window) return
        full.hold(full.window.top, full.window)
        await loadEarlier(range)
      },
    }
  }

  const openFull = async () => {
    if (!transcript || transcript !== state.follower.transcript || state.full) return
    // Opened from details scrolled back in place, the full view starts where they were.
    const peek = state.peek?.transcript === transcript && !state.peek.isFollowing ? state.peek : undefined
    state.full = peek ?? new FullTranscript(transcript)
    state.peek = undefined
    await invalidateView($, state)
  }
  const earlier = async () => {
    const peek = state.peek
    const range = peek?.transcript.earlierRange()
    if (!peek || state.full || peek.transcript !== state.follower.transcript || !range || !peek.window) return
    peek.hold(peek.window.top, peek.window)
    await loadEarlier(range)
  }
  return { setFilter, select, fold, toggleDiff, retry, openFull, earlier, forFull }
}

function drawSplit(elements: ReturnType<EngineInterface['ui']['resolve']>, { unowned, counts, filter, allDone, selected }: ReturnType<typeof paneView>,
  split: ReturnType<typeof paneLayout>, columns: number, buttons: ReturnType<typeof paneButtons>,
  { setFilter, select, fold, openFull, earlier, toggleDiff, retry }: ReturnType<typeof paneActions>) {
  const { Box, Button, Text } = elements
  const { rows, heading, position, rule, status, output, padding, showOverview, showUnowned, empty, above, below } = split
  const unownedText = showUnowned
    ? <Text dimColor wrap="truncate-end">{`${unowned} ${unowned === 1 ? 'Task in this repo has' : 'Tasks in this repo have'} no attached owner — ask Claude to attach them`}</Text>
    : null
  const overview = allDone ? (
    <Box flexDirection="row">
      <Text inverse bold color="success" wrap="truncate-end">{' ✓ All ended '}</Text>
      <Text dimColor wrap="truncate-end">{`  ${counts.all} ${counts.all === 1 ? 'Task' : 'Tasks'}`}</Text>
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

  return (
    <Box flexDirection="column">
      {showOverview && (counts.all ? overview : <Text dimColor wrap="truncate-end">0 Tasks</Text>)}
      {counts.all === 0 ? (
        <Box flexDirection="column">
          {empty && <Text wrap="truncate-end">No Tasks owned by this session.</Text>}
          {unownedText}
        </Box>
      ) : (
        <Box flexDirection="column">
          {empty && <Text dimColor wrap="truncate-end">{`No ${filterLabels[filter]} Tasks.`}</Text>}
          {above > 0 && <Text dimColor wrap="truncate-end">{`↑ ${above} more`}</Text>}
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
          {below > 0 && <Text dimColor wrap="truncate-end">{`↓ ${below} more`}</Text>}
          {unownedText}
          {selected && (
            <Box flexDirection="column" {...(heading !== undefined ? { borderStyle: 'single', borderDimColor: true, paddingX: 1 } : {})}>
              {heading !== undefined && (position
                ? <Text wrap="truncate-end"><Text inverse>{heading}</Text><Text dimColor>{position}</Text></Text>
                : <Text inverse wrap="truncate-end">{heading}</Text>)}
              {rule !== undefined && <Text dimColor>{rule}</Text>}
              {status && <Text dimColor wrap="truncate-end">{status}</Text>}
              <Box flexDirection="column">{drawOutput(elements, output, selected.id, fold, buttons.bind,
                { full: openFull, earlier, toggleDiff, retry })}</Box>
              {Array.from({ length: padding }, (_, index) => <Text key={`pad-${index}`}> </Text>)}
            </Box>
          )}
        </Box>
      )}
    </Box>
  )
}
