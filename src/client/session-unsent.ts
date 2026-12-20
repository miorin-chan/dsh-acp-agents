import type { SessionStoreSnapshot } from './session-store.js'

/** Keep frozen text in this browser tab. Recovery can only populate the read-only list. */
export class UnsentRecovery {
  private readonly saved = new Map<string, { draft?: string; held?: readonly string[] }>()
  private catalog?: SessionStoreSnapshot['state']
  private unsent?: SessionStoreSnapshot['unsent']

  reconcile(snapshot: SessionStoreSnapshot): SessionStoreSnapshot {
    const { state } = snapshot
    if (!state || (this.catalog === state && this.unsent === snapshot.unsent)) return snapshot
    this.catalog = state
    for (const { id, workspaceId, takeover, ownerToken } of state.conversations) {
      const operation = takeover?.operationId ?? ownerToken
      if (!operation) continue
      const previous = this.saved.get(operation)
      // When cancellation restores the editable draft it no longer belongs to the frozen list.
      const draft = takeover && snapshot.drafts[id]
      const held = snapshot.unsent[id]
      if (previous && previous.draft === draft && previous.held === held) continue
      const key = `dsh-acp-agents.unsent.${JSON.stringify([workspaceId, id, operation])}`
      try {
        if (draft || held?.length) {
          // Also update on late rejections of in-flight sends and on missed freeze/cancel cycles.
          sessionStorage.setItem(key, JSON.stringify(draft ? [draft, ...held ?? []] : held))
        } else if (previous) {
          sessionStorage.removeItem(key)
        } else {
          const raw = sessionStorage.getItem(key)
          const messages: unknown = raw && JSON.parse(raw)
          if (Array.isArray(messages) && messages.length && messages.every(text => typeof text === 'string')) {
            snapshot = { ...snapshot, unsent: { ...snapshot.unsent, [id]: messages } }
          }
        }
      } catch { /* Blocked storage, exhausted quota or malformed data. Retain the in-memory originals. */ }
      this.saved.set(operation, { draft, held: snapshot.unsent[id] })
    }
    this.unsent = snapshot.unsent
    return snapshot
  }
}
