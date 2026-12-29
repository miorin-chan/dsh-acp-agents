/**
 * Live headless-Chrome E2E check for Agent preset continuity across ACP -> DSH takeover.
 *
 * Uses disposable DSH_HOME directories and a local stdio fake ACP script.
 * Scenario A verifies full 3-plugin collaboration (`dsh-acp-agents`,
 * `dsh-workspace-default-preset`, and `dsh-agent-preset-switch`).
 * Scenario B verifies standalone `dsh-acp-agents` falls back to the global default preset.
 *
 * Run from the workspace root:
 *   node plugins/dsh-acp-agents/fixtures/check-takeover-preset.mts [--shots <dir>]
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import {
  addLocalPlugin, bySel, byText, click, demoPresetFor, open, prepare, q,
  seedDemoPreset, sendMessage, withEnvironment, type Page,
} from '../../../packages/dsh-plugin-shots/dist/index.js'

const pluginDir = resolve(import.meta.dirname, '..')
const workspaceDefaultPresetDir = resolve(pluginDir, '../dsh-workspace-default-preset')
const agentPresetSwitchDir = resolve(pluginDir, '../dsh-agent-preset-switch')

const DESKTOP = { width: 1366, height: 860, deviceScaleFactor: 1, mobile: false }
const ACP_PROMPT = '先用 Codex 查看目录'
const ACP_REPLY = 'ACP 阶段检查完毕'
const NATIVE_PROMPT = '现在由 DSH 继续'
const NATIVE_REPLY = '先确认界面和截图，再整理发布说明。'
const HERO_SEAT = '[data-acp-hero-seat]'
const HERO_INPUT = '[data-composer-card]:has([data-acp-composer="hero"]) [data-composer-input][contenteditable="true"]'
const SEND_BTN = '[data-acp-primary]:not(:disabled)'
const PRESET_SEAT = 'button[title="选择继续本任务使用的 Agent 预设"]'
const RELEASE_BTN = '[data-acp-release="composer"]'
const RELEASE_CONFIRM = '[data-acp-release-confirm]'
const PROVENANCE_BADGE = '[data-acp-provenance="codex"]'
const SWITCH_TRIGGER = '.dshps-trigger'
const SESSION_PANEL = '[data-session-panel]'
const SESSION_PANEL_TOGGLE = '[data-session-panel-toggle]'
const FORGE_CHECKOUT = '[data-forge-checkout]'
const FORGE_LOCAL = '[data-forge-local]'
const FORGE_CONNECTION = '[data-forge-connection]'
const DEFAULT_PRESET_NAME = '标准模式'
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
  await pause(300)
  const proceed = byText('继续')
  if (await page.eval(`Boolean(${proceed})`)) {
    await click(page, proceed, 'dismiss preview notice')
    await page.waitFor(`!(${proceed})`, 5_000)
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
  await click(page, bySel(HERO_SEAT), `${label}: open unified Hero executor menu`)
  await click(page, bySel('[data-acp-hero-menu] [role="tab"][id$="-acp-tab"]'), `${label}: show ACP agents`)
  await click(page, byText('Codex', '[data-acp-hero-menu] [role="menuitem"]'), `${label}: select Codex`)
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

  await assertForgeEnvironmentLive(page, `${label} (before takeover)`)

  await click(page, bySel(RELEASE_BTN), `${label}: open release dialog`)
  await page.waitFor(`Boolean(${q(RELEASE_CONFIRM)})`, 10_000)
  assert.equal(await page.eval(`Boolean(${q('.acp-release-blockers')})`), false, `${label}: no release blockers`)
  assert.equal(await page.eval(`Boolean(${q('[data-acp-release-force]')})`), false, `${label}: no force release button`)
}

async function confirmTakeover(page: Page, expectedPreset: string, label: string): Promise<void> {
  await click(page, bySel(RELEASE_CONFIRM), `${label}: confirm takeover`)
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
  assert.equal(seatState.ariaLabel, `Agent 预设：${expectedPreset}`, `${label}: preset seat aria-label after takeover`)
  assert.ok(seatState.text.includes(expectedPreset), `${label}: preset seat text includes ${expectedPreset}, got ${JSON.stringify(seatState.text)}`)
}

async function sendNativeTurn(page: Page, label: string): Promise<void> {
  await sendMessage(page, NATIVE_PROMPT, 'zh')
  await page.waitFor(`document.body.innerText.includes(${JSON.stringify(NATIVE_REPLY)})`, 30_000)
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
    await initGitRepo(workspace)
    await prepare(home, workspace, pluginDir, false)
    await withEnvironment({ home, workspace }, {
      async seed() {
        await addLocalPlugin(home, workspaceDefaultPresetDir)
        await addLocalPlugin(home, agentPresetSwitchDir)
        await enableForgeBundle(home)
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
          await startAcpConversationAndOpenRelease(page, 'scenario-a')
          await confirmTakeover(page, RELEASE_PRESET.name, 'scenario-a')
          assert.equal(await isVisible(page, SWITCH_TRIGGER), false, 'scenario-a: .dshps-trigger hidden before first native turn')
          await pause(150)
          if (shotsDir) await page.shot(join(shotsDir, 'scenario-a-post-takeover.png'))

          await click(page, bySel(PRESET_SEAT), 'scenario-a: open pre-turn preset menu')
          await click(page, byText(CHAT_PRESET_NAME, '[role="menuitem"]'), `scenario-a: select ${CHAT_PRESET_NAME}`)
          await page.waitFor(
            `${q(PRESET_SEAT)}?.getAttribute('aria-label') === ${JSON.stringify(`Agent 预设：${CHAT_PRESET_NAME}`)}`,
            10_000,
          )

          await sendNativeTurn(page, 'scenario-a')
          await assertForgeEnvironmentLive(page, 'scenario-a (after takeover)')
          await page.waitFor(
            `Boolean(${q(PROVENANCE_BADGE)}) && (${q(SWITCH_TRIGGER)})?.getClientRects().length > 0 && ${q(SWITCH_TRIGGER)}.innerText.includes(${JSON.stringify(CHAT_PRESET_NAME)})`,
            15_000,
          )
          await pause(150)
          if (shotsDir) await page.shot(join(shotsDir, 'scenario-a-post-native-turn.png'))

          await click(page, bySel(SWITCH_TRIGGER), 'scenario-a: open header preset switcher')
          await click(page, byText(RELEASE_PRESET.name, '.dshps-menu [role="menuitem"]'), `scenario-a: choose ${RELEASE_PRESET.name}`)
          await click(page, byText('切换', '[role="dialog"]:has(.dshps-section) button'), 'scenario-a: confirm preset switch')
          await page.waitFor(
            `${q(SWITCH_TRIGGER)}?.innerText.includes(${JSON.stringify(RELEASE_PRESET.name)})`,
            15_000,
          )

          await assertCleanErrors(page, 'scenario-a')
          console.log('[PASS] scenario-a: workspace default -> pre-turn composer switch -> native turn -> header switch')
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
    await initGitRepo(workspace)
    await prepare(home, workspace, pluginDir, false)
    await withEnvironment({ home, workspace }, {
      async seed() {
        await enableForgeBundle(home)
        await appendAcpProfile(home, agentScript)
      },
    }, 'dark', 'zh', async (url) => {
      const page = await open(url, { viewport: DESKTOP, scheme: 'dark' })
      try {
        await bounded((async () => {
          await dismissWelcome(page)
          await startAcpConversationAndOpenRelease(page, 'scenario-b')
          await confirmTakeover(page, DEFAULT_PRESET_NAME, 'scenario-b')
          await sendNativeTurn(page, 'scenario-b')
          await assertForgeEnvironmentLive(page, 'scenario-b (after takeover)')
          assert.equal(await isVisible(page, SWITCH_TRIGGER), false, 'scenario-b: no .dshps-trigger without switch plugin')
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
