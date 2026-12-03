// The temp-dir writable roots of Codex's workspace-write sandbox (spec §4.3, ticket 20): /tmp and
// $TMPDIR are writable unless excluded, and Codex only protects a `.git` directly under a writable
// root, so a repo below either would have its hooks and config writable from a Task.
import { realpathSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { tmpExclusions } from '../../src/task/sandbox'

const slashTmp = realpathSync('/tmp') // /private/tmp on macOS

describe('tmpExclusions', () => {
  it('keeps /tmp and $TMPDIR writable for a repo outside both', () => {
    expect(tmpExclusions(['/Users/me/src/app/.git', '/Users/me/src/app'], { TMPDIR: '/var/folders/x/T/' })).toEqual({
      excludeSlashTmp: false,
      excludeTmpdirEnvVar: false,
    })
  })

  it('takes /tmp away when the repo is below it, through the /tmp alias too', () => {
    expect(tmpExclusions([`${slashTmp}/accept/.git`], { TMPDIR: '/var/folders/x/T/' })).toEqual({ excludeSlashTmp: true, excludeTmpdirEnvVar: false })
    expect(tmpExclusions(['/tmp/accept/.git'], {})).toEqual({ excludeSlashTmp: true, excludeTmpdirEnvVar: false })
  })

  it('takes $TMPDIR away when the repo is below it', () => {
    expect(tmpExclusions(['/var/folders/x/T/repo/.git'], { TMPDIR: '/var/folders/x/T/' })).toEqual({ excludeSlashTmp: false, excludeTmpdirEnvVar: true })
  })

  it('matches whole path components only', () => {
    expect(tmpExclusions(['/tmpfoo/repo/.git', '/var/folders/x/Tother/.git'], { TMPDIR: '/var/folders/x/T' })).toEqual({
      excludeSlashTmp: false,
      excludeTmpdirEnvVar: false,
    })
  })
})
