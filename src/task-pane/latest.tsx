import type { EngineInterface, RenderElement } from 'claude-code'
import type { TurnHeader } from './rows'
import type { OutputItem, TaskTranscript } from './transcript'
import type { TurnDiffRequest } from './turn-diff'

type Segment = {
  text: string
  color?: 'suggestion' | 'warning' | 'error' | 'bashBorder' | 'diffAdded' | 'diffRemoved' | 'permission'
  dimColor?: boolean
  bold?: boolean
  italic?: boolean
}
export type Line = Segment[]
type Row = { line: Line; turn?: number; full?: true; diff?: TurnDiffRequest }

export function clip(text: string, columns: number) {
  if (columns <= 0) return ''
  let width = 0
  let end = 0
  let before = 0
  for (const character of text) {
    if (width === columns) return `${text.slice(0, before)}…`
    before = end
    end += character.length
    width++
  }
  return text
}

function firstLine(text: string) {
  const newline = text.search(/[\r\n\u2028\u2029]/)
  return newline === -1 ? text : text.slice(0, newline)
}

function oneLine(line: Line, columns: number) {
  const result: Line = []
  for (const segment of line) {
    if (columns <= 0) break
    const text = clip(firstLine(segment.text), columns)
    columns -= Array.from(text).length
    if (text) result.push({ ...segment, text })
  }
  return result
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
  const width = Math.max(1, columns - 2)
  for (const logical of lines(label + text)) {
    let part = ''
    let length = 0
    for (const character of logical) {
      if (length === width) {
        yield [{ ...style, text: `  ${part}` }]
        part = ''
        length = 0
      }
      part += character
      length++
    }
    yield [{ ...style, text: `  ${part}` }]
  }
}

function* itemLines(item: OutputItem, columns: number): Generator<Line> {
  switch (item.kind) {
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
}

function groups(transcript: TaskTranscript, registry: readonly TurnHeader[]) {
  const headers = new Map(registry.map((turn) => [turn.n, turn]))
  const numbers = [...new Set([...headers.keys(), ...transcript.turns.keys()])].sort((first, second) => second - first)
  return numbers.map((turn) => {
    const { header, items } = transcript.items(turn)
    const saved = headers.get(turn)
    const metadata = header && (header.endedAt || !saved?.endedAt) ? { ...header, kind: header.turnKind } : saved
    return { turn, items, metadata, filesTouched: saved?.filesTouched, folded: transcript.folded.has(turn) }
  })
}

function tail(turns: ReturnType<typeof groups>, columns: number, room: number, diffs: TaskTranscript['diffs'], worktree?: string) {
  const rows: Row[][] = []
  let shown = 0
  let hiddenDiff = false
  for (const { turn, items, metadata, filesTouched, folded } of turns) {
    if (room <= 0) break
    const outcome = metadata?.outcome ?? (metadata?.endedAt ? 'ended' : 'running')
    const color = outcome === 'failed' ? 'warning' : outcome === 'running' ? 'suggestion' : undefined
    const summary = metadata?.finalMessage
    const header: Row = { turn, line: [
      { text: `${folded ? '▸' : '▾'} Turn ${turn} `, bold: true },
      { text: outcome, color, dimColor: !color },
      { text: metadata ? ` · ${metadata.kind}` : '', dimColor: true },
      { text: folded && summary ? ` · ${summary}` : '', dimColor: true },
    ] }
    const group = [header]
    rows.push(group)
    room--
    if (folded) continue
    if (metadata?.prompt && room > 0) {
      group.push({ line: [{ text: `  › ${metadata.prompt}`, dimColor: true }] })
      room--
    }
    const footer: Row[] = []
    if (summary && room > 0) {
      footer.push({ line: [{ text: `  ${summary}`, dimColor: true }] })
      room--
    }
    if (metadata?.endedAt) {
      const { preTurnCommit, commit } = metadata
      for (const row of diffs.rows({ turn, worktree, preTurnCommit, commit }, filesTouched)) {
        if (room <= 0) {
          hiddenDiff = true
          break
        }
        footer.push(row)
        room--
      }
    }
    const recent: Row[][] = []
    let cut = false
    for (let index = items.length - 1; index >= 0; index--) {
      const lines: Row[] = []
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
    }
    group.push(...recent.reverse().flat(), ...footer)
    if (cut) break
  }
  return { rows: rows.reverse().flat(), shown, hiddenDiff }
}

export function latestOutput(transcript: TaskTranscript, registry: readonly TurnHeader[], columns: number, room: number, worktree?: string): Row[] {
  if (room <= 0 || columns <= 0) return []
  const notice = transcript.refusal ?? (transcript.loading ? 'loading…' : undefined)
  const turns = groups(transcript, registry)
  const total = transcript.evictedItems + turns.reduce((count, turn) => count + (turn.folded ? 0 : turn.items.length), 0)
  const available = room - Number(Boolean(notice))
  let layout = tail(turns, columns, available, transcript.diffs, worktree)
  const rows: Row[] = []
  if (notice) rows.push({ line: [{ text: notice, dimColor: !transcript.refusal, color: transcript.refusal ? 'warning' : undefined }] })
  if ((layout.shown < total || layout.hiddenDiff) && available > 0) {
    layout = tail(turns, columns, available - 1, transcript.diffs, worktree)
    const hidden = total - layout.shown
    rows.push(...layout.rows, { full: true, line: [{ text: 'Full transcript ›', color: 'suggestion' },
      { text: hidden ? ` · ${hidden} earlier item${hidden === 1 ? '' : 's'}` : '', dimColor: true }] })
  } else rows.push(...layout.rows)
  return rows.map((row) => ({ ...row, line: oneLine(row.line, columns) }))
}

export function drawOutput({ Text, Button }: ReturnType<EngineInterface['ui']['resolve']>, rows: Row[], task: string,
  fold: (turn: number) => () => Promise<void>, bind: (key: string, action: () => unknown) => () => unknown,
  toggleDiff: (request: TurnDiffRequest) => Promise<void>): RenderElement[] {
  return rows.map(({ line, turn, full, diff }, index) => {
    const parts = line.map(({ text, ...style }, part) => <Text key={String(part)} {...style}>{text}</Text>)
    if (diff) {
      const key = `diff-${task}:${diff.turn}`
      return <Button key={key} plain onPress={bind(key, () => toggleDiff(diff))}><Text wrap="truncate-end">{parts}</Text></Button>
    }
    if (turn !== undefined || full) {
      const key = full ? 'full' : `fold-${task}:${turn}`
      const press = turn === undefined ? () => undefined : fold(turn)
      return <Button key={key} plain onPress={bind(key, press)}><Text wrap="truncate-end">{parts}</Text></Button>
    }
    const key = `output-${index}`
    if (line.length === 1) {
      const { text, ...style } = line[0]!
      return <Text key={key} wrap="truncate-end" {...style}>{text}</Text>
    }
    return <Text key={key} wrap="truncate-end">{parts.length ? parts : ' '}</Text>
  })
}
