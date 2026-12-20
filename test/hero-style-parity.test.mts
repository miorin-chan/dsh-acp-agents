import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import * as heroWidth from '../src/client/hero-width.ts'
import { SESSION_STYLES } from '../src/client/session-styles.ts'

const require = createRequire(import.meta.url)
const conversationPkgDir = dirname(require.resolve('@deepseek-ai/dsh-client-ui-conversation/package.json'))
const skeletonDir = join(conversationPkgDir, 'src/client/skeleton')
const layoutPkgDir = dirname(require.resolve('@deepseek-ai/dsh-client-ui-layout/package.json'))
const appFrameCssPath = join(layoutPkgDir, 'src/client/AppFrame.module.css')

type RuleMap = Map<string, Map<string, string>>

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

function normalizeSelector(selector: string): string {
  return selector.replace(/\s+/g, ' ').trim()
}

function collapseWs(raw: string): string {
  const value = raw.replace(/\s+/g, ' ').trim()
  return value === '0' ? 'none' : value
}

/**
 * Strip balanced fallback payloads from `var(--token, ...)` ONLY for tokens
 * that `dshValue` itself references as bare `var(--token)` without a fallback.
 * Any DSH-declared fallback (such as `clamp(680px, ...)` or `14px`) stays
 * intact and is compared verbatim.
 */
function normalizeAcpForDsh(acpRaw: string, dshRaw: string): readonly [acp: string, dsh: string] {
  const dsh = collapseWs(dshRaw)
  let acp = collapseWs(acpRaw)
  const bareTokens = new Set<string>()
  for (const m of dsh.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*\)/g)) {
    bareTokens.add(m[1]!)
  }
  for (const token of bareTokens) {
    const prefix = `var(${token},`
    let idx = acp.indexOf(prefix)
    while (idx !== -1) {
      let depth = 1
      let pos = idx + 4 // after 'var('
      while (pos < acp.length && depth > 0) {
        if (acp[pos] === '(') depth += 1
        else if (acp[pos] === ')') depth -= 1
        pos += 1
      }
      if (depth !== 0) break
      acp = `${acp.slice(0, idx)}var(${token})${acp.slice(pos)}`
      idx = acp.indexOf(prefix, idx + token.length + 5)
    }
  }
  return [acp, dsh]
}

function splitSelectorList(list: string): string[] {
  const result: string[] = []
  let depthParen = 0
  let depthBracket = 0
  let start = 0
  for (let idx = 0; idx < list.length; idx += 1) {
    const ch = list[idx]
    if (ch === '(') depthParen += 1
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1)
    else if (ch === '[') depthBracket += 1
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1)
    else if (ch === ',' && depthParen === 0 && depthBracket === 0) {
      result.push(list.slice(start, idx))
      start = idx + 1
    }
  }
  result.push(list.slice(start))
  return result
}

/** Parse top-level CSS rules (skipping nested `@media`/`@keyframes`/`@container`/`@property` blocks). */
function parseTopLevelCss(source: string): RuleMap {
  const css = stripComments(source)
  const rules: RuleMap = new Map()
  let i = 0

  const skipBlock = (): void => {
    let depth = 0
    while (i < css.length) {
      const ch = css[i++]
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth <= 0) return
      }
    }
  }

  while (i < css.length) {
    while (i < css.length && /\s/.test(css[i]!)) i += 1
    if (i >= css.length) break
    if (css[i] === '@') {
      while (i < css.length && css[i] !== '{' && css[i] !== ';') i += 1
      if (css[i] === ';') { i += 1; continue }
      skipBlock()
      continue
    }
    const headerStart = i
    while (i < css.length && css[i] !== '{') i += 1
    if (i >= css.length) break
    const selectorList = css.slice(headerStart, i)
    const bodyStart = ++i
    let depth = 1
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1
      else if (css[i] === '}') depth -= 1
      i += 1
    }
    const body = css.slice(bodyStart, i - 1)
    const declarations = new Map<string, string>()
    for (const part of body.split(';')) {
      const colon = part.indexOf(':')
      if (colon < 0) continue
      const prop = part.slice(0, colon).trim().toLowerCase()
      const val = part.slice(colon + 1).trim()
      if (prop !== '' && val !== '') declarations.set(prop, val)
    }
    for (const rawSel of splitSelectorList(selectorList)) {
      const sel = normalizeSelector(rawSel)
      if (sel === '') continue
      const existing = rules.get(sel) ?? new Map<string, string>()
      for (const [k, v] of declarations) existing.set(k, v)
      rules.set(sel, existing)
    }
  }
  return rules
}

function mergeRules(rules: RuleMap, ...selectors: string[]): Map<string, string> {
  const merged = new Map<string, string>()
  for (const raw of selectors) {
    const sel = normalizeSelector(raw)
    const entry = rules.get(sel)
    assert.ok(entry, `expected CSS rule "${sel}" to exist`)
    for (const [k, v] of entry) merged.set(k, v)
  }
  return merged
}

function assertPropsMatch(
  label: string,
  dshDecl: Map<string, string>,
  acpDecl: Map<string, string>,
  props: readonly (string | readonly [dshProp: string, acpProp: string])[],
): void {
  for (const spec of props) {
    const [dshProp, acpProp] = typeof spec === 'string' ? [spec, spec] : spec
    const dshVal = dshDecl.get(dshProp)
    const acpVal = acpDecl.get(acpProp)
    assert.ok(dshVal !== undefined, `[${label}] upstream DSH declaration missing "${dshProp}"`)
    assert.ok(acpVal !== undefined, `[${label}] ACP SESSION_STYLES missing "${acpProp}" (DSH has ${dshProp}: ${dshVal})`)
    const [acpNorm, dshNorm] = normalizeAcpForDsh(acpVal, dshVal)
    assert.equal(
      acpNorm,
      dshNorm,
      `[${label}] CSS drift on "${acpProp}" vs DSH "${dshProp}": ACP="${acpVal}", DSH="${dshVal}"`,
    )
  }
}

function readInstalledDshFile(relativeFromNodeModules: string): string | null {
  const installDir = process.env.DSH_INSTALL_DIR
    ?? (process.platform === 'darwin' && !process.env.CI
      ? '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh'
      : undefined)
  if (!installDir) return null
  const fullPath = resolve(installDir, 'node_modules', relativeFromNodeModules)
  try {
    return readFileSync(fullPath, 'utf8')
  } catch {
    const electron = process.env.DSH_NODE_EXECUTABLE
      ?? (process.platform === 'darwin' && existsSync('/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness')
        ? '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
        : undefined)
    if (!electron) return null
    try {
      return execFileSync(
        electron,
        ['-e', 'process.stdout.write(require("node:fs").readFileSync(process.argv[1], "utf8"))', fullPath],
        { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'ignore'] },
      )
    } catch {
      return null
    }
  }
}

test('ACP Hero CSS matches pinned DSH native Hero geometry, spacing, and typography contracts', () => {
  const acpRules = parseTopLevelCss(SESSION_STYLES)
  const convRootRules = parseTopLevelCss(readFileSync(join(skeletonDir, 'ConversationRoot.module.css'), 'utf8'))
  const heroShellRules = parseTopLevelCss(readFileSync(join(skeletonDir, 'HeroShell.module.css'), 'utf8'))
  const inputBarRules = parseTopLevelCss(readFileSync(join(skeletonDir, 'InputBar.module.css'), 'utf8'))

  // 1. Transparent 40px blank header (`ConversationHeader` headerBlank + titleRow).
  assertPropsMatch(
    'blank hero header',
    mergeRules(convRootRules, '.header', '.headerBlank'),
    mergeRules(acpRules, '.acp-hero-header'),
    ['display', 'grid-template-columns', 'flex', 'box-sizing', 'min-height', 'padding', 'border-bottom'],
  )
  assertPropsMatch(
    'blank hero titleRow',
    mergeRules(convRootRules, '.titleRow'),
    mergeRules(acpRules, '.acp-hero-title-row'),
    ['grid-column', 'display', 'align-items', 'gap', 'min-height', 'padding-inline-start'],
  )

  // 2. Width axis, scrollport, and Hero vertical centering.
  assertPropsMatch(
    'body width axis',
    mergeRules(convRootRules, '.body'),
    mergeRules(acpRules, '.acp-body'),
    [
      'position', 'display', 'flex', 'flex-direction', 'min-height',
      ['--dsh-chat-content-width-resolved', '--dsh-chat-content-width'],
      '--dsh-composer-card-max-width',
      '--dsh-composer-side-clearance',
      '--dsh-composer-dock-inset',
    ],
  )
  assertPropsMatch(
    'scrollBody',
    mergeRules(convRootRules, '.scrollBody'),
    mergeRules(acpRules, '.acp-scroll-body'),
    ['display', 'flex', 'flex-direction', 'min-height', 'margin-right', 'overflow-y', 'scrollbar-gutter'],
  )
  assertPropsMatch(
    'hero scrollBody centering',
    mergeRules(convRootRules, ".root[data-phase='hero'] :where(:scope, *) .scrollBody"),
    mergeRules(acpRules, ".acp-main[data-phase='hero'] .acp-scroll-body"),
    ['justify-content', 'overflow-y'],
  )
  assertPropsMatch(
    'composerSeat',
    mergeRules(convRootRules, '.composerSeat'),
    mergeRules(acpRules, '.acp-hero'),
    ['display', 'flex', 'flex-direction', '--dsh-composer-text-max-height'],
  )
  assertPropsMatch(
    'composerHero stack',
    mergeRules(convRootRules, '.composerStack', '.composerHero'),
    mergeRules(acpRules, '.acp-composer-hero-stack'),
    ['display', 'flex-direction', 'align-self', 'gap', 'padding-bottom', 'width', 'z-index'],
  )

  // 3. HeroShell frame, headline, title group, and superscript badge.
  assertPropsMatch(
    'HeroShell root',
    mergeRules(heroShellRules, '.root'),
    mergeRules(acpRules, '.acp-hero-shell'),
    ['display', 'align-items', 'justify-content', 'height', 'min-width', 'padding'],
  )
  assertPropsMatch(
    'HeroShell stack',
    mergeRules(heroShellRules, '.stack'),
    mergeRules(acpRules, '.acp-hero-shell-stack'),
    ['display', 'flex-direction', 'align-items', 'gap', 'width', 'max-width', 'overflow'],
  )
  assertPropsMatch(
    'HeroShell spacer body',
    mergeRules(heroShellRules, '.body'),
    mergeRules(acpRules, '.acp-hero-shell-spacer'),
    ['position', 'display', 'flex-direction', 'gap', 'min-width', 'overflow'],
  )
  assertPropsMatch(
    'HeroShell headline',
    mergeRules(heroShellRules, '.headline'),
    mergeRules(acpRules, '.acp-hero-headline'),
    ['display', 'flex-wrap', 'column-gap', 'row-gap', 'align-items', 'justify-content', 'font-size', 'line-height', 'font-weight', 'color'],
  )
  assertPropsMatch(
    'HeroShell titleGroup',
    mergeRules(heroShellRules, '.titleGroup'),
    mergeRules(acpRules, '.acp-hero-title-group'),
    ['display', 'flex-wrap', 'justify-content', 'align-items', 'column-gap', 'row-gap', 'min-width'],
  )
  assertPropsMatch(
    'HeroShell previewBadge',
    mergeRules(heroShellRules, '.previewBadge'),
    mergeRules(acpRules, '.acp-hero-badge'),
    ['align-self', 'margin-top', 'padding', 'border', 'border-radius', 'background', 'color', 'font-family', 'font-size', 'line-height', 'font-weight', 'white-space'],
  )

  // 4. Hero workspace + agent row and chip geometry.
  assertPropsMatch(
    'heroWorkspaceRow',
    mergeRules(convRootRules, '.heroWorkspaceRow'),
    mergeRules(acpRules, '.acp-hero-workspace-row'),
    ['display', 'align-items', 'gap', 'min-width', 'margin-top', 'padding'],
  )
  assertPropsMatch(
    'heroOptions',
    mergeRules(convRootRules, '.heroOptions'),
    mergeRules(acpRules, '.acp-hero-options'),
    ['display', 'flex', 'align-items', 'gap', 'min-width', 'margin-left'],
  )
  assertPropsMatch(
    'WorkspaceChip',
    mergeRules(heroShellRules, '.workspace'),
    mergeRules(acpRules, '.acp-hero-workspace'),
    ['display', 'align-items', 'gap', 'max-width', 'min-height', 'padding', 'border', 'border-radius', 'background', 'color', 'font-size', 'line-height', 'font-weight'],
  )
  assertPropsMatch(
    'Agent chip baseline geometry (matches WorkspaceChip)',
    mergeRules(heroShellRules, '.workspace'),
    mergeRules(acpRules, '.acp-hero-agent'),
    ['display', 'align-items', 'gap', 'min-height', 'padding', 'border', 'border-radius', 'background', 'color', 'font-size', 'line-height', 'font-weight'],
  )

  // 5. Native InputBar hero wrap, composer card, hero editor floor, toolbar row, and send button.
  assertPropsMatch(
    'InputBar hero wrapper',
    mergeRules(inputBarRules, '.root', '.hero'),
    mergeRules(acpRules, '.acp-hero-input-wrap'),
    ['display', 'flex-direction', 'align-items', 'padding'],
  )
  assertPropsMatch(
    'InputBar card',
    mergeRules(inputBarRules, '.card'),
    mergeRules(acpRules, '.acp-composer-card'),
    [
      'box-sizing', 'position', 'display', 'flex-direction', 'gap', 'width', 'max-width',
      'padding-top', 'border', '--dsw-elevation-stroke-color', 'border-radius', 'background',
      'box-shadow', 'font-size', 'line-height',
    ],
  )
  assertPropsMatch(
    'InputBar scrollport',
    mergeRules(inputBarRules, '.scroll'),
    mergeRules(acpRules, '.acp-composer-scroll'),
    ['max-height', 'overflow-y', 'margin-right'],
  )
  assertPropsMatch(
    'InputBar input',
    mergeRules(inputBarRules, '.input'),
    mergeRules(acpRules, '.acp-composer-card textarea'),
    ['box-sizing', 'min-height', 'padding', 'color', 'caret-color'],
  )
  assertPropsMatch(
    'InputBar hero input floor',
    mergeRules(inputBarRules, '.hero .input'),
    mergeRules(acpRules, '.acp-composer-hero textarea'),
    ['min-height'],
  )
  assertPropsMatch(
    'InputBar toolbar row',
    mergeRules(inputBarRules, '.row'),
    mergeRules(acpRules, '.acp-composer-row'),
    ['display', 'flex-wrap', 'align-items', 'justify-content', 'gap', 'padding', 'min-width', 'container-type'],
  )
  assertPropsMatch(
    'InputBar tools & trailing',
    mergeRules(inputBarRules, '.trailing'),
    mergeRules(acpRules, '.acp-composer-trailing'),
    ['display', 'align-items', 'min-width', 'flex', 'margin-left', 'gap'],
  )
  assertPropsMatch(
    'InputBar primary send button',
    mergeRules(inputBarRules, '.primary'),
    mergeRules(acpRules, '.acp-send'),
    ['display', 'place-items', 'flex', 'width', 'height', 'border', 'border-radius', 'background', 'color'],
  )
  assertPropsMatch(
    'InputBar primary disabled opacity',
    mergeRules(inputBarRules, '.primary:disabled'),
    mergeRules(acpRules, '.acp-send:disabled'),
    ['opacity'],
  )

  // 6. Narrow drawer global-panel padding-top (`AppFrame.module.css`) matches our narrow centering compensation.
  const appFrameRules = parseTopLevelCss(readFileSync(appFrameCssPath, 'utf8'))
  const drawerPadTop = mergeRules(appFrameRules, '.frame[data-sidebar-drawer] .mainPanel[data-global-panel]').get('padding-top')
  assert.equal(
    drawerPadTop?.replace(/\s+/g, ' ').trim(),
    'max(0px, calc(48px - var(--dsh-frame-top-clearance, 0px)))',
    'AppFrame narrow [data-global-panel] padding-top changed — update [data-sidebar-drawer] compensation in session-styles.ts',
  )
  assert.equal(
    mergeRules(acpRules, '[data-sidebar-drawer] [data-global-panel] .acp-composer-hero-stack').get('padding-bottom'),
    'calc(32px + max(0px, calc(48px - var(--dsh-frame-top-clearance, 0px))) - 40px)',
  )
})

test('ACP Agent chip matches installed DSH AgentPresetSeat.module.css when Desktop app is available', t => {
  const presetCss = readInstalledDshFile('@deepseek-ai/dsh-client-ui-agent-preset/src/client/AgentPresetSeat.module.css')
  if (presetCss === null) {
    t.skip('DSH installation not available to read AgentPresetSeat.module.css')
    return
  }
  const acpRules = parseTopLevelCss(SESSION_STYLES)
  const presetRules = parseTopLevelCss(presetCss)
  assertPropsMatch(
    'AgentPresetSeat .menuAnchor',
    mergeRules(presetRules, '.menuAnchor'),
    mergeRules(acpRules, '.acp-hero-agent-anchor'),
    ['min-width', 'max-width'],
  )
  assertPropsMatch(
    'AgentPresetSeat .seat',
    mergeRules(presetRules, '.seat'),
    mergeRules(acpRules, '.acp-hero-agent'),
    [
      'display', 'align-items', 'gap', 'min-width', 'max-width', 'min-height',
      'padding', 'border', 'border-radius', 'background', 'color',
      'font-size', 'line-height', 'font-weight', 'white-space',
    ],
  )
})

test('hero-width constants match pinned DSH ConversationWidthControls.tsx', () => {
  const source = readFileSync(join(skeletonDir, 'ConversationWidthControls.tsx'), 'utf8')
  const keyMatch = source.match(/const WIDTH_PREF_KEY = '([^']+)'/)
  const minMatch = source.match(/const CONTENT_MIN = (\d+)/)
  const budgetMatch = source.match(/const CONTENT_EDGE_BUDGET = (\d+)/)
  const adaptiveMatch = source.match(/Math\.max\((\d+), Math\.min\(columnWidth \* ([0-9.]+), (\d+)\)\)/)

  assert.ok(keyMatch && minMatch && budgetMatch && adaptiveMatch, 'ConversationWidthControls width formula changed — review hero-width.ts')
  assert.equal(heroWidth.CONVERSATION_WIDTH_PREF_KEY, keyMatch[1])
  assert.equal(heroWidth.CONVERSATION_CONTENT_MIN, Number(minMatch[1]))
  assert.equal(heroWidth.CONVERSATION_CONTENT_EDGE_BUDGET, Number(budgetMatch[1]))
  assert.equal(heroWidth.CONVERSATION_ADAPTIVE_MIN, Number(adaptiveMatch[1]))
  assert.equal(heroWidth.CONVERSATION_ADAPTIVE_RATIO, Number(adaptiveMatch[2]))
  assert.equal(heroWidth.CONVERSATION_ADAPTIVE_MAX, Number(adaptiveMatch[3]))
})

test('hero-width reads valid preferences, clamps bounds, and rejects invalid/missing inputs cleanly', () => {
  const storeOf = (value: string | null) => ({ getItem: () => value })

  // Valid preferences.
  assert.equal(heroWidth.readConversationWidthPreference(storeOf('760')), 760)
  assert.equal(heroWidth.readConversationWidthPreference(storeOf('880.5')), 880.5)
  assert.equal(heroWidth.resolveConversationContentWidth(1200, 760), 760)
  assert.equal(heroWidth.resolveConversationContentWidth(1200, 400), 640)
  assert.equal(heroWidth.resolveConversationContentWidth(900, 1000), 724)
  assert.equal(heroWidth.resolveConversationContentWidth(1200, null), 768)
  assert.equal(heroWidth.resolveConversationContentWidth(800, null), 680)
  assert.equal(heroWidth.resolveConversationContentWidth(2000, null), 880)

  // Rejected / malformed preferences.
  for (const invalid of [null, '', '   ', '0', '-50', 'NaN', 'Infinity', 'abc']) {
    assert.equal(heroWidth.readConversationWidthPreference(storeOf(invalid)), null, `expected "${String(invalid)}" to be rejected`)
  }
  assert.equal(heroWidth.readConversationWidthPreference({ getItem() { throw new Error('blocked') } }), null)

  // Publishing onto a container writes valid values and clears stale user width when removed/invalid.
  const props = new Map<string, string>()
  const fakeEl = {
    style: {
      setProperty(k: string, v: string) { props.set(k, v) },
      removeProperty(k: string) { props.delete(k) },
    },
  } as unknown as HTMLElement

  heroWidth.publishConversationColumnWidth(fakeEl, 0, storeOf('760'))
  assert.equal(props.size, 0)
  heroWidth.publishConversationColumnWidth(fakeEl, 1200, storeOf('760'))
  assert.equal(props.get('--dsh-conversation-column-width'), '1200px')
  assert.equal(props.get('--dsh-chat-user-width'), '760px')
  heroWidth.publishConversationColumnWidth(fakeEl, 1200, storeOf('invalid'))
  assert.equal(props.get('--dsh-conversation-column-width'), '1200px')
  assert.equal(props.has('--dsh-chat-user-width'), false)
})

test('CSS parity comparator accepts safe token fallbacks and rejects real geometry or token drift', () => {
  // Valid: bare DSH token matched with a local fallback.
  assert.deepEqual(
    normalizeAcpForDsh(
      'var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-1))',
      'var(--dsw-specific-input-major)',
    ),
    ['var(--dsw-specific-input-major)', 'var(--dsw-specific-input-major)'],
  )
  // Valid: inner bare token fallback stripped while outer DSH clamp formula is preserved verbatim.
  assert.deepEqual(
    normalizeAcpForDsh(
      'var(--dsh-chat-user-width, clamp(680px, calc(var(--dsh-conversation-column-width, 100cqw) * 0.64), 880px))',
      'var(--dsh-chat-user-width, clamp(680px, calc(var(--dsh-conversation-column-width) * 0.64), 880px))',
    ),
    [
      'var(--dsh-chat-user-width, clamp(680px, calc(var(--dsh-conversation-column-width) * 0.64), 880px))',
      'var(--dsh-chat-user-width, clamp(680px, calc(var(--dsh-conversation-column-width) * 0.64), 880px))',
    ],
  )
  // Rejected: numeric drift inside DSH clamp formula is NOT masked.
  const [acpNum, dshNum] = normalizeAcpForDsh(
    'var(--dsh-chat-user-width, clamp(680px, calc(var(--dsh-conversation-column-width, 100cqw) * 0.64), 880px))',
    'var(--dsh-chat-user-width, clamp(700px, calc(var(--dsh-conversation-column-width) * 0.64), 880px))',
  )
  assert.notEqual(acpNum, dshNum)
  // Rejected: wrong primary token is NOT masked.
  const [acpTok, dshTok] = normalizeAcpForDsh(
    'var(--dsw-alias-bg-layer-1)',
    'var(--dsw-specific-input-major)',
  )
  assert.notEqual(acpTok, dshTok)
})
