/**
 * Adaptive anchor resolution for the collapsed-sidebar top-left "New ACP session"
 * control across DSH collapsed layouts:
 * - `header-seat`: inserted inside `[data-shell-leading]` before any
 *   `[data-dsh-collapsed-sidebar-status-mount]` sibling (macOS Desktop collapsed
 *   sidebar and narrow drawers), dynamically maintaining `--dsh-frame-leading-clearance`.
 * - `windows-caption`: fixed in the Windows custom caption row
 *   (`html[data-windows-titlebar]`), dynamically maintaining `--dsh-windows-menu-start`.
 * - `rail`: inserted in the 56 px Web collapsed rail below the native New Session row
 *   and before any `[data-dsh-collapsed-sidebar-status-rail]` or `.scrollRegion`.
 *
 * Host DOM markers aligned with `@deepseek-ai/dsh-client-ui-layout` and
 * `@deepseek-ai/dsh-client-ui-sidebar` (0.2.2-rc.5 & 0.2.3-alpha.4):
 * `[data-shell-overlay]`, `[data-sidebar-collapsed]`, `[data-shell-leading]`,
 * `[data-sidebar-toggle]`, `[data-sidebar-scrollport]`, `[data-sidebar-list-area]`,
 * `--dsh-frame-leading-clearance`, and `--dsh-windows-menu-start`.
 *
 * @module @miorin/dsh-acp-agents/client/collapsed-anchor
 */

import { useLayoutEffect, useState, type RefObject } from 'react'

export type AnchorLayoutMode = 'header-seat' | 'windows-caption' | 'rail'

export interface CollapsedAnchor {
  readonly mode: AnchorLayoutMode
  readonly target: HTMLElement
}

export interface MutationRecordLike {
  readonly type: 'attributes' | 'childList' | 'characterData'
  readonly target: unknown
  readonly attributeName?: string | null
  readonly addedNodes?: ArrayLike<unknown>
  readonly removedNodes?: ArrayLike<unknown>
}

export const MOUNT_ATTR = 'data-dsh-acp-collapsed-new-mount'
export const WINDOWS_ATTR = 'data-dsh-acp-collapsed-new-windows'
export const RAIL_ATTR = 'data-dsh-acp-collapsed-new-rail'

const STATUS_MOUNT_ATTR = 'data-dsh-collapsed-sidebar-status-mount'
const STATUS_WINDOWS_ATTR = 'data-dsh-collapsed-sidebar-status-windows'
const STATUS_RAIL_ATTR = 'data-dsh-collapsed-sidebar-status-rail'

const CHROME_ATTRS = [
  'data-shell-leading',
  'data-sidebar-scrollport',
  'data-sidebar-toggle',
  'data-sidebar-list-area',
  'data-sidebar-workspace-header',
  STATUS_MOUNT_ATTR,
  STATUS_WINDOWS_ATTR,
  STATUS_RAIL_ATTR,
] as const

const CHROME_SELECTOR = CHROME_ATTRS.map(attr => `[${attr}]`).join(', ')

function isElementLike(node: unknown): node is {
  hasAttribute(name: string): boolean
  closest?(selector: string): unknown
  querySelector?(selector: string): unknown
} {
  return typeof node === 'object'
    && node !== null
    && typeof (node as { hasAttribute?: unknown }).hasAttribute === 'function'
}

function touchesSidebarChrome(node: unknown, currentSeat: unknown, currentMount: unknown): boolean {
  if (!isElementLike(node)) return false
  if (node === currentSeat || node === currentMount) return true
  for (const attr of CHROME_ATTRS) {
    if (node.hasAttribute(attr)) return true
  }
  if (
    typeof node.closest === 'function'
    && node.closest('[data-conversation-session], [data-slot^="conversation."], .acp-body') !== null
  ) {
    return false
  }
  return typeof node.querySelector === 'function' && node.querySelector(CHROME_SELECTOR) !== null
}

/**
 * Filter full-frame MutationObserver records so streaming conversation updates
 * never force synchronous layout reads while collapsed sidebar chrome changes
 * still trigger anchor resolution.
 */
export function isRelevantFrameMutation(
  record: MutationRecordLike,
  frame: unknown,
  currentSeat: unknown,
  currentMount: unknown,
): boolean {
  if (record.target === frame) return true
  if (record.type === 'attributes') {
    if (record.target === currentSeat) return true
    if (record.attributeName === 'data-sidebar-scrollport') return true
    if (!isElementLike(record.target)) return false
    return record.target.hasAttribute('data-shell-leading')
      || record.target.hasAttribute('data-sidebar-collapsed')
      || record.target.hasAttribute('data-sidebar-scrollport')
  }
  if (record.type === 'childList') {
    if (touchesSidebarChrome(record.target, currentSeat, currentMount)) return true
    const lists = [record.addedNodes, record.removedNodes]
    for (const list of lists) {
      if (list === undefined) continue
      for (let i = 0; i < list.length; i += 1) {
        if (touchesSidebarChrome(list[i], currentSeat, currentMount)) return true
      }
    }
  }
  return false
}

function findRailInsertionAnchor(sidebarRoot: HTMLElement, logoRow: HTMLElement): Element | null {
  const statusRail = sidebarRoot.querySelector?.(`:scope > [${STATUS_RAIL_ATTR}]`) ?? null
  if (statusRail !== null) return statusRail

  const children = [...sidebarRoot.children]
  const scrollRegion = children.find(child =>
    !child.hasAttribute(RAIL_ATTR)
    && child.querySelector?.('[data-sidebar-list-area], [data-sidebar-workspace-header], nav') !== null,
  )
  if (scrollRegion !== undefined) return scrollRegion

  const afterLogo = logoRow.nextElementSibling
  if (
    afterLogo !== null
    && !afterLogo.hasAttribute(RAIL_ATTR)
    && afterLogo.querySelector?.('button') !== null
    && afterLogo.querySelector?.('[data-sidebar-settings]') === null
  ) {
    return afterLogo.nextElementSibling
  }
  return logoRow.nextElementSibling
}

function measureWindowsLeft(frame: HTMLElement, currentMount: HTMLElement | null): number {
  const frameRect = frame.getBoundingClientRect()
  const selector = `[data-sidebar-toggle], button[aria-keyshortcuts], [${STATUS_WINDOWS_ATTR}]`
  const candidates = frame.querySelectorAll?.<HTMLElement>(selector) ?? []
  const controls = [...candidates].filter(el => {
    if (el === currentMount) return false
    if (currentMount !== null && typeof currentMount.contains === 'function' && currentMount.contains(el)) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0 && rect.top - frameRect.top < 56
  })
  if (controls.length === 0) return 84
  const rightmost = Math.max(...controls.map(el => el.getBoundingClientRect().right))
  return Math.max(84, Math.ceil(rightmost - frameRect.left + 8))
}

export function useCollapsedNewSessionAnchor(
  overlayRef: RefObject<HTMLElement | null>,
  active: boolean,
): CollapsedAnchor | null {
  const [anchor, setAnchor] = useState<CollapsedAnchor | null>(null)

  useLayoutEffect(() => {
    const marker = overlayRef.current
    const frame = marker?.closest?.('[data-shell-overlay]')?.parentElement ?? null
    if (frame === null || !active) {
      setAnchor(prev => (prev === null ? prev : null))
      return
    }

    const doc = frame.ownerDocument
    const rootEl = doc.documentElement
    let currentMount: HTMLElement | null = null
    let currentMode: AnchorLayoutMode | null = null
    let currentSeat: HTMLElement | null = null
    let observedStatusWin: HTMLElement | null = null
    let seatObserver: ResizeObserver | undefined
    let windowsObserver: ResizeObserver | undefined
    let savedLeadingClearance: string | undefined
    let savedWindowsMenuStart: string | undefined
    let lastWrittenLeadingClearance: string | undefined
    let lastWrittenWindowsMenuStart: string | undefined
    let rafId: number | undefined
    let pendingResolve = false

    const restoreLeadingClearance = (wasSeat: HTMLElement | null): void => {
      const siblingStatus = wasSeat !== null && wasSeat.isConnected
        ? (wasSeat.querySelector?.(`:scope > [${STATUS_MOUNT_ATTR}]`) ?? null)
        : null
      if (siblingStatus !== null && wasSeat !== null) {
        const frameRect = frame.getBoundingClientRect()
        const remRect = wasSeat.getBoundingClientRect()
        if (remRect.width > 0) {
          const clearance = Math.ceil(remRect.right - frameRect.left + 8)
          if (clearance > 0) {
            const value = `${clearance}px`
            frame.style.setProperty('--dsh-frame-leading-clearance', value)
            lastWrittenLeadingClearance = value
            savedLeadingClearance = undefined
            return
          }
        }
      }
      if (savedLeadingClearance !== undefined) {
        if (savedLeadingClearance !== '') {
          frame.style.setProperty('--dsh-frame-leading-clearance', savedLeadingClearance)
        } else {
          frame.style.removeProperty('--dsh-frame-leading-clearance')
        }
        lastWrittenLeadingClearance = undefined
        savedLeadingClearance = undefined
      }
    }

    const restoreWindowsMenuStart = (): void => {
      const statusWin = frame.querySelector?.<HTMLElement>(`[${STATUS_WINDOWS_ATTR}]`) ?? null
      if (statusWin !== null) {
        const statusRect = statusWin.getBoundingClientRect()
        if (statusRect.width > 0) {
          const value = `${Math.ceil(statusRect.right + 8)}px`
          rootEl.style.setProperty('--dsh-windows-menu-start', value)
          lastWrittenWindowsMenuStart = value
          savedWindowsMenuStart = undefined
          return
        }
      }
      if (savedWindowsMenuStart !== undefined) {
        if (savedWindowsMenuStart !== '') {
          rootEl.style.setProperty('--dsh-windows-menu-start', savedWindowsMenuStart)
        } else {
          rootEl.style.removeProperty('--dsh-windows-menu-start')
        }
        lastWrittenWindowsMenuStart = undefined
        savedWindowsMenuStart = undefined
      }
    }

    const cleanupMount = (): void => {
      seatObserver?.disconnect()
      seatObserver = undefined
      windowsObserver?.disconnect()
      windowsObserver = undefined
      observedStatusWin = null
      const wasSeat = currentSeat
      const wasMode = currentMode
      currentSeat = null
      currentMount?.remove()
      currentMount = null
      currentMode = null
      if (wasMode === 'header-seat') {
        restoreLeadingClearance(wasSeat)
      } else if (wasMode === 'windows-caption') {
        restoreWindowsMenuStart()
      }
    }

    const syncLeadingClearance = (): void => {
      if (currentMode !== 'header-seat' || currentSeat === null || !currentSeat.isConnected) return
      const frameRect = frame.getBoundingClientRect()
      const seatRect = currentSeat.getBoundingClientRect()
      if (seatRect.width <= 0) return
      const clearance = Math.ceil(seatRect.right - frameRect.left + 8)
      if (clearance > 0) {
        if (savedLeadingClearance === undefined) {
          const hasSiblingStatus = (currentSeat.querySelector?.(`:scope > [${STATUS_MOUNT_ATTR}]`) ?? null) !== null
          const existing = frame.style.getPropertyValue('--dsh-frame-leading-clearance')
          savedLeadingClearance = hasSiblingStatus || (lastWrittenLeadingClearance !== undefined && existing === lastWrittenLeadingClearance)
            ? ''
            : existing
        }
        const value = `${clearance}px`
        frame.style.setProperty('--dsh-frame-leading-clearance', value)
        lastWrittenLeadingClearance = value
      }
    }

    const syncWindowsMenuStart = (): void => {
      if (currentMode !== 'windows-caption' || currentMount === null || !currentMount.isConnected) return
      const left = measureWindowsLeft(frame, currentMount)
      currentMount.style.left = `${left}px`
      const rect = currentMount.getBoundingClientRect()
      if (rect.width > 0) {
        if (savedWindowsMenuStart === undefined) {
          const hasSiblingStatus = (frame.querySelector?.(`[${STATUS_WINDOWS_ATTR}]`) ?? null) !== null
          const existing = rootEl.style.getPropertyValue('--dsh-windows-menu-start')
          savedWindowsMenuStart = hasSiblingStatus || (lastWrittenWindowsMenuStart !== undefined && existing === lastWrittenWindowsMenuStart)
            ? ''
            : existing
        }
        const value = `${Math.ceil(rect.right + 8)}px`
        rootEl.style.setProperty('--dsh-windows-menu-start', value)
        lastWrittenWindowsMenuStart = value
      }
    }

    const resolve = (): void => {
      const collapsed = frame.hasAttribute('data-sidebar-collapsed')
      if (!collapsed) {
        cleanupMount()
        setAnchor(prev => (prev === null ? prev : null))
        return
      }

      const leadingSeat = frame.querySelector<HTMLElement>(':scope > [data-shell-leading]')
      if (leadingSeat !== null && !leadingSeat.hasAttribute('inert')) {
        const statusMount = leadingSeat.querySelector?.(`:scope > [${STATUS_MOUNT_ATTR}]`) ?? null
        if (currentMode === 'header-seat' && currentMount !== null && currentMount.parentElement === leadingSeat) {
          if (
            statusMount !== null
            && currentMount.nextElementSibling !== statusMount
            && typeof leadingSeat.insertBefore === 'function'
          ) {
            leadingSeat.insertBefore(currentMount, statusMount)
          }
          syncLeadingClearance()
          return
        }
        cleanupMount()
        const mount = doc.createElement('span')
        mount.setAttribute(MOUNT_ATTR, '')
        if (statusMount !== null && typeof leadingSeat.insertBefore === 'function') {
          leadingSeat.insertBefore(mount, statusMount)
        } else {
          leadingSeat.appendChild(mount)
        }
        currentMount = mount
        currentMode = 'header-seat'
        currentSeat = leadingSeat
        if (typeof ResizeObserver === 'function') {
          seatObserver = new ResizeObserver(syncLeadingClearance)
          seatObserver.observe(leadingSeat)
          seatObserver.observe(mount)
        }
        syncLeadingClearance()
        setAnchor({ mode: 'header-seat', target: mount })
        return
      }

      if (rootEl.hasAttribute('data-windows-titlebar')) {
        const statusWin = frame.querySelector?.<HTMLElement>(`[${STATUS_WINDOWS_ATTR}]`) ?? null
        if (currentMode === 'windows-caption' && currentMount !== null && currentMount.parentElement === frame) {
          if (windowsObserver !== undefined && statusWin !== observedStatusWin) {
            if (observedStatusWin !== null) windowsObserver.unobserve(observedStatusWin)
            observedStatusWin = statusWin
            if (statusWin !== null) windowsObserver.observe(statusWin)
          }
          syncWindowsMenuStart()
          return
        }
        cleanupMount()
        const mount = doc.createElement('span')
        mount.setAttribute(WINDOWS_ATTR, '')
        frame.appendChild(mount)
        currentMount = mount
        currentMode = 'windows-caption'
        if (typeof ResizeObserver === 'function') {
          windowsObserver = new ResizeObserver(syncWindowsMenuStart)
          windowsObserver.observe(mount)
          if (statusWin !== null) {
            observedStatusWin = statusWin
            windowsObserver.observe(statusWin)
          }
        }
        syncWindowsMenuStart()
        setAnchor({ mode: 'windows-caption', target: mount })
        return
      }

      // Wait until wide sidebar content unmounts so the rail button does not flash during the 150ms fade.
      if (frame.querySelector('[data-sidebar-scrollport]') !== null) {
        cleanupMount()
        setAnchor(prev => (prev === null ? prev : null))
        return
      }

      const toggleButton = frame.querySelector<HTMLElement>('[data-sidebar-toggle]')
      const logoRow = toggleButton?.parentElement ?? null
      const sidebarRoot = logoRow?.parentElement ?? null
      if (logoRow === null || sidebarRoot === null) {
        cleanupMount()
        setAnchor(prev => (prev === null ? prev : null))
        return
      }

      const insertBeforeEl = findRailInsertionAnchor(sidebarRoot, logoRow)
      if (currentMode === 'rail' && currentMount !== null && currentMount.parentElement === sidebarRoot) {
        if (
          insertBeforeEl !== null
          && insertBeforeEl !== currentMount
          && currentMount.nextElementSibling !== insertBeforeEl
        ) {
          sidebarRoot.insertBefore(currentMount, insertBeforeEl)
        }
        return
      }

      cleanupMount()
      const mount = doc.createElement('div')
      mount.setAttribute(RAIL_ATTR, '')
      sidebarRoot.insertBefore(mount, insertBeforeEl)
      currentMount = mount
      currentMode = 'rail'
      setAnchor({ mode: 'rail', target: mount })
    }

    const scheduleResolve = (): void => {
      if (pendingResolve) return
      pendingResolve = true
      const schedule = doc.defaultView?.requestAnimationFrame
      if (typeof schedule === 'function') {
        const id = schedule(() => {
          pendingResolve = false
          rafId = undefined
          resolve()
        })
        if (pendingResolve) rafId = id
      } else {
        pendingResolve = false
        resolve()
      }
    }

    resolve()

    const frameObserver = typeof MutationObserver === 'function'
      ? new MutationObserver(records => {
          if (records.some(record => isRelevantFrameMutation(record, frame, currentSeat, currentMount))) {
            scheduleResolve()
          }
        })
      : undefined
    frameObserver?.observe(frame, {
      attributes: true,
      attributeFilter: ['data-sidebar-collapsed', 'data-sidebar-drawer', 'data-sidebar-scrollport', 'inert'],
      childList: true,
      subtree: true,
    })

    const rootObserver = typeof MutationObserver === 'function'
      ? new MutationObserver(scheduleResolve)
      : undefined
    rootObserver?.observe(rootEl, {
      attributes: true,
      attributeFilter: ['data-fullscreen', 'data-platform', 'data-windows-titlebar'],
    })

    const onResize = (): void => {
      syncLeadingClearance()
      syncWindowsMenuStart()
    }
    doc.defaultView?.addEventListener('resize', onResize)

    return () => {
      pendingResolve = false
      if (rafId !== undefined) {
        doc.defaultView?.cancelAnimationFrame?.(rafId)
        rafId = undefined
      }
      doc.defaultView?.removeEventListener('resize', onResize)
      frameObserver?.disconnect()
      rootObserver?.disconnect()
      cleanupMount()
      setAnchor(null)
    }
  }, [overlayRef, active])

  return anchor
}
