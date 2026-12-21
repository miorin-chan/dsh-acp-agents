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
