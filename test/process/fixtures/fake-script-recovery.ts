// A fake app-server script for the crash tests: each Turn writes `turn-<n>.txt`, then does what
// its prompt asks for: `UNSHARE` calls unshare on `cache`, `ASK` asks and uses the reply, `WAIT`
// waits for the gate `go<n>` (released over the control socket). It ends with a final message.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineScript, textOf } from '../../fake-app-server/script'

export default defineScript({
  async onTurn(turn) {
    const n = turn.turnIndex + 1
    writeFileSync(join(turn.cwd, `turn-${n}.txt`), `turn ${n}\n`)
    if (turn.text.includes('UNSHARE')) await turn.callTool('unshare', { path: 'cache' })
    let told = ''
    if (turn.text.includes('ASK')) told = ` Told: ${textOf(await turn.callTool('ask', { question: 'Which way?' }))}.`
    if (turn.text.includes('WAIT')) await turn.waitFor(`go${n}`)
    await turn.message(`Turn ${n} done.${told}`, 'final_answer')
  },
})
