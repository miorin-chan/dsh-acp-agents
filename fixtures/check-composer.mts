// From the workspace root, run after building dsh-acp-agents.
// Verifies the unified native Hero selector and embedded InputBar/Lexical DraftEditor
// (voice dictation and draft glossary now ride directly on DSH's native InputBar).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { withEnvironment } from '../../../packages/dsh-plugin-shots/dist/index.js'
import { bySel, byText, open, sleep } from '../../../tools/dsh-web-drive/lib/page.mts'

delete process.env.DSH_PROFILE_DIR
const parent = await realpath(tmpdir())
const fixture = await mkdtemp(join(parent, 'acp-composer-'))
const workspace = join(fixture, 'workspace')
const agent = join(fixture, 'acp.mjs')
try {
  await mkdir(workspace)
  await writeFile(agent, `import { createInterface } from 'node:readline'
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line)
  const result = method === 'initialize' ? { protocolVersion: 1, agentCapabilities: { loadSession: true } }
    : method === 'session/new' ? { sessionId: 'fixture' }
    : method === 'session/prompt' ? { stopReason: 'end_turn' }
    : {}
  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
})`)
  for (const scheme of ['light', 'dark'] as const) {
    const home = join(fixture, scheme)
    execFileSync(process.execPath, [
      resolve('tools/dsh-web-dev.mts'), 'prepare',
      '--workspace', workspace, '--home', home,
      '--prebuilt-plugin', resolve('plugins/dsh-acp-agents'),
    ], { timeout: 45000, cwd: workspace })
    await withEnvironment({ home, workspace }, {
      async seed() {
        const profiles = Array.from({ length: 24 }, (_, i) => ({
          id: i ? `extra-${i}` : 'fixture', label: i ? `Agent ${i}` : 'ACP Fixture',
          command: process.execPath, args: [agent], permission: 'reject',
        }))
        await appendFile(join(home, 'profiles/web/cordis.patch.yml'), `
- id: dsh-acp-agents
  config:
    defaultCwd: ${JSON.stringify(workspace)}
    profiles: ${JSON.stringify(profiles)}
`)
      },
    }, scheme, 'zh', async url => {
      const page = await open(url, { viewport: { width: 1366, height: 860, deviceScaleFactor: 1, mobile: false }, scheme })
      const wait = (selector: string) => page.waitFor(`Boolean(${bySel(selector)})`, 10000)
      const click = async (selector: string) => { await wait(selector); await page.click(bySel(selector)) }
      try {
        await wait('[data-acp-hero-seat]')
        await wait('[data-composer-input][contenteditable="true"]')
        await sleep(800)
        const proceed = byText('继续', '[role="dialog"] button')
        if (await page.eval(`Boolean(${proceed})`)) await page.click(proceed)
        await sleep(300)
        if (scheme === 'dark') {
          await page.session.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
          await sleep(250)
        }
        const shots = process.argv[2]
        await click('[data-acp-hero-seat]')
        const tab = '[data-acp-hero-menu] [role="tab"][id$="-acp-tab"]'
        await wait(tab)
        const top = () => page.eval(`(${bySel(tab)}).getBoundingClientRect().top`)
        const before = await top()
        await click(tab)
        const list = '[data-acp-hero-menu] [role="tabpanel"]:not([hidden])'
        await page.waitFor(`(${bySel(list)})?.querySelectorAll('[role="menuitem"]').length === 24`)
        await page.key('ArrowDown')
        await page.key('End')
        await page.waitFor(`(${bySel(list)}).scrollTop > 0`)
        assert.equal(await top(), before)
        assert.ok(await page.eval(`(${bySel(list)}).scrollWidth <= (${bySel(list)}).clientWidth`))
        await page.key('Enter')
        await click('[data-acp-hero-seat="acp"]')
        await click('[data-acp-hero-menu] [role="tab"][id$="-dsh-tab"]')
        await wait('[data-acp-hero-seat="native"]')
        await click(tab)
        await wait('[data-acp-hero-seat="acp"]')
        await page.waitFor(`(() => {
          const panel = ${bySel(list)}
          const current = panel?.querySelector('[aria-current="page"]')
          if (current?.innerText.trim() !== 'Agent 23') return false
          const row = current.getBoundingClientRect(), bounds = panel.getBoundingClientRect()
          return row.top >= bounds.top - 1 && row.bottom <= bounds.bottom + 1
        })()`)
        await page.key('ArrowDown')
        await page.key('Home')
        await page.waitFor(`(${bySel(list)}).scrollTop === 0`)
        await page.click(byText('ACP Fixture', '[data-acp-hero-menu] [role="menuitem"]'))
        await wait('[data-acp-hero-seat="acp"]')
        await page.waitFor(`Boolean(document.querySelector('[data-acp-composer="hero"]'))`, 10000)
        const heroInput = '[data-composer-card]:has([data-acp-composer="hero"]) [data-composer-input][contenteditable="true"]'
        await click(heroInput)
        await page.session.send('Input.insertText', { text: '你好，检查嵌入式输入栏' })
        await page.waitFor(`((${bySel(heroInput)})?.innerText ?? '').includes('你好')`, 6000)
        assert.ok(await page.eval(`Boolean(document.querySelector('[data-acp-primary]'))`))
        assert.ok(await page.eval(`Array.from(document.querySelectorAll('[data-composer-card] button')).every(e => e.getBoundingClientRect().right <= innerWidth + 1)`))
        if (shots) await page.shot(join(shots, `${scheme}-hero-embedded.png`))
        await click('[data-acp-primary]:not(:disabled)')
        await page.waitFor(`Boolean(document.querySelector('[data-acp-composer="active"]'))`, 10000)
        await page.waitFor(`Boolean(document.querySelector('[data-acp-header-badge="fixture"]'))`, 10000)
        if (shots) await page.shot(join(shots, `${scheme}-active-embedded.png`))
        assert.deepEqual(page.errors(), { exceptions: [], consoleErrors: [], logErrors: [] })
        console.log(scheme, 'unified Hero seat and embedded native InputBar passed')
      } catch (error) {
        console.log(await page.eval(`({body:document.body.innerText.slice(-700)})`), page.errors())
        throw error
      } finally {
        await page.close()
      }
    })
  }
} finally {
  assert.equal(dirname(await realpath(fixture)), parent)
  assert.match(basename(fixture), /^acp-composer-\w+$/)
  await rm(fixture, { recursive: true })
}
