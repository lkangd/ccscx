import type { EngineInterface, On, RenderElement, RenderSurface } from 'claude-code'

const paneId = 'ccscx-tasks'

function openPane($: EngineInterface, focus?: true) {
  return $.ui.open({ id: paneId, title: 'CCSCX', backgroundColor: 'transparent', focus })
}

function paneButtons() {
  const actions = new Map<string, () => unknown>()
  return {
    bind(key: string, action: () => unknown) {
      actions.set(key, action)
      return action
    },
    get: (key: string) => actions.get(key),
  }
}

export function register(on: On) {
  const rendered = new Map<RenderSurface, { tree: RenderElement; buttons: ReturnType<typeof paneButtons> }>()

  on('session.start', async ($, event, next) => {
    await $.command.register({ name: 'ccscx-tasks', description: 'Open the CCSCX Task pane' })
    if ((await $.ui.panes()).some((pane) => pane.id === paneId)) await openPane($)
    return next(event)
  })

  on('command.run', { command: 'ccscx-tasks' }, async ($) => {
    await openPane($, true)
    return {}
  })

  on('ui.press', { component: 'Pane', requestId: paneId }, async ($, event, next) => {
    let pressed
    try {
      pressed = await next(event)
    } catch (error) {
      const action = rendered.get(event.surface)?.buttons.get(event.element)
      if (!action) throw error
      await action()
      pressed = { element: event.element }
    }

    if (event.surface === 'terminal') {
      const pane = (await $.ui.panes()).find((pane) => pane.id === paneId)
      if (pane?.isShown && !pane.isFocused) await openPane($, true)
    }
    return pressed
  })

  on('ui.render', { component: 'Pane', requestId: paneId }, ($, event) => {
    const cached = rendered.get(event.surface)
    if (cached) return cached.tree

    const { Box, Text } = $.ui.resolve(event)
    const buttons = paneButtons()
    const tree = (
      <Box flexDirection="column">
        <Text dimColor>0 Tasks</Text>
        <Box flexDirection="column" paddingY={1}>
          <Text>No Tasks owned by this session.</Text>
        </Box>
      </Box>
    )
    rendered.set(event.surface, { tree, buttons })
    return tree
  })
}
