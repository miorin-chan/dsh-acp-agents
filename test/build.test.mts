import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('Client build accepts seeded modules, emits source maps, and rejects subpaths and stray CSS', t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-client-build-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'scripts'))
  mkdirSync(join(dir, 'src/client'), { recursive: true })
  copyFileSync(new URL('../scripts/build.mjs', import.meta.url), join(dir, 'scripts/build.mjs'))
  symlinkSync(realpathSync(new URL('../node_modules', import.meta.url)), join(dir, 'node_modules'), 'junction')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'acp-test' }))
  writeFileSync(join(dir, 'src/client/style.css'), '.notice { color: red }')
  const runBuild = (source: string) => {
    writeFileSync(join(dir, 'src/client/index.ts'), source)
    return spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: dir, encoding: 'utf8' })
  }

  const ui = '@deepseek-ai/dsh-client-ui-primitives'
  const result = runBuild(`export { Button } from '${ui}'`)
  assert.equal(result.status, 0, result.stderr)
  const output = join(dir, 'client.js')
  const original = readFileSync(output, 'utf8')
  assert.ok(original.includes(`require("${ui}")`))
  assert.ok(existsSync(join(dir, 'client.js.map')))
  for (const [source, error] of [
    [`export { Button } from '${ui}/client'`, /Unexpected Client import: @deepseek-ai\/dsh-client-ui-primitives\/client/],
    ["import './style.css'", /esbuild also wrote client\.css(?:\.map)?; DSH loads only client\.js/],
  ] as const) {
    const rejected = runBuild(source)
    assert.equal(rejected.status, 1)
    assert.match(rejected.stderr, error)
    assert.equal(readFileSync(output, 'utf8'), original)
  }
})

test('Client build loads CSS as text and splits extraLazyChunks with shared modules and source maps', t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-client-multichunk-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'scripts'))
  mkdirSync(join(dir, 'src/client'), { recursive: true })
  copyFileSync(new URL('../scripts/build.mjs', import.meta.url), join(dir, 'scripts/build.mjs'))
  symlinkSync(realpathSync(new URL('../node_modules', import.meta.url)), join(dir, 'node_modules'), 'junction')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'acp-split-test',
    dsh: {
      build: {
        clientTarget: 'es2022',
        clientLoader: { '.css': 'text' },
        lazyChunk: {
          entry: 'src/client/settings-chunk.ts',
          file: 'client.settings.js',
          global: '__DSH_LOAD_SETTINGS__',
        },
        extraLazyChunks: [
          {
            entry: 'src/client/extra-chunk.ts',
            file: 'client.extra.js',
            global: '__DSH_LOAD_EXTRA__',
          },
        ],
      },
    },
  }))
  writeFileSync(join(dir, 'src/client/core.css'), '.acp-root { display: flex; }')
  writeFileSync(join(dir, 'src/client/shared.ts'), 'export const SHARED_TOKEN = "SHARED_ONLY_ONCE"')
  writeFileSync(join(dir, 'src/client/settings-chunk.ts'), [
    "import { SHARED_TOKEN } from './shared.js'",
    'export const SETTINGS_VAL = `SETTINGS:${SHARED_TOKEN}`',
  ].join('\n'))
  writeFileSync(join(dir, 'src/client/extra-chunk.ts'), [
    "import { SHARED_TOKEN } from './shared.js'",
    'export const EXTRA_VAL = `EXTRA:${SHARED_TOKEN}`',
  ].join('\n'))
  writeFileSync(join(dir, 'src/client/index.ts'), [
    "import coreCss from './core.css'",
    "import { SHARED_TOKEN } from './shared.js'",
    'declare const __DSH_LOAD_SETTINGS__: () => Promise<unknown>',
    'declare const __DSH_LOAD_EXTRA__: () => Promise<unknown>',
    'export const main = { coreCss, SHARED_TOKEN, loadSettings: () => __DSH_LOAD_SETTINGS__(), loadExtra: () => __DSH_LOAD_EXTRA__() }',
  ].join('\n'))

  const result = spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: dir, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)

  const mainBundle = readFileSync(join(dir, 'client.js'), 'utf8')
  const settingsBundle = readFileSync(join(dir, 'client.settings.js'), 'utf8')
  const extraBundle = readFileSync(join(dir, 'client.extra.js'), 'utf8')
  assert.ok(mainBundle.includes('.acp-root { display: flex; }'))
  assert.ok(mainBundle.includes('require.async("./client.settings.js")'))
  assert.ok(mainBundle.includes('require.async("./client.extra.js")'))
  assert.equal(mainBundle.includes('SETTINGS_VAL'), false)
  assert.equal(mainBundle.includes('EXTRA_VAL'), false)
  assert.equal(settingsBundle.includes('SHARED_ONLY_ONCE'), false)
  assert.equal(extraBundle.includes('SHARED_ONLY_ONCE'), false)
  assert.ok(existsSync(join(dir, 'client.js.map')))
  assert.ok(existsSync(join(dir, 'client.settings.js.map')))
  assert.ok(existsSync(join(dir, 'client.extra.js.map')))
})
