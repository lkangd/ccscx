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
        test: { name: 'integration', include: ['test/integration/**/*.test.ts'], setupFiles: ['test/helpers/isolated-claude-settings.ts'], testTimeout: 60_000 },
      },
      {
        define,
        test: {
          name: 'process',
          env: { CLAUDE_CONFIG_DIR: '/dev/null/ccscx-test' },
          include: ['test/process/**/*.test.ts'],
          globalSetup: ['test/process/global-setup.ts'],
          testTimeout: 90_000,
        },
      },
      {
        // Opt-in (npm run test:probe): downloads the real pinned Codex. Not part of `npm test`.
        define,
        test: { name: 'probe', include: ['test/probe/**/*.test.ts'], testTimeout: 120_000, hookTimeout: 600_000 },
      },
      {
        // Opt-in and local only (CCSCX_LIVE=1 npm run test:live): real Codex Turns, real quota. Never in `npm test` or CI.
        define,
        test: { name: 'live', include: ['test/live/**/*.test.ts'], testTimeout: 600_000, hookTimeout: 600_000 },
      },
    ],
  },
})
