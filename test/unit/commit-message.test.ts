// The commit message rules of spec §5.4.
import { describe, expect, it } from 'vitest'
import { codexCommitMessage, subjectOf } from '../../src/task/commit'

const base = { taskId: 'fix-login-k3f9', n: 2, outcome: 'completed' as const, codexSessionId: 'sess-1', plan: [], files: [] }
const TRAILERS = 'Ccscx-Source: codex\nCcscx-Task: fix-login-k3f9\nCcscx-Turn: 2\nCcscx-Outcome: completed\nCodex-Session: sess-1\n'

describe('the commit subject', () => {
  it('is the first sentence of the first line, without its full stop', () => {
    expect(subjectOf('Fixed the loop. Then added tests.\nMore.')).toBe('Fixed the loop')
  })

  it('keeps a question or exclamation mark', () => {
    expect(subjectOf('Is it fixed? Yes.')).toBe('Is it fixed?')
  })

  it('strips markdown: headings, list markers, emphasis, code and links', () => {
    expect(subjectOf('## **Fix** the `next` param in [login](https://x.invalid/a)')).toBe('Fix the next param in login')
    expect(subjectOf('- *Renamed* the helper')).toBe('Renamed the helper')
    expect(subjectOf('1. Moved snake_case_names around')).toBe('Moved snake_case_names around')
  })

  it('skips blank and markdown-only lines', () => {
    expect(subjectOf('\n\n---\n\nUpdated the docs')).toBe('Updated the docs')
    expect(subjectOf('```\n**')).toBeNull()
    expect(subjectOf('\n   \nUpdated the docs')).toBe('Updated the docs')
  })

  it('is at most 72 characters, cut at a word', () => {
    const s = subjectOf('Rewrote the session refresh logic so that expired tokens are renewed before every request is sent')!
    expect(s.length).toBeLessThanOrEqual(72)
    expect(s).toBe('Rewrote the session refresh logic so that expired tokens are renewed…')
  })
})

describe('the Codex commit message', () => {
  it('is subject, the whole final message as body, then the trailers', () => {
    expect(codexCommitMessage({ ...base, finalMessage: 'Fixed it. Details follow.\n\n# Notes\nkept' })).toBe(
      `Fixed it\n\nFixed it. Details follow.\n\n# Notes\nkept\n\n${TRAILERS}`,
    )
  })

  it('has no body when the final message is just the subject', () => {
    expect(codexCommitMessage({ ...base, finalMessage: 'Bumped the version' })).toBe(`Bumped the version\n\n${TRAILERS}`)
  })

  it('caps the body at about 4k chars', () => {
    const msg = codexCommitMessage({ ...base, finalMessage: `Big change\n${'y'.repeat(10_000)}` })
    const body = msg.split('\n\n')[1]!
    expect(body.length).toBeLessThan(4_200)
    expect(body.startsWith('Big change')).toBe(true)
  })

  it('without a final message is WIP: turn <n> <outcome>, with the plan and the files', () => {
    expect(
      codexCommitMessage({
        ...base,
        outcome: 'interrupted (requested)',
        finalMessage: null,
        plan: [{ step: 'Read', status: 'completed' }],
        files: [{ path: 'a.ts', added: 3, removed: 1 }],
      }),
    ).toBe(
      'WIP: turn 2 interrupted (requested)\n\nPlan:\n✓ Read\n\nFiles:\na.ts (+3 −1)\n\n' + TRAILERS.replace('completed', 'interrupted (requested)'),
    )
  })
})
