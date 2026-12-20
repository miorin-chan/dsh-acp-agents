import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { IconAgentPresetOutlineRegular, IconCloseOutlineMedium, IconPlusOutlineMedium, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConversationT, SessionT } from './locale.js'
import type { AcpSessionStore } from './session-store.js'

export interface SessionTab {
  id: string | undefined
  title: string
  description?: string
  icon?: ReactNode
  nativeId?: string
}

function markOverflow(list: HTMLDivElement) {
  list.toggleAttribute('data-left', list.scrollLeft > 1)
  list.toggleAttribute('data-right', list.scrollWidth - list.clientWidth - list.scrollLeft > 1)
}

export function SessionTabs({ store, tabs, selected, panelId, editor, rename, openNative, t, tConv }: {
  store: AcpSessionStore
  tabs: readonly SessionTab[]
  selected: number
  panelId: string
  editor: ReactNode
  rename(): void
  openNative(id: string): void
  t: SessionT
  tConv: ConversationT
}) {
  const strip = useRef<HTMLDivElement>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  const focusNext = useRef<'tab' | 'composer' | undefined>(undefined)
  const current = tabs[selected]
  const focusComposer = () => strip.current?.ownerDocument?.getElementById(panelId)?.querySelector('textarea')?.focus()
  useLayoutEffect(() => {
    const list = strip.current
    if (!list?.querySelector) return
    const tab = list.querySelector<HTMLButtonElement>('[aria-selected="true"]')
    if (focusNext.current === 'composer') focusComposer()
    if (focusNext.current === 'tab') (tab ?? addButton.current)?.focus?.({ preventScroll: true })
    focusNext.current = undefined
    const reveal = () => {
      tab?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
      markOverflow(list)
    }
    reveal()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(reveal)
    observer.observe(list)
    return () => observer.disconnect()
  }, [selected, current?.id, current?.title, tabs.length, panelId])

  function add() {
    if (!current?.id) return focusComposer()
    focusNext.current = 'composer'
    void store.select(undefined)
  }
  function close(tab: SessionTab) {
    focusNext.current = 'tab'
    store.closeTab(tab.id)
  }
  function activate(tab: SessionTab) {
    if (tab.nativeId) openNative(tab.nativeId)
    else void store.select(tab.id)
  }
  function keyDown(event: KeyboardEvent, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return
    let next: number
    switch (event.key) {
      case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break
      case 'ArrowRight': next = (index + 1) % tabs.length; break
      case 'Home': next = 0; break
      case 'End': next = tabs.length - 1; break
      case 'Delete': next = -1; break
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
    if (next === -1) {
      if (!event.repeat) close(tabs[index]!)
    } else if (next !== selected) {
      focusNext.current = 'tab'
      // Keep arrow navigation inside the tab strip. Enter, Space or click opens DSH.
      void store.select(tabs[next]!.id)
    }
  }
  return <>
    <div ref={strip} className="acp-tabs" role={tabs.length ? 'tablist' : undefined}
      aria-label={tabs.length ? t('sidebarHeading') : undefined}
      onScroll={event => markOverflow(event.currentTarget)}
      onWheel={event => {
        if (!event.ctrlKey && !event.deltaX) event.currentTarget.scrollLeft += event.deltaY
      }}>
      {tabs.map((tab, index) => {
        const chosen = selected === index
        const closeLabel = `${tConv('close')} ${tab.title}`
        return <div className="acp-tab" key={tab.id ?? ''} role="presentation" data-selected={chosen || undefined}>
          {chosen && editor ? editor : <>
            <Tooltip label={[tab.title, tab.description].filter(Boolean).join('\n')} side="bottom" portal delayMs={350}>
              <button type="button" role="tab" id={`${panelId}-${index}`} aria-controls={panelId}
                aria-selected={chosen} aria-description={tab.description} aria-keyshortcuts="Delete"
                tabIndex={chosen ? 0 : -1} onKeyDown={event => keyDown(event, index)}
                onClick={() => { if (!chosen || tab.nativeId) activate(tab) }}
                onDoubleClick={chosen && tab.id && !tab.nativeId ? rename : undefined}>
                {tab.icon ?? <IconAgentPresetOutlineRegular size={14} />}
                <bdi className="acp-main-title-text">{tab.title}</bdi>
                {tab.nativeId && <span className="acp-tab-dsh">DSH</span>}
              </button>
            </Tooltip>
            <Tooltip label={closeLabel} side="bottom" portal delayMs={350}>
              <button type="button" className="acp-tab-close" tabIndex={-1} aria-label={closeLabel} onClick={() => close(tab)}>
                <IconCloseOutlineMedium size={12} />
              </button>
            </Tooltip>
          </>}
        </div>
      })}
    </div>
    <Tooltip label={t('newConversation')} side="bottom" portal>
      <button ref={addButton} type="button" className="acp-tab-add" aria-label={t('newConversation')} onClick={add}>
        <IconPlusOutlineMedium size={16} />
      </button>
    </Tooltip>
  </>
}
