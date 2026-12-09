import { defineScript } from '../../fake-app-server/script'

export default defineScript({
  async onTurn(turn) {
    await turn.waitFor('start streaming')
    await turn.streamMessage((async function* () {
      yield 'Before '
      await turn.waitFor('while down')
      yield 'and during the gap.'
    })())
    await turn.streamMessage(['Saved entirely during the gap.'])
    await turn.waitFor('after refill')
    await turn.message('Live again.', 'final_answer')
  },
})
