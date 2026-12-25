import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { SESSION_STYLES } from '../src/client/session-styles.ts'

const require = createRequire(import.meta.url)
const skeletonDir = join(dirname(require.resolve('@deepseek-ai/dsh-client-ui-conversation/package.json')), 'src/client/skeleton')
const appFrameCssPath = join(dirname(require.resolve('@deepseek-ai/dsh-client-ui-layout/package.json')), 'src/client/AppFrame.module.css')

type RuleMap = Map<string, Map<string, string>>

const clean = (s: string): string => s.replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').trim()

/** Parse top-level CSS rules (skipping `@media`/`@keyframes`/`@container`/`@property` blocks). */
function parseTopLevelCss(source: string): RuleMap {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules: RuleMap = new Map()
  for (let i = 0; i < css.length;) {
    while (i < css.length && /\s/.test(css[i]!)) i += 1
    if (i >= css.length) break
    if (css[i] === '@') {
      while (i < css.length && css[i] !== '{' && css[i] !== ';') i += 1
      if (css[i++] === ';') continue
      for (let d = 1; i < css.length && d > 0; i += 1) d += css[i] === '{' ? 1 : css[i] === '}' ? -1 : 0
      continue
    }
    const selStart = i
    while (i < css.length && css[i] !== '{') i += 1
    if (i >= css.length) break
    const selectors = css.slice(selStart, i)
    const bodyStart = ++i
    for (let d = 1; i < css.length && d > 0; i += 1) d += css[i] === '{' ? 1 : css[i] === '}' ? -1 : 0
    const decls = new Map<string, string>()
    for (const part of css.slice(bodyStart, i - 1).split(';')) {
      const colon = part.indexOf(':')
      if (colon < 0) continue
      const prop = part.slice(0, colon).trim().toLowerCase()
      const val = clean(part.slice(colon + 1))
      if (prop && val) decls.set(prop, val)
    }
    for (const raw of selectors.split(/,(?![^(]*\))(?![^[]*\])/)) {
      const sel = clean(raw)
      if (!sel) continue
      const target = rules.get(sel) ?? new Map<string, string>()
      for (const [k, v] of decls) target.set(k, v)
      rules.set(sel, target)
    }
  }
  return rules
}

function assertDeclarations(
  source: string,
  rules: RuleMap,
  expected: Readonly<Record<string, Readonly<Record<string, string>>>>,
): void {
  for (const [sel, props] of Object.entries(expected)) {
    const decls = rules.get(clean(sel))
    assert.ok(decls, `[${source}] missing CSS rule "${sel}"`)
    for (const [prop, want] of Object.entries(props)) {
      const got = decls.get(prop)
      assert.equal(got, clean(want), `[${source}] drift in "${sel}" → ${prop}`)
    }
  }
}

test('pinned DSH Hero CSS, AppFrame drawer padding, and width formula match our aligned baseline', () => {
  const convRoot = parseTopLevelCss(readFileSync(join(skeletonDir, 'ConversationRoot.module.css'), 'utf8'))
  const heroShell = parseTopLevelCss(readFileSync(join(skeletonDir, 'HeroShell.module.css'), 'utf8'))
  const inputBar = parseTopLevelCss(readFileSync(join(skeletonDir, 'InputBar.module.css'), 'utf8'))
  const appFrame = parseTopLevelCss(readFileSync(appFrameCssPath, 'utf8'))

  assertDeclarations('ConversationRoot.module.css', convRoot, {
    '.header': { padding: '10px 28px 0 20px' },
    '.headerBlank': { 'padding-bottom': '0' },
    '.titleRow': { 'min-height': '30px' },
    '.body': {
      '--dsh-chat-content-width-resolved': 'var(--dsh-chat-user-width, clamp(680px, calc(var(--dsh-conversation-column-width) * 0.64), 880px))',
      '--dsh-composer-card-max-width': 'calc(var(--dsh-chat-content-width) + 32px)',
      '--dsh-composer-side-clearance': '16px',
      '--dsh-composer-dock-inset': '8px',
    },
    '.scrollBody': { 'margin-right': '2px', 'scrollbar-gutter': 'stable' },
    ".root[data-phase='hero'] :where(:scope, *) .scrollBody": { 'justify-content': 'center' },
    '.composerHero': {
      gap: '8px',
      'padding-bottom': '32px',
      width: 'min(calc(var(--dsh-composer-card-max-width) + 2 * var(--dsh-composer-side-clearance)), 100%)',
    },
    '.heroWorkspaceRow': { gap: '2px', 'margin-top': '4px', padding: '0 16px 0 20px' },
  })

  assertDeclarations('HeroShell.module.css', heroShell, {
    '.root': { padding: '0 24px' },
    '.stack': { gap: '12px' },
    '.headline': { 'column-gap': '10px', 'row-gap': '12px', 'font-size': '26px', 'line-height': '32px', 'font-weight': '500' },
    '.previewBadge': {
      'font-size': '12px',
      'line-height': '18px',
      background: 'var(--dsw-alias-state-business-tertiary)',
      color: 'var(--dsw-alias-label-primary-bluish)',
    },
    '.workspace': {
      gap: '4px',
      'max-width': 'min(100%, 360px)',
      'min-height': '28px',
      padding: '0 8px',
      'font-size': '13px',
      'line-height': '20px',
      'font-weight': '500',
    },
  })

  assertDeclarations('InputBar.module.css', inputBar, {
    '.card': {
      gap: '12px',
      'padding-top': '8px',
      'border-radius': 'var(--dsw-radius-panel)',
      background: 'var(--dsw-specific-input-major)',
      'box-shadow': 'var(--dsw-elevation-soft)',
    },
    '.hero .input': { 'min-height': '52px' },
    '.row': { gap: '12px', padding: '4px 8px 8px' },
    '.primary': { width: '32px', height: '32px', 'border-radius': '999px', background: 'var(--dsw-alias-button-info-fill)' },
    '.primary:disabled': { opacity: '0.4' },
  })

  assertDeclarations('AppFrame.module.css', appFrame, {
    '.frame[data-sidebar-drawer] .mainPanel[data-global-panel]': {
      'padding-top': 'max(0px, calc(48px - var(--dsh-frame-top-clearance, 0px)))',
    },
  })

  const widthSrc = readFileSync(join(skeletonDir, 'ConversationWidthControls.tsx'), 'utf8')
  assert.match(widthSrc, /const WIDTH_PREF_KEY = 'dsh\.conversation\.contentWidth'/)
  assert.match(widthSrc, /const CONTENT_MIN = 640\b/)
  assert.match(widthSrc, /const CONTENT_EDGE_BUDGET = 176\b/)
  assert.match(widthSrc, /Math\.max\(680, Math\.min\(columnWidth \* 0\.64, 880\)\)/)
})

test('ACP SESSION_STYLES matches derived Hero geometry and rejects simulated drift', () => {
  const acp = parseTopLevelCss(SESSION_STYLES)
  assertDeclarations('SESSION_STYLES', acp, {
    '.acp-hero-header': { height: '40px' },
    'html:not([data-platform]) [data-dsh-acp-collapsed-new-mount]': { display: 'none' },
    '[data-sidebar-drawer] [data-global-panel] .acp-main': {
      'margin-top': 'calc(-1 * max(0px, calc(48px - var(--dsh-frame-top-clearance, 0px))))',
    },
    '.acp-body': { 'container-type': 'inline-size' },
    '.acp-scroll-body': {
      'justify-content': 'center',
      'margin-right': '2px',
      'scrollbar-gutter': 'stable',
      '--dsh-chat-content-width': 'var(--dsh-chat-user-width, clamp(680px, 64cqw, 880px))',
      '--dsh-composer-card-max-width': 'calc(var(--dsh-chat-content-width) + 32px)',
      '--dsh-composer-side-clearance': '16px',
    },
    '.acp-composer-hero-stack': {
      gap: '8px',
      padding: '0 var(--dsh-composer-side-clearance) 32px',
      width: 'min(calc(var(--dsh-composer-card-max-width) + 2 * var(--dsh-composer-side-clearance)), 100%)',
    },
    '.acp-hero-headline': { padding: '0 8px', 'margin-bottom': '16px', 'font-size': '26px', 'line-height': '32px', 'font-weight': '500' },
    '.acp-hero-workspace-row': { gap: '2px', 'padding-left': '4px' },
    '.acp-hero-workspace': { 'min-height': '28px', padding: '0 8px', 'font-size': '13px', 'line-height': '20px', 'font-weight': '500', 'max-width': 'min(100%, 360px)' },
    '.acp-hero-agent': { 'min-height': '28px', padding: '0 8px', 'font-size': '13px', 'line-height': '20px', 'font-weight': '500', 'max-width': 'min(100%, 240px)' },
    '.acp-composer-card': {
      gap: '12px',
      'padding-top': '8px',
      'border-radius': 'var(--dsw-radius-panel, 16px)',
      background: 'var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-1))',
      'box-shadow': 'var(--dsw-elevation-soft)',
    },
    '.acp-composer-hero textarea': { 'min-height': '52px' },
    '.acp-composer-row': { gap: '12px', padding: '4px 8px 8px' },
    '.acp-send': { width: '32px', height: '32px', 'border-radius': '999px', background: 'var(--dsw-alias-button-info-fill)' },
    '.acp-send:disabled': { opacity: '0.4' },
  })

  // Negative counterpart: genuine numeric or token drift must fail loudly.
  assert.throws(
    () => assertDeclarations('drift-check', acp, { '.acp-hero-headline': { 'font-size': '28px' } }),
    /drift in "\.acp-hero-headline" → font-size/,
  )
  assert.throws(
    () => assertDeclarations('missing-rule', acp, { '.acp-nonexistent': { gap: '8px' } }),
    /missing CSS rule "\.acp-nonexistent"/,
  )
})

test('the model search field stays inside its menu and clear of its clear button', () => {
  assertDeclarations('SESSION_STYLES', parseTopLevelCss(SESSION_STYLES), {
    '.acp-model-search-row .acp-model-search': { 'box-sizing': 'border-box', width: '100%', 'padding-right': '28px' },
    '.acp-model-search-clear': { right: '4px', width: '24px' },
  })
})

test('danger styles outrank the single-class colors of the host button', () => {
  assertDeclarations('SESSION_STYLES', parseTopLevelCss(SESSION_STYLES), {
    '.acp-danger.acp-danger': { color: 'var(--dsw-alias-state-error-primary)' },
  })
  // Inside `@media (hover: hover)`, which the parser skips.
  assert.match(SESSION_STYLES, /\.acp-approval-reject\.acp-approval-reject:hover:not\(:disabled\) \{\s*background: var\(--dsw-alias-interactive-bg-hover-danger\);/)
})

test('the model menu bounds outrank the single-class width of the host menu card', () => {
  assertDeclarations('SESSION_STYLES', parseTopLevelCss(SESSION_STYLES), {
    '.acp-model-menu.acp-model-menu': {
      'min-width': 'min(240px, calc(100vw - 24px))',
      'max-width': 'min(400px, calc(100vw - 24px))',
    },
  })
})
