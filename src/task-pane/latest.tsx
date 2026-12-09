import type { EngineInterface, RenderElement } from 'claude-code'
import type { TurnHeader } from './rows'
import type { OutputItem, TaskTranscript } from './transcript'
import type { TurnDiffRequest, TurnDiffs } from './turn-diff'

type Segment = {
  text: string
  color?: 'suggestion' | 'warning' | 'error' | 'bashBorder' | 'diffAdded' | 'diffRemoved' | 'permission'
  dimColor?: boolean
  bold?: boolean
  italic?: boolean
}
export type Line = Segment[]
export type TranscriptRow = { line: Line; turn?: number; action?: 'full' | 'earlier' | 'retry' | 'back'; diff?: TurnDiffRequest }
export const gapNotice: Segment = { text: '— live output missed —', dimColor: true }

function cells(character: string) {
  const code = character.codePointAt(0)!
  if (code < 0x300) return 1
  if (/[\p{Mark}\p{Cf}]/u.test(character)) return 0
  return /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}\p{Emoji_Presentation}]/u.test(character) ? 2 : 1
}

export function columnsOf(text: string) {
  let width = 0
  for (const character of text) width += cells(character)
  return width
}

export function clip(text: string, columns: number) {
  if (columns <= 0) return ''
  let used = 0
  let end = 0
  let reserve = 0
  for (const character of text) {
    used += cells(character)
    if (used > columns) return `${text.slice(0, reserve)}…`
    end += character.length
    if (used < columns) reserve = end
  }
  return text
}

export function firstLine(text: string) {
  const newline = text.search(/[\r\n\u2028\u2029]/)
  return newline === -1 ? text : text.slice(0, newline)
}

function oneLine(line: Line, columns: number) {
  const result: Line = []
  for (const segment of line) {
    if (columns <= 0) break
    const text = clip(firstLine(segment.text), columns)
    columns -= columnsOf(text)
    if (text) result.push({ ...segment, text })
  }
  return result
}

function* wrapLine(line: Line, columns: number, indent = 0): Generator<Line> {
  const padding = ' '.repeat(Math.min(indent, Math.max(0, columns - 1)))
  let row: Line = []
  let width = padding.length
  const padded = (): Line => !padding ? row : row.length === 1 ? [{ ...row[0]!, text: padding + row[0]!.text }]
    : [{ text: padding }, ...row]
  for (const { text, ...style } of line) {
    let part = ''
    for (const glyph of text.replace(/\t/g, '    ').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '�')) {
      const newline = /[\r\n\u2028\u2029]/.test(glyph)
      const size = cells(glyph)
      if (newline || (width + size > columns && width > padding.length)) {
        if (part) row.push({ ...style, text: part })
        yield padded()
        part = ''
        row = []
        width = padding.length
      }
      if (newline) continue
      part += size > columns - padding.length ? '…' : glyph
      width += Math.min(size, columns - padding.length)
    }
    if (part) row.push({ ...style, text: part })
  }
  yield padded()
}

function* lines(text: string) {
  let offset = 0
  for (const match of text.matchAll(/\r\n|[\r\n\u2028\u2029]/g)) {
    yield text.slice(offset, match.index)
    offset = match.index + match[0].length
  }
  if (offset < text.length) yield text.slice(offset)
}

function* paragraph(text: string, columns: number, style: Omit<Segment, 'text'> = {}, label = ''): Generator<Line> {
  for (const logical of lines(label + text)) {
    yield* wrapLine([{ ...style, text: logical }], columns, 2)
  }
}

function* itemLines(item: OutputItem, columns: number): Generator<Line> {
  switch (item.kind) {
    case 'gap': yield [gapNotice]; return
    case 'message': yield* paragraph(item.text, columns); break
    case 'reasoning': yield* paragraph(item.summary, columns, { dimColor: true, italic: true }, '∴ '); break
    case 'command': {
      const exit = item.exitCode === null ? [] : [{ text: `  exit ${item.exitCode}`, color: item.exitCode === 0 ? undefined : 'error' } as const]
      const suffix = exit[0]?.text.length ?? 0
      yield [{ text: '  $ ', color: 'bashBorder' }, { text: clip(firstLine(item.command), columns - 4 - suffix) }, ...exit]
      const cutLines = 'outputLinesCut' in item && typeof item.outputLinesCut === 'number' ? item.outputLinesCut : 0
      const cutBytes = 'outputBytesCut' in item && typeof item.outputBytesCut === 'number' ? item.outputBytesCut : 0
      if (cutLines > 0 || cutBytes > 0) {
        yield [{ text: cutLines > 0 ? `    … ${cutLines} lines earlier not shown` : '    … earlier output not shown', dimColor: true }]
      }
      for (const line of lines(item.output)) yield [{ text: `    ${line}`, dimColor: true }]
      break
    }
    case 'fileChange':
      for (const { path, diff } of item.changes) {
        yield [{ text: '  ✎ ', color: 'diffAdded' }, { text: path }]
        for (const line of lines(diff)) {
          const header = line.startsWith('+++ ') || line.startsWith('--- ')
          const color = header ? undefined : line.startsWith('+') ? 'diffAdded' : line.startsWith('-') ? 'diffRemoved' : undefined
          yield [{ text: `  ${line}`, color, dimColor: header || line.startsWith('@@'), bold: header }]
        }
      }
      break
    case 'plan':
      for (const { step, status } of item.steps) {
        yield* paragraph(step, columns, { dimColor: status === 'completed', color: status === 'inProgress' ? 'suggestion' : undefined },
          status === 'completed' ? '✓ ' : status === 'inProgress' ? '◐ ' : '○ ')
      }
      break
    case 'ask':
      yield [{ text: '  ? Ask', color: 'permission' }]
      yield* paragraph(item.question, columns)
      yield* paragraph(item.reply === null ? 'Waiting on the Planning session to reply.'
        : `${item.reply}${item.repliedBy ? ` · ${item.repliedBy === 'cli' ? 'CLI' : 'Planning session'}` : ''}`,
      columns, { dimColor: true }, item.reply === null ? '' : '↳ ')
      break
    case 'notify': yield* paragraph(item.message, columns, { dimColor: true }, '✉ Notify: '); break
    case 'steer': yield* paragraph(item.text, columns, { color: 'suggestion' }, '» Steer: '); break
    case 'other': yield [{ text: `  · ${item.label}`, dimColor: true }]; break
  }
  if (item.skipped) yield [{ text: '… streaming output skipped', color: 'warning' }]
}

export function groups(transcript: TaskTranscript, registry: readonly TurnHeader[], earliest = 1) {
  const headers = new Map(registry.map((turn) => [turn.n, turn]))
  const numbers = [...new Set([...headers.keys(), ...transcript.turns.keys()])].filter((number) => number >= earliest)
    .sort((first, second) => second - first)
  return numbers.map((turn) => {
    const { header, items } = transcript.items(turn)
    const saved = headers.get(turn)
    const metadata = header && (header.endedAt || !saved?.endedAt) ? { ...header, kind: header.turnKind } : saved
    return { turn, items, saved, metadata, folded: transcript.folded.has(turn) }
  })
}

type Group = ReturnType<typeof groups>[number]

function turnHeader({ turn, metadata, folded }: Group): TranscriptRow {
  const outcome = metadata?.outcome ?? (metadata?.endedAt ? 'ended' : 'running')
  const color = outcome === 'failed' ? 'warning' : outcome === 'running' ? 'suggestion' : undefined
  return { turn, line: [
    { text: `${folded ? '▸' : '▾'} Turn ${turn} `, bold: true },
    { text: outcome, color, dimColor: !color },
    { text: metadata ? ` · ${metadata.kind}` : '', dimColor: true },
    { text: folded && metadata?.finalMessage ? ` · ${metadata.finalMessage}` : '', dimColor: true },
  ] }
}

function diffRequest({ turn, metadata, folded }: Group, worktree?: string): TurnDiffRequest | undefined {
  if (!folded && metadata?.endedAt) return { turn, worktree, preTurnCommit: metadata.preTurnCommit, commit: metadata.commit }
}

export function* turnFooter(group: Group, columns: number, wrap: boolean, diffs: TurnDiffs, worktree?: string): Generator<TranscriptRow> {
  if (group.folded) return
  const summary = group.metadata?.finalMessage
  if (summary) {
    if (wrap) for (const line of paragraph(summary, columns, { dimColor: true })) yield { line }
    else yield { line: [{ text: `  ${summary}`, dimColor: true }] }
  }
  const request = diffRequest(group, worktree)
  if (request) {
    for (const row of diffs.rows(request, group.saved?.filesTouched)) {
      if (!wrap) yield row
      else if (row.diff) yield { ...row, line: oneLine(row.line, columns) }
      else for (const line of wrapLine(row.line, columns)) yield { line }
    }
  }
}

export function* fullTurnBody(group: Group, columns: number): Generator<TranscriptRow> {
  const { metadata, folded, items } = group
  const header = turnHeader(group)
  yield { ...header, line: oneLine(header.line, columns) }
  if (folded) return
  if (metadata?.prompt) for (const line of paragraph(metadata.prompt, columns, { dimColor: true }, '› ')) yield { line }
  for (const item of items) {
    for (const line of itemLines(item, columns)) {
      for (const part of wrapLine(line, columns)) yield { line: part }
    }
  }
}

function tail(turns: ReturnType<typeof groups>, columns: number, room: number, diffs: TurnDiffs, worktree?: string) {
  const rows: TranscriptRow[][] = []
  let shown = 0
  let shownItems = 0
  let hiddenDiff = false
  for (const [index, current] of turns.entries()) {
    const { items, metadata, folded } = current
    if (room <= 0) {
      hiddenDiff ||= turns.slice(index).some((group) => {
        const request = diffRequest(group, worktree)
        return request && diffs.isOpen(request)
      })
      break
    }
    const group = [turnHeader(current)]
    rows.push(group)
    room--
    if (folded) continue
    if (metadata?.prompt && room > 0) {
      group.push({ line: [{ text: `  › ${metadata.prompt}`, dimColor: true }] })
      room--
    }
    const footer: TranscriptRow[] = []
    for (const row of turnFooter(current, columns, false, diffs, worktree)) {
      if (room <= 0) {
        const request = diffRequest(current, worktree)
        hiddenDiff ||= Boolean(request && diffs.isOpen(request))
        break
      }
      footer.push(row)
      room--
    }
    const recent: TranscriptRow[][] = []
    let cut = false
    for (let index = items.length - 1; index >= 0; index--) {
      const lines: TranscriptRow[] = []
      for (const line of itemLines(items[index]!, columns)) {
        lines.push({ line })
        if (lines.length > room) break
      }
      if (lines.length > room) {
        cut = true
        break
      }
      recent.push(lines)
      room -= lines.length
      shown++
      if (items[index]!.kind !== 'gap') shownItems++
    }
    group.push(...recent.reverse().flat(), ...footer)
    if (cut) break
  }
  return { rows: rows.reverse().flat(), shown, shownItems, hiddenDiff }
}

export function noticeRows(message: string, columns: number, room: number): TranscriptRow[] {
  const rows: TranscriptRow[] = []
  for (const text of lines(message)) {
    for (const line of wrapLine([{ text, color: 'warning' }], columns)) {
      if (rows.length >= room) return rows
      rows.push({ line })
    }
  }
  return rows
}

export function problemRows(transcript: TaskTranscript, columns: number, room: number, frozen: boolean): TranscriptRow[] {
  const problem = transcript.problem
  if (!problem || room <= 0) return []
  const retry = problem.retry && !frozen && room > 1
  const rows = noticeRows(problem.message, columns, room - Number(Boolean(retry)))
  if (retry) rows.push({ action: 'retry', line: [{ text: clip('Retry Transcript', columns), color: 'suggestion' }] })
  return rows
}

export function latestOutput(transcript: TaskTranscript, registry: readonly TurnHeader[], columns: number, room: number,
  worktree?: string, frozen = false): TranscriptRow[] {
  if (room <= 0 || columns <= 0) return []
  const rows = problemRows(transcript, columns, Math.max(1, room - 1), frozen)
  if (transcript.gapBeforeOutput) rows.push({ line: [gapNotice] })
  if (!rows.length && transcript.loading) rows.push({ line: [{ text: 'loading…', dimColor: true }] })
  const turns = groups(transcript, registry)
  const total = transcript.evictedItems + turns.reduce((count, turn) => count + (turn.folded ? 0 : turn.items.length), 0)
  const available = room - rows.length
  let layout = tail(turns, columns, available, transcript.diffs, worktree)
  if ((layout.shown < total || layout.hiddenDiff || (!frozen && transcript.earlierRange())) && available > 0 && !frozen) {
    layout = tail(turns, columns, available - 1, transcript.diffs, worktree)
    const gaps = turns.reduce((count, turn) => count + (turn.folded ? 0 : turn.items.filter(({ kind }) => kind === 'gap').length), 0)
    const hidden = total - gaps - layout.shownItems
    rows.push(...layout.rows, { action: 'full', line: [{ text: 'Full transcript ›', color: 'suggestion' },
      ...(hidden ? [{ text: ` · ${hidden} earlier item${hidden === 1 ? '' : 's'}`, dimColor: true }] : [])] })
  } else rows.push(...layout.rows)
  return rows.map((row) => ({ ...row, line: oneLine(row.line, columns) }))
}

export type OutputActions = Partial<Record<NonNullable<TranscriptRow['action']>, () => Promise<void>>> & {
  toggleDiff: (request: TurnDiffRequest) => Promise<void>
}

export function drawOutput({ Text, Button }: ReturnType<EngineInterface['ui']['resolve']>, rows: TranscriptRow[], task: string,
  fold: (turn: number) => () => Promise<void>, bind: (key: string, action: () => unknown) => () => unknown,
  actions: OutputActions, keyPrefix = 'output'): RenderElement[] {
  return rows.map(({ line, turn, action, diff }, index) => {
    const parts = line.map(({ text, ...style }, part) => <Text key={String(part)} {...style}>{text}</Text>)
    if (turn !== undefined || action || diff) {
      const key = action ?? (diff ? `diff-${task}:${diff.turn}` : `fold-${task}:${turn}`)
      const press = diff ? () => actions.toggleDiff(diff) : turn !== undefined ? fold(turn) : actions[action!]!
      return <Button key={key} plain onPress={bind(key, press)}><Text wrap="truncate-end">{parts}</Text></Button>
    }
    const key = `${keyPrefix}-${index}`
    if (line.length === 1) {
      const { text, ...style } = line[0]!
      return <Text key={key} wrap="truncate-end" {...style}>{text}</Text>
    }
    return <Text key={key} wrap="truncate-end">{parts.length ? parts : ' '}</Text>
  })
}
