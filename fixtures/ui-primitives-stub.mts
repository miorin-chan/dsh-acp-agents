import { existsSync } from 'node:fs'
import { createElement, type ComponentType, type ReactNode } from 'react'

interface AnyProps {
  [key: string]: unknown
  readonly children?: ReactNode
}

export function createUiPrimitivesStub(): Record<string, unknown> {
  const Button: ComponentType<AnyProps> = props => createElement(
    'button',
    {
      type: 'button',
      'data-primitive': 'Button',
      'data-acp-release': props['data-acp-release'],
      'data-acp-release-confirm': props['data-acp-release-confirm'],
      'data-acp-release-force': props['data-acp-release-force'],
      'data-voice-action': props['data-voice-action'],
      ref: props.ref,
      disabled: Boolean(props.disabled),
      title: typeof props.title === 'string' ? props.title : undefined,
      'aria-label': typeof props['aria-label'] === 'string' ? props['aria-label'] : undefined,
      'aria-expanded': props['aria-expanded'],
      'aria-haspopup': props['aria-haspopup'],
      onClick: typeof props.onClick === 'function' ? props.onClick : undefined,
    },
    props.icon as ReactNode,
    props.children,
  )

  const renderItems = (
    rawItems: unknown,
    onSelect: ((id: string) => void) | undefined,
  ): ReactNode => {
    if (!Array.isArray(rawItems)) return null
    return rawItems.map((raw, index) => {
      const item = raw as {
        id?: string
        type?: string
        text?: string
        label?: ReactNode
        icon?: ReactNode
        disabled?: boolean
        submenu?: unknown
      }
      const key = item.id ?? String(index)
      if (item.type === 'divider' || item.type === 'separator') return createElement('hr', { key })
      if (item.type === 'label') return createElement('span', { key, 'data-menu-label': item.text ?? '' }, item.text ?? '')
      if (Array.isArray(item.submenu)) {
        return createElement(
          'div',
          { key, 'data-submenu': key },
          item.icon as ReactNode,
          createElement('span', {}, item.label ?? key),
          renderItems(item.submenu, onSelect),
        )
      }
      return createElement(
        'button',
        {
          key,
          type: 'button',
          'data-menu-item': key,
          disabled: Boolean(item.disabled),
          onClick: () => { if (item.id !== undefined) onSelect?.(item.id) },
        },
        item.icon as ReactNode,
        item.label ?? key,
      )
    })
  }

  const Menu: ComponentType<AnyProps> = props => {
    const onSelect = typeof props.onSelect === 'function' ? props.onSelect as (id: string) => void : undefined
    const items = renderItems(props.items, onSelect)
    const point = props.anchorPoint !== null && typeof props.anchorPoint === 'object'
      ? props.anchorPoint as { readonly x?: number; readonly y?: number }
      : undefined
    return createElement(
      'div',
      {
        'data-primitive': 'Menu',
        'data-open': Boolean(props.open),
        'data-list-class': typeof props.listClassName === 'string' ? props.listClassName : undefined,
        'data-contextual': props.contextual === true ? 'true' : undefined,
        'data-anchor-x': point?.x !== undefined ? String(point.x) : undefined,
        'data-anchor-y': point?.y !== undefined ? String(point.y) : undefined,
      },
      props.anchor as ReactNode,
      props.open ? items : null,
      props.open ? props.children : null,
    )
  }

  const MenuItemButton: ComponentType<AnyProps> = props => createElement(
    'button',
    {
      type: 'button',
      role: 'menuitem',
      'data-primitive': 'MenuItemButton',
      'data-current': Boolean(props.current),
      disabled: Boolean(props.disabled),
      onClick: () => { if (!props.disabled && typeof props.onSelect === 'function') (props.onSelect as () => void)() },
    },
    props.children,
  )

  const Modal: ComponentType<AnyProps> = props => {
    if (!props.open) return null
    return createElement(
      'div',
      { 'data-primitive': 'Modal', role: 'dialog', 'aria-label': typeof props.title === 'string' ? props.title : undefined },
      createElement('div', { 'data-modal-title': 'true' }, props.title as ReactNode),
      props.children,
      props.footer as ReactNode,
    )
  }

  const Input: ComponentType<AnyProps> = props => createElement('input', {
    id: typeof props.id === 'string' ? props.id : undefined,
    'data-primitive': 'Input',
    value: typeof props.value === 'string' ? props.value : '',
    placeholder: typeof props.placeholder === 'string' ? props.placeholder : undefined,
    disabled: Boolean(props.disabled),
    'aria-label': typeof props['aria-label'] === 'string' ? props['aria-label'] : undefined,
    onChange: typeof props.onChange === 'function' ? props.onChange : undefined,
    onBlur: typeof props.onBlur === 'function' ? props.onBlur : undefined,
    onKeyDown: typeof props.onKeyDown === 'function' ? props.onKeyDown : undefined,
  })

  const Switch: ComponentType<AnyProps> = props => {
    const onChange = typeof props.onChange === 'function' ? props.onChange as (next: boolean) => void : undefined
    return createElement('button', {
      type: 'button',
      role: 'switch',
      'data-primitive': 'Switch',
      'aria-label': typeof props.label === 'string' ? props.label : undefined,
      'aria-checked': Boolean(props.checked),
      'aria-describedby': typeof props.describedBy === 'string' ? props.describedBy : undefined,
      disabled: Boolean(props.disabled),
      onClick: () => {
        if (!props.disabled) onChange?.(!props.checked)
      },
    })
  }

  const SegmentedControl: ComponentType<AnyProps> = props => {
    const options = Array.isArray(props.options)
      ? props.options as { value: string; label: string }[]
      : []
    const onChange = typeof props.onChange === 'function' ? props.onChange as (value: string) => void : undefined
    return createElement(
      'div',
      { 'data-primitive': 'SegmentedControl', 'data-value': String(props.value ?? '') },
      options.map(opt => createElement(
        'button',
        {
          key: opt.value,
          type: 'button',
          'data-segment': opt.value,
          'data-selected': opt.value === props.value,
          disabled: Boolean(props.disabled),
          onClick: () => onChange?.(opt.value),
        },
        opt.label,
      )),
    )
  }

  const DisclosureRow: ComponentType<AnyProps> = props => createElement(
    'div',
    {
      'data-primitive': 'DisclosureRow',
      'data-open': Boolean(props.open),
      'data-expandable': Boolean(props.expandable),
    },
    createElement(
      'button',
      {
        type: 'button',
        'data-disclosure-toggle': 'true',
        disabled: !props.expandable,
        onClick: typeof props.onToggle === 'function' ? props.onToggle : undefined,
      },
      props.icon as ReactNode,
      props.title as ReactNode,
      props.collapsedContent as ReactNode,
    ),
    props.open ? props.children : null,
  )

  const DiffBlock: ComponentType<AnyProps> = props => {
    const diffs = Array.isArray(props.diffs)
      ? props.diffs as { path?: string; oldText?: string; newText?: string }[]
      : []
    return createElement(
      'div',
      { 'data-primitive': 'DiffBlock', 'data-diff-count': String(diffs.length) },
      diffs.map((d, index) => createElement(
        'pre',
        { key: index, 'data-diff-path': d.path ?? '' },
        `${d.path ?? ''}\n-${d.oldText ?? ''}\n+${d.newText ?? ''}`,
      )),
    )
  }

  const TerminalBlock: ComponentType<AnyProps> = props => createElement(
    'div',
    {
      'data-primitive': 'TerminalBlock',
      'data-command': typeof props.command === 'string' ? props.command : '',
      'data-exit-code': props.exitCode !== undefined ? String(props.exitCode) : '',
    },
    typeof props.command === 'string' ? props.command : '',
    typeof props.output === 'string' ? props.output : '',
  )

  const JsonTree: ComponentType<AnyProps> = props => createElement(
    'pre',
    { 'data-primitive': 'JsonTree' },
    JSON.stringify(props.data),
  )

  const MarkdownText: ComponentType<AnyProps> = props => createElement(
    'div',
    { 'data-primitive': 'MarkdownText', 'data-streaming': Boolean(props.streaming) },
    typeof props.text === 'string' ? props.text : '',
  )

  const UserMessageBubble: ComponentType<AnyProps> = props => createElement(
    'div',
    { 'data-primitive': 'UserMessageBubble', className: typeof props.className === 'string' ? props.className : undefined },
    props.children,
  )

  const StateDot: ComponentType<AnyProps> = props => createElement('span', {
    'data-primitive': 'StateDot',
    'data-state': typeof props.state === 'string' ? props.state : '',
  })

  const PathLabel: ComponentType<AnyProps> = props => createElement(
    'span',
    { 'data-primitive': 'PathLabel', 'data-path': typeof props.path === 'string' ? props.path : '' },
    typeof props.path === 'string' ? props.path : '',
  )

  const Tag: ComponentType<AnyProps> = props => createElement(
    'span',
    { 'data-primitive': 'Tag', 'data-tone': typeof props.tone === 'string' ? props.tone : '' },
    props.children,
  )

  const FishLogo: ComponentType<AnyProps> = () => createElement('svg', { 'data-primitive': 'FishLogo' })

  const Tooltip: ComponentType<AnyProps> = props => createElement(
    'span',
    {
      'data-primitive': 'Tooltip',
      'data-tooltip-label': typeof props.label === 'string' ? props.label : undefined,
      'data-tooltip-shortcut': Array.isArray(props.shortcutKeys) && props.shortcutKeys.length > 0
        ? props.shortcutKeys.join(' ')
        : undefined,
    },
    props.children,
  )

  const InlineEditor: ComponentType<AnyProps> = props => createElement('textarea', {
    'data-primitive': 'InlineEditor',
    value: typeof props.value === 'string' ? props.value : '',
    'aria-label': typeof props.label === 'string' ? props.label : undefined,
    className: typeof props.className === 'string' ? props.className : undefined,
    onChange: (event: { target: { value: string } }) => {
      if (typeof props.onChange === 'function') (props.onChange as (v: string) => void)(event.target.value)
    },
    onKeyDown: (event: { key: string; shiftKey?: boolean; nativeEvent?: { isComposing?: boolean }; preventDefault?: () => void }) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent?.isComposing) {
        event.preventDefault?.()
        if (typeof props.onSave === 'function') (props.onSave as () => void)()
      } else if (event.key === 'Escape') {
        event.preventDefault?.()
        if (typeof props.onCancel === 'function') (props.onCancel as () => void)()
      }
    },
  })

  const Toast: ComponentType<AnyProps> = props => {
    const actions = Array.isArray(props.actions)
      ? props.actions as { label: string; prefix?: string; onClick: () => void }[]
      : []
    return createElement(
      'div',
      {
        'data-primitive': 'Toast',
        role: 'alert',
        'data-tone': typeof props.tone === 'string' ? props.tone : undefined,
      },
      props.icon as ReactNode,
      createElement('span', {}, typeof props.text === 'string' ? props.text : ''),
      actions.map(action => createElement(
        'button',
        { key: action.label, type: 'button', 'data-toast-action': action.label, onClick: action.onClick },
        action.prefix ? `${action.prefix} ${action.label}` : action.label,
      )),
      createElement('button', {
        type: 'button',
        'data-toast-done': 'true',
        onClick: typeof props.onDone === 'function' ? props.onDone : undefined,
      }),
    )
  }

  const TextShimmer: ComponentType<AnyProps> = props => createElement(
    'span',
    {
      'data-primitive': 'TextShimmer',
      'data-active': Boolean(props.active),
      className: typeof props.className === 'string' ? props.className : undefined,
    },
    props.children,
  )

  const ReadBlock: ComponentType<AnyProps> = props => {
    const lines = Array.isArray(props.lines)
      ? props.lines as { number: number; text: string }[]
      : []
    return createElement(
      'div',
      {
        'data-primitive': 'ReadBlock',
        'data-label': typeof props.label === 'string' ? props.label : '',
        'data-lang': typeof props.lang === 'string' ? props.lang : '',
        'data-total-lines': props.totalLines !== undefined ? String(props.totalLines) : '',
      },
      typeof props.label === 'string' ? props.label : null,
      lines.map(line => createElement('div', { key: line.number }, `${line.number}: ${line.text}`)),
    )
  }

  const CodeBlock: ComponentType<AnyProps> = props => createElement(
    'pre',
    {
      'data-primitive': 'CodeBlock',
      'data-lang': typeof props.lang === 'string' ? props.lang : '',
      'data-show-header': String(props.showHeader !== false),
    },
    typeof props.code === 'string' ? props.code : '',
  )

  const CommandText: ComponentType<AnyProps> = props => createElement(
    'code',
    {
      'data-primitive': 'CommandText',
      'aria-label': typeof props.label === 'string' ? props.label : undefined,
      className: typeof props.className === 'string' ? props.className : undefined,
    },
    typeof props.text === 'string' ? props.text : '',
  )

  const FileTypeIcon: ComponentType<AnyProps> = props => createElement('span', {
    'data-primitive': 'FileTypeIcon',
    'data-path': typeof props.path === 'string' ? props.path : '',
  })

  const languageForPath = (filePath: string): string | undefined => {
    const ext = filePath.split('.').pop()?.toLowerCase()
    switch (ext) {
      case 'ts': case 'mts': case 'cts': return 'typescript'
      case 'tsx': return 'tsx'
      case 'js': case 'mjs': case 'cjs': return 'javascript'
      case 'jsx': return 'jsx'
      case 'json': return 'json'
      case 'md': return 'markdown'
      case 'py': return 'python'
      case 'css': return 'css'
      case 'sh': case 'zsh': return 'bash'
      default: return undefined
    }
  }

  const diffTotals = (diffs: readonly { readonly oldText?: string | null; readonly newText?: string }[]) => {
    let added = 0
    let removed = 0
    for (const d of diffs) {
      const oldLines = d.oldText ? d.oldText.split('\n').length : 0
      const newLines = d.newText ? d.newText.split('\n').length : 0
      if (d.oldText !== d.newText) {
        added += newLines
        removed += oldLines
      }
    }
    return { added, removed }
  }

  const useClipboardCopy = (text: string) => ({
    copied: false,
    onCopy: () => { void text },
  })

  const MenuSurface: ComponentType<AnyProps> = props => createElement(
    'div',
    {
      'data-primitive': 'MenuSurface',
      className: typeof props.className === 'string' ? props.className : undefined,
      role: typeof props.role === 'string' ? props.role : undefined,
      'aria-label': typeof props['aria-label'] === 'string' ? props['aria-label'] : undefined,
    },
    props.children,
  )

  const useDismissOnOutsidePointer = () => {}

  const named: Record<string, unknown> = {
    // Namespace imports enumerate own keys before the icon fallback proxy runs.
    ...Object.fromEntries([
      'IconCloseOutlineRegular',
      'IconMicrophoneOutlineRegular',
      'IconStopFillRegular',
      'IconRefreshOutlineRegular',
      'IconSparkleRegular',
      'IconWarningTriangleOutlineRegular',
      'IconCheckOutlineRegular',
      'IconQuestionOutlineRegular',
      'IconChevronLeftOutlineRegular',
      'IconChevronRightOutlineRegular',
      'IconChevronDownOutlineRegular',
      'IconChevronUpOutlineRegular',
      'IconEditOutlineRegular',
    ].map(name => [name, () => createElement('span', { 'data-primitive': name })])),
    Button,
    Menu,
    MenuItemButton,
    MenuSurface,
    Modal,
    modalSelector: '[role="dialog"][aria-modal="true"], [data-menu-popup]',
    isBehindModal: () => false,
    observeComposition: () => ({ guards: () => false, dispose() {} }),
    writeClipboard: async () => false,
    Input,
    Switch,
    SegmentedControl,
    DisclosureRow,
    DiffBlock,
    TerminalBlock,
    JsonTree,
    MarkdownText,
    UserMessageBubble,
    StateDot,
    PathLabel,
    Tag,
    FishLogo,
    Tooltip,
    InlineEditor,
    Toast,
    TextShimmer,
    ReadBlock,
    CodeBlock,
    CommandText,
    FileTypeIcon,
    languageForPath,
    diffTotals,
    useClipboardCopy,
    useDismissOnOutsidePointer,
  }

  return new Proxy(named, {
    get(target, prop) {
      if (typeof prop !== 'string') return undefined
      if (prop in target) return target[prop]
      if (prop === '__esModule') return true
      const Fallback: ComponentType<AnyProps> = props => createElement(
        'span',
        {
          'data-primitive': prop,
          className: typeof props.className === 'string' ? props.className : undefined,
        },
        props.children,
      )
      target[prop] = Fallback
      return Fallback
    },
  })
}

export async function loadClientBundle(
  clientModuleUrl: string,
  appRequire: NodeRequire,
  primitives = createUiPrimitivesStub(),
): Promise<{
  readonly plugin: { apply(ctx: unknown): void }
  readonly primitives: Record<string, unknown>
}> {
  const reactDomStub = {
    createPortal: (children: ReactNode, _container: unknown, key?: string | null) =>
      createElement('span', { key: key ?? undefined, 'data-test-portal': 'true' }, children),
  }
  const queryIndex = clientModuleUrl.indexOf('?')
  const baseUrl = queryIndex >= 0 ? clientModuleUrl.slice(0, queryIndex) : clientModuleUrl
  const query = queryIndex >= 0 ? clientModuleUrl.slice(queryIndex) : ''
  const chunkFactories = new Map<string, (req: NodeRequire) => unknown>()
  const chunkModules = new Map<string, unknown>()
  const globals = globalThis as Record<string, unknown>
  let plugin: { apply(ctx: unknown): void } | undefined

  const loaderWindow = {
    __ModuleLoader__: {
      load({
        id,
        chunk,
        factory,
      }: {
        id: string
        chunk?: string
        factory: (req: NodeRequire) => unknown
      }) {
        if (id !== '@miorin/dsh-acp-agents') {
          throw new Error(`unexpected module id: ${id}`)
        }
        if (chunk !== undefined) {
          chunkFactories.set(chunk, factory)
          return
        }
        plugin = factory(stubRequire) as { apply(ctx: unknown): void }
      },
    },
  }

  const stubRequire = Object.assign(
    (id: string) => {
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
      if (id === 'react-dom') return reactDomStub
      return appRequire(id)
    },
    {
      async: async (specifier: string) => {
        const chunkName = specifier.startsWith('./') ? specifier.slice(2) : specifier
        if (chunkModules.has(chunkName)) return chunkModules.get(chunkName)
        if (!chunkFactories.has(chunkName)) {
          const chunkUrl = new URL(specifier, baseUrl)
          if (existsSync(chunkUrl)) {
            const prevWindow = globals.window
            globals.window = loaderWindow
            try {
              await import(`${chunkUrl.href}${query}`)
            } finally {
              if (prevWindow === undefined) delete globals.window
              else globals.window = prevWindow
            }
          }
        }
        const factory = chunkFactories.get(chunkName)
        if (factory === undefined) throw new Error(`missing client chunk: ${specifier}`)
        const loaded = factory(stubRequire)
        chunkModules.set(chunkName, loaded)
        return loaded
      },
    },
  ) as unknown as NodeRequire

  globals.window = loaderWindow
  try {
    await import(clientModuleUrl)
    const settingsUrl = new URL('./client.settings.js', baseUrl)
    if (existsSync(settingsUrl)) {
      await import(`${settingsUrl.href}${query}`)
    }
  } finally {
    delete globals.window
  }
  if (plugin === undefined) throw new Error('plugin bundle was not initialized')
  return { plugin, primitives }
}
