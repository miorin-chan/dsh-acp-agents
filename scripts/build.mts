/**
 * Build this plugin's Host, Client entry, and on-demand settings chunk from
 * TypeScript sources.
 *
 *   src/host/index.ts              → index.js            ESM for the Host process
 *   src/client/index.ts(x)         → client.js           classic script for the Web module loader
 *   src/client/settings-chunk.ts   → client.settings.js  on-demand package-local settings chunk
 *   src/lib/*.ts                   → lib/*.js            private Host modules, when src/lib/ exists
 *
 * DSH serves classic scripts per plugin; its module loader runs the wrapper
 * factory lazily and provides `react` and the seeded platform modules from the
 * shell's frozen table. Everything else is inlined, so each Client artifact is
 * self-contained apart from those externals.
 *
 * Usage:
 *   node scripts/build.mjs           write all artifacts
 *   node scripts/build.mjs --check   fail when any artifact is stale
 *
 * esbuild is a development dependency. Git ignores the generated artifacts.
 * `--check` catches missing or stale local output.
 */

import type { BuildOptions, Plugin } from 'esbuild'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { build, transform } = require('esbuild') as typeof import('esbuild')

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CHECK = process.argv.includes('--check')
const pkg = JSON.parse(await readFile(resolve(ROOT, 'package.json'), 'utf8')) as { name: string }

/** Packages the Web shell seeds into its module table; every other import is bundled. */
const CLIENT_EXTERNAL = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/dsh-client-ui-primitives',
]

const HOST_EXTERNAL = ['node:*']
const SETTINGS_CHUNK_NAME = 'client.settings.js'

/** `src/host` imports `../lib/<name>.js`; the built `index.js` imports `./lib/<name>.js`. */
const HOST_MODULE_IMPORT = /^\.\.\/lib\/(.+\.js)$/

/** Matches `locale/<lang>.json` files bundled into Client artifacts. */
const LOCALE_JSON_PATH = /[/\\]locale[/\\][a-z]{2}\.json$/
const SESSION_STYLES_PATH = /[/\\]src[/\\]client[/\\]session-styles\.ts$/
const SETTINGS_PANEL_PATH = /[/\\]src[/\\]client[/\\]settings\.tsx$/
const SESSION_STYLES_RE = /export const SESSION_STYLES = `([\s\S]*)`\s*$/
const EXTRA_STYLES_RE = /const EXTRA_STYLES = `([\s\S]*?)`/

/** Keep the Host entry's private-module imports pointing at the built `lib/` modules. */
const hostModules: Plugin = {
  name: 'host-modules',
  setup(context) {
    context.onResolve({ filter: HOST_MODULE_IMPORT }, (args) => ({
      path: args.path.replace(HOST_MODULE_IMPORT, './lib/$1'),
      external: true,
    }))
  },
}

/**
 * Trim locale JSON files per target artifact:
 * - `'main'`: strip `meta` and `settings`, trim `command` to `{ hint, noAttachments, usage }`.
 * - `'single'`: strip `meta` and trim `command` to `{ hint, noAttachments, usage }`, keeping `settings`.
 * - `'settings'`: keep only `{ settings }`.
 */
function clientLocaleTrimPlugin(mode: 'single' | 'main' | 'settings'): Plugin {
  return {
    name: `client-locale-trim-${mode}`,
    setup(context) {
      context.onLoad({ filter: LOCALE_JSON_PATH }, async (args) => {
        const raw = JSON.parse(await readFile(args.path, 'utf8')) as Record<string, unknown>
        if (mode === 'settings') {
          const settingsOnly = raw.settings === undefined ? {} : { settings: raw.settings }
          return { contents: JSON.stringify(settingsOnly), loader: 'json' }
        }
        const trimmed: Record<string, unknown> = { ...raw }
        delete trimmed.meta
        if (mode === 'main') delete trimmed.settings
        if (trimmed.command !== null && typeof trimmed.command === 'object' && !Array.isArray(trimmed.command)) {
          const command = trimmed.command as Record<string, unknown>
          trimmed.command = {
            ...(command.hint === undefined ? {} : { hint: command.hint }),
            ...(command.noAttachments === undefined ? {} : { noAttachments: command.noAttachments }),
            ...(command.usage === undefined ? {} : { usage: command.usage }),
          }
        }
        return { contents: JSON.stringify(trimmed), loader: 'json' }
      })
    },
  }
}

/** Minify inline CSS template literals in `session-styles.ts` and `settings.tsx` at build time. */
const clientCssMinifyPlugin: Plugin = {
  name: 'client-css-minify',
  setup(context) {
    context.onLoad({ filter: SESSION_STYLES_PATH }, async (args) => {
      const source = await readFile(args.path, 'utf8')
      const match = SESSION_STYLES_RE.exec(source)
      if (!match) return null
      const minified = await transform(match[1], { loader: 'css', minify: true })
      return {
        contents: `export const SESSION_STYLES = ${JSON.stringify(minified.code)}`,
        loader: 'ts',
        resolveDir: dirname(args.path),
      }
    })
    context.onLoad({ filter: SETTINGS_PANEL_PATH }, async (args) => {
      const source = await readFile(args.path, 'utf8')
      const match = EXTRA_STYLES_RE.exec(source)
      if (!match) return null
      const minified = await transform(match[1], { loader: 'css', minify: true })
      const contents = source.replace(EXTRA_STYLES_RE, () => `const EXTRA_STYLES = ${JSON.stringify(minified.code)}`)
      return {
        contents,
        loader: 'tsx',
        resolveDir: dirname(args.path),
      }
    })
  },
}

/** Wrap the root Client bundle in DSH's module-loader envelope with chunk loader bridge. */
function clientEnvelope(code: string) {
  return `/**
 * ${pkg.name} browser half. Generated by scripts/build.mjs from src/client/;
 * do not edit by hand. React and the seeded platform modules come from the
 * host module table.
 */
window.__ModuleLoader__.load({
  id: '${pkg.name}',
  factory(require) {
    var __DSH_LOAD_SETTINGS__ = function() {
      if (typeof require.async !== 'function') {
        return Promise.reject(new Error('DSH module loader does not support require.async'));
      }
      return require.async('./${SETTINGS_CHUNK_NAME}');
    };
    var module = { exports: {} };
    var exports = module.exports;
${code}
    return module.exports;
  },
});
`
}

/** Wrap an on-demand package-local chunk in DSH's chunk envelope. */
function chunkEnvelope(chunk: string, code: string) {
  return `/** ${pkg.name} lazy chunk (${chunk}). Generated by scripts/build.mjs; do not edit by hand. */
window.__ModuleLoader__.load({
  id: '${pkg.name}',
  chunk: '${chunk}',
  factory(require) {
    var module = { exports: {} };
    var exports = module.exports;
${code}
    return module.exports;
  },
});
`
}

/** The first existing entry among `candidates`, resolved from the package root. */
function entryOf(candidates: string[]) {
  return candidates.map((name) => resolve(ROOT, name)).find((path) => existsSync(path))
}

/** Every `.ts` source under `dir`, as `/`-joined paths relative to it, sorted. */
async function sourcesOf(dir: string) {
  const found: string[] = []
  async function walk(prefix: string) {
    const entries = await readdir(resolve(dir, prefix), { withFileTypes: true })
    for (const entry of entries) {
      const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(path)
      } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
        found.push(path)
      }
    }
  }
  await walk('')
  return found.sort()
}

/**
 * Compile one module on its own, leaving every import specifier untouched.
 * Private modules keep their `./sibling.js` imports because the emitted tree
 * mirrors the source tree and the artifacts run from `lib/`.
 */
async function compileModule(entry: string, options: BuildOptions, banner: string) {
  const result = await build({
    entryPoints: [entry],
    bundle: false,
    write: false,
    banner: { js: banner },
    legalComments: 'none',
    logLevel: 'warning',
    ...options,
  })
  const file = result.outputFiles?.[0]
  if (!file) throw new Error(`No JavaScript output for ${entry}`)
  return file.text
}

async function compile(entry: string, options: BuildOptions, banner: string) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    banner: { js: banner },
    jsx: 'automatic',
    legalComments: 'none',
    logLevel: 'warning',
    ...options,
    metafile: true,
    write: false,
  })
  if (result.outputFiles.length !== 1) throw new Error(`Expected one JavaScript output for ${entry}`)
  if (options.platform === 'browser') {
    // esbuild also externalizes package subpaths. The shell only provides exact module IDs.
    for (const output of Object.values(result.metafile.outputs)) {
      for (const item of output.imports) {
        if (item.external && !CLIENT_EXTERNAL.includes(item.path)) throw new Error(`Unexpected Client import: ${item.path}`)
      }
    }
  }
  return result.outputFiles[0].text
}

const targets: { file: string, content: string }[] = []

const hostEntry = entryOf(['src/host/index.ts', 'src/host/index.tsx'])
if (hostEntry !== undefined) {
  const banner = `/** ${pkg.name} host half. Generated by scripts/build.mjs from src/host/; do not edit by hand. */`
  const code = await compile(hostEntry, {
    format: 'esm',
    platform: 'node',
    minify: false,
    external: HOST_EXTERNAL,
    plugins: [hostModules],
  }, banner)
  targets.push({ file: 'index.js', content: code })
}

const settingsChunkEntry = entryOf(['src/client/settings-chunk.ts', 'src/client/settings-chunk.tsx'])

const clientEntry = entryOf(['src/client/index.tsx', 'src/client/index.ts'])
if (clientEntry !== undefined) {
  // Without an output path esbuild rejects CSS imports instead of emitting an unused stylesheet.
  const code = await compile(clientEntry, {
    absWorkingDir: ROOT,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    external: CLIENT_EXTERNAL,
    minify: true,
    charset: 'utf8',
    plugins: [
      clientLocaleTrimPlugin(settingsChunkEntry !== undefined ? 'main' : 'single'),
      clientCssMinifyPlugin,
    ],
  }, '')
  targets.push({ file: 'client.js', content: clientEnvelope(code) })
}

if (settingsChunkEntry !== undefined) {
  const code = await compile(settingsChunkEntry, {
    absWorkingDir: ROOT,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    external: CLIENT_EXTERNAL,
    minify: true,
    charset: 'utf8',
    plugins: [clientLocaleTrimPlugin('settings'), clientCssMinifyPlugin],
  }, '')
  targets.push({ file: SETTINGS_CHUNK_NAME, content: chunkEnvelope(SETTINGS_CHUNK_NAME, code) })
}

// Private Host modules stay separate artifacts: tests and the published package
// import `lib/<name>.js` directly, so the Host bundle must not inline them away.
// The `hostModules` plugin above keeps the Host entry's `../lib/<name>.js`
// imports pointing at the emitted modules.
const moduleDir = resolve(ROOT, 'src/lib')
if (existsSync(moduleDir)) {
  for (const path of await sourcesOf(moduleDir)) {
    const banner = `/** ${pkg.name} host runtime module. Generated by scripts/build.mjs from src/lib/; do not edit by hand. */`
    const code = path === 'http-bridge.ts'
      ? await compile(resolve(moduleDir, path), {
        format: 'esm',
        platform: 'node',
        target: 'es2022',
        minify: false,
        external: HOST_EXTERNAL,
      }, banner)
      : await compileModule(resolve(moduleDir, path), { format: 'esm', platform: 'node', target: 'es2022' }, banner)
    targets.push({ file: `lib/${path.replace(/\.ts$/, '.js')}`, content: code })
  }
}

if (targets.length === 0) {
  console.error('no Host or Client entry under src/; nothing to build')
  process.exitCode = 1
}

let stale = false
for (const { file, content } of targets ?? []) {
  const output = resolve(ROOT, file)
  if (CHECK) {
    const current = existsSync(output) ? await readFile(output, 'utf8') : ''
    if (current !== content) {
      console.error(`${file} is stale; run \`node scripts/build.mjs\`.`)
      stale = true
    } else {
      console.log(`${file} is up to date.`)
    }
  } else {
    await mkdir(dirname(output), { recursive: true })
    await writeFile(output, content)
    console.log(`wrote ${file} (${(content.length / 1024).toFixed(1)} KiB)`)
  }
}
if (stale) process.exitCode = 1
