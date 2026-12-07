import { rmSync } from 'node:fs'
import { expect, it } from 'vitest'
import { recentSubjects } from '../../src/task/git'
import { DYNAMIC_TOOLS, firstTurnText, hookFixText } from '../../src/task/prompt'
import { git, tempDir } from '../helpers/git'

it('declares an optional urgency flag and explains when to use it', () => {
  const tool = DYNAMIC_TOOLS.find((entry) => entry.name === 'notify')!
  expect(tool.description).toContain('before your turn ends')
  expect(tool).toMatchObject({ inputSchema: { properties: { needsPlanner: { type: 'boolean', default: false } }, required: ['message'] } })
  expect(DYNAMIC_TOOLS).toMatchSnapshot()
})

it('gives both prompts the reporting rule next to their commit instructions', () => {
  for (const prompt of [firstTurnText('Do it', { branch: 'task', sharedPaths: [], subjects: [] }),
    hookFixText({ hook: null, output: '', timedOut: false, attempt: 1, of: 2, subjects: [] })]) {
    expect(prompt).toMatch(/outcomes, decisions, deviations.*open risks.*check or decide/i)
    expect(prompt).toMatch(/temporary scripts, environment workarounds, retries.*removed scratch files/i)
    expect(prompt).toMatchSnapshot()
  }
})

it('shows the five most recent non-merge subjects from the selected base in both prompts', async () => {
  const cwd = tempDir('ccscx-style-')
  try {
    git(cwd, 'init', '-q', '-b', 'main')
    const commit = (subject: string) => git(cwd, 'commit', '--allow-empty', '-m', subject)
    commit('oldest subject')
    git(cwd, 'checkout', '-qb', 'side')
    commit('subject 1')
    git(cwd, 'checkout', 'main')
    git(cwd, 'merge', '--no-ff', 'side', '-m', 'merge subject')
    for (const index of [2, 3, 4, 5]) commit(`subject ${index}`)
    const base = git(cwd, 'rev-parse', 'HEAD')
    commit('not in base')
    const subjects = await recentSubjects({ baseCommit: base, path: cwd }, process.env)
    expect(subjects).toEqual(['subject 5', 'subject 4', 'subject 3', 'subject 2', 'subject 1'])
    for (const prompt of [firstTurnText('Do it', { branch: 'task', sharedPaths: [], subjects }),
      hookFixText({ hook: null, output: '', timedOut: false, attempt: 1, of: 2, subjects })]) {
      expect(prompt).toContain('Commit: <subject>')
      for (const subject of subjects) expect(prompt).toContain(subject)
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
