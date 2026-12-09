export type Segment = {
  text: string
  color?: 'suggestion' | 'warning' | 'error' | 'bashBorder' | 'diffAdded' | 'diffRemoved' | 'permission'
  dimColor?: boolean
  bold?: boolean
  italic?: boolean
}
export type Line = Segment[]

export function firstLine(text = '') {
  const newline = text.search(/[\r\n\u2028\u2029]/)
  return newline === -1 ? text : text.slice(0, newline)
}

export function diffLineStyle() {
  let inHunk = false
  return (line: string): Omit<Segment, 'text'> => {
    const hunk = line.startsWith('@@')
    if (line.startsWith('diff --git ')) inHunk = false
    if (hunk) inHunk = true
    const header = !inHunk && (line.startsWith('+++ ') || line.startsWith('--- '))
    const color = header ? undefined : line.startsWith('+') ? 'diffAdded' : line.startsWith('-') ? 'diffRemoved' : undefined
    return { color, dimColor: header || hunk, bold: header }
  }
}
