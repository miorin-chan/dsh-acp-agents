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
import { bySel, byText, open, type Page } from '../../../tools/dsh-web-drive/lib/page.mts'
import { click, prepare, withEnvironment } from '../../../packages/dsh-plugin-shots/dist/index.js'

const DESKTOP = { width: 1366, height: 860, deviceScaleFactor: 1, mobile: false }
const NARROW = { width: 390, height: 844, deviceScaleFactor: 1, mobile: false }

interface HeroMetrics {
  readonly headerHeight: number
  readonly headlineTop: number
  readonly headlineHeight: number
  readonly headlineFontSize: string
  readonly headlineLineHeight: string
  readonly headlineFontWeight: string
  readonly workspaceLeft: number
  readonly workspaceTop: number
  readonly workspaceRight: number
  readonly workspaceHeight: number
  readonly agentLeft: number
  readonly agentTop: number
  readonly agentHeight: number
  readonly agentGapFromWorkspace: number
  readonly cardLeft: number
  readonly cardTop: number
  readonly cardWidth: number
  readonly cardHeight: number
  readonly cardBorderRadius: string
  readonly cardBackgroundColor: string
  readonly cardBoxShadow: string
  readonly sendWidth: number
  readonly sendHeight: number
  readonly sendBorderRadius: string
  readonly sendBackgroundColor: string
  readonly overflowX: boolean
}

function makeFakeAcpScript(): string {
  return `import { createInterface } from 'node:readline'
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
let seq = 0
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: 'fake-parity-acp', version: '1.0.0' },
      },
    })
    return
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'parity-' + (++seq),
        configOptions: [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            currentValue: 'workspace-write',
            options: [
              { value: 'workspace-write', name: 'Workspace Write' },
              { value: 'read-only', name: 'Read Only' },
            ],
          },
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'gpt-5.4',
            options: [{ value: 'gpt-5.4', name: 'GPT-5.4' }],
          },
          {
            id: 'thought_level',
            name: 'Effort',
            category: 'thought_level',
            type: 'select',
            currentValue: 'high',
            options: [
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      },
    })
    return
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`
}

async function bounded<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  const signal = AbortSignal.timeout(ms)
  return await Promise.race([
    task,
    once(signal, 'abort').then((): never => { throw new Error(`Timed out after ${ms}ms: ${label}`) }),
  ])
}

async function dismissPreviewNotice(page: Page): Promise<void> {
  const proceed = byText('继续')
  await page.waitFor(`Boolean((${proceed}) || document.querySelector('[data-sidebar-list-area]'))`, 15_000)
  await pause(250)
  if (await page.eval(`Boolean(${proceed})`)) {
    await click(page, proceed, 'acknowledge DSH preview notice')
    await page.waitFor(`!(${proceed})`, 5_000)
  }
}

async function measureHero(page: Page, kind: 'native' | 'acp'): Promise<HeroMetrics> {
  return await page.eval(`(() => {
    const isAcp = ${JSON.stringify(kind)} === 'acp';
    const root = isAcp
      ? document.querySelector('.acp-main[data-phase="hero"]')
      : document.querySelector('[data-phase="hero"]');
    if (!root) throw new Error('Hero root not found for ' + ${JSON.stringify(kind)});

    const header = isAcp
      ? root.querySelector('header.acp-hero-header')
      : root.querySelector('header');
    const card = root.querySelector('[data-composer-card]');
    if (!header || !card) throw new Error('Hero header or composer card missing for ' + ${JSON.stringify(kind)});

    const headlineText = [...root.querySelectorAll('span')].find(s => s.textContent?.trim() === '探索未至之境');
    const headline = isAcp
      ? root.querySelector('.acp-hero-headline')
      : headlineText?.parentElement?.parentElement;
    if (!headline) throw new Error('Hero headline missing for ' + ${JSON.stringify(kind)});

    const workspace = isAcp
      ? root.querySelector('.acp-hero-workspace')
      : root.querySelector('button[aria-haspopup="menu"]');
    if (!workspace) throw new Error('Hero workspace chip missing for ' + ${JSON.stringify(kind)});

    const agent = isAcp
      ? root.querySelector('[data-acp-hero-profile]')
      : [...root.querySelectorAll('button[aria-haspopup="menu"]')].find(btn => btn !== workspace && !card.contains(btn));
    if (!agent) throw new Error('Hero agent chip missing for ' + ${JSON.stringify(kind)});

    const send = isAcp
      ? card.querySelector('.acp-send')
      : [...card.querySelectorAll('button')].at(-1);
    if (!send) throw new Error('Hero send button missing for ' + ${JSON.stringify(kind)});

    const rect = el => el.getBoundingClientRect();
    const cs = el => getComputedStyle(el);
    const hR = rect(header);
    const hlR = rect(headline);
    const hlS = cs(headline);
    const wsR = rect(workspace);
    const agR = rect(agent);
    const cR = rect(card);
    const cS = cs(card);
    const sR = rect(send);
    const sS = cs(send);

    return {
      headerHeight: Math.round(hR.height * 10) / 10,
      headlineTop: Math.round(hlR.top * 10) / 10,
      headlineHeight: Math.round(hlR.height * 10) / 10,
      headlineFontSize: hlS.fontSize,
      headlineLineHeight: hlS.lineHeight,
      headlineFontWeight: hlS.fontWeight,
      workspaceLeft: Math.round(wsR.left * 10) / 10,
      workspaceTop: Math.round(wsR.top * 10) / 10,
      workspaceRight: Math.round(wsR.right * 10) / 10,
      workspaceHeight: Math.round(wsR.height * 10) / 10,
      agentLeft: Math.round(agR.left * 10) / 10,
      agentTop: Math.round(agR.top * 10) / 10,
      agentHeight: Math.round(agR.height * 10) / 10,
      agentGapFromWorkspace: Math.round((agR.left - wsR.right) * 10) / 10,
      cardLeft: Math.round(cR.left * 10) / 10,
      cardTop: Math.round(cR.top * 10) / 10,
      cardWidth: Math.round(cR.width * 10) / 10,
      cardHeight: Math.round(cR.height * 10) / 10,
      cardBorderRadius: cS.borderRadius,
      cardBackgroundColor: cS.backgroundColor,
      cardBoxShadow: cS.boxShadow,
      sendWidth: Math.round(sR.width * 10) / 10,
      sendHeight: Math.round(sR.height * 10) / 10,
      sendBorderRadius: sS.borderRadius,
      sendBackgroundColor: sS.backgroundColor,
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  })()`) as HeroMetrics
}

function assertClose(actual: number, expected: number, tolerance: number, label: string): void {
  const diff = Math.abs(actual - expected)
  assert.ok(
    diff <= tolerance,
    `${label}: ACP=${actual} vs Native=${expected} (diff=${diff.toFixed(1)}px > ${tolerance}px)`,
  )
}

function assertHeroParity(
  label: string,
  native: HeroMetrics,
  acp: HeroMetrics,
  opts: { readonly checkHeaderHeight?: boolean } = {},
): void {
  if (opts.checkHeaderHeight !== false) {
    assertClose(acp.headerHeight, native.headerHeight, 1, `${label} headerHeight`)
  }
  assertClose(acp.headlineTop, native.headlineTop, 2, `${label} headlineTop`)
  assertClose(acp.headlineHeight, native.headlineHeight, 1, `${label} headlineHeight`)
  assert.equal(acp.headlineFontSize, native.headlineFontSize, `${label} headlineFontSize`)
  assert.equal(acp.headlineLineHeight, native.headlineLineHeight, `${label} headlineLineHeight`)
  assert.equal(acp.headlineFontWeight, native.headlineFontWeight, `${label} headlineFontWeight`)
  assertClose(acp.workspaceLeft, native.workspaceLeft, 1, `${label} workspaceLeft`)
  assertClose(acp.workspaceTop, native.workspaceTop, 2, `${label} workspaceTop`)
  assertClose(acp.workspaceHeight, native.workspaceHeight, 1, `${label} workspaceHeight`)
  assertClose(acp.agentTop, native.agentTop, 2, `${label} agentTop`)
  assertClose(acp.agentHeight, native.agentHeight, 1, `${label} agentHeight`)
  assertClose(acp.agentGapFromWorkspace, native.agentGapFromWorkspace, 2, `${label} agentGapFromWorkspace`)
  assertClose(acp.cardLeft, native.cardLeft, 1, `${label} cardLeft`)
  assertClose(acp.cardWidth, native.cardWidth, 1, `${label} cardWidth`)
  assertClose(acp.cardTop, native.cardTop, 2, `${label} cardTop`)
  assertClose(acp.cardHeight, native.cardHeight, 2, `${label} cardHeight`)
  assert.equal(acp.cardBorderRadius, native.cardBorderRadius, `${label} cardBorderRadius`)
  assert.equal(acp.cardBackgroundColor, native.cardBackgroundColor, `${label} cardBackgroundColor`)
  assert.equal(acp.cardBoxShadow, native.cardBoxShadow, `${label} cardBoxShadow`)
  assert.equal(acp.sendWidth, native.sendWidth, `${label} sendWidth`)
  assert.equal(acp.sendHeight, native.sendHeight, `${label} sendHeight`)
  assert.equal(acp.sendBorderRadius, native.sendBorderRadius, `${label} sendBorderRadius`)
  assert.equal(acp.sendBackgroundColor, native.sendBackgroundColor, `${label} sendBackgroundColor`)
  assert.equal(acp.overflowX, false, `${label} should not overflow horizontally`)
}

async function openSidebarNewAcp(page: Page): Promise<void> {
  await click(page, bySel('button[aria-label="新 ACP 会话"]'), 'open 新 ACP 会话 panel')
  await page.waitFor(`Boolean(document.querySelector('.acp-composer-hero textarea'))`, 10_000)
  await pause(150)
}

async function openSidebarNewNative(page: Page): Promise<void> {
  await click(page, bySel('button[aria-label="新建会话"]'), 'open native 新会话')
  await page.waitFor(`Boolean(document.querySelector('[data-phase="hero"] [data-composer-card]:not(.acp-composer-hero)'))`, 10_000)
  await pause(150)
}

async function main(): Promise<void> {
  const shotsIdx = process.argv.indexOf('--shots')
  const shotsDir = shotsIdx >= 0 ? resolve(process.argv[shotsIdx + 1]!) : undefined
  if (shotsDir) await mkdir(shotsDir, { recursive: true })

  const base = await realpath(tmpdir())
  const root = await mkdtemp(join(base, 'dsh-acp-hero-parity-'))
  const workspace = join(root, 'project')
  const fakeAgentPath = join(root, 'fake-parity-acp.mjs')
  const pluginDir = resolve('plugins/dsh-acp-agents')

  try {
    await mkdir(workspace, { recursive: true })
    await writeFile(fakeAgentPath, makeFakeAcpScript())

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
          if (!patch.includes('- id: dsh-acp-agents')) {
            await writeFile(patchPath, `${patch}
- id: dsh-acp-agents
  config:
    toolName: ask_acp
    sessions: true
    profiles:
      - id: codex
        label: Codex
        command: ${JSON.stringify(process.execPath)}
        args: [${JSON.stringify(fakeAgentPath)}]
        permission: reject
        sessionPermission: ask
      - id: claude
        label: Claude Code
        command: ${JSON.stringify(process.execPath)}
        args: [${JSON.stringify(fakeAgentPath)}]
        permission: reject
        sessionPermission: ask
`)
          }
        },
      }, scheme, 'zh', async (url) => {
        const page = await open(url, { viewport: DESKTOP, scheme })
        try {
          await bounded((async () => {
            await dismissPreviewNotice(page)

            // Wait for native Hero and verify redundant hero-options ACP button is gone.
            await page.waitFor(`Boolean(document.querySelector('[data-phase="hero"] [data-composer-card]'))`, 15_000)
            await page.waitFor(`Boolean(document.querySelector('button[aria-label="新 ACP 会话"]'))`, 15_000)
            assert.equal(await page.eval(`Boolean(document.querySelector('[data-acp-hero-open]'))`), false)
            await pause(200)

            const nativeDesktop = await measureHero(page, 'native')
            if (shotsDir) await page.shot(join(shotsDir, `native-${scheme}-desktop.png`))

            await openSidebarNewAcp(page)
            const acpDesktopIdle = await measureHero(page, 'acp')
            if (shotsDir) await page.shot(join(shotsDir, `acp-idle-${scheme}-desktop.png`))
            assertHeroParity(`${scheme}/desktop/idle`, nativeDesktop, acpDesktopIdle)

            // Preload ACP client from bottom-left composer chip and verify staged parity.
            await click(page, bySel('.acp-composer-tools [data-acp-hero-stage="idle"]'), 'preload ACP client')
            await page.waitFor(`Boolean(document.querySelector('.acp-hero-options [data-acp-hero-stage="loaded"]'))`, 10_000)
            await page.waitFor(`Boolean(document.querySelector('.acp-composer-trailing [data-acp-model-trigger]'))`, 10_000)
            await pause(150)
            const acpDesktopStaged = await measureHero(page, 'acp')
            if (shotsDir) await page.shot(join(shotsDir, `acp-staged-${scheme}-desktop.png`))
            assertHeroParity(`${scheme}/desktop/staged`, nativeDesktop, acpDesktopStaged)

            // Close staged client cleanly.
            await click(page, bySel('.acp-hero-options [data-acp-hero-stage="loaded"]'), 'close loaded ACP client')
            await page.waitFor(`Boolean(document.querySelector('.acp-composer-tools [data-acp-hero-stage="idle"]'))`, 10_000)

            // Custom dragged width preference (`dsh.conversation.contentWidth = 760`) stays in lockstep.
            await page.eval(`localStorage.setItem('dsh.conversation.contentWidth', '760')`)
            await page.reload()
            await page.waitFor(`Boolean(document.querySelector('[data-phase="hero"] [data-composer-card]'))`, 15_000)
            await pause(200)
            const nativeCustomW = await measureHero(page, 'native')
            await openSidebarNewAcp(page)
            const acpCustomW = await measureHero(page, 'acp')
            assertClose(acpCustomW.cardWidth, nativeCustomW.cardWidth, 1, `${scheme}/custom-width cardWidth`)
            assertClose(acpCustomW.cardWidth, 792, 1, `${scheme}/custom-width expected 760+32`)
            await page.eval(`localStorage.removeItem('dsh.conversation.contentWidth')`)

            if (scheme === 'dark') {
              // Narrow layout parity check (390×844).
              await openSidebarNewNative(page)
              await page.session.send('Emulation.setDeviceMetricsOverride', {
                width: NARROW.width,
                height: NARROW.height,
                deviceScaleFactor: 1,
                mobile: false,
              })
              await pause(250)
              const nativeNarrow = await measureHero(page, 'native')
              if (shotsDir) await page.shot(join(shotsDir, 'native-dark-narrow.png'))

              // Expand drawer or click collapsed top-left New ACP button to open ACP Hero.
              const hasCollapsedBtn = await page.eval(`Boolean(document.querySelector('[data-acp-collapsed-new]'))`)
              if (hasCollapsedBtn) {
                await click(page, bySel('[data-acp-collapsed-new]'), 'open ACP Hero from narrow collapsed button')
                await page.waitFor(`Boolean(document.querySelector('.acp-composer-hero textarea'))`, 10_000)
                await pause(200)
              } else {
                await openSidebarNewAcp(page)
              }
              const acpNarrow = await measureHero(page, 'acp')
              if (shotsDir) await page.shot(join(shotsDir, 'acp-idle-dark-narrow.png'))
              assertHeroParity('dark/narrow/idle', nativeNarrow, acpNarrow, { checkHeaderHeight: false })
              const labelHidden = await page.eval(`(() => {
                const el = document.querySelector('.acp-hero-stage-chip .acp-chip-label');
                return el ? getComputedStyle(el).display === 'none' : false;
              })()`) as boolean
              assert.equal(labelHidden, true, 'narrow composer chip label should collapse to icon-only like native')
            }

            const errs = page.errors()
            assert.deepEqual(errs.exceptions, [], `${scheme} uncaught exceptions`)
            assert.deepEqual(errs.consoleErrors, [], `${scheme} console errors`)
            console.log(`[PASS] ${scheme}: desktop idle (${acpDesktopIdle.cardWidth}px, y=${acpDesktopIdle.cardTop}px), staged, custom-width (${acpCustomW.cardWidth}px)${scheme === 'dark' ? ', narrow (390px)' : ''}`)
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
