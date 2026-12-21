// From the workspace root, run after building ACP, Draft Glossary and Dictation Refine.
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
const speech = join(fixture, 'speech')
try {
  await mkdir(workspace)
  await mkdir(speech)
  await writeFile(join(speech, 'package.json'), JSON.stringify({ name: '@fixture/voice', type: 'module', version: '0.0.1',
    exports: { '.': './index.js' }, engines: { dsh: '>=0.3.0-rc.4 <0.3.1-0' }, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  await writeFile(join(speech, 'cordis.patch.yml'), `- insert:
    - id: speech-to-text
      name: '@deepseek-ai/dsh-experimental-speech-to-text'
      config:
        defaultProvider: fixture-local
        autoOrder: [fixture-local]
    - id: fixture-asr
      name: '@fixture/voice'
    - id: api-speech-to-text
      name: '@deepseek-ai/dsh-experimental-api-speech-to-text'
    - id: ui-voice-input
      name: '@deepseek-ai/dsh-experimental-client-ui-voice-input'
`)
  await writeFile(join(speech, 'index.js'), `export const inject=['speechToText']
export function apply(ctx) {
  ctx.effect(()=>ctx.speechToText.register({
    info:{id:'fixture-local',name:'Fixture',location:'host-local',languages:['auto','zh']},
    async transcribe({audio}) {
      if (audio.length<=44 || Buffer.from(audio).toString('ascii',0,4)!=='RIFF') throw Error('expected WAV')
      return {text:'先别提交。',audioSeconds:(audio.length-44)/32000,inferenceSeconds:0.01}
    }
  }))
}`)
  await writeFile(agent, `import { createInterface } from 'node:readline'
createInterface({input:process.stdin}).on('line', line => {
  const {id, method} = JSON.parse(line)
  const result = method === 'initialize' ? {protocolVersion:1,agentCapabilities:{loadSession:true}}
    : method === 'session/new' ? {sessionId:'fixture'} : method === 'session/prompt' ? {stopReason:'end_turn'} : {}
  if (id !== undefined) console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
})`)
  for (const scheme of ['light', 'dark'] as const) {
    const home = join(fixture, scheme)
    execFileSync(process.execPath, [resolve('tools/dsh-web-dev.mts'), 'prepare', '--workspace', workspace, '--home', home,
      '--prebuilt-plugin', speech, ...['dsh-acp-agents', 'dsh-draft-glossary', 'dsh-dictation-refine'].flatMap(name =>
        ['--prebuilt-plugin', resolve('plugins', name)])], { timeout: 45000, cwd: workspace })
    await withEnvironment({ home, workspace }, {
      model: { reply: '请先别提交。' },
      async seed() {
        await appendFile(join(home, 'profiles/web/cordis.patch.yml'), `
- id: dsh-acp-agents
  config:
    defaultCwd: ${JSON.stringify(workspace)}
    profiles:
      - id: fixture
        label: ACP Fixture
        command: ${JSON.stringify(process.execPath)}
        args: [${JSON.stringify(agent)}]
        permission: reject
`)
      },
    }, scheme, 'zh', async url => {
      const page = await open(url, { viewport: { width: 1366, height: 860, deviceScaleFactor: 1, mobile: false }, scheme })
      const wait = (selector: string) => page.waitFor(`Boolean(${bySel(selector)})`, 8000)
      const click = async (selector: string) => { await wait(selector); await page.click(bySel(selector)) }
      try {
        await wait('button[aria-label="新 ACP 会话"]')
        await wait('[data-composer-input][contenteditable=true]')
        await sleep(1200)
        const proceed = byText('继续', '[role="dialog"] button')
        if (await page.eval(`Boolean(${proceed})`)) await page.click(proceed)
        await sleep(400)
        // One local oscillator in the disposable Chromium instance. No access to hardware.
        assert.equal(await page.eval(`(async()=>{
          Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {value: async()=>{
            const ac=new AudioContext(), node=ac.createOscillator(), dest=ac.createMediaStreamDestination()
            await ac.resume(); node.connect(dest); node.start(); node.stop(ac.currentTime+10)
            node.onended=()=>ac.close(); return dest.stream
          }})
          const plan=await (await fetch('/api/dictation-refine/plan')).json()
          return (await fetch('/api/dictation-refine/settings',{method:'POST',headers:{'content-type':'application/json'},
            body: JSON.stringify({revision:plan.revision,consent:'transcript',preferences:{mode:'manual',target:'provider',
              provider:'mock',model:'mock/fixture',terms:false,timeoutMs:7000}})})).status
        })()`), 200)
        await click('button[aria-label="新 ACP 会话"]')
        await wait('.acp-composer-hero textarea')
        assert.ok(await page.eval(`document.body.innerText.includes('ACP Fixture')`))
        if (scheme === 'dark') {
          await page.session.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
          await sleep(250)
        }
        for (const target of ['.acp-composer-hero', '[data-acp-native-composer]']) {
          const voice = (name: string) => click(`${target} [data-voice-action=${name}]`)
          const expectDraft = (text: string) => page.waitFor(`document.querySelector('${target} textarea')?.value === ${JSON.stringify(text)}`, 6000)
          await wait(`${target} textarea:enabled`)
          await click(`${target} textarea`)
          await page.session.send('Input.insertText', { text: '检查 github 和 typescript 以及 github' })
          await wait(`${target} .dg-trigger`)
          await wait(`${target} [data-voice-action=start]`)
          await sleep(150)
          const shots = process.argv[2]
          if (shots) await page.shot(join(shots, `${scheme}-${target}.png`))
          assert.ok(await page.eval(`Array.from(document.querySelectorAll('${target} .acp-composer-row button')).every(e => e.getBoundingClientRect().right <= innerWidth)`))
          await click(`${target} .dg-trigger`)
          await wait('.dg-review')
          await page.click(byText('忽略此次'))
          await page.key('Escape')
          await sleep(250)
          await voice('start')
          await wait(`${target} [data-voice-activity=recording]`)
          await page.key('Escape')
          await wait(`${target} [data-voice-action=start]`)
          await click(`${target} .dg-trigger`)
          await wait('.dg-review')
          assert.equal(await page.eval(`document.querySelectorAll('.dg-row').length`), 2)
          await page.click(byText('应用 · 2'))
          const checked = '检查 github 和 TypeScript 以及 GitHub'
          await expectDraft(checked)
          await sleep(250)
          await click(`${target} textarea`)
          await page.key('End')
          await voice('start')
          await wait(`${target} [data-voice-activity=recording]`)
          await sleep(500)
          if (shots) await page.shot(join(shots, `${scheme}-${target}-recording.png`))
          await page.key('Enter')
          await expectDraft(checked + '先别提交。')
          await voice('refine')
          await expectDraft(checked + '请先别提交。')
          if (shots) await page.shot(join(shots, `${scheme}-${target}-refined.png`))
          // The comparison covers the field exactly, on the same lines of text.
          const review = `${target} [data-voice-review]`, change = `${review} [data-voice-edit]`
          await wait(review)
          const compared = () => page.eval(`(()=>{
            const layer = document.querySelector('${review}'), field = document.querySelector('${target} textarea')
            const a = layer.getBoundingClientRect(), b = field.getBoundingClientRect()
            return { text: layer.innerText, edits: [...layer.querySelectorAll('[data-voice-edit]')].map(e => [e.innerText, e.getAttribute('aria-pressed')]),
              aligned: Math.abs(a.left - b.left) < 1 && Math.abs(a.top - b.top) < 1 && Math.abs(a.width - b.width) < 1 && a.height <= b.height + 1,
              hidden: getComputedStyle(field).opacity === '0' }})()`)
          const refined = { text: checked + '请先别提交。', edits: [['请', 'true']], aligned: true, hidden: true }
          assert.deepEqual(await compared(), refined)
          await click(change)
          await expectDraft(checked + '先别提交。')
          assert.deepEqual(await compared(), { ...refined, edits: [['请', 'false']] })
          await click(change)
          await expectDraft(checked + '请先别提交。')
          await voice('undo')
          await expectDraft(checked + '先别提交。')
          await voice('redo')
          await expectDraft(checked + '请先别提交。')
          await voice('done')
          await page.waitFor(`!document.querySelector('${review}')`, 3000)
          assert.equal(await page.eval(`document.querySelector('${target} textarea').style.opacity`), '')
          assert.equal(await page.eval(`Boolean(document.querySelector('${target} [data-voice-action=undo]'))`), false)
          if (shots) await page.shot(join(shots, `${scheme}-${target}-done.png`))
          // Escape closes a reopened comparison and leaves the draft alone.
          await voice('compare')
          await wait(review)
          await page.key('Escape')
          await page.waitFor(`!document.querySelector('${review}')`, 3000)
          await expectDraft(checked + '请先别提交。')
          // Selected typed text offers its own refinement. Letting go brings the previous edit back.
          const highlight = (start: number, end: number) => page.eval(`(()=>{
            const field=document.querySelector('${target} textarea'); field.focus(); field.setSelectionRange(${start}, ${end}) })()`)
          await highlight(0, 2)
          await wait(`${target} [data-voice-action=selection]`)
          if (shots) await page.shot(join(shots, `${scheme}-${target}-selection.png`))
          await highlight(2, 2)
          await wait(`${target} [data-voice-action=compare]`)
          await highlight(0, 2)
          await voice('selection')
          await expectDraft('请先别提交。' + checked.slice(2) + '请先别提交。')
          await voice('undo')
          await expectDraft(checked + '请先别提交。')
          await voice('done')
          console.log(scheme, target, 'glossary, recording, keyboard, refinement, selection and layout passed')
          if (target === '.acp-composer-hero') await click(`${target} .acp-send`)
        }
        assert.deepEqual(page.errors(), { exceptions: [], consoleErrors: [], logErrors: [] })
      } catch (error) {
        console.log(await page.eval(`({body:document.body.innerText.slice(-700),draft:document.querySelector('.acp-composer-card textarea')?.value})`), page.errors())
        throw error
      } finally { await page.close() }
    })
  }
} finally {
  assert.equal(dirname(await realpath(fixture)), parent)
  assert.match(basename(fixture), /^acp-composer-\w+$/)
  await rm(fixture, { recursive: true })
}
