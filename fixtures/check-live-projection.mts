// From the workspace, after building ACP, run node plugins/dsh-acp-agents/fixtures/check-live-projection.mts.
// This opt-in test uses a fresh DSH Web profile and two disposable browser clients. No vendor credentials.
// Add --combined to include the prebuilt watched, archive and activity hub plugins in both registration orders.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { byLabel, bySel, byText, open, type Page } from '../../../tools/dsh-web-drive/lib/page.mts'
import { click, composer, fixtureReply, loadTarget, prepare, redact, sendDraft, withEnvironment } from '../../../packages/dsh-plugin-shots/dist/index.js'
import type { AcpConversationView, AcpStateView } from '../src/lib/session-protocol.ts'
import { checkArchive, checkBrowser, checkPermissions, checkProcess, prepareCombined } from './projection-combined.mts'

const combined = process.argv.includes('--combined')
const pluginDir = fileURLToPath(new URL('../', import.meta.url))
const agent = fileURLToPath(new URL('./projection-agent.mts', import.meta.url))
const sessionApi = '/api/acp-agents/sessions/'
const id = 'a6ec0b27-dc44-4dd6-bf45-6869a85db2a7'
const ordinaryId = '01950000-0000-7000-8000-000000000001'
const sourceRow = `[data-row-key="session:acp:${id}"]`
const original = `[data-acp-original="${id}"]`
const title = 'Repair date export'
const input = '.acp-composer-wrap textarea:enabled'
const more = byLabel('更多', '.acp-header-utilities button')
const preview = '.acp-handoff-structure'
const oldMessage = 'Do not redirect this ACP prompt'
const queued = 'Leave this follow-up in the queue'
const otherDraft = 'Separate draft on the queueing client'
const draft = 'Keep this note in ACP'
const unsentText = /Do not redirect|Keep this note|Leave this follow-up|Separate draft on the queueing client/
const followup = 'Continue checking dates in DSH'
const confirm = byText('确认由 DSH 接管', '.acp-handoff-footer button')
const review = byText('核对交接方式', '.acp-handoff-footer button')
const desktop = { width: 1366, height: 900, deviceScaleFactor: 1, mobile: false }
type Theme = 'light' | 'dark'
type Profile = { home: string; workspace: string }

// Match the first two turns of native-restart.mjs, including a prior approval and a reused tool ID.
function source(cwd: string, workspaceId: string) {
  const start = Date.now() - 60_000
  return {
    id, workspaceId, title, cwd, createdAt: start, updatedAt: start + 10, revision: 10, status: 'idle',
    profileId: 'local', profileLabel: 'Local ACP', acpSessionId: 'PRIVATE-vendor', canLoadSession: true,
    configOptions: [], entries: [
      { kind: 'user', text: 'Fix export', endedAt: start + 5, stopReason: 'end_turn' },
      { kind: 'assistant', text: 'Inspecting dates', streaming: false },
      { kind: 'user', text: 'Keep API', steered: true },
      { kind: 'tool', title: 'Edit', toolKind: 'edit', toolCallId: 'old', status: 'completed',
        diffs: [{ path: 'parser.ts', oldText: 'PRIVATE-before', newText: 'PRIVATE-after' }] },
      { kind: 'assistant', text: 'Handled empty dates', streaming: false },
      { kind: 'wake', source: 'ci', summary: 'Check export', endedAt: start + 10, stopReason: 'cancelled' },
      { kind: 'permission', requestId: 'old', title: 'Execute', command: 'PRIVATE-command', status: 'selected',
        options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_always' }], selectedOptionId: 'yes' },
      { kind: 'tool', title: 'Check', toolKind: 'execute', toolCallId: 'old', command: 'PRIVATE-command',
        status: 'failed', exitCode: 1, output: 'PRIVATE-log' },
      { kind: 'plan', entries: [{ status: 'pending', content: 'Check timezone case' }] },
      { kind: 'assistant', text: 'Retrying', streaming: false },
    ].map((entry, n) => ({ ...entry, id: `entry-${n}`, at: start + n + 1 })),
  }
}

async function workspaceInfo(home: string) {
  const storage = JSON.parse(await readFile(join(home, 'storages/workspace.json'), 'utf8'))
  const workspaceId = storage.global.defaultWorkspaceId as string
  assert.deepEqual(storage.global.workspaceIds, [workspaceId])
  const workspace = storage.tables.workspaces[workspaceId]
  return { workspaceId, path: workspace.path as string, ids: workspace.sessionIds as string[] }
}

async function nativeLogs(home: string) {
  const root = join(home, 'sessions')
  return (await readdir(root, { recursive: true })).filter(path => path.endsWith('session.v4.jsonl')).sort()
}

async function verifyHistory(env: Profile, destination: string, continued = false) {
  const logs = (await nativeLogs(env.home)).filter(path => dirname(path).endsWith(destination))
  assert.equal(logs.length, 1, 'one durable destination')
  const journal = await readFile(join(env.home, 'sessions', logs[0]), 'utf8')
  const [header, ...records] = journal.trim().split('\n')
  assert.equal(JSON.parse(header).cwd, env.workspace)
  assert.equal(JSON.parse(header).id, destination)
  assert.doesNotMatch(journal, unsentText)
  assert.doesNotMatch(journal, /PRIVATE-/)
  const events = records.map(row => JSON.parse(row)) as SessionEvent[]
  const seedEnd = events.findIndex(e => e.type === 'session/end-seed')
  assert.ok(seedEnd > 0)
  const seed = events.slice(0, seedEnd)
  assert.deepEqual(events.filter(e => e.type === 'turn/start').map(e => e.data.turn), continued ? [1, 2, 3, 4] : [1, 2, 3])
  assert.deepEqual(seed.filter(e => e.type === 'turn/end').map(e => e.data.reason.kind), ['completed', 'aborted', 'completed'])
  assert.equal(seed.some(e => /^(request|model|agent\/inbox|permission|approval)\//.test(e.type)), false)
  const messages = seed.flatMap(e => {
    if (e.type === 'user/message' && e.data.source.kind === 'user') return e.data.content.map(c => [e.data.role, c.type === 'text' && c.text])
    if (e.type !== 'assistant/message') return []
    return e.data.message.content.filter(c => c.type === 'text').map(c => [e.data.message.role, c.text])
  })
  assert.deepEqual(messages, [
    ['user', 'Fix export'], ['assistant', 'Inspecting dates'], ['user', 'Keep API'], ['assistant', 'Handled empty dates'],
    ['assistant', 'Retrying'], ['user', 'Recheck'], ['assistant', 'Checking dates'], ['assistant', 'Timezone failed'],
  ])
  assert.match(JSON.stringify(seed), /parser\.ts.*Check export.*allow_always.*Check timezone case/s)
  const tools = seed.filter(e => e.type === 'tool/call')
  assert.deepEqual(tools.map(e => e.data.name), Array(3).fill('acp_history'))
  const ids = tools.map(e => e.data.callId)
  assert.equal(new Set(ids).size, 3)
  const results = seed.filter(e => e.type === 'tool/result')
  assert.deepEqual(results.map(e => e.data.message.toolCallId), ids)
  assert.deepEqual(results.map(e => e.data.message.isError), [false, true, true])
  assert.doesNotMatch(JSON.stringify(events.slice(seedEnd)), /allow_always|acp_history/)
}

async function seed({ home, workspace }: Profile, modelConfig: string) {
  const info = await workspaceInfo(home)
  assert.equal(info.path, workspace)
  assert.deepEqual(info.ids, [ordinaryId])
  // The title-history seed has no turn. A completed turn makes it visible to the ordinary session list.
  const [project] = await readdir(join(home, 'sessions'))
  const ordinaryLog = join(home, 'sessions', project, info.ids[0], 'session.v4.jsonl')
  const prior = (await readFile(ordinaryLog, 'utf8')).trim().split('\n').length - 1
  const at = Date.now() - 120_000
  await appendFile(ordinaryLog, [
    { type: 'turn/start', data: { turn: 1 } }, { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ].map((data, i) => JSON.stringify({ ...data, time: at + i, seq: prior + i }) + '\n').join(''))
  const records = join(home, 'storages/acp_session/conversations')
  await mkdir(records, { recursive: true })
  await writeFile(join(records, `${id}.json`), JSON.stringify({ version: 1, record: source(workspace, info.workspaceId) }), { flag: 'wx' })
  await appendFile(join(home, 'profiles/web/cordis.patch.yml'), `- id: dsh-acp-agents
  config:
    profiles:
      - id: local
        label: Local ACP
        command: ${JSON.stringify(process.execPath)}
        args: ${JSON.stringify(combined ? [agent, '--permissions'] : [agent])}
        permission: reject
        sessionPermission: ask
${modelConfig}
`)
}

async function readConversation(page: Page) {
  return await page.eval(`fetch('${sessionApi}conversation?id=${id}').then(r=>r.json()).then(d=>d.conversation)`) as AcpConversationView
}

async function cdp(page: Page, method: string, params?: Record<string, unknown>) {
  const reply = await page.session.send(method, params)
  assert.equal(reply.error, undefined, method)
  return reply.result
}

async function bounded<T>(task: Promise<T>, ms: number) {
  const signal = AbortSignal.timeout(ms)
  return await Promise.race([task, once(signal, 'abort').then((): never => { throw signal.reason })])
}

async function readLayout(page: Page, theme: Theme, selector: string) {
  for (const viewport of [{ width: 390, height: 844, mobile: true }, { width: 320, height: 568, mobile: true }, desktop]) {
    await cdp(page, 'Emulation.setDeviceMetricsOverride', { deviceScaleFactor: 1, ...viewport })
    await cdp(page, 'Emulation.setTouchEmulationEnabled', { enabled: viewport.mobile })
    await page.waitFor(`innerWidth === ${viewport.width} && Boolean(${bySel(selector)})`)
    if (selector === original) {
      await page.waitFor(`(() => {
        const node = document.querySelector('${original}')
        const rect = node.getBoundingClientRect()
        const contains = x => node.contains(document.elementFromPoint(x, rect.y + rect.height / 2))
        return contains(rect.x + rect.width / 2) && contains(rect.right - 2)
      })()`, 3000)
    }
    const layout = await page.eval(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
      const region = document.querySelector(${JSON.stringify(selector)})
      const rect = region.getBoundingClientRect()
      resolve({ theme: getComputedStyle(document.documentElement).colorScheme,
        visible: rect.width > 0 && rect.height > 0 && rect.top >= -1 && rect.bottom <= innerHeight + 1,
        overflow: Math.max(0, document.documentElement.scrollWidth - innerWidth, region.scrollWidth - region.clientWidth - 1),
      })
    })))`)
    assert.deepEqual(layout, { theme, visible: true, overflow: 0 }, `${theme} ${viewport.width}px ${selector}`)
  }
}

async function choose(page: Page, label: string) {
  const tab = byText(label, '.acp-handoff [role="tab"]')
  await click(page, tab, label)
  await page.waitFor(`(${tab})?.getAttribute('aria-selected') === 'true'`)
  const text = await page.eval(`document.querySelector('${preview}').innerText`) as string
  assert.doesNotMatch(text, /PRIVATE-/)
  assert.match(text, /Fix export.*Keep API.*Handled empty dates.*Check export.*allow_always.*Check timezone case.*Recheck/s)
  return text
}

async function openSource(page: Page) {
  await click(page, bySel(sourceRow), 'workspace ACP row')
  await page.waitFor(`Boolean(${bySel(input)})`)
  await page.waitFor(`document.querySelector('.acp-recipient')?.innerText.includes('Local ACP')`)
}

async function reviewWithKeyboard(page: Page) {
  const tab = (name: string) => byText(name, '.acp-handoff [role="tab"]')
  await page.eval(`(${review}).focus()`)
  await page.key('Enter')
  await page.waitFor(`(${confirm})?.disabled === false`)
  for (const [key, name] of [['', '由 DSH 接管'], ['Enter', '由 DSH 接管'], ['ArrowRight', '复制到 DSH'],
    ['ArrowRight', '从这一轮分支'], ['ArrowLeft', '复制到 DSH'], ['ArrowLeft', '由 DSH 接管']]) {
    if (key) await page.key(key)
    await page.waitFor(`(${tab(name)}) === document.activeElement && document.activeElement.getAttribute('aria-selected') === 'true'`, 2500)
  }
  // A second click from a double click must not confirm a newly mounted takeover action.
  const point = await page.center(confirm)
  assert.ok(point)
  for (const type of ['mousePressed', 'mouseReleased']) {
    await cdp(page, 'Input.dispatchMouseEvent', { type, button: 'left', clickCount: 2, ...point })
  }
  await page.waitFor(`(${confirm})?.disabled === false`)
}

// In one run, deliberately race a manual submission against takeover. In the other, hold the
// first request the queue sends on returning to idle while another follow-up is still queued.
async function prepareOldPrompt(page: Page, url: string, queue: boolean) {
  const endpoint = `${new URL(url).origin}${sessionApi}action`
  await cdp(page, 'Network.enable')
  await cdp(page, 'Fetch.enable', { patterns: [{ urlPattern: endpoint, requestStage: 'Request' }] })
  if (queue) {
    await page.waitFor(`document.querySelector('.acp-main')?.innerText.includes('Checking dates')`)
    for (const text of [oldMessage, queued]) {
      assert.equal(await page.typeInto(input, text), 'textarea')
      await page.key('Enter')
      await page.waitFor(`document.querySelector('.acp-queue-list')?.innerText.includes(${JSON.stringify(text)})`)
    }
    assert.equal(await page.typeInto(input, otherDraft), 'textarea')
    assert.ok(!page.session.events.some(e => e.method === 'Fetch.requestPaused'))
  }
  return endpoint
}

async function holdOldPrompt(page: Page, endpoint: string, queue: boolean) {
  if (!queue) {
    assert.equal(await page.typeInto(input, oldMessage), 'textarea')
    await page.key('Enter')
  }
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const event = page.session.events.find(e => e.method === 'Fetch.requestPaused')
    if (event) {
      const { requestId, networkId, request } = event.params as {
        requestId: string, networkId: string, request: { url: string, method: string, postData: string }
      }
      assert.equal(request.url, endpoint)
      assert.equal(request.method, 'POST')
      assert.deepEqual(JSON.parse(request.postData), { action: 'prompt', id, text: oldMessage })
      return { requestId, networkId }
    }
    await pause(20)
  }
  throw new Error('The second client did not submit an ACP prompt')
}

async function assertRejected(page: Page, held: { requestId: string; networkId: string }) {
  await cdp(page, 'Fetch.continueRequest', { requestId: held.requestId })
  await cdp(page, 'Fetch.disable')
  const observed = (method: string) => page.session.events.find(event => event.method === method
    && (event.params as { requestId: string }).requestId === held.networkId)?.params
  const deadline = Date.now() + 5000
  while (!observed('Network.loadingFinished') && Date.now() < deadline) await pause(25)
  const response = observed('Network.responseReceived') as { response: { status: number } }
  assert.equal(response?.response.status, 409, 'Host rejects the second client’s pre-transfer prompt')
  const result = await cdp(page, 'Network.getResponseBody', { requestId: held.networkId }) as { body: string }
  assert.equal(JSON.parse(result.body).error.code, 'takeover-conflict')
}

function assertClientErrors(page: Page, expectRejection = false) {
  const errors = page.errors()
  assert.deepEqual(errors.consoleErrors, [])
  assert.deepEqual(errors.exceptions, [])
  assert.ok(!errors.logErrors.length || (expectRejection && errors.logErrors.length === 1 && /network: .*409/.test(errors.logErrors[0])))
}

async function checkUnsent(page: Page, expected: string[]) {
  await page.waitFor(`document.querySelector('.acp-takeover')?.innerText.includes('已由 DSH 接管')`)
  assert.equal(await page.eval(`Boolean(${bySel(input)})`), false)
  if (!await page.eval(`document.querySelector('.acp-unsent')?.open`)) {
    await click(page, bySel('.acp-unsent summary'), 'view unsent ACP content')
  }
  await page.waitFor(`document.querySelectorAll('.acp-unsent[open] .acp-unsent-row').length === ${expected.length}`, 3500)
  const rows = await page.eval(`[...document.querySelectorAll('.acp-unsent-row > div')].map(e=>e.innerText)`)
  assert.deepEqual(rows, expected, 'only this tab’s draft, then its unsent follow-ups in queue order, exactly once')
  assert.equal(await page.eval(`${unsentText}.test(JSON.stringify(localStorage))`), false)
}

async function uniqueRow(page: Page, destination: string) {
  const row = `[data-row-key="session:${destination}"]`
  await page.waitFor(`document.querySelector('${row} [data-acp-destination]')?.innerText === 'DSH'
    && !document.querySelector('${sourceRow}')`)
  await page.waitFor(`document.querySelector('${row}')?.innerText.includes(${JSON.stringify(title)})`)
  assert.equal(await page.eval(`document.querySelector('[data-sidebar-list-area]').innerText.includes('查看 ACP 原件')`), false)
  const matches = await page.eval(`[...document.querySelectorAll('[data-row-key^="session:"]')]
    .filter(e=>e.innerText.includes(${JSON.stringify(title)})).map(e=>e.dataset.rowKey)`)
  assert.deepEqual(matches, [`session:${destination}`])
  return bySel(row)
}

async function nativeChat(page: Page) {
  await page.waitFor(`Boolean(${bySel(composer)}) && Boolean(${bySel(original)})`)
  await page.waitFor(`document.body.innerText.includes('Timezone failed')`)
  assert.doesNotMatch(await page.eval(`document.querySelector('${composer}').innerText`) as string, unsentText)
}

async function reload(page: Page) {
  const origin = await page.eval('performance.timeOrigin')
  await page.reload()
  await page.waitFor(`performance.timeOrigin !== ${origin} && document.readyState === 'complete'`)
}

async function checkRestored(page: Page, destination: string, expected: string[]) {
  await reload(page)
  const row = await uniqueRow(page, destination)
  await click(page, row, 'reopen native destination after reload')
  await nativeChat(page)
  await click(page, bySel(original), 'view original after reload')
  await checkUnsent(page, expected)
  await click(page, byText('打开 DSH 会话'), 'return to native chat')
  await nativeChat(page)
}

async function welcome(page: Page) {
  const proceed = byText('继续')
  await page.waitFor(`Boolean((${proceed}) || document.querySelector('[data-row-key^="session:"]'))`, 20_000)
  if (await page.eval(`Boolean(${proceed})`)) {
    await click(page, proceed, 'acknowledge the DSH preview notice')
    await page.waitFor(`!(${proceed})`)
  }
  const state = await page.eval(`fetch('${sessionApi}state').then(r=>r.json())`) as AcpStateView
  assert.deepEqual(state.profiles, [{ id: 'local', label: 'Local ACP' }])
  assert.deepEqual(state.conversations.map(row => row.id), [id])
  assert.deepEqual(state.processes, [])
  await page.waitFor(`document.querySelector('${sourceRow}')?.innerText.includes(${JSON.stringify(title)})`)
  const keys = await page.eval(`[...document.querySelectorAll('[data-sidebar-list-area] [data-row-key]')].map(e=>e.dataset.rowKey)`) as string[]
  assert.deepEqual(keys.filter(key => key.startsWith('workspace:') || key === `session:${ordinaryId}` || key === `session:acp:${id}`),
    [`workspace:${state.conversations[0].workspaceId}`, `session:acp:${id}`, `session:${ordinaryId}`])
}

async function exercise(page: Page, second: Page, url: string, env: Profile, theme: Theme, calls: string[]) {
  await welcome(page)
  if (combined) await checkBrowser(page, sourceRow, ordinaryId)
  await openSource(page)
  await welcome(second)
  await openSource(second)
  await readLayout(page, theme, '.acp-composer-card')
  const before = await readConversation(page)
  assert.equal(before.live, false)
  assert.equal(before.entries.length, 10)
  const initial = await workspaceInfo(env.home)
  const initialLogs = await nativeLogs(env.home)
  assert.ok(!initial.ids.includes(`session-${id}`))
  assert.ok(!(await readdir(env.workspace)).includes('acp-events'))
  assert.equal(await page.typeInto(input, 'Recheck'), 'textarea')
  await page.key('Enter')
  await page.waitFor(`document.querySelector('.acp-main')?.innerText.includes('Checking dates')`)
  const key = combined ? await checkPermissions(page, () => readConversation(page)) : undefined
  await click(page, more, 'more actions')
  await click(page, byText('交接预览'), 'handoff preview')
  await page.waitFor(`document.querySelector('${preview}')?.innerText.includes('in_progress')`)
  const detailed = await choose(page, '详细')
  assert.match(detailed, /Inspecting dates.*parser\.ts.*Checking dates.*in_progress/s)
  const brief = await choose(page, '骨架')
  assert.doesNotMatch(brief, /parser\.ts|Inspecting dates/)
  assert.match(brief, /in_progress/)
  assert.equal(await choose(page, '详细'), detailed)
  await readLayout(page, theme, preview)
  await click(page, review, 'review pending turn')
  await page.waitFor(`(${confirm})?.disabled === true`)
  const queue = theme === 'dark'
  const expected = queue ? [otherDraft, oldMessage, queued] : [oldMessage]
  const endpoint = await prepareOldPrompt(second, url, queue)
  await writeFile(join(env.workspace, 'finish-checks'), '', { flag: 'wx' })
  await page.waitFor(`document.querySelector('${preview}')?.innerText.includes('Timezone failed')`)
  await page.waitFor(`(${confirm})?.disabled && Boolean(${byText('已核对最新内容')})`)
  const settled = await page.eval(`document.querySelector('${preview}').innerText`) as string
  assert.doesNotMatch(settled, /in_progress|PRIVATE-/)
  assert.match(settled, /Checking dates.*failed.*退出码 7.*Timezone failed/s)
  await click(page, byText('已核对最新内容'), 'acknowledge changes')
  await page.waitFor(`(${confirm})?.disabled === false`)
  await page.key('Escape')
  await page.waitFor(`!document.querySelector('${preview}')`)
  const after = await readConversation(page)
  assert.equal(after.status, 'idle')
  if (combined) await checkProcess(page, '空闲保活', key)
  assert.deepEqual(after.entries.slice(0, 10), before.entries)
  assert.deepEqual(after.entries.filter(e => e.kind === 'tool').map(e => e.status), ['completed', 'failed', 'failed'])
  assert.equal(await readFile(join(env.workspace, 'acp-events'), 'utf8'), 'spawn\nload\nprompt\n')
  await second.waitFor(`document.querySelector('.acp-main')?.innerText.includes('Timezone failed')`)
  const held = await holdOldPrompt(second, endpoint, queue)
  await reload(page)
  await openSource(page)
  assert.equal(await page.typeInto(input, draft), 'textarea')
  await click(page, more, 'more actions')
  await click(page, byText('交接预览'), 'reopen preview')
  await page.waitFor(`document.querySelector('${preview}')?.innerText.includes('Timezone failed')`)
  assert.equal(await page.eval(`document.querySelector('${preview}').innerText`), settled)
  await reviewWithKeyboard(page)
  await readLayout(page, theme, '.acp-handoff-footer')
  assert.ok(await page.eval(`document.querySelector('.acp-handoff-target').innerText.includes(${JSON.stringify(env.workspace)})`))
  assert.deepEqual(await readConversation(page), after)
  assert.deepEqual(await workspaceInfo(env.home), initial)
  assert.deepEqual(await nativeLogs(env.home), initialLogs)
  assert.equal(calls.length, 0)
  await click(page, confirm, 'confirm DSH takeover')
  await nativeChat(page)
  await second.waitFor(`document.querySelector('.acp-takeover')?.innerText.includes('已由 DSH 接管')`)
  await assertRejected(second, held)
  await checkUnsent(second, expected)
  const frozen = await readConversation(page)
  assert.deepEqual(frozen.entries, after.entries)
  assert.equal(frozen.live, false)
  assert.equal(frozen.takeover?.phase, 'complete')
  assert.equal(frozen.takeover?.level, 'detailed')
  assert.equal(frozen.takeover?.workspaceId, initial.workspaceId)
  const destination = frozen.takeover!.targetId
  assert.equal(destination, `session-${id}`)
  assert.deepEqual((await workspaceInfo(env.home)).ids.filter(key => !initial.ids.includes(key)), [destination])
  assert.equal((await nativeLogs(env.home)).length, initialLogs.length + 1)
  await uniqueRow(page, destination)
  await uniqueRow(second, destination)
  if (combined) await checkProcess(page)
  await verifyHistory(env, destination)
  await readLayout(page, theme, original)
  await click(page, bySel(original), 'view original')
  await checkUnsent(page, [draft])
  await readLayout(page, theme, '.acp-takeover')
  await checkRestored(page, destination, [draft])
  await checkRestored(second, destination, expected)
  assert.deepEqual(await readConversation(page), frozen)
  assert.equal(calls.length, 0)
  await sendDraft(page, followup)
  await page.waitFor(`document.body.innerText.includes(${JSON.stringify(fixtureReply)})`)
  assert.equal(calls.length, 1)
  assert.equal(JSON.parse(calls[0]).model, 'mock/fixture')
  const body = calls[0]
  assert.ok(/Fix export.*Inspecting dates.*Keep API.*Check export.*Recheck.*Timezone failed.*Continue checking dates in DSH/s.test(body))
  assert.ok(!body.includes('PRIVATE-') && !unsentText.test(body), 'hidden tool details and unsent messages stay local')
  await verifyHistory(env, destination, true)
  if (combined) await checkArchive(page, ordinaryId)
  assert.deepEqual(await readConversation(page), frozen)
  assert.equal(await readFile(join(env.workspace, 'acp-events'), 'utf8'), 'spawn\nload\nprompt\neof\n')
}

async function run(theme: Theme) {
  const base = await realpath(tmpdir())
  const root = await mkdtemp(join(base, 'dsh-acp-web-'))
  const home = join(root, 'home'), workspace = join(root, 'project')
  const modelCalls: string[] = []
  let localModel: string | undefined
  // Record completions sent to the existing, loopback-only mock. A manual follow-up verifies the counter.
  const probe = createServer(async (request, response) => {
    try {
      if (!localModel || request.method !== 'POST' || request.url !== '/v1/chat/completions') {
        response.writeHead(400).end()
        return
      }
      let body = ''
      for await (const chunk of request.setEncoding('utf8')) body += chunk
      modelCalls.push(body)
      const result = await fetch(`${localModel}/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body, redirect: 'error', signal: AbortSignal.timeout(3000),
      })
      response.writeHead(result.status, { 'content-type': result.headers.get('content-type')! }).end(await result.text())
    } catch { response.writeHead(502).end() }
  })
  try {
    probe.listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const address = probe.address()
    assert.ok(address && typeof address !== 'string')
    if (combined) await prepareCombined(home, workspace, theme)
    else await prepare(home, workspace, pluginDir, false)
    await withEnvironment({ home, workspace }, {
      id: 'acp-projection', pluginDir, scenes: [],
      async seed(fixture, locale) {
        const patch = await readFile(join(home, 'profiles/web/cordis.patch.yml'), 'utf8')
        const modelConfig = patch.split(/^(?=- id: )/m).find(block => block.startsWith('- id: llm-pi-ai'))
        assert.ok(modelConfig)
        localModel = /baseURL: (http:\/\/127\.0\.0\.1:\d+\/v1)$/m.exec(modelConfig)?.[1]
        assert.ok(localModel)
        const loadedOrdinary = await loadTarget(fileURLToPath(new URL('../../dsh-session-title-history/scripts/shots.mts', import.meta.url)))
        assert.equal(loadedOrdinary.kind, 'pilot')
        await loadedOrdinary.pilot.seed!(fixture, locale)
        await seed(fixture, modelConfig.replace(localModel, `http://127.0.0.1:${address.port}/v1`))
      },
    }, theme, 'zh', async url => {
      const page = await open(url, { viewport: desktop, scheme: theme })
      let second: Page | undefined
      try {
        second = await open(url, { viewport: desktop, scheme: theme })
        await bounded(exercise(page, second, url, { home, workspace }, theme, modelCalls), 90_000)
        assertClientErrors(page)
        assertClientErrors(second, true)
      } catch (error) {
        for (const client of [page, second]) {
          if (!client) continue
          const state = await bounded(client.eval('document.body.innerText.slice(0,1800)'), 2000).catch(() => 'unavailable')
          console.error(redact(JSON.stringify({ theme, state, errors: client.errors() })))
        }
        throw error
      } finally { await Promise.all([page.close(), second?.close()]) }
    })
    assert.equal(modelCalls.length, 1)
    console.log(`${theme} ${combined ? 'combined' : 'standalone'} passed: 1366/390/320, three ACP turns, one native row, stale client rejected, zero automatic calls, one explicit mock continuation`)
  } finally {
    await new Promise<void>(resolve => probe.close(() => resolve()))
    assert.equal(await realpath(root), root)
    assert.equal(dirname(root), base)
    assert.match(root, /[/\\]dsh-acp-web-[\w-]+$/)
    await rm(root, { recursive: true, maxRetries: 3 })
  }
}

// Inherit only the runtime and the platform's basic environment, never the invoking profile or API keys.
for (const name of Object.keys(process.env)) {
  if (!['HOME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP', 'USER', 'LOGNAME', 'SHELL', 'CHROME_BIN',
    'SYSTEMROOT', 'COMSPEC', 'DSH_NODE_EXECUTABLE', 'DSH_INSTALL_DIR'].includes(name)) delete process.env[name]
}
try {
  await run('light')
  await run('dark')
} catch (error) {
  console.error(redact(String(error)))
  process.exitCode = 1
}
