import type { Context } from '@deepseek-ai/cordis'
import type { ISessions, SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { CommandClaim, InputTriggerSource, SubmitOutcome } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { IconAgentPresetOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { fetchBridge } from '@miorin/dsh-http-bridge/client'
import { commandLabels, COMMAND_NS } from './locale.js'

interface Profile {
  readonly id: string
  readonly label: string
  readonly enabled: boolean
}

function isProfile(value: unknown): value is Profile {
  return typeof value === 'object' && value !== null
    && 'enabled' in value && typeof value.enabled === 'boolean'
    && 'id' in value && typeof value.id === 'string' && /^[a-z][a-z0-9-]{0,31}$/u.test(value.id)
    && 'label' in value && typeof value.label === 'string' && value.label.trim() !== ''
}

function folded(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
}

export function registerCommandMenu(
  ctx: Context,
  onInvalidator?: (invalidate: () => void) => () => void,
): void {
  ctx.effect(() => ctx.locale.register(COMMAND_NS, commandLabels), 'acp-agents: command translations')
  const t = ctx.locale.bind(COMMAND_NS)
  // Host and Client augment the same Cordis key with different service types.
  const sessions = ctx.sessions as unknown as ISessions
  const url = new URL('api/acp-agents/commands', document.baseURI)
  const lifetime = new AbortController()
  const options = { credentials: 'same-origin', cache: 'no-store', signal: lifetime.signal } as const
  // A scoped host command can shadow a profile in a single session. Cache only for its binding's lifetime.
  let catalogs = new WeakMap<SessionBinding, { profiles?: readonly Profile[], loading?: Promise<readonly Profile[]> }>()
  const invalidateCatalogs = (): void => {
    catalogs = new WeakMap()
  }
  async function load(sessionId: SessionId, refresh = false): Promise<readonly Profile[]> {
    const binding = sessions.binding(sessionId)
    if (!binding) throw new Error(t('unavailable'))
    let entry = catalogs.get(binding)
    if (!entry) catalogs.set(binding, entry = {})
    if (entry.loading) return entry.loading
    if (!refresh && entry.profiles) return entry.profiles
    const endpoint = new URL(url)
    endpoint.searchParams.set('sessionId', sessionId)
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)])
    entry.loading = fetchBridge(endpoint, { ...options, signal }).then(async response => {
      const data: unknown = response.ok ? await response.json() : null
      if (!Array.isArray(data) || !data.every(isProfile)) throw new Error(t('unavailable'))
      lifetime.signal.throwIfAborted()
      entry.profiles = data
      return data
    }).catch(() => {
      throw new Error(t('unavailable'))
    }).finally(() => { delete entry.loading })
    return entry.loading
  }

  const refuseAttachments = (command: string) => t('noAttachments', { command, usage: t('usage', { command, hint: t('hint') }) })
  function claim(sessionId: SessionId, token: string, restoring = false): CommandClaim | undefined {
    const binding = sessions.binding(sessionId)
    const profile = binding && catalogs.get(binding)?.profiles?.find(item => token === `/acp-${item.id}`)
    if (!binding || (!profile && !restoring) || lifetime.signal.aborted) return
    // A command chip can outlive both the source and its translation namespace.
    const unloaded = t('unavailable')
    return {
      name: token.slice(1), token: `${token} `, hint: t('hint'),
      async submit(task, actx, attachments): Promise<SubmitOutcome> {
        if (lifetime.signal.aborted) return { kind: 'error', text: unloaded }
        if (attachments.length) return { kind: 'error', text: refuseAttachments(token) }
        if (!profile?.enabled || sessions.binding(sessionId) !== binding || binding.ctx !== actx) {
          return { kind: 'error', text: t('unavailable') }
        }
        const uncertain = t('uncertain')
        try {
          const response = await fetchBridge(url, {
            ...options,
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId, id: profile.id, task, locale: ctx.locale.getLocale().active }),
          })
          if (response.status >= 400 && response.status < 500) {
            catalogs.delete(binding)
            return { kind: 'error', text: t('unavailable') }
          }
          const result: unknown = response.ok ? await response.json() : null
          if (result && typeof result === 'object' && 'kind' in result && 'text' in result
            && (result.kind === 'success' || result.kind === 'error') && typeof result.text === 'string') {
            return { kind: result.kind, text: result.text }
          }
        } catch {
          // A lost response does not establish that startup failed. Never retry a POST automatically.
        }
        return { kind: 'error', text: uncertain }
      },
    }
  }

  async function resolve(sessionId: SessionId, token: string, signal: AbortSignal, restoring = false) {
    if (!/^\/acp-[a-z][a-z0-9-]{0,31}$/u.test(token)) return
    signal.throwIfAborted()
    await load(sessionId)
    signal.throwIfAborted()
    lifetime.signal.throwIfAborted()
    return claim(sessionId, token, restoring)
  }

  const source: InputTriggerSource = {
    trigger: '/', name: 'acp-agents', order: 1, showGroupTitle: false,
    warm({ sessionId }) { void load(sessionId).catch(() => {}) },
    async candidates({ sessionId }, { position, query, signal }) {
      if (position !== 'leading') return []
      const items = await load(sessionId, query === '').catch(() => [])
      if (signal.aborted || lifetime.signal.aborted) return []
      const search = folded(query)
      return items.filter(item => item.enabled).map(({ id, label }) => ({
        name: `acp-${id}`, label: t('title', { profile: label }), icon: IconAgentPresetOutlineRegular,
        description: t('description'), hint: t('hint'),
      })).filter(row => row.name.includes(search) || folded(row.label).includes(search))
        .sort((a, b) => Number(b.name === search) - Number(a.name === search) || a.name.localeCompare(b.name))
    },
    onPick({ candidate, session }) {
      const match = claim(session.sessionId, `/${candidate.name}`)
      if (match) return { claim: match }
    },
    matchSpace(session, token) {
      const match = claim(session.sessionId, token)
      if (match) return { claim: match }
    },
    matchClaim: (session, token, signal) => resolve(session.sessionId, token, signal, true),
    async matchEnter(session, line, signal, envelope) {
      const token = line.split(/\s/u, 1)[0]!
      const match = await resolve(session.sessionId, token, signal)
      if (!match) return
      if (envelope.attachments) throw new Error(refuseAttachments(token))
      return { claim: match }
    },
  }
  ctx.effect(() => {
    const unregister = ctx.inputTriggers.registerSource(source)
    const detachInvalidator = onInvalidator?.(invalidateCatalogs)
    return () => {
      detachInvalidator?.()
      lifetime.abort()
      unregister()
    }
  }, 'acp-agents: command menu')
}
