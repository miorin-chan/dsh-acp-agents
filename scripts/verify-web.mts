// Both the workspace verifier and the standalone release check run these scenarios.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { zstdDecompressSync } from 'node:zlib'
import {
  addLocalPlugin, bySel, byText, clickControl, fixtureReply, fixtureText, open, openSessionMenu,
  prepare, q, sendDraft, sessionProjectKey, typeDraft, withEnvironment, type Page,
} from '@miorin/dsh-plugin-shots'

const acp = resolve(import.meta.dirname, '..')
const workspaceDriver = new URL('../../../tools/dsh-web-drive/lib/harness.mts', import.meta.url)
const inWorkspace = existsSync(workspaceDriver)
const prefix = 'dsh-acp-verify-'
const companions = ['session-rewind', 'session-caesura', 'quick-phrases', 'session-sounds']
const card = '[data-dsh-session-caesura]'
const arrow = bySel(`${card} button[aria-label="发送"]:not([data-unavailable])`)
const takeover = '[data-acp-release="composer"]'
const primary = bySel('[data-acp-primary]:not(:disabled)')

interface Profile {
  page: Page
  workspace: string
  home: string
  temp: string
}

async function seed({ home }: { home: string }) {
  const profile = { id: 'local', label: 'Local ACP', command: process.execPath, presetMode: 'auto',
    args: [join(acp, 'fixtures/web-agent.mts'), join(home, 'requests.jsonl')] }
  appendFileSync(join(home, 'profiles/web/cordis.patch.yml'),
    `- id: dsh-acp-agents\n  config:\n    profiles: ${JSON.stringify([profile])}\n`)
}

async function withProfile(combined: boolean, run: (ctx: Profile) => Promise<void>) {
  const peers = combined ? companions.map(name => `dsh-${name}`) : []
  if (inWorkspace) {
    const { runDisposableWebProfile } = await import(workspaceDriver.href)
    const plugins = peers.map(name => resolve(acp, '..', name))
    for (const cwd of plugins) execFileSync(process.execPath, ['scripts/build.mjs', '--check'], { cwd })
    return runDisposableWebProfile({ plugins: [acp, ...plugins], prefix, environment: { seed } }, run)
  }

  // The publish job checks out ACP alone. Link the locked packages into a fresh profile.
  const temp = mkdtempSync(join(realpathSync(tmpdir()), prefix))
  const home = join(temp, 'home')
  const workspace = join(temp, 'workspace')
  try {
    delete process.env.DSH_PROFILE
    delete process.env.DSH_PROFILE_DIR
    await prepare(home, workspace, acp, false)
    for (const name of peers) await addLocalPlugin(home, join(acp, 'node_modules/@miorin', name))
    await withEnvironment({ home, workspace }, { seed }, 'light', 'zh', async url => {
      const page = await open(url, { scheme: 'light', viewport: { width: 1200, height: 860, deviceScaleFactor: 1 } })
      try {
        await run({ page, workspace, home, temp })
        assert.deepEqual(page.errors(), { consoleErrors: [], exceptions: [], logErrors: [] })
      } finally {
        await page.close()
      }
    })
  } finally {
    assert.equal(realpathSync(temp), temp)
    rmSync(temp, { recursive: true, maxRetries: 3 })
  }
}

async function saveNote(page: Page, text: string) {
  await typeDraft(page, text)
  const modifiers = await page.eval('/mac/i.test(navigator.platform)') ? 4 : 2
  if (inWorkspace) {
    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers }
    await page.session.send('Input.dispatchKeyEvent', { ...enter, type: 'rawKeyDown' })
    await page.session.send('Input.dispatchKeyEvent', { ...enter, type: 'keyUp' })
  } else {
    // The released Caesura predates shortcut priority over ACP. Use its Mod+click save control.
    const key = modifiers === 4 ? 'Meta' : 'Control'
    const save = bySel('[data-dsh-session-caesura-save]:enabled')
    await page.session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, modifiers })
    await page.waitFor(`Boolean(${save})`)
    const point = await page.center(save)
    assert.ok(point)
    for (const type of ['mousePressed', 'mouseReleased']) {
      await page.session.send('Input.dispatchMouseEvent', { ...point, type, modifiers, button: 'left', clickCount: 1 })
    }
    await page.session.send('Input.dispatchKeyEvent', { type: 'keyUp', key })
  }
  await page.waitFor(`(${arrow}) && ${q(card)}.innerText.includes(${JSON.stringify(text)})`)
}

// The first compressed frame only holds the header. Check all persisted turns, including ones hidden in the UI.
function turns(path: string) {
  let bytes = readFileSync(path)
  const frames = []
  while (bytes.length) {
    // Node's types omit the info: true overload.
    const { buffer, engine } = zstdDecompressSync(bytes, { info: true }) as unknown as {
      buffer: Buffer; engine: { bytesWritten: number }
    }
    assert.ok(engine.bytesWritten > 0)
    frames.push(buffer)
    bytes = bytes.subarray(engine.bytesWritten)
  }
  return Buffer.concat(frames).toString().trim().split('\n').map(line => JSON.parse(line))
    .filter(event => event.type === 'turn/start').map(event => event.data.turn)
}

for (const combined of [false, true]) {
  test(combined ? 'closing notes, failed admission, archive undo and takeover' : 'ACP alone restores the archived row', async () => {
    await withProfile(combined, async ({ page, workspace, home, temp }) => {
      const requests = (method: string) => readFileSync(join(home, 'requests.jsonl'), 'utf8').trim().split('\n')
        .map(line => JSON.parse(line)).filter(call => call.method === `session/${method}`).map(call => call.params)
      const click = (finder: string) => clickControl(page, finder, finder)
      const received = (text: string) => page.waitFor(`document.body.innerText.includes('ACP 收到 ${text}') && !!${q(takeover)}`)
      const welcome = byText(fixtureText('zh').welcome, '[role="dialog"] button')
      await page.waitFor(`Boolean((${welcome}) || ${q('[contenteditable="true"]')})`)
      if (await page.eval(`Boolean(${welcome})`)) {
        await click(welcome)
        await page.waitFor(`!(${welcome})`)
      }
      const seat = bySel('[data-acp-hero-seat]')
      const tabs = '[data-acp-hero-menu] [role="tab"]'
      const agent = byText('Local ACP', '[data-acp-hero-menu] [role="menuitem"]')
      await click(seat)
      if (combined) {
        await click(byText('ACP 智能体', tabs))
        await click(agent)
      } else {
        await page.waitFor(`Boolean(${byText('DSH 预设', `${tabs}[aria-selected="true"]`)})`)
        await click(byText('聊天模式', '[data-acp-hero-menu] .acp-hero-menu-item-name'))
        await page.waitFor(`(${seat})?.innerText.includes('聊天模式') && !(${seat}).disabled`)
        await click(seat)
        await page.key('ArrowDown')
        await page.key('ArrowRight')
        await page.waitFor(`Boolean(${agent})`)
        await page.key('ArrowDown')
        assert.equal(await page.eval(`document.activeElement === (${agent})`), true)
        await page.key('Enter')
      }
      await page.waitFor(`!!${q('[data-acp-composer="hero"]')}`)
      await typeDraft(page, '首轮')
      if (!combined) {
        await click(seat)
        await click(byText('DSH 预设', tabs))
        const checked = q('[data-acp-hero-menu] [aria-current="page"] .acp-hero-menu-item-name')
        await page.waitFor(`${checked}?.innerText === '聊天模式' && (${seat})?.dataset.acpHeroSeat === 'native'
          && !${q('[data-acp-composer="hero"]')}`)
        await page.key('ArrowRight')
        await page.waitFor(`${checked}?.innerText === 'Local ACP' && (${seat})?.dataset.acpHeroSeat === 'acp'
          && !!${q('[data-acp-composer="hero"]')}`)
        await page.key('Escape')
        await page.waitFor(`!${q('[data-acp-hero-menu]')}`)
        assert.equal(await page.eval(`document.activeElement === (${seat})`), true)
        assert.equal(existsSync(join(home, 'requests.jsonl')), false)
      }
      await click(primary)
      await received('首轮')
      await page.waitFor(`Boolean(${q('.acp-chip-btn[title*="不可用"][title*="默认"]')})`)
      assert.equal(requests('set_config_option')[0]?.value, 'default')
      const key = String(await page.waitFor(`${q('[data-row-key^="session:"][aria-selected="true"]')}?.dataset.rowKey`))
      const row = bySel(`[data-row-key="${key}"]`)
      const id = key.slice('session:'.length)
      const log = join(home, 'sessions', sessionProjectKey(workspace), id, 'session.v4.jsonl.zstd')

      if (combined) {
        const sendNote = async (text: string) => {
          await click(arrow)
          await received(text)
          const retired = `localStorage.getItem('dsh.closing-note.${id}') === null`
          // Released Caesura retires the saved copy after the card's exit animation.
          if (inWorkspace) assert.equal(await page.eval(retired), true)
          else await page.waitFor(retired)
        }
        await saveNote(page, '文字结语')
        assert.equal(requests('prompt').length, 1)
        await sendNote('文字结语')
        const image = String(await page.eval(`document.createElement('canvas').toDataURL().split(',')[1]`))
        const files = [join(temp, 'note.png'), join(temp, 'note.txt')]
        writeFileSync(files[0], Buffer.from(image, 'base64'))
        writeFileSync(files[1], 'sample')
        const expression = q('[data-composer-card] input[type=file][multiple]:enabled')
        const input = await page.session.send('Runtime.evaluate', { expression })
        const { objectId } = (input.result as { result: { objectId: string } }).result
        await page.session.send('DOM.setFileInputFiles', { objectId, files })
        await page.waitFor(`!!${q('[data-composer-card] img')} && ${q('[data-composer-card]')}.innerText.includes('note.txt')`)
        await saveNote(page, '附件结语')
        await page.session.send('Network.enable')
        await page.session.send('Network.setBlockedURLs', { urls: ['*/api/acp-agents/sessions/action*'] })
        await click(arrow)
        await page.waitFor(`${q(card)}?.innerText.includes('无法发送结语笔记')`)
        assert.equal(requests('prompt').length, 2)
        await page.session.send('Network.setBlockedURLs', { urls: [] })
        const beforeReload = await page.eval('performance.timeOrigin')
        await page.reload()
        await page.waitFor(`performance.timeOrigin !== ${beforeReload} && !!${q(takeover)}
          && ${q(card)}?.innerText.includes('附件结语') && !!${q('a.dsh-cn-file[href]')}`)
        assert.equal(await page.eval(`fetch(${q('a.dsh-cn-file')}.href).then(r => r.text())`), 'sample')
        await sendNote('附件结语')
        assert.deepEqual(requests('prompt')[2].prompt, [
          { type: 'image', mimeType: 'image/png', data: image }, { type: 'text', text: '[File: note.txt]' },
          { type: 'text', text: '附件结语' },
        ])
      }

      const count = combined ? 3 : 1
      const origin = await page.eval('performance.timeOrigin')
      await openSessionMenu(page, row)
      await click(byText('归档会话', '[role="menuitem"]'))
      await page.waitFor(`!(${row})`)
      await click(byText('撤销', 'button'))
      await page.waitFor(`Boolean(${row})`, 4000)
      await click(row)
      await received(combined ? '附件结语' : '首轮')
      assert.equal(await page.eval('performance.timeOrigin'), origin)
      assert.deepEqual(requests('resume'), [])
      assert.equal(requests('prompt').length, count)
      await typeDraft(page, '继续')
      await click(primary)
      await received('继续')
      assert.equal(requests('new').length, 1)
      assert.deepEqual(requests('resume').map(r => r.sessionId), ['fixture-remote'])
      assert.deepEqual(requests('prompt').map(r => r.sessionId), Array(count + 1).fill('fixture-remote'))
      assert.deepEqual(requests('delete'), [])
      assert.deepEqual(turns(log), combined ? [1, 2, 3, 4] : [1, 2])
      if (!combined) {
        await click(byText('新会话', 'button'))
        await page.waitFor(`(${seat})?.dataset.acpHeroSeat === 'native' && (${seat}).innerText.includes('智能体模式')`)
        return
      }
      await click(bySel(takeover))
      await click(bySel('[data-acp-release-confirm]'))
      await page.waitFor(`!!${q('[data-acp-provenance]')}`)
      await sendDraft(page, '由 DSH 继续')
      await page.waitFor(`document.body.innerText.includes(${JSON.stringify(fixtureReply)})`)
      assert.deepEqual(turns(log), [1, 2, 3, 4, 5])
      assert.equal(requests('prompt').length, 4)
      assert.deepEqual(requests('delete').map(r => r.sessionId), ['fixture-remote'])
    })
  })
}
