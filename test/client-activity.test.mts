import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { createElement, Fragment, type ComponentType } from 'react'
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import type { ActivityRow } from '../src/lib/activity.ts'

const appRequire = createRequire(import.meta.url)
const DOCK = 'conversation.input.dock'
const FOOTER = 'conversation.session.header.actions.subagent.footer'
const globals = globalThis as Record<string, unknown>
let plugin: { apply(ctx: unknown): void }
globals.window = { __ModuleLoader__: { load({ id, factory }) {
  assert.equal(id, '@miorin/dsh-acp-agents')
  plugin = factory(appRequire)
} } }
try { await import('../client.js') } finally { delete globals.window }

type Labels = Record<string, string>
type SlotProps = {
  sessionId: string
  useSession: (selector: (s: { running: boolean; blank: boolean; subagent: object | null }) => boolean) => boolean
  useSessions: (selector: (s: {
    byId: Record<string, { origin: string }>
    projectionsBySession: Record<string, { values: { subagentCatalog: readonly object[] } }>
  }) => boolean) => boolean
  t: (key: string, values?: Record<string, unknown>) => string
}

function page(testCase: TestContext) {
  const clock = testCase.mock.timers
  clock.enable({ apis: ['Date', 'setTimeout'], now: 1000000 })
  const doc = Object.assign(new EventTarget(), { hidden: false, baseURI: 'https://host.invalid/harness/' })
  globals.document = doc
  const requests: { url: URL; signal: AbortSignal; resolve: (response: Response) => void }[] = []
  testCase.mock.method(globalThis, 'fetch', (url: URL, options: RequestInit) => {
    assert.equal(options.credentials, 'same-origin')
    assert.equal(options.cache, 'no-store')
    assert.equal(url.pathname, '/harness/api/acp-agents/activity')
    return new Promise<Response>(resolve => requests.push({ url, signal: options.signal!, resolve }))
  })
  const slots = new Map<string, ComponentType<SlotProps>>()
  let translations: Record<string, Labels>
  plugin.apply({
    effect: (install: () => unknown) => install(),
    locale: { register(_ns: string, labels: Record<string, Labels>) { translations = labels } },
    slots: {
      inject: (_slot: string, install: () => unknown) => install(),
      register: ({ name }: { name: string }, comp: ComponentType<SlotProps>) => { slots.set(name, comp) },
    },
  })
  assert.deepEqual([...slots.keys()].sort(), [DOCK, FOOTER].sort())
  const labels = translations!.zh
  let tree: ReactTestRenderer
  let catalogReads = 0
  testCase.after(async () => {
    if (tree) await act(() => tree.unmount())
    delete globals.document
  })
  return {
    requests, doc, clock, translations: translations!,
    get tree() { return tree },
    get catalogReads() { return catalogReads },
    async show(id: string, seats: readonly string[], { running = false, blank = false, child = false, listedChild = false, catalog = true } = {}) {
      const props: SlotProps = {
        sessionId: id, useSession: selector => selector({ running, blank, subagent: child ? {} : null }),
        useSessions: selector => {
          catalogReads++
          return selector({
            byId: { [id]: { origin: listedChild ? 'subagent' : 'user' } },
            projectionsBySession: { [id]: { values: { subagentCatalog: catalog ? [{}] : [] } } },
          })
        },
        t: (key, args = {}) => labels[key].replace(/\{(\w+)\}/g, (_, name: string) => String(args[name])),
      }
      const elements = seats.map(slot => createElement(slots.get(slot)!, { ...props, key: slot }))
      await act(async () => {
        const element = createElement(Fragment, null, ...elements)
        if (tree) tree.update(element)
        else tree = create(element)
      })
    },
    async respond(index: number, rows: unknown[]) {
      await act(async () => requests[index].resolve(Response.json({ rows })))
    },
    async tick(ms: number) { await act(async () => clock.tick(ms)) },
    async visibility(hidden: boolean) {
      doc.hidden = hidden
      await act(async () => { doc.dispatchEvent(new Event('visibilitychange')) })
    },
  }
}

function text(node: ReactTestInstance): string {
  return node.children.map(child => typeof child === 'string' ? child : child.type === 'style' ? '' : text(child)).join(' ')
}

function row(id: string, state: ActivityRow['state']): ActivityRow {
  return { id, state, title: `检查 ${id} 🐳`, profile: 'codex', model: 'astra', startedAt: Date.now() - 62000, toolCalls: 9 }
}

test('blank and idle sessions stay quiet and the eight locale contracts match', async t => {
  const p = page(t)
  const { en, ...others } = p.translations
  assert.deepEqual(Object.keys(p.translations).sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
  for (const labels of Object.values(others)) {
    assert.deepEqual(Object.keys(labels).sort(), Object.keys(en).sort())
    for (const key of Object.keys(en)) assert.deepEqual(labels[key].match(/\{\w+\}/g), en[key].match(/\{\w+\}/g))
  }
  await p.show('new', [DOCK], { blank: true })
  assert.equal(p.requests.length, 0)
  await p.show('past', [DOCK])
  await p.respond(0, [{ ...row('broken', 'completed'), title: {} }])
  assert.equal(p.tree.toJSON(), null)
  await p.tick(60000)
  assert.equal(p.requests.length, 1, 'empty idle sessions do not poll')
  assert.equal(p.catalogReads, 0, 'the catalog selector stays unmounted without ACP history')
})

test('the catalog and dock share a live request and show concurrent work, earlier calls and final times', async t => {
  const p = page(t)
  const id = 'α & /?𠮷'
  await p.show(id, [DOCK, FOOTER], { running: true })
  assert.equal(p.requests.length, 1)
  assert.deepEqual(p.requests[0].url.searchParams.getAll('sessionId'), [id])
  const active = { ...row('A', 'running'), currentTool: 'read' }
  const latest = { ...row('C', 'timeout'), endedAt: Date.now() - 1000 }
  const previous = ['completed', 'cancelled', 'error', 'refusal', 'max-tokens'].map(state => ({
    ...row(state, state as ActivityRow['state']), endedAt: Date.now() - 2000,
  }))
  await p.respond(0, [active, row('B', 'starting'), latest, ...previous])
  const footer = p.tree.root.findByType('h3').parent!
  const button = p.tree.root.findByType('button')
  assert.match(text(button), /2 项进行中/)
  for (const phrase of ['正在使用 read', '调用工具 9 次', '检查 B 🐳', '1:02', '1:01']) {
    assert.ok(text(footer).includes(phrase), phrase)
  }
  for (const state of ['进行中', '启动中', '已超时', '已完成', '已取消', '失败', '已拒绝', '已达 token 上限']) assert.ok(text(footer).includes(state), state)
  assert.equal(footer.findAllByType('details').length, 1)
  await act(async () => button.props.onClick())
  assert.equal(button.props['aria-expanded'], true)
  await p.tick(1000)
  assert.ok(text(button).includes('1:03'))
  assert.equal(p.requests.length, 1)
  await act(async () => button.props.onClick())
  await p.show(id, [FOOTER, DOCK], { running: false })
  assert.equal(p.requests.length, 2)
  await p.respond(1, [latest])
  for (const control of [p.tree.root.findByType('button'), p.tree.root.findByType('li')]) assert.ok(text(control).includes('1:01'))
  await p.tick(60000)
  assert.ok(text(p.tree.root.findByType('li')).includes('1:01'), 'terminal elapsed time is frozen')
  assert.equal(p.tree.root.findAllByType('button').length, 0, 'the collapsed composer summary expires')
  assert.equal(p.requests.length, 2)
})

test('old results stay reachable in nested callers and roots without a published child', async t => {
  const p = page(t)
  const id = 'caller'
  await p.show(id, [DOCK], { catalog: false })
  const failed = { ...row('启动失败', 'error'), endedAt: Date.now() - 31000, toolCalls: 0 }
  await p.respond(0, [failed])
  const button = () => p.tree.root.findByType('button')
  assert.equal(text(button()).trim(), 'ACP 任务')
  await act(async () => button().props.onClick())
  assert.match(text(p.tree.root.findByType('li')), /启动失败/)
  await act(async () => button().props.onClick())
  await p.show(id, [DOCK], { catalog: true })
  assert.equal(p.tree.toJSON(), null, 'a root with native history has no extra collapsed entry')
  for (const mode of [{ child: true }, { listedChild: true }]) {
    await p.show(id, [DOCK], { ...mode, catalog: true })
    assert.equal(text(button()).trim(), 'ACP 任务')
    await act(async () => button().props.onClick())
    assert.match(text(p.tree.root.findByType('li')), /启动失败/)
    await act(async () => button().props.onClick())
  }
  assert.equal(p.requests.length, 1, 'native catalog and identity updates use the existing Session store')
})

test('an idle session retries a failed first read, restores history, then stops polling', async t => {
  const p = page(t)
  await p.show('past', [FOOTER, DOCK])
  await act(async () => p.requests[0].resolve(new Response(null, { status: 503 })))
  await p.tick(8000)
  assert.equal(p.requests.length, 2, 'both slots share one retry')
  await act(async () => p.requests[1].resolve(new Response(null, { status: 503 })))
  await p.tick(8000)
  assert.equal(p.requests.length, 2, 'consecutive failures back off')
  await p.tick(8000)
  assert.equal(p.requests.length, 3)
  await p.respond(2, [{ ...row('past job', 'completed'), endedAt: Date.now() - 60000 }])
  assert.match(text(p.tree.root.findByType('li')), /past job/)
  await p.tick(60000)
  assert.equal(p.requests.length, 3)
})

test('a temporarily unavailable background call retries and an access denial clears its rows', async t => {
  const p = page(t)
  await p.show('background', [FOOTER])
  await p.respond(0, [row('active', 'running')])
  await p.tick(2500)
  await act(async () => p.requests[1].resolve(new Response(null, { status: 503 })))
  assert.equal(p.tree.toJSON(), null)
  await p.tick(8000)
  await p.respond(2, [row('active', 'running')])
  assert.match(text(p.tree.root.findByType('li')), /进行中/)
  await p.tick(2500)
  await act(async () => p.requests[3].resolve(new Response(null, { status: 403 })))
  assert.equal(p.tree.toJSON(), null)
  await p.tick(60000)
  assert.equal(p.requests.length, 4)
})

test('session switches, hidden pages and unmounts abort pending work and discard stale responses', async t => {
  const p = page(t)
  await p.show('one', [DOCK, FOOTER])
  await p.show('two', [DOCK, FOOTER])
  assert.ok(p.requests[0].signal.aborted)
  await p.respond(0, [row('stale', 'running')])
  assert.equal(p.tree.toJSON(), null)
  await p.visibility(true)
  assert.ok(p.requests[1].signal.aborted)
  await p.respond(1, [row('also stale', 'running')])
  await p.tick(60000)
  assert.equal(p.tree.toJSON(), null)
  assert.equal(p.requests.length, 2)
  await p.visibility(false)
  const history = { ...row('finished', 'completed'), endedAt: Date.now() - 45000 }
  await p.respond(2, [history])
  assert.equal(p.tree.root.findAllByType('button').length, 0, 'old history leaves the composer clear')
  assert.match(text(p.tree.root.findByType('li')), /finished/)
  await p.show('three', [DOCK, FOOTER])
  await p.show('three', [])
  assert.ok(p.requests[3].signal.aborted)
  await p.visibility(true)
  await p.visibility(false)
  assert.equal(p.requests.length, 4)
})
