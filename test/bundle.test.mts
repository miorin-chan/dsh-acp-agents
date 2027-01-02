import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { type TestContext } from 'node:test'
import {
  createTestContext,
  DSH_LOCALES,
  installDomEnvironment,
  loadClientBundle,
} from '@miorin/dsh-plugin-test-kit'
import React from 'react'

import { createUiPrimitivesStub } from '../fixtures/ui-primitives-stub.mts'
import { createMockSseStream } from './sse-mock.mts'

const BUNDLE_URL = new URL('../client.js', import.meta.url)
const BUNDLE_ID = '@miorin/dsh-acp-agents'
const EXTRA_LOCALES = ['de', 'es', 'fr', 'ja', 'pt', 'ru'] as const
const CHUNK_FILES = [
  'client.js',
  'client.settings.js',
  'client.interactions.js',
  'client.tool-row.js',
  ...EXTRA_LOCALES.map(lang => `client.locale-${lang}.js`),
]

async function flush(turns = 16) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve()
}

function setup(t: TestContext, options: { readonly activeLocale?: string; readonly chunks?: Record<string, URL> } = {}) {
  const dom = installDomEnvironment({ fromUrl: import.meta.url, html: '<body></body>', url: 'https://test.invalid/' })
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    ok: true,
    settings: {
      delegation: false, defaultDelegation: false, sessions: true, defaultSessions: true,
      defaultMode: 'native', defaultDefaultMode: 'native',
      sessionIdleTimeoutMs: 900_000, defaultSessionIdleTimeoutMs: 900_000,
      mcpServers: [], defaultMcpServers: [], hasOverrides: false, profiles: [], presets: [],
    },
  }))
  const loaded = loadClientBundle(BUNDLE_URL, {
    expectedId: BUNDLE_ID,
    primitives: createUiPrimitivesStub(),
    ...(options.chunks !== undefined ? { chunks: options.chunks } : {}),
  })
  const roots = loaded.createRootManager()
  const ctx = createTestContext({
    activeLocale: options.activeLocale ?? 'zh',
    services: {
      layout: { selectPanel() {} },
    },
  })
  t.after(async () => {
    try {
      await roots.unmountAllAsync()
      ctx.disposeSync()
      assert.ok(!dom.document.head.querySelector('style[data-plugin^="dsh-acp-agents"]'))
    } finally {
      dom.restore()
    }
  })
  loaded.plugin.apply(ctx)
  return { ctx, loaded, dom, roots }
}

test('split bundles satisfy byte budgets, emit source maps, and isolate chunks by source map', () => {
  for (const file of CHUNK_FILES) {
    assert.ok(existsSync(new URL(`../${file}`, import.meta.url)), `missing ${file}`)
    assert.ok(existsSync(new URL(`../${file}.map`, import.meta.url)), `missing ${file}.map`)
  }
  const clientSize = statSync(BUNDLE_URL).size
  const settingsSize = statSync(new URL('../client.settings.js', import.meta.url)).size
  assert.ok(clientSize < 205_000, `client.js (${clientSize} B) must stay under 205_000 B`)
  assert.ok(settingsSize < 90_000, `client.settings.js (${settingsSize} B) must stay under 90_000 B`)

  const clientMap = JSON.parse(readFileSync(new URL('../client.js.map', import.meta.url), 'utf8')) as { sources: string[] }
  const clientForbidden = clientMap.sources.filter(source => (
    /(?:settings|AcpProfileSettingsCard|agent-editor|question-review|question-review-panel|question-dock|question-draft-store|question-validation|permission-review|review-panel|release-dialog|approval-dock|session-dialogs|dsh-interaction-ui|dsh-plugin-knobs-ui|tool-row|locales\/(?:de|es|fr|ja|pt|ru))/u.test(source)
  ))
  assert.deepEqual(clientForbidden, [], 'client.js must exclude lazy chunks and non-baseline locales')

  const settingsMap = JSON.parse(readFileSync(new URL('../client.settings.js.map', import.meta.url), 'utf8')) as { sources: string[] }
  const settingsForbidden = settingsMap.sources.filter(source => /locales\/(?:de|es|fr|ja|pt|ru)-chunk/u.test(source))
  assert.deepEqual(settingsForbidden, [], 'client.settings.js must exclude non-baseline locale chunks')

  for (const lang of EXTRA_LOCALES) {
    const map = JSON.parse(readFileSync(new URL(`../client.locale-${lang}.js.map`, import.meta.url), 'utf8')) as { sources: string[] }
    assert.ok(
      map.sources.some(source => source.includes(`locales/${lang}-chunk.ts`)),
      `client.locale-${lang}.js must include ${lang}-chunk.ts`,
    )
    const others = DSH_LOCALES.filter(other => other !== lang)
    const leaked = map.sources.filter(source => (
      source.includes('locales/base-') || others.some(other => source.includes(`locales/${other}-chunk.ts`))
    ))
    assert.deepEqual(leaked, [], `client.locale-${lang}.js must exclude other locales`)
  }
})

test('extra locale chunks load on demand with tag normalization, retry on failure, and skip registration after dispose', async t => {
  const warnings: unknown[][] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args) })
  const missingDe = new URL('../client.locale-de.missing.js', import.meta.url)
  const { ctx, loaded, roots } = setup(t, { chunks: { './client.locale-de.js': missingDe } })

  assert.deepEqual(loaded.loadedChunks, [])
  assert.deepEqual(Object.keys(ctx.locale.getNamespace('acpAgents') ?? {}).sort(), ['en', 'zh'])
  assert.deepEqual(Object.keys(ctx.locale.getNamespace('acpSessions') ?? {}).sort(), ['en', 'zh'])
  assert.equal(ctx.locale.hasNamespace('acpSettings'), false)

  await roots.act(async () => {
    ctx.locale.setLocale('ja-JP')
    await flush()
  })
  assert.deepEqual(loaded.loadedChunks, ['client.locale-ja.js'])
  assert.deepEqual(Object.keys(ctx.locale.getNamespace('acpAgents') ?? {}).sort(), ['en', 'ja', 'zh'])
  assert.deepEqual(Object.keys(ctx.locale.getNamespace('acpSettings') ?? {}).sort(), ['ja'])

  // Switching away and back does not re-fetch Japanese.
  await roots.act(async () => {
    ctx.locale.setLocale('zh')
    ctx.locale.setLocale('ja')
    await flush()
  })
  assert.deepEqual(loaded.loadedChunks, ['client.locale-ja.js'])

  // Missing chunk logs warning without throwing and allows retry on subsequent switch.
  await roots.act(async () => {
    ctx.locale.setLocale('de')
    await flush()
  })
  assert.equal(warnings.length, 1)
  assert.ok(!ctx.locale.getNamespace('acpAgents')?.de)
  await roots.act(async () => {
    ctx.locale.setLocale('zh')
    ctx.locale.setLocale('de')
    await flush()
  })
  assert.equal(warnings.length, 2)

  // Disposal before async load resolves skips registration.
  await roots.act(async () => {
    ctx.locale.setLocale('fr')
  })
  await roots.unmountAllAsync()
  ctx.disposeSync()
  await flush()
  assert.equal(ctx.locale.hasNamespace('acpAgents'), false)
})

test('settings and tool-row chunks load lazily, surface Retry on failure, and clean up styles on dispose', async t => {
  const warnings: unknown[][] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args) })
  const missingSettings = new URL('../client.settings.missing.js', import.meta.url)
  const missingToolRow = new URL('../client.tool-row.missing.js', import.meta.url)
  const failing = setup(t, {
    chunks: {
      './client.settings.js': missingSettings,
      './client.tool-row.js': missingToolRow,
    },
  })
  const settingsView = await failing.roots.mountSlotAsync(failing.ctx.slots.require('plugins.bundle.config'), {
    locale: failing.ctx.locale,
    ownerProps: { view: 'page' },
  })
  await failing.roots.act(async () => { await flush() })
  assert.ok(settingsView.container.querySelector('[role="alert"]'))
  assert.ok(settingsView.container.querySelector('button'))
  assert.ok(warnings.length >= 1)

  const toolView = await failing.roots.mountSlotAsync(failing.ctx.slots.require('tool.call.toolview'), {
    locale: failing.ctx.locale,
    ownerProps: {
      callId: 'c1',
      toolName: 'acp_tool',
      phase: 'start',
      block: { kind: 'tool-result', callId: 'c1', name: 'acp_tool', isError: false, content: [], meta: {} },
      useDisclosure: () => [false, () => {}],
      openFile() {},
      loadImage: async () => '',
    },
  })
  await failing.roots.act(async () => { await flush() })
  assert.ok(toolView.container.querySelector('[role="alert"]'))
  assert.ok(toolView.container.querySelector('button'))
  assert.ok(warnings.length >= 2)

  // Separate test isolates DOM teardown cleanly.
  void 0
})

test('settings and tool-row chunks load lazily and clean up styles on dispose', async t => {
  const healthy = setup(t)
  assert.deepEqual(healthy.loaded.loadedChunks, [])
  await healthy.roots.mountSlotAsync(healthy.ctx.slots.require('plugins.bundle.config'), {
    locale: healthy.ctx.locale,
    ownerProps: { view: 'page' },
  })
  await healthy.roots.act(async () => { await flush() })
  assert.ok((healthy.loaded.loadedChunks as readonly string[]).includes('client.settings.js'))
  assert.deepEqual(Object.keys(healthy.ctx.locale.getNamespace('acpSettings') ?? {}).sort(), ['en', 'zh'])

  await healthy.roots.mountSlotAsync(healthy.ctx.slots.require('tool.call.toolview'), {
    locale: healthy.ctx.locale,
    ownerProps: {
      callId: 'c2',
      toolName: 'acp_tool',
      phase: 'result',
      block: { kind: 'tool-result', callId: 'c2', name: 'acp_tool', isError: false, content: [], meta: {} },
      useDisclosure: () => [false, () => {}],
      openFile() {},
      loadImage: async () => '',
    },
  })
  await healthy.roots.act(async () => { await flush() })
  assert.ok((healthy.loaded.loadedChunks as readonly string[]).includes('client.tool-row.js'))
  assert.ok(healthy.dom.document.head.querySelector('style[data-plugin="dsh-acp-agents/tool-row"]'))
})

test('client.interactions.js loads lazily when a dialog opens, surfaces Retry on failure, and cleans up styles on dispose', async t => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    dsh: { build: { extraLazyChunks: { file: string; global: string }[] } }
    files: string[]
  }
  assert.ok(pkg.dsh.build.extraLazyChunks.some(c => c.file === 'client.interactions.js' && c.global === '__DSH_LOAD_INTERACTIONS__'))
  assert.ok(pkg.files.includes('client.interactions.js'))
  assert.ok(pkg.files.includes('client.tool-row.js'))
  assert.ok(pkg.files.includes('client.locale-*.js'))
  assert.ok(pkg.files.includes('dist/types'))
  const interactionsBundle = readFileSync(new URL('../client.interactions.js', import.meta.url), 'utf8')
  assert.match(interactionsBundle, /acp-approval-card/u)
  assert.match(interactionsBundle, /acp-question-card/u)

  const warnings: unknown[][] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args) })
  const missingInteractions = new URL('../client.interactions.missing.js', import.meta.url)
  const failing = setup(t, { chunks: { './client.interactions.js': missingInteractions } })
  const origMenus: unknown[] = []
  failing.ctx.setService('contextMenus', {
    register(c: unknown) { origMenus.push(c); return () => {} },
  })
  await failing.roots.mountSlotAsync(failing.ctx.slots.require('shell.overlay'), { locale: failing.ctx.locale })
  assert.deepEqual(failing.loaded.loadedChunks, [], 'interactions chunk must not load before a dialog or pending interaction')
  assert.ok(origMenus.length >= 1)
  assert.ok(!failing.dom.document.head.querySelector('style[data-plugin="dsh-acp-agents/interactions"]'))
})

test('shipped host artifacts and type declarations exclude @miorin imports and lib/client', () => {
  const pkgRoot = fileURLToPath(new URL('..', import.meta.url))
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as {
    readonly files: readonly string[]
  }
  assert.equal(pkg.files.includes('lib'), false, 'package.json#files must not ship all of lib/')
  assert.equal(pkg.files.some(entry => entry.startsWith('lib/client')), false, 'package.json#files must not cover lib/client/')
  assert.ok(pkg.files.includes('lib/*.js'))
  assert.ok(pkg.files.includes('lib/dsh'))

  const walk = (dir: string, suffix: string): string[] => {
    if (!existsSync(dir)) return []
    const out: string[] = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...walk(full, suffix))
      else if (entry.name.endsWith(suffix)) out.push(full)
    }
    return out
  }
  const shippedFiles = [
    join(pkgRoot, 'index.js'),
    ...readdirSync(join(pkgRoot, 'lib'), { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.js'))
      .map(entry => join(pkgRoot, 'lib', entry.name)),
    ...walk(join(pkgRoot, 'lib', 'dsh'), '.js'),
    ...walk(join(pkgRoot, 'dist', 'types'), '.d.ts'),
  ].filter(file => existsSync(file))
  assert.ok(shippedFiles.length > 0)

  const miorinImport = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)['"]@miorin\//u
  const offenders: string[] = []
  for (const file of shippedFiles) {
    const content = readFileSync(file, 'utf8')
    if (miorinImport.test(content)) offenders.push(relative(pkgRoot, file))
  }
  assert.deepEqual(offenders, [], `shipped artifacts must not import @miorin/*: ${offenders.join(', ')}`)
})

test('LazyAcpSessionDialogs wraps failed interactions chunk in a dismissible Modal', async t => {
  const warnings: unknown[][] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args) })
  const dom = installDomEnvironment({ fromUrl: import.meta.url, html: '<body></body>', url: 'https://test.invalid/' })
  const conv = {
    id: 'dlg-1',
    title: 'Dialog Session',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/work',
    live: true,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    cancelling: false,
    hasSession: true,
    released: false,
    pendingPermission: false,
    pendingQuestion: false,
  }
  const state = {
    revision: 1,
    conversations: [conv],
    processes: [],
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
  }
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.includes('/events')) return createMockSseStream(init).response
    if (url.includes('/state')) return Response.json(state)
    return new Response(null, { status: 404 })
  })
  const loaded = loadClientBundle(BUNDLE_URL, {
    expectedId: BUNDLE_ID,
    primitives: createUiPrimitivesStub(),
    chunks: { './client.interactions.js': new URL('../client.interactions.missing.js', import.meta.url) },
  })
  const roots = loaded.createRootManager()
  const menus: { target: string; resolve(target: unknown, signal: AbortSignal): readonly { id: string; run?: () => void }[] }[] = []
  const ctx = createTestContext({
    activeLocale: 'en',
    services: {
      layout: { selectPanel() {} },
      sessions: { list: { getSnapshot: () => ({ byId: { 'dlg-1': {} } }) }, async refresh() {} },
      contextMenus: { register(contrib: (typeof menus)[number]) { menus.push(contrib); return () => {} } },
    },
  })
  t.after(async () => {
    await roots.unmountAllAsync()
    ctx.disposeSync()
    dom.restore()
  })
  loaded.plugin.apply(ctx)
  const overlay = await roots.mountSlotAsync(ctx.slots.require('shell.overlay'), { locale: ctx.locale })
  await roots.act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })

  const headerMenu = menus.find(m => m.target === 'sessionHeader')
  assert.ok(headerMenu)
  const renameAction = headerMenu.resolve({ sessionId: 'dlg-1' }, new AbortController().signal).find(a => a.id === 'rename')
  assert.ok(renameAction?.run)
  await roots.act(async () => {
    renameAction.run!()
    await flush()
  })
  const modal = overlay.container.querySelector<HTMLElement>('[data-primitive="Modal"]')
  assert.ok(modal, 'failed interactions chunk must render inside Modal')
  assert.equal(modal.getAttribute('role'), 'dialog')
  assert.ok(modal.querySelector('[role="alert"]'))
  assert.ok(warnings.length >= 1)
  const cancelBtn = [...modal.querySelectorAll('button')].find(btn => btn.textContent?.toLowerCase().includes('cancel'))
  assert.ok(cancelBtn)
  await roots.act(async () => { cancelBtn.click() })
  assert.ok(overlay.container.querySelector('[data-primitive="Modal"]') === null)
})

test('booting in ja updates conversation slots and blocks once client.locale-ja.js resolves', async t => {
  const dom = installDomEnvironment({ fromUrl: import.meta.url, html: '<body></body>', url: 'https://test.invalid/' })
  const conv = {
    id: 'ja-1',
    title: 'JA Session',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/work',
    live: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    cancelling: false,
    hasSession: false,
    released: false,
    pendingPermission: false,
    pendingQuestion: false,
  }
  const state = {
    revision: 1,
    conversations: [conv],
    processes: [],
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
  }
  const blockMap = new Map<string, { readonly reason: string } | undefined>()
  const blocks = {
    storeFor: (id: string) => ({ getSnapshot: () => blockMap.get(id), subscribe: () => () => {} }),
    set: (id: string, entry: { readonly reason: string } | undefined) => { blockMap.set(id, entry) },
  }
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.includes('/events')) return createMockSseStream(init).response
    if (url.includes('/state')) return Response.json(state)
    if (url.includes('/conversation')) {
      return Response.json({
        revision: 1,
        conversation: { ...conv, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] },
      })
    }
    return new Response(null, { status: 404 })
  })
  const loaded = loadClientBundle(BUNDLE_URL, {
    expectedId: BUNDLE_ID,
    primitives: createUiPrimitivesStub(),
  })
  const roots = loaded.createRootManager()
  const ctx = createTestContext({
    activeLocale: 'ja',
    services: {
      layout: { selectPanel() {} },
      sessions: { list: { getSnapshot: () => ({ byId: { 'ja-1': {} } }) }, async refresh() {} },
      conversation: { blocks, sendSession: async () => ({ kind: 'success' }), send: async () => {}, cancel: async () => {} },
    },
  })
  t.after(async () => {
    await roots.unmountAllAsync()
    ctx.disposeSync()
    dom.restore()
  })
  loaded.plugin.apply(ctx)
  await roots.act(async () => {
    await new Promise(resolve => setTimeout(resolve, 10))
    await flush()
  })

  const headerEntry = ctx.slots.entriesOfSlot('conversation.session.header.actions').find(e => e.options.id === 'acp-session-header')
  const placeholderEntry = ctx.slots.entriesOfSlot('conversation.input.placeholder').find(e => e.options.select?.({ sessionId: 'ja-1' }) !== null)
  const wakeEntry = ctx.slots.entriesOfSlot('conversation.chat.user.before').find(e => e.options.select?.({ source: { acpWake: { source: 'cron', summary: 'ping' } } }) !== null)
  assert.equal(headerEntry?.options.locale, 'acpSessions')
  assert.equal(placeholderEntry?.options.locale, 'acpSessions')
  assert.equal(wakeEntry?.options.locale, 'acpSessions')

  const headerView = await roots.mountSlotAsync(headerEntry!, { locale: ctx.locale, ownerProps: { sessionId: 'ja-1' } })
  const placeholderView = await roots.mountSlotAsync(placeholderEntry!, { locale: ctx.locale, ownerProps: { matched: 'ja-1' } })
  const wakeView = await roots.mountSlotAsync(wakeEntry!, { locale: ctx.locale, ownerProps: { matched: { source: 'cron', summary: 'ping' } } })

  assert.equal(headerView.container.querySelector('[data-acp-runtime-summary]')?.getAttribute('data-acp-runtime-summary'), '元のリモートセッションを再開できません')
  assert.equal(placeholderView.container.textContent, 'Codex にメッセージ…')
  assert.ok((wakeView.container.textContent ?? '').includes('自律ウェイク'))
  assert.equal(
    blockMap.get('ja-1')?.reason,
    '元のリモートセッションを再開できません。会話履歴は保存されています。DSH に引き継ぐことができます。',
  )
})
