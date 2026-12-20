// Optional sibling-plugin coverage for check-live-projection.mts --combined.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { byLabel, bySel, byText, type Page } from '../../../tools/dsh-web-drive/lib/page.mts'
import { click, menuItem, openSessionMenu } from '../../../tools/dsh-plugin-shots/lib/sidebar-fixtures.mts'
import type { AcpConversationView } from '../src/lib/session-protocol.ts'

const hub = '[data-hub-source="acp-sessions"]'
const watched = '[data-dsh-watched-sessions-area]'
const ordinary = (id: string) => `[data-row-key="session:${id}"]`

export async function prepareCombined(home: string, workspace: string, theme: string) {
  const plugins = ['dsh-acp-agents', 'dsh-activity-hub', 'dsh-archived-session-viewer', 'dsh-watched-sessions']
  if (theme === 'dark') plugins.reverse()
  const dev = fileURLToPath(new URL('../../../tools/dsh-web-dev.mts', import.meta.url))
  await mkdir(workspace)
  await promisify(execFile)(process.execPath, [dev, 'prepare', '--workspace', workspace, '--home', home,
    ...plugins.flatMap(name => ['--prebuilt-plugin', fileURLToPath(new URL(`../../${name}`, import.meta.url))]),
  ], { timeout: 120_000 })
}

export async function checkBrowser(page: Page, sourceRow: string, ordinaryId: string) {
  assert.equal(await page.eval(`document.querySelectorAll('[data-sidebar-list-area]').length`), 1)
  await openSessionMenu(page, bySel(sourceRow))
  assert.equal(await page.eval(`Boolean(${menuItem('立即唤醒进程')})`), true)
  assert.equal(await page.eval(`Boolean(${menuItem('设为常驻')})`), false)
  const menu = bySel('[data-context-menu][role="menu"]')
  const closed = `!(${menu})`
  assert.equal(typeof await page.rightClick(bySel(sourceRow)), 'object')
  await page.waitFor(closed, 3000)
  const more = bySel(`${sourceRow} button[aria-haspopup="menu"]`)
  await click(page, more)
  await page.waitFor(`Boolean(${menu})`)
  await click(page, more)
  await page.waitFor(closed, 3000)
  await openSessionMenu(page, bySel(sourceRow))
  const point = await page.center(bySel(sourceRow))
  const before = await page.center(menu)
  assert.ok(point && before)
  for (const type of ['mousePressed', 'mouseReleased']) {
    const result = await page.session.send('Input.dispatchMouseEvent', { type, button: 'right', clickCount: 1, x: point.x - 30, y: point.y })
    assert.equal(result.error, undefined)
  }
  await page.waitFor(`(() => { const rect = (${menu})?.getBoundingClientRect(); return rect && rect.x + rect.width / 2 < ${before.x - 15} })()`, 3000)
  await page.key('Escape')
  await page.waitFor(closed)
  await openSessionMenu(page, bySel(ordinary(ordinaryId)))
  await click(page, menuItem('设为常驻'))
  await page.waitFor(`Boolean(${bySel(`${watched} ${ordinary(ordinaryId)}`)})`)
  assert.equal(await page.eval(`document.querySelectorAll('${sourceRow}').length`), 1)
  assert.equal(await page.eval(`Boolean(${bySel(`${watched} ${sourceRow}`)})`), false)
  await checkProcess(page)
}

export async function checkProcess(page: Page, label?: string, key?: string) {
  if (!label) {
    await page.waitFor(`!document.querySelector('${hub}')`)
    return
  }
  await page.waitFor(`document.querySelector('${hub} .dah-meta')?.innerText === ${JSON.stringify(label)}`)
  const current = await page.eval(`document.querySelector('${hub}').dataset.hubRowKey`) as string
  if (key) assert.equal(current, key)
  assert.equal(await page.eval(`document.querySelectorAll('${hub}').length`), 1)
  assert.equal(await page.eval(`document.querySelector('.dah-heading .dah-count').innerText`), '1')
  assert.equal(await page.eval(`(() => { const e=document.querySelector('${hub} .dah-meta'); return e.scrollWidth > e.clientWidth + 1 })()`), false)
  return current
}

async function checkMenuFocus(page: Page) {
  const row = bySel(`${hub} button.dah-row`)
  await page.eval(`(${row}).focus()`)
  for (const type of ['rawKeyDown', 'keyUp']) {
    const result = await page.session.send('Input.dispatchKeyEvent', { type, key: 'F10', code: 'F10', modifiers: 8, windowsVirtualKeyCode: 121 })
    assert.equal(result.error, undefined)
  }
  await click(page, menuItem('重命名'))
  await page.waitFor(`(() => {
    const input = document.querySelector('.acp-rename-form input[data-modal-autofocus]')
    return input && input === document.activeElement && input.value && input.selectionStart === 0 && input.selectionEnd === input.value.length
  })()`, 3000)
  await page.key('Escape')
  await page.waitFor(`document.activeElement === (${row})`, 3000)
}

export async function checkPermissions(page: Page, read: () => Promise<AcpConversationView>) {
  const key = await checkProcess(page, '待审批 2 项')
  const row = bySel(`${hub} button[aria-haspopup="dialog"]`)
  const command = (label: string) => `document.querySelector('dialog .acp-approval-command')?.innerText.includes('PRIVATE-${label}')
    && Boolean(document.querySelector('dialog .diu-actions:not([inert]) button.acp-approval-reject'))`
  await click(page, row)
  await page.waitFor(command('first'))
  await click(page, bySel('dialog footer button:last-child'))
  await page.waitFor(command('second'))
  await page.key('Escape')
  await page.waitFor(`!document.querySelector('dialog .acp-review-details')`)
  assert.equal((await read()).pendingPermissions?.length, 2)
  for (const label of ['first', 'second']) {
    await click(page, row)
    await page.waitFor(command(label))
    await click(page, bySel('dialog .diu-actions button.acp-approval-reject'))
    await page.waitFor(`!document.querySelector('dialog .acp-review-details')`)
    await checkProcess(page, label === 'first' ? '待审批 1 项' : '正在处理…', key)
  }
  const choices = (await read()).entries.filter(e => e.kind === 'permission').slice(-2)
  assert.deepEqual(choices.map(e => e.selectedOptionId), ['no', 'no'])
  await checkMenuFocus(page)
  return key
}

export async function checkArchive(page: Page, ordinaryId: string) {
  const row = bySel(ordinary(ordinaryId))
  await openSessionMenu(page, row)
  await click(page, menuItem('归档会话'))
  await page.waitFor(`!(${row})`)
  await click(page, byLabel('视图选项'))
  await click(page, byText('全部对话（显示已归档）', '[role="menuitem"]'))
  await click(page, row)
  await page.waitFor(`document.querySelector('.asv-header')?.innerText.includes('只读') && Boolean(document.querySelector('.asv-native'))`)
  assert.equal(await page.eval(`[...document.querySelectorAll('.asv-native [data-composer-input]')].some(e=>e.getClientRects().length)`), false)
}
