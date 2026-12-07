// The commit message rules of spec §5.4.
import { describe, expect, it } from 'vitest'
import { cleanupCommitMessage, codexCommitMessage, manualCommitMessage, splitCommitSubject, subjectOf } from '../../src/task/commit'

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
  it('takes only a final Commit: line as metadata and leaves a 19k summary intact', () => {
    const summary = `Route guards\r\nCommit: an example in prose\r\n${'x'.repeat(19_000)}`
    const parsed = splitCommitSubject(`${summary}\r\n\r\nCommit: feat(rbac): guard routes\r\n`)
    expect(parsed).toEqual({ summary, subject: 'feat(rbac): guard routes' })
    expect(codexCommitMessage({ ...base, finalMessage: parsed.summary, subject: parsed.subject }).split('\n\nCcscx-Source:')[0]).toBe(
      `feat(rbac): guard routes\n\n${summary.slice(0, 2_000)}\n\nFull summary: ccscx show ${base.taskId} --verbose`,
    )
  })

  it('falls back to the first line without a Commit: line, keeping the summary and pointer', () => {
    expect(codexCommitMessage({ ...base, finalMessage: 'Fixed it. Details follow.\n\n# Notes\nkept' })).toBe(
      `Fixed it\n\nFixed it. Details follow.\n\n# Notes\nkept\n\nFull summary: ccscx show ${base.taskId} --verbose\n\n${TRAILERS}`,
    )
  })

  it('also links a one-line summary', () => {
    expect(codexCommitMessage({ ...base, finalMessage: 'Bumped the version' })).toBe(`Bumped the version\n\nBumped the version\n\nFull summary: ccscx show ${base.taskId} --verbose\n\n${TRAILERS}`)
  })

  it('caps the summary excerpt at 2,000 chars', () => {
    const msg = codexCommitMessage({ ...base, finalMessage: `Big change\n${'y'.repeat(10_000)}` })
    const body = msg.split('\n\n')[1]!
    expect(body.length).toBe(2_000)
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

describe('the manual-changes commit message', () => {
  it('is `Manual changes before turn <n>`, the files, then the manual trailers with the Turn', () => {
    expect(manualCommitMessage({ taskId: 'fix-login-k3f9', n: 3, files: [{ path: 'a.ts', added: 2, removed: 0 }] })).toBe(
      'Manual changes before turn 3\n\nFiles:\na.ts (+2 −0)\n\nCcscx-Source: manual\nCcscx-Task: fix-login-k3f9\nCcscx-Turn: 3\n',
    )
  })
})

describe('the cleanup commit message', () => {
  it('is `Changes at cleanup` with the cleanup trailers', () => {
    expect(cleanupCommitMessage({ taskId: 'fix-login-k3f9', files: [{ path: 'a.ts', added: 1, removed: 1 }] })).toBe(
      'Changes at cleanup\n\nFiles:\na.ts (+1 −1)\n\nCcscx-Source: cleanup\nCcscx-Task: fix-login-k3f9\n',
    )
  })

  it('says the hooks were skipped, in the subject and a trailer, for the forced commit', () => {
    expect(cleanupCommitMessage({ taskId: 'fix-login-k3f9', files: [], hooksSkipped: true })).toBe(
      'WIP (hooks skipped): changes at cleanup\n\nCcscx-Source: cleanup\nCcscx-Task: fix-login-k3f9\nCcscx-Hooks: skipped\n',
    )
  })
})
