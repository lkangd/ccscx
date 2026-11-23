import { readFileSync } from 'node:fs'
import { defineConfig } from 'vitest/config'

// Tests run on the TypeScript sources, so the version esbuild embeds at build
// time is defined here the same way.
const pluginJson = JSON.parse(readFileSync(new URL('./plugin/.claude-plugin/plugin.json', import.meta.url), 'utf8')) as {
  version: string
}
const define = { __CCSCX_VERSION__: JSON.stringify(pluginJson.version) }

export default defineConfig({
  define,
  test: {
    projects: [
      {
        define,
        test: { name: 'unit', include: ['test/unit/**/*.test.ts'] },
      },
      {
        define,
        test: { name: 'integration', include: ['test/integration/**/*.test.ts'], testTimeout: 20_000 },
      },
      {
        define,
        test: {
          name: 'process',
          include: ['test/process/**/*.test.ts'],
          globalSetup: ['test/process/global-setup.ts'],
          testTimeout: 30_000,
        },
      },
    ],
  },
})
