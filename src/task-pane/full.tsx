import type { EngineInterface } from 'claude-code'
import { clip, columnsOf, drawOutput, fullTurnBody, gapNotice, groups, turnFooter, type OutputActions, type TranscriptRow, type Viewport } from './latest'
import { firstLine } from './text'
import type { TurnHeader, VisibleRow } from './rows'
import type { TaskTranscript } from './transcript'

type Span = { turn: number; start: number; length: number }
type Window = { top: number; maxTop: number; visible: number; spans: Span[] }

export class FullTranscript {
  private following = true
  private anchor?: { turn: number; offset: number }
  private counts = new Map<number, { revision: number; folded: boolean; saved?: TurnHeader; length: number }>()
  private columns?: number
  window?: Window
  frozen?: { row: VisibleRow; banner: string }
  /** Scrolling asked for before the first layout gave this a window; the next layout applies it. */
  pending = 0

  constructor(readonly transcript: TaskTranscript) {}

  get isFollowing() {
    return this.following
  }

  /** Moves by `by` rows, or keeps them for the next layout when nothing is laid out yet. */
  scroll(by: number) {
    if (this.window) this.move(by)
    else this.pending += by
  }

  follow() {
    this.following = true
    this.anchor = undefined
    if (this.window) this.window.top = this.window.maxTop
  }

  hold(top: number, window: Window) {
    this.following = false
    const span = window.spans.find(({ start, length }) => top < start + length)
    this.anchor = span && { turn: span.turn, offset: top - span.start }
  }

  move(by: number) {
    const window = this.window
    if (!window || !by || !window.visible) return
    const top = Math.min(window.maxTop, Math.max(0, window.top + Math.trunc(by)))
    if (top === window.maxTop && (by > 0 || this.following)) this.follow()
    else if (top !== window.top) {
      this.hold(top, window)
      window.top = top
    }
  }

  layout(registry: readonly TurnHeader[], { columns, bodyRows }: Viewport, worktree?: string) {
    const { transcript } = this
    const visible = Math.max(0, bodyRows - 3)
    const prefix: TranscriptRow[] = []
    if (!this.frozen && transcript.earlierRange()) prefix.push({ action: 'earlier', line: [{ text: clip('Load earlier Turns', columns), color: 'suggestion' }] })
    if (transcript.gapBeforeOutput) prefix.push({ line: [{ ...gapNotice, text: clip(gapNotice.text, columns) }] })
    if (transcript.loading && !transcript.problem) prefix.push({ line: [{ text: clip('loading…', columns), dimColor: true }] })
    const turns = groups(transcript, registry, transcript.earliest() ?? registry.at(-3)?.n).reverse()
    const footer = (group: typeof turns[number]) => turnFooter(group, columns, true, transcript.diffs, worktree)
    if (this.columns !== columns) this.counts.clear()
    this.columns = columns
    const spans: Span[] = []
    let total = prefix.length
    for (const group of turns) {
      const { turn, folded, saved } = group
      const revision = transcript.revision(turn)
      let count = this.counts.get(turn)
      if (!count || count.revision !== revision || count.folded !== folded || count.saved !== saved) {
        let length = 0
        for (const _row of fullTurnBody(group, columns)) length++
        this.counts.set(turn, count = { revision, folded, saved, length })
      }
      let length = count.length
      for (const _row of footer(group)) length++
      spans.push({ turn, start: total, length })
      total += length
    }
    const present = new Set(turns.map(({ turn }) => turn))
    for (const turn of this.counts.keys()) if (!present.has(turn)) this.counts.delete(turn)
    const maxTop = Math.max(0, total - visible)
    const span = this.anchor && spans.find(({ turn }) => turn === this.anchor?.turn)
    const anchoredTop = span ? span.start + Math.min(span.length - 1, this.anchor!.offset) : 0
    const top = this.following ? maxTop : Math.max(0, Math.min(maxTop, anchoredTop))
    const end = top + visible
    const rows = prefix.slice(top, end)
    for (const [index, current] of spans.entries()) {
      if (current.start >= end) break
      if (current.start + current.length <= top) continue
      let rowNumber = current.start
      const group = turns[index]!
      const bodyLength = this.counts.get(group.turn)!.length
      if (rowNumber + bodyLength > top) {
        for (const row of fullTurnBody(group, columns)) {
          if (rowNumber >= end) break
          if (rowNumber++ >= top) rows.push(row)
        }
      } else rowNumber += bodyLength
      if (rowNumber < end) {
        for (const row of footer(group)) {
          if (rowNumber >= end) break
          if (rowNumber++ >= top) rows.push(row)
        }
      }
    }
    const window = { top, maxTop, visible, spans }
    return { rows, total, window, following: this.following }
  }
}

export function fullTitle(title: string, status: string, columns: number) {
  const titleText = clip(firstLine(title), columns)
  return [titleText, clip(`  ${firstLine(status)}`, columns - columnsOf(titleText))] as const
}

export function drawFull(elements: ReturnType<EngineInterface['ui']['resolve']>, [titleText, statusText]: ReturnType<typeof fullTitle>,
  { columns, bodyRows }: Viewport, framed: boolean, layout: ReturnType<FullTranscript['layout']>, task: string,
  header: TranscriptRow[],
  fold: Parameters<typeof drawOutput>[3], bind: Parameters<typeof drawOutput>[4],
  actions: OutputActions & Record<'back' | 'pgup' | 'pgdn' | 'follow' | 'earlier', () => Promise<void>>) {
  const { Box, Text, Button } = elements
  const { window: { top, maxTop, visible }, total, rows, following } = layout
  const inner = framed ? columns - 4 : columns
  const where = visible && total > visible ? ` ${top + 1}–${Math.min(total, top + visible)} of ${total} ` : ' '
  const divider = clip(`──${where}${'─'.repeat(inner)}`, inner)
  const follow = following ? '⤓ following' : '⤓ follow'
  const controls = columns >= 6
  const backLabel = '‹ Back to list'
  const backRoom = Math.min(columnsOf(backLabel), Math.floor((columns - 4) / 2))
  const followText = clip(follow, columns - 4 - backRoom)
  const back = clip(backLabel, columns - (controls ? columnsOf(followText) + 4 : 0))
  return (
    <Box flexDirection="column">
      {bodyRows >= 1 && (
        <Box flexDirection="row" justifyContent="space-between" width={columns}>
          <Button key="back" plain onPress={bind('back', actions.back)}><Text color="suggestion">{back}</Text></Button>
          {controls && (
            <Box flexDirection="row" gap={1}>
              <Button key="pgup" plain onPress={bind('pgup', actions.pgup)}><Text dimColor={top === 0}>▲</Text></Button>
              <Button key="pgdn" plain onPress={bind('pgdn', actions.pgdn)}><Text dimColor={top >= maxTop}>▼</Text></Button>
              <Button key="follow" plain onPress={bind('follow', actions.follow)}>
                <Text color={following ? undefined : 'suggestion'} dimColor={following}>{followText}</Text>
              </Button>
            </Box>
          )}
        </Box>
      )}
      <Box flexDirection="column" {...(framed ? { borderStyle: 'single', borderDimColor: true, paddingX: 1 } : {})}>
        {bodyRows >= 2 && (framed
          ? <Text wrap="truncate-end"><Text inverse>{` ${titleText} `}</Text><Text dimColor>{statusText}</Text></Text>
          : <Text wrap="truncate-end"><Text bold>{titleText}</Text><Text dimColor>{statusText}</Text></Text>)}
        {drawOutput(elements, header, task, fold, bind, actions, 'header')}
        {bodyRows >= 3 && <Text dimColor wrap="truncate-end">{divider}</Text>}
        {drawOutput(elements, rows, task, fold, bind, actions)}
        {Array.from({ length: visible - rows.length }, (_, index) => <Text key={`pad-${index}`}> </Text>)}
      </Box>
    </Box>
  )
}
