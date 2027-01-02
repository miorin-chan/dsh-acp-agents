/**
 * Live headless-Chrome E2E check for Agent preset continuity across ACP -> DSH takeover.
 *
 * Uses disposable DSH_HOME directories and a local stdio fake ACP script.
 * Scenario A verifies that a workspace default applies to the blank session,
 * leaves existing ACP history alone and permits an explicit pre-turn choice.
 * Scenario B verifies standalone `dsh-acp-agents` falls back to the global default preset.
 *
 * Run from the workspace root:
 *   node plugins/dsh-acp-agents/fixtures/check-takeover-preset.mts [--shots <dir>] [--without-forge]
 * Use --without-forge to check just the preset flow when nested Git sandboxes are unavailable.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { demoPresetFor, seedDemoPreset } from '@miorin/dsh-plugin-shots'
import {
  addLocalPlugin, bySel, byText, click, clickControl, fixtureReply, fixtureText, open, prepare, q,
  sendMessage, withEnvironment, type Page,
} from '@miorin/dsh-web-drive'

const pluginDir = resolve(import.meta.dirname, '..')
const workspaceDefaultPresetDir = resolve(pluginDir, '../dsh-workspace-default-preset')

const DESKTOP = { width: 1366, height: 860, deviceScaleFactor: 1, mobile: false }
const ACP_PROMPT = '先用 Codex 查看目录'
const ACP_REPLY = 'ACP 阶段检查完毕'
const NATIVE_PROMPT = '现在由 DSH 继续'
const HERO_SEAT = '[data-acp-hero-seat]'
const HERO_INPUT = '[data-composer-card]:has([data-acp-composer="hero"]) [data-composer-input][contenteditable="true"]'
const SEND_BTN = '[data-acp-primary]:not(:disabled)'
const PRESET_SEAT = 'button[title="选择继续本任务的会话模式"]'
const RELEASE_BTN = '[data-acp-release="composer"]'
const RELEASE_CONFIRM = '[data-acp-release-confirm]'
const PROVENANCE_BADGE = '[data-acp-provenance="codex"]'
const SESSION_PANEL = '[data-session-panel]'
const SESSION_PANEL_TOGGLE = '[data-session-panel-toggle]'
const FORGE_CHECKOUT = '[data-forge-checkout]'
const FORGE_LOCAL = '[data-forge-local]'
const FORGE_CONNECTION = '[data-forge-connection]'
const DEFAULT_PRESET_NAME = '智能体模式'
const CHAT_PRESET_NAME = '聊天模式'

const RELEASE_PRESET = demoPresetFor('zh')

const FAKE_AGENT = `import { createInterface } from 'node:readline'
const send = o => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n')
let seq = 0
createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') {
    return send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: 'fake-acp', version: '1.0.0' },
      },
    })
  }
  if (method === 'session/new') {
    return send({ id, result: { sessionId: 'takeover-' + (++seq), configOptions: [] } })
  }
  if (method === 'session/prompt') {
    return setTimeout(() => {
      send({
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ${JSON.stringify(ACP_REPLY)} } },
        },
      })
      send({ id, result: { stopReason: 'end_turn' } })
    }, 100)
  }
  if (id !== undefined) send({ id, result: {} })
})
`

const shotsIdx = process.argv.indexOf('--shots')
const shotsDir = shotsIdx >= 0 ? resolve(process.argv[shotsIdx + 1]!) : undefined
const withForge = !process.argv.includes('--without-forge')

async function bounded<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  return await Promise.race([
    task,
    once(AbortSignal.timeout(ms), 'abort').then((): never => {
      throw new Error(`Timed out after ${ms}ms: ${label}`)
    }),
  ])
}

async function isVisible(page: Page, selector: string): Promise<boolean> {
  return await page.eval(`(() => {
    const el = ${q(selector)};
    return Boolean(el && el.getClientRects().length > 0);
  })()`) as boolean
}

async function enableForgeBundle(home: string): Promise<void> {
  const pkgPath = join(home, 'profiles/web/package.json')
  const manifest = JSON.parse(await readFile(pkgPath, 'utf8')) as {
    dsh?: { profile?: { bundles?: string[] } }
    [key: string]: unknown
  }
  const bundles = manifest.dsh?.profile?.bundles ?? []
  const forgeBundle = '@deepseek-ai/dsh-experimental-forge-bundle'
  if (!bundles.includes(forgeBundle)) {
    manifest.dsh = {
      ...manifest.dsh,
      profile: {
        ...manifest.dsh?.profile,
        bundles: [...bundles, forgeBundle],
      },
    }
    await writeFile(pkgPath, `${JSON.stringify(manifest, null, 2)}\n`)
  }
}

async function appendAcpProfile(home: string, agentScript: string): Promise<void> {
  const patchPath = join(home, 'profiles/web/cordis.patch.yml')
  const patch = await readFile(patchPath, 'utf8')
  await writeFile(patchPath, `${patch}
- id: dsh-acp-agents
  config:
    toolName: ask_acp
    sessions: true
    profiles:
      - id: codex
        label: Codex
        command: ${JSON.stringify(process.execPath)}
        args: [${JSON.stringify(agentScript)}]
        permission: reject
        sessionPermission: ask
`)
}

async function dismissWelcome(page: Page): Promise<void> {
  await page.waitFor(
    `Boolean(document.querySelector('[data-composer-card]')) && Boolean(document.querySelector(${JSON.stringify(HERO_SEAT)}))`,
    30_000,
  )
  const proceed = byText(fixtureText('zh').welcome, '[role="dialog"] button')
  // A fresh profile can mount the welcome dialog after the Hero has rendered.
  await pause(600)
  if (await page.eval(`Boolean(${proceed})`)) {
    await clickControl(page, proceed, 'dismiss preview notice')
    await page.waitFor(`!(${proceed})`, 5_000)
    await pause(250)
  }
}

async function initGitRepo(workspace: string): Promise<void> {
  await writeFile(join(workspace, 'README.md'), '# Takeover Fixture\n')
  execFileSync('git', ['init', '-b', 'main'], { cwd: workspace, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: workspace, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace, stdio: 'ignore' })
  execFileSync('git', ['add', 'README.md'], { cwd: workspace, stdio: 'ignore' })
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '--no-gpg-sign', '-m', 'init'], { cwd: workspace, stdio: 'ignore' })
}

async function assertForgeEnvironmentLive(page: Page, label: string): Promise<void> {
  await page.waitFor(`Boolean(${q(SESSION_PANEL)}) || Boolean(${q(SESSION_PANEL_TOGGLE)})`, 10_000)
  let openedOverlay = false
  if (!(await isVisible(page, SESSION_PANEL))) {
    await click(page, bySel(SESSION_PANEL_TOGGLE), `${label}: open session panel`)
    await page.waitFor(`Boolean(${q(SESSION_PANEL)})`, 10_000)
    openedOverlay = (await page.eval(`${q(SESSION_PANEL)}?.getAttribute('data-session-panel') === 'overlay'`)) as boolean
  }
  await page.waitFor(
    `Boolean(${q(FORGE_CHECKOUT)}) || Boolean(${q(FORGE_CONNECTION)})`,
    15_000,
  )
  const forge = await page.eval(`(() => {
    const checkout = ${q(FORGE_CHECKOUT)};
    const local = ${q(FORGE_LOCAL)};
    const connection = ${q(FORGE_CONNECTION)};
    return {
      checkoutText: checkout?.innerText ?? null,
      hasLocal: Boolean(local),
      hasConnectionWarning: Boolean(connection),
      connectionText: connection?.innerText ?? null,
    };
  })()`) as {
    checkoutText: string | null
    hasLocal: boolean
    hasConnectionWarning: boolean
    connectionText: string | null
  }
  assert.equal(forge.hasConnectionWarning, false, `${label}: forge status warning should be absent, got ${JSON.stringify(forge.connectionText)}`)
  assert.ok(forge.checkoutText?.includes('main'), `${label}: forge checkout should show main, got ${JSON.stringify(forge.checkoutText)}`)
  assert.equal(forge.hasLocal, true, `${label}: forge local changes row should render`)
  if (openedOverlay) {
    await click(page, bySel(SESSION_PANEL_TOGGLE), `${label}: close session panel overlay`)
    await page.waitFor(`!(${q(SESSION_PANEL)})`, 5_000)
  }
}

async function startAcpConversationAndOpenRelease(page: Page, label: string): Promise<void> {
  await clickControl(page, bySel(HERO_SEAT), `${label}: open unified Hero executor menu`)
  await clickControl(page, byText('ACP 智能体', '[data-acp-hero-menu] [role="tab"]'), `${label}: show ACP agents`)
  await clickControl(page, byText('Codex', '[data-acp-hero-menu] [role="menuitem"]'), `${label}: select Codex`)
  await page.waitFor(`Boolean(${q(HERO_INPUT)})`, 10_000)
  await pause(150)

  await click(page, bySel(HERO_INPUT), `${label}: focus embedded Hero input`)
  await page.session.send('Input.insertText', { text: ACP_PROMPT })
  await page.waitFor(`(${q(HERO_INPUT)}?.innerText ?? '').trim() === ${JSON.stringify(ACP_PROMPT)}`, 5_000)
  await click(page, bySel(SEND_BTN), `${label}: send ACP prompt`)

  await page.waitFor(
    `document.body.innerText.includes(${JSON.stringify(ACP_REPLY)}) && Boolean(${q(`${RELEASE_BTN}:not(:disabled)`)})`,
    20_000,
  )
  await pause(150)

  assert.equal(await page.eval(`Boolean(document.querySelector('[data-acp-composer="active"]'))`), true, `${label}: ACP composer marker present before takeover`)
  assert.equal(await isVisible(page, PRESET_SEAT), false, `${label}: native preset seat hidden before takeover`)

  if (withForge) await assertForgeEnvironmentLive(page, `${label} (before takeover)`)

  await clickControl(page, bySel(RELEASE_BTN), `${label}: open release dialog`)
  await page.waitFor(`Boolean(${q(RELEASE_CONFIRM)})`, 10_000)
  assert.equal(await page.eval(`Boolean(${q('.acp-release-blockers')})`), false, `${label}: no release blockers`)
  assert.equal(await page.eval(`Boolean(${q('[data-acp-release-force]')})`), false, `${label}: no force release button`)
}

async function confirmTakeover(page: Page, expectedPreset: string, label: string): Promise<void> {
  await clickControl(page, bySel(RELEASE_CONFIRM), `${label}: confirm takeover`)
  await page.waitFor(
    `Boolean(${q(PROVENANCE_BADGE)}) && !document.querySelector('[data-acp-composer="active"]') && (${q(PRESET_SEAT)})?.getClientRects().length > 0`,
    15_000,
  )
  const seatState = await page.eval(`(() => {
    const el = ${q(PRESET_SEAT)};
    return {
      visible: Boolean(el && el.getClientRects().length > 0),
      ariaLabel: el?.getAttribute('aria-label') ?? null,
      text: el?.innerText ?? '',
    };
  })()`) as { visible: boolean, ariaLabel: string | null, text: string }
  assert.equal(seatState.visible, true, `${label}: native preset seat visible immediately after takeover`)
  assert.equal(seatState.ariaLabel, `会话模式：${expectedPreset}`, `${label}: preset seat aria-label after takeover`)
  assert.ok(seatState.text.includes(expectedPreset), `${label}: preset seat text includes ${expectedPreset}, got ${JSON.stringify(seatState.text)}`)
}

async function sendNativeTurn(page: Page, label: string): Promise<void> {
  await sendMessage(page, NATIVE_PROMPT, 'zh')
  await page.waitFor(`document.body.innerText.includes(${JSON.stringify(fixtureReply)})`, 30_000)
  await pause(200)
  assert.equal(await isVisible(page, PRESET_SEAT), false, `${label}: preset seat locked/hidden after first native turn`)
}

async function assertCleanErrors(page: Page, label: string): Promise<void> {
  const errs = page.errors()
  assert.deepEqual(errs.exceptions, [], `${label}: uncaught exceptions`)
  assert.deepEqual(errs.consoleErrors, [], `${label}: console errors`)
}

async function runScenarioA(agentScript: string): Promise<void> {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-acp-takeover-a-'))
  const home = join(root, 'home')
  const workspace = join(root, 'project')
  try {
    await mkdir(workspace, { recursive: true })
    if (withForge) await initGitRepo(workspace)
    await prepare(home, workspace, pluginDir, false)
    await withEnvironment({ home, workspace }, {
      async seed() {
        await addLocalPlugin(home, workspaceDefaultPresetDir)
        if (withForge) await enableForgeBundle(home)
        await mkdir(join(workspace, '.dsh'), { recursive: true })
        await writeFile(
          join(workspace, '.dsh', 'agent-preset.json'),
          `${JSON.stringify({ agentPreset: RELEASE_PRESET.id }, null, 2)}\n`,
        )
        await seedDemoPreset(home, true, 'zh')
        await appendAcpProfile(home, agentScript)
      },
    }, 'light', 'zh', async (url) => {
      const page = await open(url, { viewport: DESKTOP, scheme: 'light' })
      try {
        await bounded((async () => {
          await dismissWelcome(page)
          await page.waitFor(`${q(HERO_SEAT)}?.innerText.includes(${JSON.stringify(RELEASE_PRESET.name)})`)
          await startAcpConversationAndOpenRelease(page, 'scenario-a')
          await confirmTakeover(page, DEFAULT_PRESET_NAME, 'scenario-a')
          await pause(150)
          if (shotsDir) await page.shot(join(shotsDir, 'scenario-a-post-takeover.png'))

          await clickControl(page, bySel(PRESET_SEAT), 'scenario-a: open pre-turn preset menu')
          await clickControl(page, byText(CHAT_PRESET_NAME, '[role="menuitem"]'), `scenario-a: select ${CHAT_PRESET_NAME}`)
          await page.waitFor(
            `${q(PRESET_SEAT)}?.getAttribute('aria-label') === ${JSON.stringify(`会话模式：${CHAT_PRESET_NAME}`)}`,
            10_000,
          )

          await sendNativeTurn(page, 'scenario-a')
          if (withForge) await assertForgeEnvironmentLive(page, 'scenario-a (after takeover)')
          await page.waitFor(`${q(PROVENANCE_BADGE)}?.closest('header')?.innerText.includes(${JSON.stringify(CHAT_PRESET_NAME)})`)
          await pause(150)
          if (shotsDir) await page.shot(join(shotsDir, 'scenario-a-post-native-turn.png'))

          await assertCleanErrors(page, 'scenario-a')
          console.log('[PASS] scenario-a: blank workspace default -> ACP history -> pre-turn choice -> locked header label')
        })(), 120_000, 'scenario-a takeover preset E2E')
      } finally {
        await page.close()
      }
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function runScenarioB(agentScript: string): Promise<void> {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-acp-takeover-b-'))
  const home = join(root, 'home')
  const workspace = join(root, 'project')
  try {
    await mkdir(workspace, { recursive: true })
    if (withForge) await initGitRepo(workspace)
    await prepare(home, workspace, pluginDir, false)
    await withEnvironment({ home, workspace }, {
      async seed() {
        if (withForge) await enableForgeBundle(home)
        await appendAcpProfile(home, agentScript)
      },
    }, 'dark', 'zh', async (url) => {
      const page = await open(url, { viewport: DESKTOP, scheme: 'dark' })
      try {
        await bounded((async () => {
          await dismissWelcome(page)
          await page.waitFor(`${q(HERO_SEAT)}?.innerText.includes(${JSON.stringify(DEFAULT_PRESET_NAME)})`)
          await startAcpConversationAndOpenRelease(page, 'scenario-b')
          await confirmTakeover(page, DEFAULT_PRESET_NAME, 'scenario-b')
          await sendNativeTurn(page, 'scenario-b')
          if (withForge) await assertForgeEnvironmentLive(page, 'scenario-b (after takeover)')
          await page.waitFor(`(() => {
            const header = document.querySelector(${JSON.stringify(PROVENANCE_BADGE)})?.closest('header');
            return Boolean(header && header.innerText.includes(${JSON.stringify(DEFAULT_PRESET_NAME)}));
          })()`, 10_000)
          await pause(150)
          if (shotsDir) await page.shot(join(shotsDir, 'scenario-b-post-native-turn.png'))

          await assertCleanErrors(page, 'scenario-b')
          console.log('[PASS] scenario-b: standalone fallback to global default -> native turn -> header label')
        })(), 120_000, 'scenario-b standalone takeover preset E2E')
      } finally {
        await page.close()
      }
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  if (shotsDir) await mkdir(shotsDir, { recursive: true })
  const agentRoot = await mkdtemp(join(await realpath(tmpdir()), 'dsh-acp-takeover-agent-'))
  const agentScript = join(agentRoot, 'fake-acp.mjs')
  try {
    await writeFile(agentScript, FAKE_AGENT)
    await runScenarioA(agentScript)
    await runScenarioB(agentScript)
  } finally {
    await rm(agentRoot, { recursive: true, force: true })
  }
}

await main()
