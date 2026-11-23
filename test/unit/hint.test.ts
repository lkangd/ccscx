// Hints name the call that gets past an error: tool form over MCP, a command on the CLI (spec §7.1, §12).
import { describe, expect, it } from 'vitest'
import { cliHint, toolHint } from '../../src/commands/hint'

describe('hints', () => {
  it('render as tool calls for the MCP server', () => {
    expect(toolHint([{ call: 'status' }, ' lists every Task'])).toBe('status() lists every Task')
    expect(toolHint([{ call: 'queue', args: { task: 'x-1', resume: true } }])).toBe('queue(task=x-1, resume=true)')
    expect(toolHint([{ call: 'attach', args: { task: 'x-1' } }, ' takes it over first'])).toBe('attach(task=x-1) takes it over first')
    expect(toolHint(undefined)).toBeUndefined()
  })

  it('render as CLI commands, with status split into list and show', () => {
    expect(cliHint([{ call: 'status' }, ' lists every Task'])).toBe('ccscx list lists every Task')
    expect(cliHint([{ call: 'status', args: { task: 'x-1' } }])).toBe('ccscx show x-1')
    expect(cliHint([{ call: 'queue', args: { task: 'x-1', resume: true } }])).toBe('ccscx queue x-1 --resume')
    expect(cliHint([{ call: 'cleanup', args: { task: 'x-1', deleteBranch: true } }])).toBe('ccscx cleanup x-1 --delete-branch')
    expect(cliHint([{ call: 'send', args: { task: 'x-1', prompt: '…' } }])).toBe('ccscx send x-1 …')
  })

  it('keep the tool form for a tool with no CLI twin', () => {
    expect(cliHint([{ call: 'attach', args: { task: 'x-1' } }])).toBe('attach(task=x-1)')
  })
})
