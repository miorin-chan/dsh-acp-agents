#!/usr/bin/env node
// capture.mts — 在一次性 DSH Web 里实拍「由 DSH 接管」，输出同目录的 <状态>.webp，并打印按钮位置（填进 promo.html 的 SPOT）。
//
// 用法: node capture.mts <png-dir>    # PNG 原图留在 <png-dir>；需要 cwebp
//
// 界面、插件和接管流程都是真的；Codex 由同目录的 agent.mjs 代演，DSH 的模型回复由本脚本的本地服务给出，
// 不连接任何账号。依赖工作区的 tools/dsh-web-dev.mts 与 tools/dsh-web-drive，需在 seatbelt 沙箱外运行。

import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join, resolve } from 'node:path'

const HERE = import.meta.dirname, PLUGIN = resolve(HERE, '../../..'), ROOT = resolve(PLUGIN, '../..')
const { withDisposableDir, startDshWebServer, assertDisposableHome } = await import(join(ROOT, 'tools/dsh-web-drive/lib/harness.mts'))
const { open, bySel, byText, dismissWelcomeNotice, sleep } = await import(join(ROOT, 'tools/dsh-web-drive/lib/page.mts'))
const VIEW = { width: 1100, height: 620, mobile: false, deviceScaleFactor: 2 }
const INPUT = '[data-composer-input][contenteditable="true"]'
const ASK = '播放队列这段代码太乱，帮我重构一下', NEXT = '后半段接着改完'
const TITLE = '重构播放队列'
const ORDER = "import { queue } from './state.ts'\n\nexport const next = (loop = false) => queue.shift() ?? (loop ? queue[0] : undefined)\n"
const REPLY = `后半段也改完了，24 条测试全部通过：

- 循环和随机播放都放进了 \`src/queue/order.ts\`
- 按 \`docs/queue.md\` 的思路，\`src/player.ts\` 只管播放`

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'player', type: 'module', scripts: { test: 'node -e "setTimeout(()=>console.log(\'Tests  24 passed (24)\'),1800)"' } }, null, 2),
  'docs/queue.md': '# 播放队列\n\n循环和随机都是「下一首是谁」的问题，放进 `order.ts`；`player.ts` 只管播放。\n',
  'src/player.ts': "import { next } from './queue/state.ts'\n\nexport const skip = () => play(next())\n",
  'src/queue/state.ts': 'export const queue: string[] = []\n',
}
const env = Object.fromEntries(['HOME', 'TMPDIR', 'LANG', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'LC_ALL'].flatMap((k) => process.env[k] ? [[k, process.env[k]!]] : []))
Object.assign(env, { npm_config_offline: 'true', npm_config_update_notifier: 'false', NO_PROXY: 'localhost,127.0.0.1' })

/** One scripted model turn: each call runs a real DSH tool in the disposable workspace, then the reply streams out. */
function model(calls: [string, Record<string, unknown>][]) {
  return createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8').on('data', (c) => { body += c }).on('end', async () => {
      if (req.url === '/v1/models') return void res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock/fixture', object: 'model', owned_by: 'fixture' }] }))
      const data = JSON.parse(body), base = { id: 'chatcmpl-local', created: Math.floor(Date.now() / 1000), model: 'mock/fixture' }
      const last = data.messages.findLastIndex((m: any) => m.role === 'user'), done = data.messages.slice(last + 1).filter((m: any) => m.role === 'tool').length
      const titled = !data.tools?.length, call = titled ? undefined : calls[done]
      const usage = { prompt_tokens: 9200 + 400 * done, completion_tokens: call ? 70 : 150, total_tokens: 9270 + 400 * done }
      if (!data.stream) { res.setHeader('content-type', 'application/json'); return void res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: TITLE }, finish_reason: 'stop' }], usage })) }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const chunk = (delta: unknown, finish_reason: string | null = null, extra = {}) => res.write('data: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }], ...extra }) + '\n\n')
      if (call) {
        chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${done}`, type: 'function', function: { name: call[0], arguments: '' } }] })
        await sleep(1400)
        chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(call[1]) } }] })
        chunk({}, 'tool_calls', { usage })
      } else {
        for (const piece of (titled ? TITLE : REPLY).match(/[\s\S]{1,8}/gu)!) { chunk({ role: 'assistant', content: piece }); await sleep(titled ? 0 : 160) }
        chunk({}, 'stop', { usage })
      }
      res.end('data: [DONE]\n\n')
    })
  })
}

await withDisposableDir('dsh-takeover-', async (temp: string) => {
  const workspace = join(temp, 'player'), home = assertDisposableHome(join(temp, 'home'), { requireInsideTmpdir: true })
  for (const [path, content] of Object.entries(FILES)) { mkdirSync(join(workspace, path, '..'), { recursive: true }); writeFileSync(join(workspace, path), content) }
  const server = model([
    ['read', { file_path: join(workspace, 'docs/queue.md') }],
    ['read', { file_path: join(workspace, 'src/player.ts') }],
    ['write', { file_path: join(workspace, 'src/queue/order.ts'), content: ORDER }],
    ['edit', { file_path: join(workspace, 'src/player.ts'), old_string: "'./queue/state.ts'", new_string: "'./queue/order.ts'" }],
    ['bash', { description: '运行测试', command: 'npm test' }],
  ])
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  let host: any, page: any
  const out = resolve(process.argv[2] ?? join(temp, 'png')), rects: Record<string, unknown> = {}
  mkdirSync(out, { recursive: true })
  const click = async (finder: string) => { await page.waitFor(`Boolean(${finder})`, 15000); const r = await page.click(finder); if (typeof r !== 'object') throw new Error(`${finder} → ${r}`); await sleep(260) }
  const has = (selector: string) => `Boolean(document.querySelector(${JSON.stringify(selector)}))`
  const type = async (value: string) => { await click(bySel(INPUT)); await page.session.send('Input.insertText', { text: value }); await sleep(250) }
  const away = () => page.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 760, y: 30 })
  const rect = (finder: string) => page.eval(`(() => { const r = (${finder})?.getBoundingClientRect(); return r && [r.x, r.y, r.width, r.height].map(Math.round) })()`)
  const shot = async (name: string) => { await page.eval('document.activeElement?.blur?.()'); await away(); await sleep(420); await page.shot(join(out, `${name}.png`)) }
  try {
    execFileSync(process.execPath, [join(ROOT, 'tools/dsh-web-dev.mts'), 'prepare', '--workspace', workspace, '--home', home, '--model-port', String(port), '--prebuilt-plugin', PLUGIN], { cwd: workspace, env, encoding: 'utf8', timeout: 60000 })
    const patch = join(home, 'profiles/web/cordis.patch.yml')
    writeFileSync(patch, readFileSync(patch, 'utf8').replace(/name: ['"]?Fixture model['"]?/, 'name: DeepSeek V4.1 Flash').replace(/displayName: ['"]?Fixture['"]?/, 'displayName: DeepSeek'))
    appendFileSync(patch, `- id: dsh-acp-agents\n  config:\n    profiles: ${JSON.stringify([{ id: 'codex', label: 'Codex', command: process.execPath, args: [join(HERE, 'agent.mjs')], permission: 'reject', sessionPermission: 'ask', idleTimeoutMs: 0 }])}\n    sessions: true\n`)
    host = await startDshWebServer({ home, workspace, env, requireInsideTmpdir: true, timeoutMs: 25000 })
    page = await open(host.url, { scheme: 'light', viewport: VIEW })
    await dismissWelcomeNotice(page, { timeoutMs: 17500 })
    await page.waitFor(has('[data-acp-hero-seat]'), 15000)
    await click(bySel('[data-acp-hero-seat]'))
    await click(bySel('[data-acp-hero-menu] [role="tab"][id$="-acp-tab"]'))
    await click(byText('Codex', '[data-acp-hero-menu] [role="menuitem"]'))
    await page.waitFor(has('[data-acp-composer="hero"]'), 9000)
    await type(ASK); await click(bySel('[data-acp-primary]:not([data-acp-primary-stop]):not(:disabled)'))
    await page.waitFor(has('[data-acp-release="composer"]'), 40000); await sleep(900)
    rects.takeover = await rect(bySel('[data-acp-release="composer"]')); rects.badge = await rect(bySel('[data-acp-header-badge]')); await shot('codex')
    await click(bySel('[data-acp-release="composer"]')); await page.waitFor(has('[data-acp-release-confirm]'), 9000); await sleep(400)
    rects.confirm = await rect(bySel('[data-acp-release-confirm]')); rects.dialog = await rect(bySel('[role="dialog"]')); await shot('confirm')
    await click(bySel('[data-acp-release-confirm]')); await page.waitFor(`${has('[data-acp-provenance]')} && !${has('[data-acp-composer="active"]')}`, 20000); await sleep(900)
    rects.input = await rect(bySel(INPUT))
    const hint = `[...document.querySelectorAll('button')].find((b) => b.parentElement?.innerText.trim().startsWith('开始对话前可以切换模式') || b.parentElement?.parentElement?.innerText.trim().startsWith('开始对话前可以切换模式'))`
    if (await page.eval(`Boolean(${hint})`)) await click(hint)
    rects.model = await rect(byText('DeepSeek V4.1 Flash', 'button')); await shot('handed-over')
    await type(NEXT); await sleep(200); await page.shot(join(out, 'draft.png')); await page.key('Enter')
    for (let i = 0; i < 7; i++) { await sleep(900); await shot(`running-${i}`) }
    await page.waitFor(`document.body.innerText.includes('24 条测试全部通过')`, 40000); await sleep(2600); await shot('done')
    for (const name of ['codex', 'confirm', 'handed-over', 'draft', ...Array.from({ length: 7 }, (_, i) => `running-${i}`), 'done']) execFileSync('cwebp', ['-quiet', '-q', '88', '-m', '6', join(out, `${name}.png`), '-o', join(HERE, `${name}.webp`)])
    console.log(JSON.stringify(rects)); console.log(JSON.stringify(page.errors()).slice(0, 600))
  } catch (error) {
    if (page) { await page.shot(join(out, 'failure.png')).catch(() => {}); console.error(await page.eval('document.body.innerText.slice(-1500)').catch(() => '')) }
    throw error
  } finally {
    await page?.close().catch(() => {}); await host?.close(); server.closeAllConnections(); server.close()
  }
})
