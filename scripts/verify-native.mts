import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import test, { after, before, type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { startAcpRun as rawStartAcpRun } from '../lib/acp.js'
import type { AcpRunSpec } from '../src/lib/acp.ts'
const startAcpRun = rawStartAcpRun as unknown as typeof import('../src/lib/acp.ts').startAcpRun

const name = 'acp-native-fixture'
const windows = process.platform === 'win32'
const temp = realpathSync(tmpdir())
const prefix = 'acp 测试 '
const cwd = mkdtempSync(join(temp, prefix))
const bin = join(cwd, 'node_modules', '.bin')
const launcher = join(bin, windows ? `${name}.cmd` : name)
const ctx = new Context()
const runtime = new LocalSubprocessRuntime(ctx)

// DSH merges overrides onto the parent environment. Remove ambient entries
// explicitly so the fixture and npm see only this disposable profile.
const env: Record<string, string> = {
  HOME: cwd, USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd, TMP: cwd, TEMP: cwd, TMPDIR: cwd,
  PATH: [bin, dirname(process.execPath), ...(windows ? [join(process.env.SystemRoot!, 'System32')] : ['/usr/bin', '/bin'])].join(delimiter),
  npm_config_cache: join(cwd, 'cache'), npm_config_userconfig: join(cwd, 'user.npmrc'),
  npm_config_globalconfig: join(cwd, 'global.npmrc'), npm_config_offline: 'true', npm_config_update_notifier: 'false',
}
for (const key of ['SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR']) {
  if (process.env[key]) env[key] = process.env[key]
}
const clearParent = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]))

function resolveNpmInvocation(): { readonly command: string; readonly argsPrefix: readonly string[] } {
  const npmExecPath = process.env.npm_execpath
  if (npmExecPath && basename(npmExecPath) === 'npm-cli.js' && existsSync(npmExecPath)) {
    return { command: process.execPath, argsPrefix: [npmExecPath] }
  }
  const execDir = dirname(process.execPath)
  const bundledCandidates = windows
    ? [resolve(execDir, 'node_modules/npm/bin/npm-cli.js'), resolve(execDir, '../lib/node_modules/npm/bin/npm-cli.js')]
    : [resolve(execDir, '../lib/node_modules/npm/bin/npm-cli.js'), resolve(execDir, 'node_modules/npm/bin/npm-cli.js')]
  for (const candidate of bundledCandidates) {
    if (existsSync(candidate)) return { command: process.execPath, argsPrefix: [candidate] }
  }
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    if (windows) {
      const cli = resolve(dir, 'node_modules/npm/bin/npm-cli.js')
      if (existsSync(cli)) return { command: process.execPath, argsPrefix: [cli] }
    } else {
      const binPath = resolve(dir, 'npm')
      if (existsSync(binPath)) {
        try {
          const target = realpathSync(binPath)
          if (basename(target) === 'npm-cli.js') return { command: process.execPath, argsPrefix: [target] }
        } catch {
          // Fall back to executing the resolved npm binary directly.
        }
        return { command: binPath, argsPrefix: [] }
      }
    }
  }
  assert.fail('Could not locate npm-cli.js or npm on PATH')
}

before(() => {
  const npm = resolveNpmInvocation()
  writeFileSync(join(cwd, 'package.json'), '{"name":"native-check","private":true}')
  execFileSync(npm.command, [
    ...npm.argsPrefix, 'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
    '--no-package-lock', '--install-links', resolve(import.meta.dirname, '../fixtures/native-agent'),
  ], { cwd, env, timeout: 30_000, stdio: 'inherit' })
  assert.ok(lstatSync(join(cwd, 'node_modules', name)).isDirectory())
  if (windows) assert.match(readFileSync(launcher, 'utf8'), /acp-native-fixture\\agent\.mjs/u)
  else assert.equal(realpathSync(launcher), join(cwd, 'node_modules', name, 'agent.mjs'))
})

after(async () => {
  await ctx.fiber.dispose()
  assert.equal(dirname(realpathSync(cwd)), temp)
  assert.ok(basename(cwd).startsWith(prefix))
  rmSync(cwd, { recursive: true, maxRetries: 3 })
})

const special = ['', ' two words ', '中文', '"quoted"', 'C:\\path with spaces\\', 'a&b|c<>^', '%PATH%', '$HOME', 'a\nb']
const sessionId = 'native-session'
const handshake = ['start', 'initialize', 'session/new']
const turn = [...handshake, 'session/set_config_option', 'session/prompt']

function launch(t: TestContext, command: string, args: string[], options: Pick<AcpRunSpec, 'presetMode' | 'sessionOptions'>) {
  const trace = join(cwd, `${command}.jsonl`)
  const controller = new AbortController()
  const fallbacks: string[] = []
  let child: SubprocessHandle | undefined
  const start = (text: string) => startAcpRun({
    cwd, parent: { id: 'native' } as never, prompt: [{ type: 'text', text }],
    signal: AbortSignal.any([controller.signal, t.signal, AbortSignal.timeout(20_000)]),
  }, {
    command, args, env: { ...env, ACP_TRACE: trace }, permission: 'reject', maxOutputChars: 1024,
    disposeEofGraceMs: 2000, disposeGraceMs: 3000, ...options,
    onModeFallback: message => fallbacks.push(message),
    spawn(spec) {
      child = runtime.spawn({ ...spec, env: { ...clearParent, ...spec.env } })
      return child
    },
  })

  function waitForRequest(method: string) {
    return t.waitFor(() => readFileSync(trace, 'utf8').includes(`"method":"${method}"`), { timeout: 5000 })
  }

  async function verifyExit(methods: string[]) {
    assert.ok(child)
    assert.equal(await child.waitForExit(AbortSignal.timeout(3000)), true)
    const outcome = await child.done
    const events = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line) as {
      method: string
      cwd: string
      pid: number
      argv?: string[]
      id?: unknown
      params: { protocolVersion: number; cwd: string; mcpServers: unknown[]; sessionId?: string; prompt?: unknown; value?: unknown }
    })
    assert.deepEqual(events.map(event => event.method), [...methods, 'eof'])
    const [agent, init, session] = events
    assert.equal(realpathSync(agent.cwd), cwd)
    assert.throws(() => process.kill(agent.pid, 0), { code: 'ESRCH' })
    assert.equal(init.params.protocolVersion, 1)
    assert.equal(session.params.cwd, cwd)
    assert.deepEqual(session.params.mcpServers, [])
    for (const event of events.slice(3, -1)) assert.equal(event.params.sessionId, sessionId)
    return { events, outcome }
  }
  return { start, waitForRequest, controller, fallbacks, verifyExit }
}

test('bin preserves literal argv and confirms auto → default before prompting', { timeout: 30_000 }, async t => {
  const h = launch(t, name, special, { presetMode: 'auto', sessionOptions: {} })
  const run = await h.start('hello')
  try {
    const result = await run.result
    assert.equal(result.stopReason, 'completed')
    assert.deepEqual(result.output, [{ type: 'text', text: '收到' }])
  } finally {
    await run.dispose()
  }
  const { events, outcome } = await h.verifyExit(turn)
  assert.equal(outcome.exitCode, 0)
  assert.deepEqual(events[0].argv, special)
  assert.deepEqual(events[3].params, { sessionId, configId: 'mode', value: 'default' })
  assert.deepEqual(events[4].params.prompt, [{ type: 'text', text: 'hello' }])
  assert.match(h.fallbacks.join(''), /"auto".*"default"/u)
})

test('npm exec rejects an unavailable explicit mode and cleans up before prompting', { timeout: 30_000 }, async t => {
  const h = launch(t, 'npm', ['exec', '--offline', '--yes=false', '--', name], {
    presetMode: 'auto', sessionOptions: { mode: 'auto' },
  })
  await assert.rejects(h.start('never'), { stage: 'configuration', message: /"auto" is not offered/u })
  const { outcome } = await h.verifyExit(handshake)
  assert.equal(outcome.exitCode, 0)
  assert.deepEqual(h.fallbacks, [])
})

test('npx cancels a live prompt and reaps an agent that stays alive after EOF', { timeout: 30_000 }, async t => {
  const h = launch(t, 'npx', ['--offline', '--yes=false', '--', name, '--local'], {
    presetMode: 'agent', sessionOptions: {},
  })
  const run = await h.start('wait')
  try {
    await h.waitForRequest('session/prompt')
    h.controller.abort()
    assert.equal((await run.result).stopReason, 'aborted')
    await h.waitForRequest('session/cancel')
  } finally {
    await run.dispose()
  }
  const { events } = await h.verifyExit([...turn, 'session/cancel'])
  assert.deepEqual(events[0].argv, ['--local'])
  assert.equal(events[3].params.value, 'workspace-write')
  assert.match(h.fallbacks.join(''), /"agent".*"workspace-write"/u)
  assert.equal(events[5].id, undefined)
})
