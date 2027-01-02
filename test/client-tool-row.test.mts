import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { installDomEnvironment } from '@miorin/dsh-plugin-test-kit'
import { act, createElement as h, type ComponentType } from 'react'
import { SESSION_BASE_LABELS } from '../lib/client/locales/base-entry.js'
import { loadClientBundle } from '../fixtures/ui-primitives-stub.mts'

const { plugin } = await loadClientBundle(new URL('../client.js', import.meta.url).href, createRequire(import.meta.url))
const dom = installDomEnvironment({ fromUrl: import.meta.url, html: '<body></body>', url: 'https://test.invalid/' })
const { document } = dom
const { createRoot } = await import('react-dom/client')

function interpolate(template: string, vars?: Record<string, unknown>): string {
  if (!vars) return template
  return template.replace(/\{([^}]+)\}/g, (match, key: string) => (
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match
  ))
}

function getAcpToolRowComponent(t: test.TestContext, lang: 'zh' | 'en' = 'zh'): {
  readonly Component: ComponentType<Record<string, unknown>>
  readonly translate: (key: string, vars?: Record<string, unknown>) => string
} {
  const dicts = new Map<string, Record<string, Record<string, string>>>()
  let registered: ComponentType<Record<string, unknown>> | undefined
  const disposers: (() => void)[] = []
  const locale = {
    register(ns: string, table: Record<string, Record<string, string>>) {
      dicts.set(ns, table)
      return () => { dicts.delete(ns) }
    },
    bind(ns: string) {
      return (key: string, vars?: Record<string, unknown>) => {
        const value = dicts.get(ns)?.[lang]?.[key]
        return typeof value === 'string' ? interpolate(value, vars) : key
      }
    },
  }
  const slots = {
    inject(_name: string, factory: () => unknown) {
      const res = factory()
      if (typeof res === 'function') disposers.push(res as () => void)
      return () => {}
    },
    register(spec: { name: string; key?: string }, component: ComponentType<Record<string, unknown>>) {
      if (spec.name === 'tool.call.toolview' && spec.key === 'acp_tool') {
        registered = component
      }
      return () => {}
    },
  }
  const ctx = {
    locale,
    slots,
    effect(cb: () => () => void) {
      disposers.push(cb())
    },
  }
  plugin.apply(ctx)
  t.after(() => {
    for (const dispose of disposers.reverse()) dispose()
  })
  assert.ok(registered, 'expected acp_tool to register on tool.call.toolview')
  const sessionDict = (lang === 'zh' ? SESSION_BASE_LABELS.zh : SESSION_BASE_LABELS.en) as Record<string, string>
  return {
    Component: registered,
    translate: (key: string, vars?: Record<string, unknown>) => (
      Object.prototype.hasOwnProperty.call(sessionDict, key)
        ? interpolate(sessionDict[key]!, vars)
        : key
    ),
  }
}

async function renderRow(
  t: test.TestContext,
  Component: ComponentType<Record<string, unknown>>,
  props: Record<string, unknown>,
) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  t.after(async () => {
    await act(async () => { root.unmount() })
    host.remove()
  })
  await act(async () => {
    root.render(h(Component, props))
    for (let i = 0; i < 12; i += 1) await Promise.resolve()
  })
  return host
}

function makeStartedProps(
  translate: (key: string, vars?: Record<string, unknown>) => string,
  args: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return {
    callId: 'call-1',
    toolName: 'acp_tool',
    phase: 'start',
    cwd: '/work',
    home: '/Users/dev',
    openFile: () => {},
    loadImage: async () => '',
    t: translate,
    block: {
      phase: 'start',
      callId: 'call-1',
      name: 'acp_tool',
      argsRaw: JSON.stringify(args),
      turn: 1,
      step: 1,
      time: 0,
      subCalls: [],
    },
    ...overrides,
  }
}

function makeResultProps(
  translate: (key: string, vars?: Record<string, unknown>) => string,
  args: Record<string, unknown>,
  result: {
    readonly text?: string
    readonly isError?: boolean
    readonly meta?: Record<string, unknown>
    readonly error?: { readonly name: string; readonly code: string; readonly reason: string }
  } = {},
  overrides: Record<string, unknown> = {},
) {
  return {
    callId: 'call-1',
    toolName: 'acp_tool',
    phase: 'result',
    cwd: '/work',
    home: '/Users/dev',
    openFile: () => {},
    loadImage: async () => '',
    t: translate,
    block: {
      kind: 'result',
      callId: 'call-1',
      call: { name: 'acp_tool', argsRaw: JSON.stringify(args) },
      content: result.text === undefined ? [] : [{ type: 'text', text: result.text }],
      isError: result.isError ?? false,
      ...result.meta === undefined ? {} : { meta: result.meta },
      ...result.error === undefined ? {} : { error: result.error },
    },
    ...overrides,
  }
}

test('AcpToolRow covers all 10 standard ACP ToolKinds with native icons, localized titles, and no acp_tool leak', async t => {
  const { Component, translate } = getAcpToolRowComponent(t, 'zh')
  const cases: readonly [string, string, string][] = [
    ['read', '读取', 'IconBrowseOutlineRegular'],
    ['edit', '编辑', 'IconEditOutlineRegular'],
    ['delete', '删除', 'IconTrashOutlineRegular'],
    ['move', '移动', 'IconFilesDiffOutlineRegular'],
    ['search', '搜索', 'IconSearchOutlineRegular'],
    ['execute', '执行', 'IconTerminalOutlineRegular'],
    ['think', '思考', 'IconThinkOutlineRegular'],
    ['fetch', '获取', 'IconGlobeOutlineRegular'],
    ['switch_mode', '切换模式', 'IconSlidersTwoOutlineRegular'],
    ['other', '调用工具', 'IconSparkleRegular'],
  ]
  for (const [kind, title, iconName] of cases) {
    const host = await renderRow(
      t,
      Component,
      makeStartedProps(translate, { title: `Do ${kind}`, kind }),
    )
    const row = host.querySelector('.acp-tool-row')
    assert.ok(row)
    assert.equal(row.getAttribute('data-acp-tool-kind'), kind)
    assert.ok(row.textContent?.includes(title), `expected ${title} for kind=${kind}`)
    assert.equal(row.textContent?.includes('acp_tool'), false)
    assert.ok(row.querySelector(`[data-primitive="${iconName}"]`), `expected icon ${iconName} for kind=${kind}`)
  }
})

test('AcpToolRow denoises update_focus to a single non-expandable think row', async t => {
  const { Component, translate } = getAcpToolRowComponent(t, 'zh')
  const host = await renderRow(
    t,
    Component,
    makeResultProps(
      translate,
      { title: 'update_focus', kind: 'other', input: { focus: 'Running test suite' } },
      { text: 'OK' },
    ),
  )
  const row = host.querySelector('.acp-tool-row')
  assert.ok(row)
  assert.equal(row.getAttribute('data-acp-tool-kind'), 'think')
  assert.ok(row.textContent?.includes('思考'))
  assert.ok(row.textContent?.includes('Running test suite'))
  const disclosure = host.querySelector('[data-primitive="DisclosureRow"]')
  assert.equal(disclosure?.getAttribute('data-expandable'), 'false')
  assert.ok(!host.querySelector('.acp-tool-io-card'))
})

test('AcpToolRow prettifies MCP tool names, unwraps input/output, and suppresses syntheticOutput receipts', async t => {
  const { Component, translate } = getAcpToolRowComponent(t, 'en')
  const host = await renderRow(
    t,
    Component,
    makeResultProps(
      translate,
      {
        title: 'mcp__github__get_issue',
        name: 'mcp__github__get_issue',
        kind: 'other',
        input: { number: 42 },
      },
      { text: '{"state":"open"}' },
    ),
  )
  assert.ok(host.querySelector('[data-primitive="IconPluginPinwheelOutlineRegular"]'))
  assert.ok(host.textContent?.includes('github / get_issue'))
  const toggle = host.querySelector('[data-disclosure-toggle="true"]') as HTMLButtonElement
  await act(async () => { toggle.click() })
  const ioTexts = [...host.querySelectorAll('.acp-tool-io-text')].map(el => el.textContent)
  assert.equal(ioTexts.length, 2)
  assert.ok(ioTexts[0]?.includes('"number": 42'))
  assert.equal(ioTexts[0]?.includes('title'), false)
  assert.equal(ioTexts[1], '{"state":"open"}')

  const syntheticHost = await renderRow(
    t,
    Component,
    makeResultProps(
      translate,
      {
        title: 'call_mcp_tool',
        name: 'call_mcp_tool',
        kind: 'other',
        input: { ServerName: 'github', ToolName: 'get_issue', Arguments: { number: 7 } },
      },
      { text: 'call_mcp_tool completed', meta: { syntheticOutput: true } },
    ),
  )
  assert.ok(syntheticHost.textContent?.includes('github / get_issue'))
  const syntheticToggle = syntheticHost.querySelector('[data-disclosure-toggle="true"]') as HTMLButtonElement
  await act(async () => { syntheticToggle.click() })
  assert.equal(syntheticHost.querySelectorAll('.acp-tool-io-text').length, 1)
  assert.ok(!syntheticHost.textContent?.includes('call_mcp_tool completed'))
})

test('AcpToolRow opens locations on click without toggling, disables link for delete, and renders DiffBlock', async t => {
  const { Component, translate } = getAcpToolRowComponent(t, 'zh')
  const opened: { path: string; options?: unknown }[] = []
  const host = await renderRow(
    t,
    Component,
    makeResultProps(
      translate,
      { title: 'read_meta', name: 'read_meta', kind: 'read', locations: [{ path: '/work/src/app.ts', line: 12 }] },
      { text: 'ok', meta: { locations: [{ path: '/work/src/app.ts', line: 12 }] } },
      { openFile: (path: string, options?: unknown) => { opened.push({ path, options }) } },
    ),
  )
  const link = host.querySelector('.acp-tool-file-link') as HTMLButtonElement
  assert.ok(link)
  assert.equal(link.textContent, 'src/app.ts')
  await act(async () => { link.click() })
  assert.deepEqual(opened, [{ path: '/work/src/app.ts', options: { line: 12 } }])
  assert.equal(host.querySelector('[data-primitive="DisclosureRow"]')?.getAttribute('data-open'), 'false')

  const deleteHost = await renderRow(
    t,
    Component,
    makeResultProps(
      translate,
      { title: 'delete_file', name: 'delete_file', kind: 'delete', locations: [{ path: '/work/old.ts' }] },
      { text: 'delete_file completed', meta: { syntheticOutput: true } },
    ),
  )
  assert.ok(!deleteHost.querySelector('.acp-tool-file-link'))
  assert.ok(deleteHost.textContent?.includes('old.ts'))

  const diffHost = await renderRow(
    t,
    Component,
    makeResultProps(
      translate,
      { title: 'Apply patch', kind: 'edit' },
      {
        text: 'Updated',
        meta: { diffs: [{ path: '/work/a.ts', oldText: 'old\nline', newText: 'new\nline\nextra' }] },
      },
    ),
  )
  assert.ok(diffHost.querySelector('.acp-tool-diff-added')?.textContent?.includes('+'))
  assert.ok(diffHost.querySelector('.acp-tool-diff-removed')?.textContent?.includes('-'))
  const diffToggle = diffHost.querySelector('[data-disclosure-toggle="true"]') as HTMLButtonElement
  await act(async () => { diffToggle.click() })
  assert.ok(diffHost.querySelector('[data-primitive="DiffBlock"]'))
})

test('AcpToolRow renders preparing, error, interrupted, and inspect actions cleanly', async t => {
  const { Component, translate } = getAcpToolRowComponent(t, 'zh')
  const prepHost = await renderRow(t, Component, {
    callId: 'c-prep',
    toolName: 'acp_tool',
    phase: 'preparing',
    openFile: () => {},
    loadImage: async () => '',
    t: translate,
    block: { phase: 'preparing', callId: 'c-prep', name: 'acp_tool', argsText: '', turn: 1, step: 1, time: 0, subCalls: [] },
  })
  assert.equal(prepHost.querySelector('.acp-tool-row')?.getAttribute('data-state'), 'preparing')
  assert.equal(prepHost.querySelector('[data-primitive="DisclosureRow"]')?.getAttribute('data-running'), 'true')

  const errorHost = await renderRow(
    t,
    Component,
    makeResultProps(
      translate,
      { title: 'Custom op', kind: 'other' },
      { text: 'Boom detail\nMore context', isError: true },
    ),
  )
  assert.equal(errorHost.querySelector('.acp-tool-row')?.getAttribute('data-state'), 'error')
  assert.ok(errorHost.textContent?.includes('Boom detail'))

  let inspected = 0
  const stoppedHost = await renderRow(
    t,
    Component,
    makeResultProps(
      translate,
      { title: 'Custom op', kind: 'other' },
      {
        text: 'Cancelled before completion',
        isError: true,
        error: { name: 'AcpToolInterrupted', code: 'CANCELLED', reason: 'cancelled' },
      },
      { inspect: () => { inspected += 1 } },
    ),
  )
  // Only error.code === 'interrupted' maps to stopped; inspect opens trajectory.
  assert.equal(stoppedHost.querySelector('.acp-tool-row')?.getAttribute('data-state'), 'error')
  const toggle = stoppedHost.querySelector('[data-disclosure-toggle="true"]') as HTMLButtonElement
  await act(async () => { toggle.click() })
  const inspectBtn = stoppedHost.querySelector('[data-primitive="InspectButton"]') as HTMLButtonElement
  assert.ok(inspectBtn)
  await act(async () => { inspectBtn.click() })
  assert.equal(inspected, 1)

  const interruptedHost = await renderRow(
    t,
    Component,
    makeResultProps(
      translate,
      { title: 'Custom op', kind: 'other' },
      {
        text: 'Interrupted',
        isError: true,
        error: { name: 'Interrupted', code: 'interrupted', reason: 'interrupted' },
      },
    ),
  )
  assert.equal(interruptedHost.querySelector('.acp-tool-row')?.getAttribute('data-state'), 'stopped')
  assert.ok(interruptedHost.textContent?.includes('已中断'))
})
