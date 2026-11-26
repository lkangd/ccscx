// Task ids (spec §5.1): `<slug of the first 3 words of the title>-<4 random chars>`, e.g. fix-login-k3f9.
import { randomInt } from 'node:crypto'

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'

export function titleSlug(title: string): string {
  const words = title
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .split(/[\s-]+/)
    .filter(Boolean)
  return words.slice(0, 3).join('-') || 'task'
}

export function newTaskId(title: string, random: (n: number) => number = randomInt): string {
  let suffix = ''
  for (let i = 0; i < 4; i++) suffix += ALPHABET[random(ALPHABET.length)]
  return `${titleSlug(title)}-${suffix}`
}

/** A Task's branch (spec §5.1). */
export function taskBranch(id: string): string {
  return `ccscx/${id}`
}
