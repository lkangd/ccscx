import type { EngineInterface } from 'claude-code'
import type { Turn } from '../registry/types'
import { diffLineStyle, type Line } from './text'

const maxLines = 2000

export type TurnDiffRequest = { turn: number; base?: string; commit: Turn['commit']; cwd?: string }
type Diff = { key: string; open: boolean; lines?: Line[] }
type Run = EngineInterface['process']['run']

function sourceKey({ cwd, base, commit }: TurnDiffRequest) {
  return JSON.stringify([cwd, base, commit])
}

function note(text: string): Line {
  return [{ text: `    ${text}`, dimColor: true }]
}

async function readDiff(run: Run, { cwd, base, commit }: TurnDiffRequest): Promise<Line[]> {
  if (!cwd || !base) return [note('Git diff unavailable: no Worktree or Turn baseline')]
  const argv = ['git', 'diff', base, ...(commit ? [commit] : [])]
  const command = argv.join(' ')
  try {
    const { exitCode, stdout, isStdoutTruncated } = await run(argv, { cwd })
    if (exitCode !== 0) return [note(`Could not run ${command} (exit ${exitCode})`)]
    if (!stdout) return [note('No changes')]
    const lines: Line[] = []
    let offset = 0
    const style = diffLineStyle()
    while (offset < stdout.length && lines.length < maxLines) {
      const newline = stdout.indexOf('\n', offset)
      const end = newline < 0 ? stdout.length : newline
      const line = stdout.slice(offset, end).replace(/\r$/, '')
      offset = end + 1
      lines.push([{ text: `    ${line}`, ...style(line) }])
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

  private repoCommits?: Map<string, boolean>

  async checkRepoCommits(run: Run, turns: readonly Pick<Turn, 'commit'>[]) {
    const commits = this.repoCommits ??= new Map<string, boolean>()
    for (const { commit } of turns) {
      if (!commit || commits.has(commit)) continue
      commits.set(commit, false)
      try {
        const result = await run(['git', 'cat-file', '-e', `${commit}^{commit}`])
        commits.set(commit, result.exitCode === 0)
      } catch {
        // Without a resolvable commit there is no diff after cleanup.
      }
    }
  }

  request(turn: number, base: string | undefined, commit: Turn['commit'], worktree?: string): TurnDiffRequest | undefined {
    if (this.repoCommits && (!commit || !this.repoCommits.get(commit))) return
    return { turn, base, commit, cwd: this.repoCommits ? '.' : worktree }
  }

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
