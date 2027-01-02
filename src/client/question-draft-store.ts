/**
 * Store-keyed draft persistence for multi-step ACP question forms.
 *
 * Keeps partially filled answers alive across minimize/reopen and Activity Hub
 * panel toggles, and prunes entries once a request disappears from the store.
 *
 * @module @miorin/dsh-acp-agents/client/question-draft-store
 */

import type { AcpQuestionItem } from '../lib/session-protocol.js'
import type { AcpSessionStore } from './session-store.js'

export interface DraftAnswer {
  readonly selected: readonly string[]
  readonly custom: string
  readonly skipped: boolean
}

export interface DraftProgress {
  readonly index: number
  readonly drafts: readonly DraftAnswer[]
  readonly dirty: boolean
}

export interface DraftRegistry {
  readonly entries: Map<string, DraftProgress>
  readonly listeners: Set<() => void>
  readonly unsubscribeStore: () => void
}

export const EMPTY_DRAFT: DraftAnswer = { selected: [], custom: '', skipped: false }
const registries = new WeakMap<AcpSessionStore, DraftRegistry>()

export const draftKey = (conversationId: string, requestId: string): string => `${conversationId}:${requestId}`

export function initialDraftFor(question: AcpQuestionItem): DraftAnswer {
  switch (question.kind) {
    case 'select': {
      if (question.defaultSelected !== undefined && question.defaultSelected.length > 0) {
        return { selected: [...question.defaultSelected], custom: '', skipped: false }
      }
      const candidates = question.multiSelect ? question.options : question.options.slice(0, 1)
      return {
        selected: candidates.filter(opt => opt.recommended === true).map(opt => opt.value),
        custom: '',
        skipped: false,
      }
    }
    case 'boolean':
      return {
        selected: question.defaultValue === undefined ? [] : [question.defaultValue ? 'true' : 'false'],
        custom: '',
        skipped: false,
      }
    case 'text':
    case 'number':
      return { selected: [], custom: question.defaultValue ?? '', skipped: false }
  }
}

export function getDraftRegistry(store: AcpSessionStore): DraftRegistry {
  let registry = registries.get(store)
  if (registry !== undefined) return registry
  const entries = new Map<string, DraftProgress>()
  const listeners = new Set<() => void>()
  const prune = (): void => {
    const state = store.getSnapshot().state
    if (state === undefined) {
      if (entries.size === 0) return
      entries.clear()
      for (const listener of [...listeners]) listener()
      return
    }
    const alive = new Set<string>()
    const snapshot = store.getSnapshot()
    for (const conv of state.conversations) {
      if (conv.released || conv.cancelling || !conv.pendingQuestion) continue
      const detail = snapshot.activeById[conv.id] ?? (snapshot.active?.id === conv.id ? snapshot.active : undefined)
      if (conv.pendingQuestions !== undefined) {
        for (const item of conv.pendingQuestions) alive.add(draftKey(conv.id, item.requestId))
      } else if (detail !== undefined) {
        for (const item of detail.pendingQuestionRequests) alive.add(draftKey(conv.id, item.requestId))
      }
    }
    let changed = false
    for (const key of [...entries.keys()]) {
      if (!alive.has(key)) {
        entries.delete(key)
        changed = true
      }
    }
    if (changed) {
      for (const listener of [...listeners]) listener()
    }
  }
  const unsubscribeStore = store.subscribe(prune)
  registry = { entries, listeners, unsubscribeStore }
  registries.set(store, registry)
  return registry
}

export function readDraftProgress(
  registry: DraftRegistry,
  key: string,
  questions: readonly AcpQuestionItem[],
): DraftProgress {
  let entry = registry.entries.get(key)
  if (entry === undefined || entry.drafts.length !== questions.length) {
    entry = { index: 0, drafts: questions.map(initialDraftFor), dirty: false }
    registry.entries.set(key, entry)
  }
  return entry
}

export function writeDraftProgress(registry: DraftRegistry, key: string, next: DraftProgress): void {
  registry.entries.set(key, next)
  for (const listener of [...registry.listeners]) listener()
}

export function clearDraft(store: AcpSessionStore, conversationId: string, requestId: string): void {
  const registry = registries.get(store)
  if (registry === undefined) return
  if (registry.entries.delete(draftKey(conversationId, requestId))) {
    for (const listener of [...registry.listeners]) listener()
  }
}

export function subscribeRegistry(registry: DraftRegistry, listener: () => void): () => void {
  registry.listeners.add(listener)
  return () => { registry.listeners.delete(listener) }
}
