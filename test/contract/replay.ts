// Replays a test:live scenario on the fake app-server and returns what went over the wire, with the
// temp paths replaced by placeholders as in a recorded transcript.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeHost } from '../live/host'
import type { Scenario } from '../live/scenarios'
import { LIVE_DEFAULTS } from '../live/setup'
import { envSecrets, parseTranscript, redact, type Transcript, type WireLine } from './transcript'

export async function replayScenario(s: Scenario, script = s.script): Promise<WireLine[]> {
  const h = await fakeHost({ script, ...LIVE_DEFAULTS })
  try {
    await s.run(h)
    return redact(h.wire, [...h.secrets, ...envSecrets(process.env)])
  } finally {
    await h.close()
  }
}

/** `test/fixtures/codex/<version>/`, where test:live writes and the contract test reads. */
export function transcriptDir(version: string): string {
  return fileURLToPath(new URL(`../fixtures/codex/${version}/`, import.meta.url))
}

/** The committed transcripts for a version, by scenario name. A failed live run's `*.failed.jsonl` is not one. */
export function committedTranscripts(version: string): Map<string, Transcript> {
  const dir = transcriptDir(version)
  const out = new Map<string, Transcript>()
  if (!existsSync(dir)) return out
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith('.jsonl') || f.endsWith('.failed.jsonl')) continue
    out.set(f.slice(0, -'.jsonl'.length), parseTranscript(readFileSync(join(dir, f), 'utf8')))
  }
  return out
}
