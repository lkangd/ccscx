// A fake app-server script whose Turns take a moment: a plan, then a final message after ~1 s.
import { defineScript } from '../../fake-app-server/script'

export default defineScript({
  async onTurn(turn) {
    await turn.plan([{ step: 'Think it over', status: 'inProgress' }])
    await new Promise((r) => setTimeout(r, 1_000))
    await turn.message('Thought it over.', 'final_answer')
  },
})
