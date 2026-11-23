// A fake app-server script for process tests: each Turn waits for the gate `go`, then finishes
// with the value it was released with.
import { defineScript } from '../../fake-app-server/script'

export default defineScript({
  async onTurn(turn) {
    const value = await turn.waitFor('go')
    await turn.message(`released with ${String(value)}`, 'final_answer')
  },
})
