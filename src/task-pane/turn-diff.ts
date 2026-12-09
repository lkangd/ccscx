import type { EngineInterface } from 'claude-code'
import type { Turn } from '../registry/types'
import type { Line } from './latest'

const maxLines = 2000

export type TurnDiffRequest = Pick<Turn, 'preTurnCommit' | 'commit'> & { turn: number; worktree?: string }
type Diff = { key: string; open: boolean; lines?: Line[] }
type Run = EngineInterface['process']['run']

function sourceKey({ worktree, preTurnCommit, commit }: TurnDiffRequest) {
  return JSON.stringify([worktree, preTurnCommit, commit])
}

function note(text: string): Line {
  return [{ text: `    ${text}`, dimColor: true }]
}

async function readDiff(run: Run, { worktree, preTurnCommit, commit }: TurnDiffRequest): Promise<Line[]> {
  if (!worktree || !preTurnCommit) return [note('Git diff unavailable: no Worktree or pre-Turn commit')]
  const argv = ['git', 'diff', preTurnCommit, ...(commit ? [commit] : [])]
  const command = argv.join(' ')
  try {
    const { exitCode, stdout, isStdoutTruncated } = await run(argv, { cwd: worktree })
    if (exitCode !== 0) return [note(`Could not run ${command} (exit ${exitCode})`)]
    if (!stdout) return [note('No changes')]
    const lines: Line[] = []
    let offset = 0
    let inHunk = false
    while (offset < stdout.length && lines.length < maxLines) {
      const newline = stdout.indexOf('\n', offset)
      const end = newline < 0 ? stdout.length : newline
      const line = stdout.slice(offset, end).replace(/\r$/, '')
      offset = end + 1
      const hunk = line.startsWith('@@')
      if (line.startsWith('diff --git ')) inHunk = false
      if (hunk) inHunk = true
      const header = !inHunk && (line.startsWith('+++ ') || line.startsWith('--- '))
      const color = header ? undefined : line.startsWith('+') ? 'diffAdded' : line.startsWith('-') ? 'diffRemoved' : undefined
      lines.push([{ text: `    ${line}`, color, dimColor: header || hunk, bold: header }])
    }
    if (offset < stdout.length || (isStdoutTruncated && lines.length === maxLines)) {
      lines.push(note(`… diff cut at 2,000 lines: ${command}`))
    } else if (isStdoutTruncated) lines.push(note(`… diff output truncated: ${command}`))
    return lines
  } catch {
    return [note(`Could not run ${command}`)]
  }
}

export class TurnDiffs {
  private frozen = false

  freeze() {
    this.frozen = true
  }

  isOpen(request: TurnDiffRequest) {
    const saved = this.diffs.get(request.turn)
    return saved?.key === sourceKey(request) && saved.open
  }

  *rows(request: TurnDiffRequest, filesTouched: Readonly<Turn['filesTouched']> = []): Generator<{ line: Line; diff?: TurnDiffRequest }> {
    const saved = this.diffs.get(request.turn)
    const diff = saved?.key === sourceKey(request) ? saved : undefined
    let added = 0
    let removed = 0
    for (const file of filesTouched) {
      added += file.added
      removed += file.removed
    }
    yield { diff: request, line: [
      { text: `  ${diff?.open ? '▾' : '▸'} git diff ` },
      { text: `· ${filesTouched.length} file${filesTouched.length === 1 ? '' : 's'} `, dimColor: true },
      { text: `+${added}`, color: 'diffAdded' },
      { text: ' ' },
      { text: `−${removed}`, color: 'diffRemoved' },
    ] }
    if (diff?.open) for (const line of diff.lines ?? [note('Loading diff…')]) yield { line }
  }

  async toggle(run: Run, request: TurnDiffRequest, redraw: () => Promise<void>) {
    if (this.frozen) return
    const key = sourceKey(request)
    const saved = this.diffs.get(request.turn)
    if (saved?.key === key) {
      saved.open = !saved.open
      await redraw()
      return
    }
    const diff: Diff = { key, open: true }
    this.diffs.set(request.turn, diff)
    const load = readDiff(run, request).then((lines) => { if (!this.frozen) diff.lines = lines })
    await redraw()
    await load
    await redraw()
  }

  private readonly diffs = new Map<number, Diff>()
}
