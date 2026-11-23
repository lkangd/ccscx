import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'
import { VERSION } from '../../src/version'

/** The built bundle. Process-tier tests get a fresh build from their global setup. */
export const bundlePath = fileURLToPath(new URL('../../plugin/dist/ccscx.js', import.meta.url))

export type RunResult = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }

/** Runs `node <script> ...args` to completion and collects its output. */
export function runNode(
  script: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; cwd?: string; input?: string } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d))
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d))
    child.on('error', reject)
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }))
    child.stdin.end(opts.input ?? '')
  })
}

/**
 * Every module specifier a JS file loads: `require("x")`, `import ... from "x"`, `import "x"`, and
 * `import("x")`. `dynamicImports` counts every `import(` call, whatever its argument.
 */
export function moduleReferences(code: string): { specifiers: string[]; dynamicImports: number } {
  const specifiers: string[] = []
  const patterns = [
    /\brequire\(\s*(["'])([^"']+)\1\s*\)/g,
    /\bimport\s*\(\s*(["'])([^"']+)\1\s*\)/g,
    /\b(?:import|export)\s[^"';]*?\bfrom\s*(["'])([^"']+)\1/g,
    /\bimport\s*(["'])([^"']+)\1/g,
  ]
  const found: { at: number; spec: string }[] = []
  for (const re of patterns) for (const m of code.matchAll(re)) found.push({ at: m.index, spec: m[2]! })
  found.sort((a, b) => a.at - b.at)
  for (const f of found) specifiers.push(f.spec)
  const dynamicImports = [...code.matchAll(/\bimport\s*\(/g)].length
  return { specifiers, dynamicImports }
}

const scriptCache = new Map<string, Promise<string>>()

/**
 * Bundles a TypeScript entry (a test fixture or a test bin) into a temp CommonJS file the way the
 * real bundle is built, and returns its path, so process tests can run it with `runNode`.
 */
export function bundleScript(entry: string): Promise<string> {
  let p = scriptCache.get(entry)
  if (!p) {
    p = (async () => {
      const outfile = join(mkdtempSync(join(tmpdir(), 'ccscx-script-')), `${basename(entry, '.ts')}.cjs`)
      await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        platform: 'node',
        target: 'node22',
        format: 'cjs',
        outfile,
        define: { __CCSCX_VERSION__: JSON.stringify(VERSION) },
        logLevel: 'warning',
      })
      return outfile
    })()
    scriptCache.set(entry, p)
  }
  return p
}

/** Runs the built bundle `node plugin/dist/ccscx.js ...args`. */
export function runBundle(args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string; input?: string } = {}) {
  return runNode(bundlePath, args, opts)
}
