import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { ACP_PRESETS, AcpError, spawnAcpChild } from '../lib/acp-client.js'

const cwd = 'D:\\工作区 with spaces'
const nodeDir = 'C:\\Program Files\\nodejs'
const binDir = 'C:\\Users\\测试 User\\npm'
const node = `${nodeDir}\\node.exe`
const npmBin = `${nodeDir}\\node_modules\\npm\\bin`
const args = ['', 'two words', '中文', '"quoted"', 'C:\\trailing slash\\', '%PATH%', '!x!', 'a&b|c<d>e^f(g)']

// The test stops at the same managed spawn boundary as a real ACP launch.
function windows(t: TestContext, files: Record<string, string>) {
  t.mock.property(process, 'platform', 'win32')
  t.mock.property(process, 'env', { PATH: nodeDir })
  const contents = new Map(Object.entries(files).map(([name, text]) => [name.toLowerCase(), text]))
  const read = (file: string) => {
    const text = contents.get(file.toLowerCase())
    if (text === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    return text
  }
  t.mock.method(fs, 'stat', async (file: string) => ({ isFile: () => true, size: read(file).length }))
  t.mock.method(fs, 'readFile', async (file: string) => read(file))
  const launches: string[][] = []
  const controller = new AbortController()
  async function run(command: string, env: Record<string, string> = {}, argv: readonly string[] = args) {
    await spawnAcpChild({
      signal: controller.signal,
      command, args: argv, cwd, env, disposeGraceMs: 100,
      spawn(spec: { cwd: string; env: Readonly<Record<string, string>>; argv: readonly string[] }) {
        assert.equal(spec.cwd, cwd)
        assert.deepEqual(spec.env, env)
        launches.push([...spec.argv])
        return { stdin: new PassThrough(), stdout: new PassThrough() } as never
      },
    })
    return launches.at(-1)
  }
  return { run, launches, controller }
}

const header = '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n'
function nodeShim(target: string, modern = false): string {
  const pathExt = 'SET PATHEXT=%PATHEXT:;.JS;=;%'
  return header + [
    '', 'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"',
    modern ? '' : `  ${pathExt}`, ')', '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & '
      + (modern ? `${pathExt} & ` : '') + `"%_prog%"  "%dp0%\\${target}" %*`, '',
  ].join('\r\n')
}

test('Windows launches both built-in npx profiles and an explicit npm.cmd via the installed Node CLI', async t => {
  const { run } = windows(t, {
    [node]: '', [`${nodeDir}\\npx.cmd`]: '', [`${npmBin}\\npx-cli.js`]: '',
    [`${nodeDir}\\npm.cmd`]: '', [`${npmBin}\\npm-cli.js`]: '',
  })
  for (const profile of ACP_PRESETS.filter(p => p.id === 'codex' || p.id === 'claude')) {
    assert.deepEqual(await run(profile.command, {}, profile.args), [node, `${npmBin}\\npx-cli.js`, ...profile.args])
  }
  assert.deepEqual(await run(`${nodeDir}\\NPM.CMD`, { Path: '' }), [node, `${npmBin}\\npm-cli.js`, ...args])
})

test('Windows resolves a global npm shim using the last case-insensitive PATH override and preserves argv', async t => {
  const target = 'node_modules\\@scope\\agent\\bin\\custom agent.mjs'
  const { run } = windows(t, {
    [node]: '', [`${binDir}\\agent.cmd`]: nodeShim(target), [`${binDir}\\${target}`]: '',
    [`${nodeDir}\\agent.cmd`]: 'unsupported',
  })
  assert.deepEqual(await run('agent', { PATH: nodeDir, Path: `"${binDir}";${nodeDir}` }), [node, `${binDir}\\${target}`, ...args])
})

test('Windows supports local .bin shims and native npm targets without a shell', async t => {
  const dir = `${cwd}\\node_modules`
  const { run } = windows(t, {
    [node]: '', [`${dir}\\.bin\\agent.cmd`]: nodeShim('..\\pkg\\cli', true), [`${dir}\\pkg\\cli`]: '',
    [`${dir}\\.bin\\tool.cmd`]: `${header}"%dp0%\\..\\tool\\bin\\tool.exe"   %*\r\n`, [`${dir}\\tool\\bin\\tool.exe`]: '',
  })
  assert.deepEqual(await run('.\\node_modules\\.bin\\agent.cmd'), [node, `${dir}\\pkg\\cli`, ...args])
  assert.deepEqual(await run('tool', { PATH: 'node_modules\\.bin' }), [`${dir}\\tool\\bin\\tool.exe`, ...args])
})

test('Windows leaves native executables and missing bare commands with DSH and ignores unsolicited workspace shims', async t => {
  const { run } = windows(t, {
    [`${nodeDir}\\npx.exe`]: '', [`${nodeDir}\\npx.cmd`]: '', [`${cwd}\\agent.cmd`]: 'unknown',
  })
  for (const command of ['npx', `${nodeDir}\\npx.exe`, 'agent']) assert.deepEqual(await run(command), [command, ...args])
})

test('Windows cancellation during PATH lookup never starts a late child', async t => {
  const { run, launches, controller } = windows(t, { [`${nodeDir}\\agent.exe`]: '' })
  const pending = run('agent')
  controller.abort()
  await assert.rejects(pending, { stage: 'spawn', message: /cancelled/u })
  assert.deepEqual(launches, [])
})

test('Windows rejects unsupported, escaping and incomplete wrappers before spawning any child', async t => {
  const { run, launches } = windows(t, {
    [`${nodeDir}\\other.cmd`]: '@echo off\r\ncall something %*',
    [`${nodeDir}\\modified.cmd`]: nodeShim('node_modules\\pkg\\cli.js') + 'echo extra',
    [`${nodeDir}\\escape.cmd`]: nodeShim('node_modules\\pkg\\..\\..\\outside.js'),
    [`${nodeDir}\\outside.js`]: '', [`${nodeDir}\\node_modules\\pkg\\cli.js`]: '',
    [`${nodeDir}\\missing.cmd`]: nodeShim('node_modules\\missing\\cli.js'),
    [`${nodeDir}\\agent.cmd`]: nodeShim('node_modules\\pkg\\cli.js'),
  })
  for (const [command, reason] of [
    ['other', /unsupported/i], ['modified.cmd', /unsupported/i], ['escape', /unsupported/i],
    ['missing', /entry/i], ['agent', /node\.exe/i],
  ] as const) {
    await assert.rejects(run(command), error => {
      assert.ok(error instanceof AcpError && error.stage === 'spawn')
      assert.match(error.message, reason)
      return true
    })
  }
  assert.equal(launches.length, 0)
})
