/**
 * Live check of the unified native Hero + embedded `InputBar` with and without
 * the optional `dsh-first-message-motion` plugin.
 *
 * Each profile is disposable, the agent is a local script, and every painted frame is recorded.
 * Run from the workspace root after building both plugins:
 *   node plugins/dsh-acp-agents/fixtures/check-message-motion.mts [--frames <dir>]
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import {
  addLocalPlugin, bySel, byText, click, clickControl, open, openPackage, packageDetail, prepare, q, withEnvironment,
  type Page,
} from '@miorin/dsh-web-drive'

type Rect = readonly [left: number, top: number, width: number, height: number]
interface Frame {
  readonly at: number
  readonly home: { readonly rect: Rect, readonly text: string } | null
  readonly box: Rect | null
  readonly messages: readonly { readonly opacity: number, readonly rect: Rect, readonly text: string }[]
}

const pluginDir = resolve(import.meta.dirname, '..')
const motionDir = resolve(pluginDir, '../dsh-first-message-motion')
const MOTION = '@miorin/dsh-first-message-motion'
const DESKTOP = { width: 1366, height: 860, deviceScaleFactor: 1, mobile: false }
const SHORT = '检查仓库里的过期依赖'
const FOLLOWUP = '再核对一下锁文件有没有漂移'
const LONG = [
  '帮我整理一下这个仓库：',
  '1. 列出主要目录和它们的职责，说明每一部分之间是怎样互相依赖的，并标出其中没有文档的部分',
  '2. 找出没有测试覆盖的模块，并按风险排序',
  '3. 给出一个分三步走的改进计划，每一步都说明要改哪些文件、怎样验证，以及失败时怎样回退',
].join('\n')
const HERO_CARD = '[data-composer-card]:has([data-acp-composer="hero"])'
const HOME = `${HERO_CARD} [data-composer-input][contenteditable="true"]`
const DOCKED = '[data-composer-card]:has([data-acp-composer="active"]) [data-composer-input][contenteditable="true"]'
const SEND_BTN = '[data-acp-primary]:not(:disabled)'
const framesAt = process.argv.indexOf('--frames')
const framesDir = framesAt < 0 ? undefined : resolve(process.argv[framesAt + 1]!)

const FAKE_AGENT = `import { createInterface } from 'node:readline'
const send = o => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n')
let seq = 0
createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'fake-acp', version: '1.0.0' } } })
  if (method === 'session/new') return send({ id, result: { sessionId: 'motion-' + (++seq), configOptions: [] } })
  if (method === 'session/prompt') {
    return setTimeout(() => {
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fixture reply' } } } })
      send({ id, result: { stopReason: 'end_turn' } })
    }, 200)
  }
  if (id !== undefined) send({ id, result: {} })
})
`

/** Record what each painted frame shows. The message channel runs after the frame's own callbacks. */
const RECORD = `(() => {
  const frames = window.__motionFrames = []
  const rect = element => {
    const { left, top, width, height } = element.getBoundingClientRect()
    return [left, top, width, height]
  }
  const shown = selector => {
    const element = document.querySelector(selector)
    return element?.getClientRects().length ? element : null
  }
  const channel = new MessageChannel()
  channel.port1.onmessage = () => {
    if (window.__motionFrames !== frames) return
    const card = shown(${JSON.stringify(HERO_CARD)})
    const box = shown('.dsh-fmm-box')
    frames.push({
      at: performance.now(),
      home: card && { rect: rect(card), text: (card.querySelector('[data-composer-input][contenteditable="true"]')?.innerText ?? '').trim() },
      box: box && rect(box),
      messages: [...document.querySelectorAll('[data-chat-flow-kind="user"] [data-message-bubble]')]
        .filter(element => element.getClientRects().length)
        .map(element => ({ opacity: Number(getComputedStyle(element).opacity), rect: rect(element), text: element.innerText })),
    })
  }
  const loop = () => {
    if (window.__motionFrames !== frames) return
    channel.port2.postMessage(0)
    requestAnimationFrame(loop)
  }
  loop()
})()`

async function openHome(page: Page): Promise<void> {
  // Click native "New Session" if not already on a blank Hero.
  const onHero = await page.eval(`Boolean(document.querySelector('[data-acp-hero-seat]'))`)
  if (!onHero) {
    await click(page, bySel('button[aria-label="新建会话"], button[aria-label="New Session"], button[aria-label="New session"]'), 'open a blank Hero session')
    await page.waitFor(`Boolean(document.querySelector('[data-acp-hero-seat]'))`, 10_000)
  }
  const mode = await page.eval(`document.querySelector('[data-acp-hero-seat]')?.getAttribute('data-acp-hero-seat')`)
  if (mode !== 'acp') {
    await click(page, bySel('[data-acp-hero-seat]'), 'open unified Hero executor menu')
    await click(page, bySel('[data-acp-hero-menu] [role="tab"][id$="-acp-tab"]'), 'show ACP agents')
    await click(page, byText('Fake ACP', '[data-acp-hero-menu] [role="menuitem"]'), 'select Fake ACP')
  }
  await page.waitFor(`Boolean(document.querySelector(${JSON.stringify(HOME)}))`, 10_000)
  await pause(250)
}

/** Type into `field`, submit via `button`, wait for the user bubble, and return recorded frames. */
async function submit(page: Page, field: string, button: string, text: string, waitReply = false): Promise<Frame[]> {
  await page.waitFor(`Boolean(${q(field)})`, 10_000)
  await click(page, bySel(field), field)
  await page.session.send('Input.insertText', { text })
  await page.waitFor(`(${q(field)}?.innerText ?? '').trim() === ${JSON.stringify(text)}`)
  await pause(100)
  await page.eval(RECORD)
  await click(page, bySel(button), 'send')
  await page.waitFor(`[...document.querySelectorAll('[data-chat-flow-kind="user"] [data-message-bubble]')]
    .some(element => element.innerText.trim() === ${JSON.stringify(text)})`, 20_000)
  if (waitReply) await page.waitFor(`document.body.innerText.includes('Fixture reply')`, 15_000)
  await pause(900)
  return await page.eval(`(() => { const value = window.__motionFrames; window.__motionFrames = undefined; return value })()`) as Frame[]
}

/** Send one message from the unified Hero; the session must open with it whether or not anything moved. */
async function send(page: Page, text: string, { checkCleared = true } = {}): Promise<Frame[]> {
  await openHome(page)
  const frames = await submit(page, HOME, SEND_BTN, text, true)
  const last = frames.at(-1)!
  assert.equal(last.home, null, 'the ACP Hero is closed')
  assert.equal(last.box, null)
  assert.deepEqual(last.messages.map(message => [message.text.trim(), message.opacity]), [[text, 1]])
  if (checkCleared) {
    await openHome(page)
    assert.equal(await page.eval(`(${q(HOME)}?.innerText ?? '').trim()`), '', 'the accepted draft is cleared')
  }
  return frames
}

/** Send a follow-up message from the embedded InputBar inside an active ACP-owned conversation. */
async function sendFollowup(page: Page, text: string): Promise<Frame[]> {
  const frames = await submit(page, DOCKED, SEND_BTN, text)
  assert.ok(frames.every(frame => frame.box === null), 'ACP follow-up does not animate via first-message motion')
  assert.ok(frames.every(frame => frame.messages.every(message => message.opacity === 1)), 'ACP messages stay visible')
  assert.equal(frames.at(-1)!.messages.at(-1)!.text.trim(), text)
  assert.equal(await page.eval(`(${q(DOCKED)}?.innerText ?? '').trim()`), '', 'the follow-up draft is cleared')
  return frames
}

const visible = (frame: Frame): boolean => frame.messages.some(message => message.opacity > 0)

function assertFlight(frames: Frame[]) {
  const first = frames.findIndex(frame => frame.box !== null)
  assert.ok(first > 0, 'the card lifts off')
  const flight = frames.slice(first).filter(frame => frame.box !== null)
  const landed = frames[first + flight.length]!
  assert.ok(landed && landed.box === null, 'one continuous flight')
  assert.ok(frames.slice(first + flight.length).every(visible), 'the message stays visible after landing')
  assert.ok(flight.every(frame => !visible(frame)), 'the message is covered while the card is in flight')
  const source = frames[first - 1]!.home!.rect
  const start = flight[0]!.box!
  assert.ok(start.every((value, index) => Math.abs(value - source[index]!) < 60), `it leaves from the card: ${start} / ${source}`)
  const end = flight.at(-1)!.box!
  assert.ok(end.every((value, index) => Math.abs(value - landed.messages[0]!.rect[index]!) <= 2), 'it ends on the message')
  const moving = flight.findIndex(frame => frame.box!.some((value, index) => Math.abs(value - start[index]!) > 0.5))
  assert.ok(flight.length - moving >= 8, `the move is visible, got ${flight.length - moving} frames`)
  return { heldMs: Math.round(flight[moving]!.at - flight[0]!.at), movedMs: Math.round(landed.at - flight[moving]!.at) }
}

function assertStill(frames: Frame[]) {
  assert.ok(frames.every(frame => frame.box === null), 'nothing flies')
  const opened = frames.findIndex(visible)
  assert.ok(opened > 0 && frames.slice(opened).every(visible), 'the message appears once and stays')
  let left = -1
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    if (frames[i]!.home !== null) { left = i; break }
  }
  return { openedMs: Math.round(frames[opened]!.at - frames[left]!.at) }
}

async function setMotion(page: Page, enabled: boolean): Promise<void> {
  await openPackage(page, MOTION, 'zh')
  const control = `${q(packageDetail(MOTION))}?.querySelectorAll('button[role="switch"]')[1]`
  await page.waitFor(`${control} && !${control}.disabled`)
  await pause(900)
  await page.eval(`${control}.scrollIntoView({ block: 'center', behavior: 'instant' })`)
  await clickControl(page, control, 'switch the motion component')
  await page.waitFor(`${control}.getAttribute('aria-checked') === '${enabled}' && Boolean(${q('.dsh-fmm-layer')}) === ${enabled}`)
}

async function record(page: Page, name: string, run: () => Promise<unknown>): Promise<void> {
  if (framesDir === undefined) { await run(); return }
  const start = page.session.events.length
  const casts = () => page.session.events.slice(start).filter(event => event.method === 'Page.screencastFrame')
  await page.session.send('Page.startScreencast', { format: 'png', everyNthFrame: 1, maxWidth: DESKTOP.width, maxHeight: DESKTOP.height })
  let acknowledged = 0
  const timer = setInterval(() => {
    for (const event of casts().slice(acknowledged)) {
      acknowledged++
      void page.session.send('Page.screencastFrameAck', { sessionId: (event.params as { sessionId: number }).sessionId })
    }
  }, 4)
  try { await run() } finally { clearInterval(timer) }
  await page.session.send('Page.stopScreencast')
  await mkdir(join(framesDir, name), { recursive: true })
  await Promise.all(casts().map((event, index) => writeFile(
    join(framesDir, name, `f${String(index).padStart(4, '0')}.png`), Buffer.from((event.params as { data: string }).data, 'base64'))))
}

const profiles = {
  async installed(page: Page) {
    const report: Record<string, unknown> = {}
    await record(page, 'short', async () => { report.short = assertFlight(await send(page, SHORT, { checkCleared: false })) })
    await record(page, 'followup', async () => {
      const frames = await sendFollowup(page, FOLLOWUP)
      report.followup = { frames: frames.length, animated: frames.some(frame => frame.box !== null) }
    })
    await openHome(page)
    assert.equal(await page.eval(`(${q(HOME)}?.innerText ?? '').trim()`), '', 'the accepted draft is cleared')
    await record(page, 'long', async () => { report.long = assertFlight(await send(page, LONG)) })
    await page.session.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    report.reduced = assertStill(await send(page, SHORT))
    await page.session.send('Emulation.setEmulatedMedia', { features: [] })
    await setMotion(page, false)
    report.disabled = assertStill(await send(page, SHORT))
    await setMotion(page, true)
    report.enabledAgain = assertFlight(await send(page, SHORT))
    assert.equal(await page.eval(`${q('.dsh-fmm-layer')}.childElementCount`), 0, 'nothing is left in the layer')
    return report
  },
  async absent(page: Page) {
    assert.equal(await page.eval(`Boolean(${q('.dsh-fmm-layer')})`), false)
    return { short: assertStill(await send(page, SHORT)), long: assertStill(await send(page, LONG)) }
  },
}

async function check(name: keyof typeof profiles, scheme: 'light' | 'dark'): Promise<void> {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-acp-motion-'))
  const home = join(root, 'home'), workspace = join(root, 'project'), agent = join(root, 'fake-acp.mjs')
  try {
    await mkdir(workspace, { recursive: true })
    await writeFile(agent, FAKE_AGENT)
    await prepare(home, workspace, pluginDir, false)
    await withEnvironment({ home, workspace }, {
      async seed() {
        if (name === 'installed') await addLocalPlugin(home, motionDir)
        const patchPath = join(home, 'profiles/web/cordis.patch.yml')
        const patch = await readFile(patchPath, 'utf8')
        await writeFile(patchPath, `${patch}
- id: dsh-acp-agents
  config:
    toolName: ask_acp
    sessions: true
    profiles:
      - id: fake
        label: Fake ACP
        command: ${JSON.stringify(process.execPath)}
        args: [${JSON.stringify(agent)}]
        permission: reject
        sessionPermission: ask
`)
      },
    }, scheme, 'zh', async url => {
      const page = await open(url, { viewport: DESKTOP, scheme })
      try {
        await page.waitFor(`Boolean(document.querySelector('[data-composer-card]')) && Boolean(document.querySelector('[data-acp-hero-seat]'))`, 30_000)
        await pause(900)
        const proceed = byText('继续')
        if (await page.eval(`Boolean(${proceed})`)) {
          await click(page, proceed, 'dismiss the preview notice')
          await page.waitFor(`!(${proceed})`, 5_000)
        }
        const report = await profiles[name](page)
        assert.deepEqual(page.errors(), { consoleErrors: [], exceptions: [], logErrors: [] })
        console.log(name, JSON.stringify(report))
      } finally {
        await page.close()
      }
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

await Promise.all([check('installed', 'light'), check('absent', 'dark')])
