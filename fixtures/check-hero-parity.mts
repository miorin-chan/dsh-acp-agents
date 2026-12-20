/**
 * Live headless-Chrome A/B geometry & style parity check comparing DSH's native
 * blank-session Hero (`新会话`) against `dsh-acp-agents`'s `AcpHeroPage`
 * (`新 ACP 会话`) in the exact same disposable DSH Web profile.
 *
 * Run from workspace root:
 *   node plugins/dsh-acp-agents/fixtures/check-hero-parity.mts [--shots <dir>]
 */

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { bySel, byText, click, open, prepare, withEnvironment, type Page } from '../../../packages/dsh-plugin-shots/dist/index.js'

const DESKTOP = { width: 1366, height: 860, deviceScaleFactor: 1, mobile: false }
const NARROW = { width: 390, height: 844, deviceScaleFactor: 1, mobile: false }

const CLOSE_TOLERANCE = {
  headerHeight: 1, headlineTop: 2, headlineHeight: 1,
  workspaceLeft: 1, workspaceTop: 2, workspaceHeight: 1,
  agentTop: 2, agentHeight: 1, agentGap: 2,
  cardLeft: 1, cardTop: 2, cardWidth: 1, cardHeight: 2,
} as const

const EXACT_FIELDS = [
  'headlineFontSize', 'headlineLineHeight', 'headlineFontWeight',
  'cardBorderRadius', 'cardBackgroundColor', 'cardBoxShadow',
  'sendWidth', 'sendHeight', 'sendBorderRadius', 'sendBackgroundColor',
] as const

type Metrics = Record<keyof typeof CLOSE_TOLERANCE, number>
  & Record<typeof EXACT_FIELDS[number], string>
  & { readonly overflowX: boolean }

const FAKE_ACP_SCRIPT = `import { createInterface } from 'node:readline'
const send = o => process.stdout.write(JSON.stringify(o) + '\\n')
let seq = 0
createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return
  const { id, method } = JSON.parse(line)
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'fake-acp', version: '1.0.0' } } })
  if (method === 'session/new') return send({ jsonrpc: '2.0', id, result: { sessionId: 'p-' + (++seq), configOptions: [
    { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'workspace-write', options: [{ value: 'workspace-write', name: 'Workspace Write' }, { value: 'read-only', name: 'Read Only' }] },
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gpt-5.4', options: [{ value: 'gpt-5.4', name: 'GPT-5.4' }] },
    { id: 'thought_level', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
  ] } })
  if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} })
})
`

async function bounded<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  return await Promise.race([
    task,
    once(AbortSignal.timeout(ms), 'abort').then((): never => { throw new Error(`Timed out after ${ms}ms: ${label}`) }),
  ])
}

async function measureHero(page: Page, kind: 'native' | 'acp'): Promise<Metrics> {
  return await page.eval(`(() => {
    const isAcp = ${JSON.stringify(kind)} === 'acp';
    const root = document.querySelector(isAcp ? '.acp-main[data-phase="hero"]' : '[data-phase="hero"]');
    const header = root?.querySelector(isAcp ? 'header.acp-hero-header' : 'header');
    const card = root?.querySelector('[data-composer-card]');
    const headline = isAcp
      ? root?.querySelector('.acp-hero-headline')
      : [...(root?.querySelectorAll('span') ?? [])].find(s => s.textContent?.trim() === '探索未至之境')?.parentElement?.parentElement;
    const workspace = root?.querySelector(isAcp ? '.acp-hero-workspace' : 'button[aria-haspopup="menu"]');
    const agent = isAcp
      ? root?.querySelector('[data-acp-hero-profile]')
      : [...(root?.querySelectorAll('button[aria-haspopup="menu"]') ?? [])].find(b => b !== workspace && !card?.contains(b));
    const send = isAcp ? card?.querySelector('.acp-send') : [...(card?.querySelectorAll('button') ?? [])].at(-1);
    if (!root || !header || !card || !headline || !workspace || !agent || !send) throw new Error('Hero elements missing for ' + ${JSON.stringify(kind)});

    const r = n => Math.round(n * 10) / 10;
    const [hR, hlR, wsR, agR, cR, sR] = [header, headline, workspace, agent, card, send].map(e => e.getBoundingClientRect());
    const [hlS, cS, sS] = [headline, card, send].map(e => getComputedStyle(e));
    return {
      headerHeight: r(hR.height), headlineTop: r(hlR.top), headlineHeight: r(hlR.height),
      headlineFontSize: hlS.fontSize, headlineLineHeight: hlS.lineHeight, headlineFontWeight: hlS.fontWeight,
      workspaceLeft: r(wsR.left), workspaceTop: r(wsR.top), workspaceHeight: r(wsR.height),
      agentTop: r(agR.top), agentHeight: r(agR.height), agentGap: r(agR.left - wsR.right),
      cardLeft: r(cR.left), cardTop: r(cR.top), cardWidth: r(cR.width), cardHeight: r(cR.height),
      cardBorderRadius: cS.borderRadius, cardBackgroundColor: cS.backgroundColor, cardBoxShadow: cS.boxShadow,
      sendWidth: String(r(sR.width)), sendHeight: String(r(sR.height)),
      sendBorderRadius: sS.borderRadius, sendBackgroundColor: sS.backgroundColor,
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  })()`) as Metrics
}

function assertClose(actual: number, expected: number, tol: number, label: string): void {
  const diff = Math.abs(actual - expected)
  assert.ok(diff <= tol, `${label}: ACP=${actual} vs Native=${expected} (diff=${diff.toFixed(1)}px > ${tol}px)`)
}

function assertHeroParity(label: string, native: Metrics, acp: Metrics): void {
  for (const [field, tol] of Object.entries(CLOSE_TOLERANCE) as [keyof typeof CLOSE_TOLERANCE, number][]) {
    assertClose(acp[field], native[field], tol, `${label} ${field}`)
  }
  for (const field of EXACT_FIELDS) {
    assert.equal(acp[field], native[field], `${label} ${field}`)
  }
  assert.equal(acp.overflowX, false, `${label} overflowX`)
}

async function openPanel(page: Page, ariaLabel: string, readySelector: string): Promise<void> {
  await click(page, bySel(`button[aria-label="${ariaLabel}"]`), `open ${ariaLabel}`)
  await page.waitFor(`Boolean(document.querySelector(${JSON.stringify(readySelector)}))`, 10_000)
  await pause(150)
}

async function main(): Promise<void> {
  const shotsIdx = process.argv.indexOf('--shots')
  const shotsDir = shotsIdx >= 0 ? resolve(process.argv[shotsIdx + 1]!) : undefined
  if (shotsDir) await mkdir(shotsDir, { recursive: true })

  const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-acp-hero-parity-'))
  const workspace = join(root, 'project')
  const fakeAgent = join(root, 'fake-parity-acp.mjs')
  const pluginDir = resolve('plugins/dsh-acp-agents')

  try {
    await mkdir(workspace, { recursive: true })
    await writeFile(fakeAgent, FAKE_ACP_SCRIPT)

    for (const scheme of ['dark', 'light'] as const) {
      const home = join(root, `home-${scheme}`)
      await prepare(home, workspace, pluginDir, false)
      await withEnvironment({ home, workspace }, {
        id: `acp-hero-parity-${scheme}`,
        pluginDir,
        scenes: [],
        async seed() {
          const patchPath = join(home, 'profiles/web/cordis.patch.yml')
          const patch = await readFile(patchPath, 'utf8')
          const profile = (id: string, label: string) =>
            `      - id: ${id}\n        label: ${label}\n        command: ${JSON.stringify(process.execPath)}\n        args: [${JSON.stringify(fakeAgent)}]\n        permission: reject\n        sessionPermission: ask`
          await writeFile(patchPath, `${patch}\n- id: dsh-acp-agents\n  config:\n    toolName: ask_acp\n    sessions: true\n    profiles:\n${profile('codex', 'Codex')}\n${profile('claude', 'Claude Code')}\n`)
        },
      }, scheme, 'zh', async (url) => {
        const page = await open(url, { viewport: DESKTOP, scheme })
        try {
          await bounded((async () => {
            const proceed = byText('继续')
            await page.waitFor(`Boolean((${proceed}) || document.querySelector('[data-sidebar-list-area]'))`, 15_000)
            if (await page.eval(`Boolean(${proceed})`)) {
              await click(page, proceed, 'dismiss preview notice')
              await page.waitFor(`!(${proceed})`, 5_000)
            }

            await page.waitFor(`Boolean(document.querySelector('[data-phase="hero"] [data-composer-card]'))`, 15_000)
            await page.waitFor(`Boolean(document.querySelector('button[aria-label="新 ACP 会话"]'))`, 15_000)
            assert.equal(await page.eval(`Boolean(document.querySelector('[data-acp-hero-open]'))`), false)
            await pause(200)

            const nativeDesktop = await measureHero(page, 'native')
            if (shotsDir) await page.shot(join(shotsDir, `native-${scheme}-desktop.png`))

            await openPanel(page, '新 ACP 会话', '.acp-composer-hero textarea')
            const acpIdle = await measureHero(page, 'acp')
            if (shotsDir) await page.shot(join(shotsDir, `acp-idle-${scheme}-desktop.png`))
            assertHeroParity(`${scheme}/desktop/idle`, nativeDesktop, acpIdle)

            // Preload ACP client from bottom-left composer chip and verify staged parity.
            await click(page, bySel('.acp-composer-tools [data-acp-hero-stage="idle"]'), 'preload ACP client')
            await page.waitFor(`Boolean(document.querySelector('.acp-hero-options [data-acp-hero-stage="loaded"]') && document.querySelector('.acp-composer-trailing [data-acp-model-trigger]'))`, 10_000)
            await pause(150)
            const acpStaged = await measureHero(page, 'acp')
            if (shotsDir) await page.shot(join(shotsDir, `acp-staged-${scheme}-desktop.png`))
            assertHeroParity(`${scheme}/desktop/staged`, nativeDesktop, acpStaged)

            await click(page, bySel('.acp-hero-options [data-acp-hero-stage="loaded"]'), 'close loaded ACP client')
            await page.waitFor(`Boolean(document.querySelector('.acp-composer-tools [data-acp-hero-stage="idle"]'))`, 10_000)

            // Custom dragged width preference (`dsh.conversation.contentWidth = 760`) stays in lockstep.
            await page.eval(`localStorage.setItem('dsh.conversation.contentWidth', '760')`)
            await page.reload()
            await page.waitFor(`Boolean(document.querySelector('[data-phase="hero"] [data-composer-card]'))`, 15_000)
            await pause(200)
            const nativeCustom = await measureHero(page, 'native')
            await openPanel(page, '新 ACP 会话', '.acp-composer-hero textarea')
            const acpCustom = await measureHero(page, 'acp')
            assertClose(acpCustom.cardWidth, nativeCustom.cardWidth, 1, `${scheme}/custom-width cardWidth`)
            assertClose(acpCustom.cardWidth, 792, 1, `${scheme}/custom-width expected 760+32`)
            await page.eval(`localStorage.removeItem('dsh.conversation.contentWidth')`)

            if (scheme === 'dark') {
              await openPanel(page, '新建会话', '[data-phase="hero"] [data-composer-card]:not(.acp-composer-hero)')
              await page.session.send('Emulation.setDeviceMetricsOverride', NARROW)
              await pause(250)
              const nativeNarrow = await measureHero(page, 'native')
              if (shotsDir) await page.shot(join(shotsDir, 'native-dark-narrow.png'))

              if (await page.eval(`Boolean(document.querySelector('[data-acp-collapsed-new]'))`)) {
                await click(page, bySel('[data-acp-collapsed-new]'), 'open ACP Hero from narrow collapsed button')
                await page.waitFor(`Boolean(document.querySelector('.acp-composer-hero textarea'))`, 10_000)
                await pause(200)
              } else {
                await openPanel(page, '新 ACP 会话', '.acp-composer-hero textarea')
              }
              const acpNarrow = await measureHero(page, 'acp')
              if (shotsDir) await page.shot(join(shotsDir, 'acp-idle-dark-narrow.png'))
              assertHeroParity('dark/narrow/idle', nativeNarrow, acpNarrow)
              const labelHidden = await page.eval(`getComputedStyle(document.querySelector('[data-acp-hero-stage="idle"] .acp-chip-label')).display === 'none'`)
              assert.equal(labelHidden, true, 'narrow composer chip label should collapse to icon-only')
            }

            const errs = page.errors()
            assert.deepEqual(errs.exceptions, [], `${scheme} uncaught exceptions`)
            assert.deepEqual(errs.consoleErrors, [], `${scheme} console errors`)
            console.log(`[PASS] ${scheme}: desktop idle (${acpIdle.cardWidth}px, y=${acpIdle.cardTop}px), staged, custom-width (${acpCustom.cardWidth}px)${scheme === 'dark' ? ', narrow (390px)' : ''}`)
          })(), 90_000, `hero parity (${scheme})`)
        } finally {
          await page.close()
        }
      })
    }
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

await main()
