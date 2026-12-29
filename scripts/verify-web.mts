// Optional workspace test. Run with node --test after building the five local plugins.
import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { zstdDecompressSync } from 'node:zlib'
import {
  clickControl, fixtureReply, openSessionMenu, q, sendDraft, sessionProjectKey, typeDraft,
} from '../../../packages/dsh-plugin-shots/dist/index.js'
import { runDisposableWebProfile } from '../../../tools/dsh-web-drive/lib/harness.mts'
import { bySel, byText, dismissWelcomeNotice, type Page } from '../../../tools/dsh-web-drive/lib/page.mts'

const acp = resolve(import.meta.dirname, '..')
const companions = ['session-rewind', 'session-caesura', 'quick-phrases', 'session-sounds']
const card = '[data-dsh-session-caesura]'
const arrow = bySel(`${card} button[aria-label="发送"]:not([data-unavailable])`)
const takeover = '[data-acp-release="composer"]'
const primary = bySel('[data-acp-primary]:not(:disabled)')

async function saveNote(page: Page, text: string) {
  await typeDraft(page, text)
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
    modifiers: await page.eval('/mac/i.test(navigator.platform)') ? 4 : 2 }
  await page.session.send('Input.dispatchKeyEvent', { ...enter, type: 'rawKeyDown' })
  await page.session.send('Input.dispatchKeyEvent', { ...enter, type: 'keyUp' })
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
    const plugins = combined ? [acp, ...companions.map(id => resolve(acp, `../dsh-${id}`))] : [acp]
    await runDisposableWebProfile({ plugins, prefix: 'dsh-acp-verify-', environment: {
      async seed({ home }) {
        const profile = { id: 'local', label: 'Local ACP', command: process.execPath,
          args: [join(acp, 'fixtures/web-agent.mts'), join(home, 'requests.jsonl')] }
        appendFileSync(join(home, 'profiles/web/cordis.patch.yml'),
          `- id: dsh-acp-agents\n  config:\n    profiles: ${JSON.stringify([profile])}\n`)
      },
    } }, async ({ page, workspace, home, temp }) => {
      const requests = (method: string) => readFileSync(join(home, 'requests.jsonl'), 'utf8').trim().split('\n')
        .map(line => JSON.parse(line)).filter(call => call.method === `session/${method}`).map(call => call.params)
      const click = (finder: string) => clickControl(page, finder, finder)
      const received = (text: string) => page.waitFor(`document.body.innerText.includes('ACP 收到 ${text}') && !!${q(takeover)}`)
      await dismissWelcomeNotice(page)
      await click(bySel('[data-acp-hero-seat]'))
      await click(byText('Local ACP', '[role="menuitem"], .acp-hero-menu button'))
      await page.waitFor(`!!${q('[data-acp-composer="hero"]')}`)
      await typeDraft(page, '首轮')
      await click(primary)
      await received('首轮')
      const key = String(await page.waitFor(`${q('[data-row-key^="session:"][aria-selected="true"]')}?.dataset.rowKey`))
      const row = bySel(`[data-row-key="${key}"]`)
      const id = key.slice('session:'.length)
      const log = join(home, 'sessions', sessionProjectKey(workspace), id, 'session.v4.jsonl.zstd')

      if (combined) {
        await saveNote(page, '文字结语')
        await click(arrow)
        await received('文字结语')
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
        await click(arrow)
        await received('附件结语')
        assert.deepEqual(requests('prompt')[2].prompt, [
          { type: 'image', mimeType: 'image/png', data: image }, { type: 'text', text: '[File: note.txt]' },
          { type: 'text', text: '附件结语' },
        ])
        assert.equal(await page.eval(`localStorage.getItem('dsh.closing-note.${id}')`), null)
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
      if (!combined) return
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
