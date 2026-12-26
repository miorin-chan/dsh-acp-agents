import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('Client build accepts seeded modules and rejects subpaths and unhandled CSS before writing', t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-client-build-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'scripts'))
  mkdirSync(join(dir, 'src/client'), { recursive: true })
  copyFileSync(new URL('../scripts/build.mjs', import.meta.url), join(dir, 'scripts/build.mjs'))
  symlinkSync(realpathSync(new URL('../node_modules', import.meta.url)), join(dir, 'node_modules'), 'junction')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'acp-test' }))
  writeFileSync(join(dir, 'src/client/style.css'), '.notice { color: red }')
  const build = (source: string) => {
    writeFileSync(join(dir, 'src/client/index.ts'), source)
    return spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: dir, encoding: 'utf8' })
  }

  const ui = '@deepseek-ai/dsh-client-ui-primitives'
  const result = build(`export { Button } from '${ui}'`)
  assert.equal(result.status, 0, result.stderr)
  const output = join(dir, 'client.js')
  const original = readFileSync(output, 'utf8')
  assert.ok(original.includes(`require("${ui}")`))
  for (const [source, error] of [
    [`export { Button } from '${ui}/client'`, /Unexpected Client import: @deepseek-ai\/dsh-client-ui-primitives\/client/],
    ["import './style.css'", /Cannot import .*style\.css.*without an output path/],
  ] as const) {
    const rejected = build(source)
    assert.equal(rejected.status, 1)
    assert.match(rejected.stderr, error)
    assert.equal(readFileSync(output, 'utf8'), original)
  }
})

test('Client build trims host-only locale keys while preserving client keys and seeded imports', t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-client-locale-trim-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'scripts'))
  mkdirSync(join(dir, 'locale'))
  mkdirSync(join(dir, 'src/client'), { recursive: true })
  copyFileSync(new URL('../scripts/build.mjs', import.meta.url), join(dir, 'scripts/build.mjs'))
  symlinkSync(realpathSync(new URL('../node_modules', import.meta.url)), join(dir, 'node_modules'), 'junction')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'acp-locale-test' }))
  writeFileSync(join(dir, 'locale/en.json'), JSON.stringify({
    meta: { title: 'HOST_META_TITLE', description: 'HOST_META_DESC', detail: 'HOST_META_DETAIL' },
    activity: { heading: 'CLIENT_ACTIVITY_HEADING' },
    commandMenu: { title: 'CLIENT_CMD_MENU_TITLE' },
    command: {
      hint: 'CLIENT_CMD_HINT',
      noAttachments: 'CLIENT_CMD_NO_ATTACH',
      usage: 'CLIENT_CMD_USAGE',
      description: 'HOST_CMD_DESC',
      context: 'HOST_CMD_CONTEXT',
      subcommands: 'HOST_CMD_SUBCOMMANDS',
    },
    session: { navLabel: 'CLIENT_SESSION_NAV' },
    settings: { settingsHeading: 'CLIENT_SETTINGS_HEADING' },
  }))
  writeFileSync(join(dir, 'src/client/index.ts'), [
    "import { Button } from '@deepseek-ai/dsh-client-ui-primitives'",
    "import en from '../../locale/en.json' with { type: 'json' }",
    'export { Button, en }',
  ].join('\n'))

  const result = spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: dir, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const bundle = readFileSync(join(dir, 'client.js'), 'utf8')
  assert.ok(bundle.includes('require("@deepseek-ai/dsh-client-ui-primitives")'))
  for (const kept of [
    'CLIENT_ACTIVITY_HEADING',
    'CLIENT_CMD_MENU_TITLE',
    'CLIENT_CMD_HINT',
    'CLIENT_CMD_NO_ATTACH',
    'CLIENT_CMD_USAGE',
    'CLIENT_SESSION_NAV',
    'CLIENT_SETTINGS_HEADING',
  ]) {
    assert.ok(bundle.includes(kept), `expected client string ${kept} in bundle`)
  }
  for (const stripped of [
    'HOST_META_TITLE',
    'HOST_META_DESC',
    'HOST_META_DETAIL',
    'HOST_CMD_DESC',
    'HOST_CMD_CONTEXT',
    'HOST_CMD_SUBCOMMANDS',
  ]) {
    assert.equal(bundle.includes(stripped), false, `expected host-only string ${stripped} to be trimmed`)
  }
})

test('Client build splits settings chunk and minifies inline CSS when settings-chunk entry exists', t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-client-settings-chunk-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'scripts'))
  mkdirSync(join(dir, 'locale'))
  mkdirSync(join(dir, 'src/client'), { recursive: true })
  copyFileSync(new URL('../scripts/build.mjs', import.meta.url), join(dir, 'scripts/build.mjs'))
  symlinkSync(realpathSync(new URL('../node_modules', import.meta.url)), join(dir, 'node_modules'), 'junction')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'acp-split-test' }))
  writeFileSync(join(dir, 'locale/en.json'), JSON.stringify({
    meta: { title: 'HOST_META_TITLE' },
    activity: { heading: 'CLIENT_ACTIVITY_HEADING' },
    commandMenu: { title: 'CLIENT_CMD_MENU_TITLE' },
    command: {
      hint: 'CLIENT_CMD_HINT',
      noAttachments: 'CLIENT_CMD_NO_ATTACH',
      usage: 'CLIENT_CMD_USAGE',
      description: 'HOST_CMD_DESC',
    },
    session: { navLabel: 'CLIENT_SESSION_NAV' },
    settings: { settingsHeading: 'CLIENT_SETTINGS_HEADING' },
  }))
  writeFileSync(join(dir, 'src/client/session-styles.ts'), [
    'export const SESSION_STYLES = `',
    '/* SECRET_CSS_COMMENT */',
    '.acp-root { color: #ff0000; display: flex; }',
    '`',
  ].join('\n'))
  writeFileSync(join(dir, 'src/client/settings.tsx'), [
    'const EXTRA_STYLES = `',
    '/* SETTINGS_CSS_COMMENT */',
    '.acp-extra { padding: 4px 4px; }',
    '`',
    'export function renderExtra() { return EXTRA_STYLES }',
  ].join('\n'))
  writeFileSync(join(dir, 'src/client/settings-chunk.ts'), [
    "import en from '../../locale/en.json' with { type: 'json' }",
    "export { renderExtra } from './settings.js'",
    'export const settingsLabels = en.settings',
  ].join('\n'))
  writeFileSync(join(dir, 'src/client/index.ts'), [
    "import en from '../../locale/en.json' with { type: 'json' }",
    "import { SESSION_STYLES } from './session-styles.js'",
    'export { en, SESSION_STYLES }',
  ].join('\n'))

  const result = spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: dir, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)

  const mainBundle = readFileSync(join(dir, 'client.js'), 'utf8')
  const settingsBundle = readFileSync(join(dir, 'client.settings.js'), 'utf8')
  assert.ok(mainBundle.includes("require.async('./client.settings.js')"))
  assert.equal(mainBundle.includes('CLIENT_SETTINGS_HEADING'), false)
  assert.equal(mainBundle.includes('SECRET_CSS_COMMENT'), false)
  assert.ok(mainBundle.includes('.acp-root{color:red;display:flex}'))
  assert.ok(mainBundle.includes('CLIENT_ACTIVITY_HEADING'))

  assert.ok(settingsBundle.includes("chunk: 'client.settings.js'"))
  assert.ok(settingsBundle.includes('CLIENT_SETTINGS_HEADING'))
  assert.equal(settingsBundle.includes('SETTINGS_CSS_COMMENT'), false)
  assert.ok(settingsBundle.includes('.acp-extra{padding:4px}'))
  assert.equal(settingsBundle.includes('CLIENT_ACTIVITY_HEADING'), false)
  assert.equal(settingsBundle.includes('HOST_META_TITLE'), false)
})
