// Keeping the fake honest (spec §13.3). The committed test:live transcripts are what the real
// pinned Codex did; each must validate against the committed schema, and each scenario's fake
// script must still produce the same contract (test/contract/transcript.ts). Every scenario is
// also replayed on the fake whether or not it has a transcript yet, and what both sides sent must
// validate too, so a fake or ccscx message the real protocol wouldn't accept fails here.
import { readFileSync, writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { CODEX_VERSION } from '../../src/codex/pin'
import { committedTranscripts, replayScenario, transcriptDir } from '../contract/replay'
import { loadCodexSchema } from '../contract/schema'
import { contractDiff, parseTranscript, serializeTranscript } from '../contract/transcript'
import { defineScript } from '../fake-app-server/fake'
import { type Scenario, SCENARIOS } from '../live/scenarios'
import { LIVE_DEFAULTS } from '../live/setup'

const schema = loadCodexSchema(CODEX_VERSION)
const transcripts = committedTranscripts(CODEX_VERSION)
const where = transcriptDir(CODEX_VERSION).replace(/^.*?(test\/fixtures\/)/, '$1')

describe('the test:live scenarios replayed on the fake app-server', () => {
  for (const s of SCENARIOS) {
    it(`${s.name}: ${s.summary}; every message validates against the schema`, async () => {
      const wire = await replayScenario(s)
      expect(schema.checkLines(wire)).toEqual([])
    })
  }
})

describe(`committed transcripts for Codex ${CODEX_VERSION} (${where})`, () => {
  if (transcripts.size === 0) {
    it.skip(`0 transcripts committed: nothing to check yet. Record them with CCSCX_LIVE=1 npm run test:live`, () => {})
    return
  }

  it('cover all 7 scenarios, and only those', () => {
    expect([...transcripts.keys()].sort()).toEqual(SCENARIOS.map((s) => s.name).sort())
  })

  for (const [name, t] of transcripts) {
    const scenario = SCENARIOS.find((s) => s.name === name)
    it(`${name}: was recorded on the pin and validates against the schema`, () => {
      expect(t.header.codexVersion).toBe(CODEX_VERSION)
      expect(schema.checkLines(t.lines)).toEqual([])
    })
    it.runIf(scenario)(`${name}: the fake script still matches it`, async () => {
      const diff = contractDiff(t.lines, await replayScenario(scenario!))
      expect(diff, `${diff}\n\nChange the fake script in test/live/scenarios.ts until it matches; never edit the transcript.`).toBeNull()
    })
  }
})

// The check itself, on a small synthetic transcript (recorded from the fake, not from Codex): it
// passes for the script that made it, and fails, with the difference, once the script drifts.
describe('the contract check, on a synthetic transcript', () => {
  const fixture = new URL('../contract/fixtures/synthetic-one-turn.jsonl', import.meta.url)
  const synthetic: Scenario = {
    name: 'synthetic-one-turn',
    summary: 'one Turn that only answers',
    script: defineScript({
      async onTurn(turn) {
        await turn.message('Nothing to change.', 'final_answer')
      },
    }),
    async run(h) {
      const task = await h.launch({ title: 'Synthetic', prompt: 'Say that nothing needs changing.' })
      await h.until('Turn 1 to end', () => h.doc(task).turns[0]?.outcome != null && h.doc(task).status === 'idle', task)
    },
  }

  // To re-record it after ccscx changes what it sends: CCSCX_REWRITE_SYNTHETIC=1 npx vitest run test/integration/codex-contract.test.ts
  it.runIf(process.env.CCSCX_REWRITE_SYNTHETIC === '1')('(re)records the fixture', async () => {
    const header = { scenario: synthetic.name, codexVersion: CODEX_VERSION, ...LIVE_DEFAULTS, recordedAt: new Date().toISOString(), note: 'synthetic: recorded from the fake app-server, not from Codex' }
    writeFileSync(fixture, serializeTranscript(header, await replayScenario(synthetic)))
  })

  it('the fixture validates against the schema', () => {
    expect(schema.checkLines(parseTranscript(readFileSync(fixture, 'utf8')).lines)).toEqual([])
  })

  it('passes for the script that made it', async () => {
    const t = parseTranscript(readFileSync(fixture, 'utf8'))
    expect(contractDiff(t.lines, await replayScenario(synthetic))).toBeNull()
  })

  it('fails, showing where, once the fake script stops matching', async () => {
    const t = parseTranscript(readFileSync(fixture, 'utf8'))
    const drifted = defineScript({
      async onTurn(turn) {
        await turn.command('ls', { output: 'README.md\n' })
        await turn.message('Nothing to change.', 'final_answer')
      },
    })
    expect(contractDiff(t.lines, await replayScenario(synthetic, drifted))).toBe(
      [
        'the fake replay does not match the transcript (- transcript only, + fake only):',
        '  ← item/completed userMessage',
        '+ ← item/completed commandExecution',
        '  ← item/completed agentMessage',
      ].join('\n'),
    )
  })
})
