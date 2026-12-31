// Workspace-only integration check. Build both plugins first, then run node fixtures/check-model-presets.mts.
import assert from 'node:assert/strict'
import { appendFile, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { openPluginDetail, openSessionMenu, typeDraft } from '@miorin/dsh-plugin-shots'
import { runDisposableWebProfile } from '../../../tools/dsh-web-drive/lib/harness.mts'
import { bySel, byText, dismissWelcomeNotice } from '../../../tools/dsh-web-drive/lib/page.mts'

const acp = resolve(import.meta.dirname, '..')
const presets = resolve(acp, '../dsh-model-presets')
const trigger = '[data-acp-model-trigger]'
const primary = '[data-acp-primary]:not(:disabled)'
const draft = '[contenteditable=true]'
const choices = [{ model: 'a', effort: '' }, { model: 'b', effort: 'retired' }, { model: 'b', effort: 'high' }]

for (const [theme, width, height, mobile] of [['light', 1200, 860, false], ['dark', 390, 844, true]] as const) {
  await runDisposableWebProfile({
    plugins: mobile ? [presets, acp] : [acp, presets], prebuilt: true, theme, checkErrors: false,
    locale: 'zh', viewport: { width, height, mobile, deviceScaleFactor: 1 },
    environment: { async seed({ home }) {
      const profile = { id: 'local', label: 'Local ACP', command: process.execPath, autoLoad: true,
        args: [join(acp, 'fixtures/web-agent.mts'), join(home, 'requests.jsonl'), '--models'] }
      await appendFile(join(home, 'profiles/web/cordis.patch.yml'), [
        '- id: dsh-acp-agents', '  config:', `    profiles: ${JSON.stringify([profile])}`,
        '- id: dsh-model-presets', '  config:', `    acpPresets: ${JSON.stringify({ local: choices })}`, '',
      ].join('\n'))
    } },
  }, async ({ page, home }) => {
    const wait = (selector: string) => page.waitFor(`Boolean(${bySel(selector)})`)
    const click = async (finder: string) => {
      await page.waitFor(`Boolean(${finder})`)
      const point = await page.center(finder)
      assert.ok(point, finder)
      if (!mobile) return page.click(finder)
      await page.session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
      await page.session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    const press = (selector: string) => click(bySel(selector))
    const selected = async (model: string, level: string) => {
      await page.waitFor(`(() => { const t = (${bySel(trigger)}); return t && !t.disabled
        && t.innerText.includes(${JSON.stringify(model)}) && t.innerText.includes(${JSON.stringify(level)}) })()`)
    }
    const requests = async () => (await readFile(join(home, 'requests.jsonl'), 'utf8')).trim().split('\n')
      .map(line => JSON.parse(line))
    const prompts = async () => (await requests()).filter(r => r.method === 'session/prompt')
    await dismissWelcomeNotice(page)
    await press('[data-acp-hero-seat]')
    await click(byText('ACP 智能体', '[data-acp-hero-menu] [role=tab]'))
    await click(byText('Local ACP', '[data-acp-hero-menu] [role=menuitem]'))
    await selected('Alpha', 'Default')
    await typeDraft(page, '保留草稿')
    await press(trigger)
    await wait('.dsmp-slider')
    const layout = await page.eval(`(() => {
      const menu = document.querySelector('[data-model-menu]')
      const rect = menu.getBoundingClientRect(), anchor = (${bySel(trigger)}).getBoundingClientRect()
      const left = Math.max(12, Math.min(innerWidth - rect.width - 12, anchor.x + (anchor.width - rect.width) / 2))
      return { width: rect.width, overflow: menu.scrollWidth - menu.clientWidth, offset: rect.left - left,
        height: getComputedStyle(document.querySelector('.dsmp-slider')).height, top: rect.top }
    })()`) as { width: number; overflow: number; offset: number; top: number; height: string }
    console.log(theme, layout)
    assert.ok(Math.abs(layout.offset) < 1 && layout.top >= 12 && !layout.overflow)
    assert.equal(layout.height, mobile ? '44px' : '40px')
    assert.equal(await page.eval(`document.querySelectorAll('.dsmp-head [aria-pressed]').length`), 0)
    if (process.argv[2]) await page.shot(join(process.argv[2], `${theme}-slider.png`))
    await press('.dsmp-name')
    await press('.dsmp-option:nth-child(2)')
    await selected('Beta', 'Low')
    await wait('[data-acp-model-conflict]')
    if (process.argv[2]) await page.shot(join(process.argv[2], `${theme}-conflict.png`))
    await page.key('Escape')
    await press(primary)
    await page.waitFor(`(${bySel(draft)})?.innerText.includes('保留草稿') && !!document.querySelector('[data-acp-composer=hero]')`)
    assert.equal((await prompts()).length, 0)
    await press(trigger)
    await wait('.acp-model-conflict')
    await press('.dsmp-links [data-model-menu-pane]')
    await press('.dsmp-name')
    await wait('.dsmp-option:nth-child(2):disabled')
    await press('.dsmp-option:nth-child(3)')
    await selected('Beta', 'High')
    await page.key('Escape')
    await press(primary)
    await page.waitFor(`document.body.innerText.includes('ACP 收到 保留草稿')`)
    assert.equal((await prompts()).length, 1)
    await press(trigger)
    await press('.dsmp-name')
    await press('.dsmp-option:first-child')
    await selected('Alpha', 'Default')
    await press('.dsmp-effort')
    await press('.dsmp-reset button')
    await selected('Beta', 'High')
    assert.equal((await prompts()).length, 1)
    assert.deepEqual((await requests()).filter(r => r.method === 'session/set_config_option' && r.params.configId !== 'mode')
      .map(r => r.params.value), ['b', 'b', 'high', 'a', '', 'b', 'high'])
    if (!mobile) {
      // A real, unsaved combination must appear in settings even after disconnect and reload.
      await press(trigger)
      await press('.dsmp-effort')
      await press('[data-acp-model-drill=effort]')
      await click(byText('Low', '.acp-model-option'))
      await selected('Beta', 'Low')
      await typeDraft(page, '离线候选')
      await press(primary)
      await page.waitFor(`document.body.innerText.includes('ACP 收到 离线候选')`)
      const row = bySel('[data-row-key^="session:"][aria-selected=true]')
      await openSessionMenu(page, row)
      await click(byText('断开进程', '[data-context-menu] [role=menuitem]'))
      await page.waitFor(`fetch(new URL('api/acp-agents/sessions/state', document.baseURI))
        .then(r => r.json()).then(state => state.processes.length === 0)`)
      await page.reload()
      await openPluginDetail(page, 'model-presets')
      await page.waitFor(`document.querySelector('[data-model-presets]')?.innerText.includes('Local ACP (3)')`)
      await press('.dsmp-recent [data-disclosure-row]')
      await wait('.dsmp-recent-choice')
      assert.match(String(await page.eval(`document.querySelector('.dsmp-recent-choice').innerText`)), /Beta.*Low/s)
      await press('.dsmp-recent-choice')
      await wait('.dsmp-fields')
      await press('.dsmp-footer button[type=submit]:enabled')
      await page.waitFor(`document.querySelector('[data-model-presets]')?.innerText.includes('Local ACP (4)')`)
      await click(byText('管理预设', '[data-model-presets] button'))
      await wait('.dsmp-row:nth-child(4)')
      await page.eval(`Promise.all(document.querySelector('.dsmp-manager').getAnimations({ subtree: true })
        .filter(a => a.effect.getComputedTiming().endTime !== Infinity).map(a => a.finished)).then(() => true)`)
      if (process.argv[2]) await page.shot(join(process.argv[2], 'offline.png'))
      await press('.dsmp-row:nth-child(2) .dsmp-edit')
      await wait('.dsmp-fields .dsmp-choice')
      assert.match(String(await page.eval(`document.querySelector('.dsmp-fields').innerText`)), /Beta.*retired/s)
      await press('.dsmp-fields .dsmp-field:nth-child(2) .dsmp-choice')
      await click(byText('仅切换模型', '[role=menuitem], [role=menuitemradio]'))
      await press('.dsmp-footer button[type=submit]:enabled')
      await wait('.dsmp-row:nth-child(2):not(:has(.dsmp-issue))')
      await page.key('Escape')
      await page.waitFor(`!document.querySelector('.dsmp-manager')`)
      await press('[data-model-presets] [role=switch]')
      await wait('[data-model-presets] [role=switch][aria-checked=false]:enabled')
      await page.reload()
      await press('[data-row-key^="session:"]')
      await press(trigger)
      await wait('.dsmp-choices button:nth-child(4)[aria-checked=true]')
      assert.equal(await page.eval(`document.querySelector('.dsmp-choices button:nth-child(2)').disabled`), false)
      assert.equal((await requests()).filter(r => r.method === 'initialize').length, 1)
      console.log('offline catalog, recent choices and revisioned save passed')
    }
    // The intentionally unsupported effort is the only HTTP error in this fixture.
    assert.deepEqual(page.errors(), { consoleErrors: [], exceptions: [], logErrors: [
      'network: Failed to load resource: the server responded with a status of 409 (Conflict)',
    ] })
    console.log(theme, 'staged rejection, repair, promotion, explicit default and reset passed')
  })
}
