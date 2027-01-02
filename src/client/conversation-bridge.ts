/**
 * Programmatic submission, hero-create orchestration, `ctx.conversation`
 * method routing, and `conversation.blocks` read-only lock sync for native
 * `InputBar` embedding.
 *
 * @module @miorin/dsh-acp-agents/client/conversation-bridge
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {
  AcpConfigValue,
  AcpPromptAttachment,
} from '../lib/session-protocol.js'
import {
  isNormalIdle,
  readOnlyMessage,
  readScopeServices,
  sameBinding,
  type ComposerBlocksLike,
  type ConversationServiceLike,
  type ResolvedTarget,
} from './composer-target.js'
import { encodeAttachments, uploadsPendingText } from './draft-attachments.js'
import {
  clearSubmittedDraft,
  draftOf,
  sameAttachments,
  serializeDraftSnapshot,
} from './draft-serializer.js'
import type { ConversationT, SessionT } from './locale.js'
import {
  MESSAGE_MOTION_SERVICE,
  readFirstMessageMotion,
  type FirstMessageMotionLike,
} from './message-motion.js'
import {
  readConversationState,
  type AcpSessionStore,
} from './session-store.js'

export interface ConversationBridgeOptions {
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly locale?: { subscribe?(listener: () => void): () => void } | undefined
  readonly getFirstMessageMotion?: (() => FirstMessageMotionLike | undefined) | undefined
  readonly openNativeSession?: ((sessionId: string) => void | Promise<unknown>) | undefined
  readonly isDisposed: () => boolean
}

export type SubmitSessionFn = (
  sessionId: string,
  target: Exclude<ResolvedTarget, { readonly kind: 'native' }>,
  mode: 'prompt' | 'queue' | 'steer',
  card: HTMLElement | null,
  editorEl: HTMLElement | null,
  source: 'enter' | 'click',
) => Promise<void>

export interface ConversationBridge {
  readonly submitSession: SubmitSessionFn
  readonly syncBlocks: () => void
  readonly clearAllBlocks: () => void
  readonly dispose: () => void
}

export function createConversationBridge(
  scope: Pick<Context, 'get' | 'inject'>,
  store: AcpSessionStore,
  options: ConversationBridgeOptions,
): ConversationBridge {
  const { t, tConv, isDisposed } = options
  const localSubmitting = new Set<string>()
  const pendingHeroSubmit = new Map<string, {
    readonly card: HTMLElement | null
    readonly editorEl: HTMLElement | null
    readonly target: Extract<ResolvedTarget, { readonly kind: 'hero' }>
  }>()

  const runHeroCreate = async (
    sessionId: string,
    heroTarget: {
      readonly profileId: string
      readonly cwd: string
      readonly stagedId?: string | undefined
      readonly workspaceId?: string | undefined
      readonly draftOptions?: Readonly<Record<string, AcpConfigValue>> | undefined
    },
    text: string,
    encoded: readonly AcpPromptAttachment[],
    card: HTMLElement | null,
    editorEl: HTMLElement | null,
    onAcceptedCommit: () => void,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error?: string }> => {
    let cancelMotion: (() => void) | undefined
    let openPromise: Promise<unknown> | undefined
    const motion = options.getFirstMessageMotion !== undefined
      ? options.getFirstMessageMotion()
      : readFirstMessageMotion((scope as { get?(name: string): unknown }).get?.(MESSAGE_MOTION_SERVICE))
    const id = await store.create(heroTarget.profileId, heroTarget.cwd, text, {
      sessionId,
      stagedId: heroTarget.stagedId,
      workspaceId: heroTarget.workspaceId,
      attachments: encoded,
      preferredOptions: heroTarget.draftOptions,
      onAccepted: acceptedId => {
        if (card !== null && editorEl !== null && motion !== undefined) {
          cancelMotion = motion.fly({ card, field: editorEl, sessionId: acceptedId })
        }
        onAcceptedCommit()
        if (acceptedId !== sessionId) {
          if (options.openNativeSession === undefined) {
            cancelMotion?.()
          } else {
            try {
              openPromise = Promise.resolve(options.openNativeSession(acceptedId))
            } catch {
              cancelMotion?.()
            }
          }
        }
      },
    })
    if (id === undefined) {
      cancelMotion?.()
      const errorMessage = store.getSnapshot().error
      return { ok: false, ...(errorMessage !== undefined && errorMessage !== '' ? { error: errorMessage } : {}) }
    }
    if (openPromise !== undefined) {
      try {
        const opened = await openPromise
        if (opened === false) cancelMotion?.()
      } catch {
        cancelMotion?.()
      }
    }
    return { ok: true }
  }

  const submitSession: SubmitSessionFn = async (
    sessionId,
    target,
    mode,
    card,
    editorEl,
    source,
  ): Promise<void> => {
    if (localSubmitting.has(sessionId) || (target.kind === 'active' && target.readOnly)) return
    const { sessions, conversation, inputTriggers } = readScopeServices(scope)
    const binding = sessions?.binding?.(sessionId as SessionId)
    if (binding === undefined || conversation?.input?.for === undefined) return
    const shell = conversation.input.for(binding.ctx)
    const inputState = shell.state.getSnapshot()
    if (inputState.phase !== 'plain') {
      if (typeof (shell as Partial<SessionInput>).submit === 'function') {
        shell.submit(mode === 'steer' ? 'steer' : 'queue', source)
      }
      return
    }
    const attachmentIds = inputState.attachmentIds
    const attachmentsMeta = conversation.resolveDraftAttachments?.(attachmentIds) ?? []
    if (!sameAttachments(attachmentIds, attachmentsMeta)) {
      shell.notify('error', t('attachmentMissing'))
      return
    }
    const uploads = conversation.fileUploads?.getSnapshot?.() ?? {}
    const pendingMessage = uploadsPendingText(attachmentsMeta, uploads, tConv)
    if (pendingMessage !== undefined) {
      shell.notify('error', pendingMessage)
      return
    }
    if (target.kind === 'active') {
      const liveSnapshot = store.getSnapshot()
      const latestActive = readConversationState(liveSnapshot, sessionId)
      const conflict = latestActive !== undefined
        ? latestActive.view.modelConfigConflict
        : target.view.modelConfigConflict
      if (conflict || liveSnapshot.busyIds.includes(sessionId)) {
        shell.notify('error', conflict
          ? t('modelConfigConflict', { reason: conflict })
          : t('modelConfigPending'))
        return
      }
      if (typeof (shell as Partial<SessionInput>).submit === 'function') {
        shell.submit(mode === 'steer' ? 'steer' : 'queue', source)
        return
      }
    } else if (typeof (shell as Partial<SessionInput>).submit === 'function') {
      const liveSnapshot = store.getSnapshot()
      const hero = store.resolveHeroMode(sessionId, target.workspaceId)
      if (readConversationState(liveSnapshot, sessionId) !== undefined || hero.kind !== 'acp' || hero.profileId !== target.profileId) {
        shell.notify('error', t('queueChanged'))
        return
      }
      if (target.cwd === '') return
      const staged = liveSnapshot.state?.staged
      const conflict = staged?.profileId === hero.profileId && staged.cwd === target.cwd ? staged.modelConfigConflict : undefined
      if (conflict || liveSnapshot.heroBusy || liveSnapshot.heroConfigBusy || liveSnapshot.heroStageBusy) {
        shell.notify('error', conflict ? t('modelConfigConflict', { reason: conflict }) : t('modelConfigPending'))
        return
      }
      if (draftOf(shell).text.trim() === '' && attachmentIds.length === 0) return
      pendingHeroSubmit.set(sessionId, { card, editorEl, target })
      try {
        shell.submit('queue', source)
      } catch (error) {
        pendingHeroSubmit.delete(sessionId)
        throw error
      }
      return
    }

    const controller = new AbortController()
    const draftSnapshot = draftOf(shell)
    const triggerSession = inputTriggers?.sessionOf?.(binding.ctx)
    localSubmitting.add(sessionId)
    try {
      const text = await serializeDraftSnapshot(draftSnapshot, (src, ref) => {
        if (triggerSession === undefined) {
          throw new Error('Reference serializer is unavailable')
        }
        return triggerSession.serializeReference(src, ref, controller.signal)
      })
      const encoded = await encodeAttachments(attachmentsMeta, uploads, t)
      if (text.trim() === '' && encoded.length === 0) return
      if (isDisposed()) return
      const bound = sessions?.binding?.(sessionId as SessionId)
      if (!bound || conversation.input.for(bound.ctx) !== shell || shell.state.getSnapshot().phase !== 'plain') return
      const snapshot = store.getSnapshot()
      const latest = readConversationState(snapshot, sessionId)
      const hero = target.kind === 'hero'
        ? store.resolveHeroMode(sessionId, target.workspaceId)
        : store.activeSessionService.getHeroTarget()
      if (target.kind === 'hero') {
        if (latest !== undefined || hero.kind !== 'acp' || hero.profileId !== target.profileId) {
          shell.notify('error', t('queueChanged'))
          return
        }
        if (target.cwd === '') return
        const result = await runHeroCreate(
          sessionId,
          {
            profileId: target.profileId,
            cwd: target.cwd,
            stagedId: target.staged?.id,
            workspaceId: target.workspaceId,
            draftOptions: target.draftOptions,
          },
          text,
          encoded,
          card,
          editorEl,
          () => clearSubmittedDraft(shell, conversation, draftSnapshot, attachmentsMeta, card),
        )
        if (!result.ok && result.error !== undefined) {
          shell.notify('error', result.error)
        }
        return
      }

      if (latest === undefined || !sameBinding(target.view, latest.view) || latest.readOnlyHint !== undefined) {
        shell.notify('error', t('queueChanged'))
        return
      }
      const wasRunning = target.view.status === 'running' || target.view.status === 'starting'
      const latestRunning = latest.view.status === 'running' || latest.view.status === 'starting'
      let ok = false
      if (mode === 'steer') {
        ok = await store.steer(text, sessionId, encoded)
      } else if (mode === 'queue') {
        if (latestRunning) {
          ok = await store.enqueue(text, sessionId, encoded)
        } else if (wasRunning && isNormalIdle(latest.view, snapshot.cancellingIds.includes(sessionId))) {
          ok = await store.send(text, sessionId, encoded)
        } else {
          shell.notify('error', t('queueChanged'))
          return
        }
      } else {
        ok = await store.send(text, sessionId, encoded)
      }
      if (ok) clearSubmittedDraft(shell, conversation, draftSnapshot, attachmentsMeta, card)
    } catch (error) {
      shell.notify('error', error instanceof Error ? error.message : String(error))
    } finally {
      controller.abort()
      localSubmitting.delete(sessionId)
    }
  }

  // Native `conversation.blocks` lock sync (tracks only reasons written by this plugin).
  const ownedBlocks = new Map<string, string>()
  const clearOwnedBlock = (blocks: ComposerBlocksLike | undefined, sessionId: string): void => {
    const ownedReason = ownedBlocks.get(sessionId)
    if (ownedReason === undefined) return
    ownedBlocks.delete(sessionId)
    if (blocks === undefined) return
    if (blocks.storeFor(sessionId as SessionId).getSnapshot()?.reason === ownedReason) {
      blocks.set(sessionId as SessionId, undefined)
    }
  }
  const syncBlocks = (): void => {
    if (isDisposed()) return
    const { conversation } = readScopeServices(scope)
    const blocks = conversation?.blocks
    if (blocks === undefined) return
    const snapshot = store.getSnapshot()
    const seen = new Set<string>()
    if (!snapshot.unavailable) {
      for (const conv of snapshot.state?.conversations ?? []) {
        seen.add(conv.id)
        const state = readConversationState(snapshot, conv)
        const desired = readOnlyMessage(state, t)
        if (desired === undefined) {
          clearOwnedBlock(blocks, conv.id)
          continue
        }
        const current = blocks.storeFor(conv.id as SessionId).getSnapshot()?.reason
        if (current === undefined || ownedBlocks.get(conv.id) === current) {
          ownedBlocks.set(conv.id, desired)
          if (current !== desired) blocks.set(conv.id as SessionId, { reason: desired })
        }
      }
    }
    for (const id of [...ownedBlocks.keys()]) {
      if (!seen.has(id)) clearOwnedBlock(blocks, id)
    }
  }

  // Layout can mount before the conversation controller. Route calls for each controller's lifetime.
  scope.inject(['conversation', 'sessions'], (ctx: Pick<Context, 'effect' | 'get'>) => {
    const { conversation, sessions } = readScopeServices(ctx)
    if (!conversation || !Object.isExtensible(conversation)) return

    const restores: (() => void)[] = []
    let detached = false
    const patchMethod = (
      key: 'sendSession' | 'send' | 'cancel',
      create: (original: (...args: never[]) => unknown) => unknown,
    ): void => {
      const own = Object.getOwnPropertyDescriptor(conversation, key)
      const current = conversation[key]
      if (typeof current !== 'function') return
      const wrapped = create(current as (...args: never[]) => unknown)
      try {
        Object.defineProperty(conversation, key, {
          value: wrapped,
          configurable: true,
          writable: true,
        })
        restores.push(() => {
          if (own !== undefined) Object.defineProperty(conversation, key, own)
          else delete (conversation as Record<string, unknown>)[key]
        })
      } catch {
        // Leave non-configurable service methods untouched.
      }
    }

    // Native programmatic submit can target a blank Hero before its ACP binding exists.
    const heroModelBlock = (sessionId: SessionId): string | undefined => {
      const main = store.getMainSessionContext()
      if (!main.isBlank || main.sessionId !== sessionId) return undefined
      const snapshot = store.getSnapshot()
      const hero = store.resolveHeroMode(sessionId, main.workspaceId)
      if (hero.kind !== 'acp') return undefined
      const staged = snapshot.state?.staged
      const cwd = snapshot.stagedFocus?.cwd ?? main.cwd ?? snapshot.state?.defaultCwd
      if (staged?.profileId === hero.profileId && staged.cwd === cwd && staged.modelConfigConflict) {
        return t('modelConfigConflict', { reason: staged.modelConfigConflict })
      }
      return snapshot.heroBusy || snapshot.heroConfigBusy || snapshot.heroStageBusy ? t('modelConfigPending') : undefined
    }

    const prepareAttachments = async (
      service: ConversationServiceLike,
      attachmentIds: readonly string[],
    ): Promise<
      | { readonly ok: true; readonly meta: ReturnType<NonNullable<ConversationServiceLike['resolveDraftAttachments']>>; readonly encoded: readonly AcpPromptAttachment[] }
      | { readonly ok: false; readonly text: string }
    > => {
      const meta = service.resolveDraftAttachments?.(attachmentIds) ?? []
      if (!sameAttachments(attachmentIds, meta)) return { ok: false, text: t('attachmentMissing') }
      const uploads = service.fileUploads?.getSnapshot?.() ?? {}
      const pendingMessage = uploadsPendingText(meta, uploads, tConv)
      if (pendingMessage !== undefined) return { ok: false, text: pendingMessage }
      const encoded = await encodeAttachments(meta, uploads, t)
      return { ok: true, meta, encoded }
    }

    const clearSendingError = (service: ConversationServiceLike, sessionId: SessionId, error: string | undefined): void => {
      const bound = sessions?.binding?.(sessionId)
      if (error !== undefined && bound !== undefined && service.input?.for?.(bound.ctx)?.state?.getSnapshot?.().phase === 'sending') {
        store.clearError()
      }
    }

    patchMethod('sendSession', original => async function wrappedSendSession(
      this: ConversationServiceLike,
      session: { readonly sessionId: SessionId },
      text: string,
      attachmentIds: readonly string[],
      mode: 'queue' | 'steer',
      signal?: AbortSignal,
      accept?: () => void,
    ) {
      const sessionId = session.sessionId
      const pendingHero = pendingHeroSubmit.get(sessionId)
      pendingHeroSubmit.delete(sessionId)
      const snapshot = store.getSnapshot()
      const initial = readConversationState(snapshot, sessionId)
      if (!initial) {
        // An outstanding or failed initial lookup cannot authorize a native send.
        if (!snapshot.state && !snapshot.unavailable) return { kind: 'error' as const }
        const main = store.getMainSessionContext()
        const isBlankHero = pendingHero !== undefined || (main.isBlank && main.sessionId === sessionId)
        const heroWorkspaceId = pendingHero?.target.workspaceId ?? (isBlankHero ? main.workspaceId : undefined)
        const hero = !snapshot.unavailable && isBlankHero
          ? store.resolveHeroMode(sessionId, heroWorkspaceId)
          : undefined
        if (hero?.kind === 'acp') {
          const block = heroModelBlock(sessionId)
          if (block) return { kind: 'error' as const, text: block }
          if (pendingHero !== undefined && hero.profileId !== pendingHero.target.profileId) {
            return { kind: 'error' as const, text: t('queueChanged') }
          }
          if (signal?.aborted) return { kind: 'error' as const }
          const prepared = await prepareAttachments(this, attachmentIds)
          if (!prepared.ok) return { kind: 'error' as const, text: prepared.text }
          if (detached || isDisposed() || signal?.aborted) return { kind: 'error' as const }
          const latestSnapshot = store.getSnapshot()
          const latestHero = store.resolveHeroMode(sessionId, heroWorkspaceId)
          if (readConversationState(latestSnapshot, sessionId) !== undefined
            || latestHero.kind !== 'acp'
            || latestHero.profileId !== hero.profileId) {
            return { kind: 'error' as const, text: t('queueChanged') }
          }
          const cwd = pendingHero?.target.cwd
            ?? latestSnapshot.stagedFocus?.cwd
            ?? main.cwd
            ?? latestSnapshot.state?.defaultCwd
            ?? ''
          if (cwd === '') return { kind: 'error' as const }
          const staged = latestSnapshot.state?.staged
          const stagedId = pendingHero?.target.staged?.id
            ?? (staged?.profileId === hero.profileId && staged.cwd === cwd ? staged.id : undefined)
          const draftOptions = pendingHero?.target.draftOptions
            ?? latestSnapshot.blankSessions[sessionId]?.draftOptions[hero.profileId]
          const result = await runHeroCreate(
            sessionId,
            {
              profileId: hero.profileId,
              cwd,
              stagedId,
              workspaceId: heroWorkspaceId,
              draftOptions,
            },
            text,
            prepared.encoded,
            pendingHero?.card ?? null,
            pendingHero?.editorEl ?? null,
            () => {
              accept?.()
              if (prepared.meta.length > 0) this.releaseDraftAttachments?.(prepared.meta)
            },
          )
          if (!result.ok) {
            clearSendingError(this, sessionId, result.error)
            return { kind: 'error' as const, ...(result.error !== undefined ? { text: result.error } : {}) }
          }
          return { kind: 'success' as const }
        }
        const block = heroModelBlock(sessionId)
        if (block) return { kind: 'error' as const, text: block }
        return original.call(this, session as never, text as never, attachmentIds as never, mode as never, signal as never, accept as never)
      }
      const reason = readOnlyMessage(initial, t)
      if (reason !== undefined) return { kind: 'error' as const, text: reason }
      if (signal?.aborted) return { kind: 'error' as const }
      const prepared = await prepareAttachments(this, attachmentIds)
      if (!prepared.ok) return { kind: 'error' as const, text: prepared.text }
      if (detached || isDisposed() || signal?.aborted) return { kind: 'error' as const }
      const latestSnapshot = store.getSnapshot()
      const latest = readConversationState(latestSnapshot, sessionId)
      if (!latest || !sameBinding(initial.view, latest.view) || latest.readOnlyHint !== undefined) {
        return { kind: 'error' as const, text: t('queueChanged') }
      }
      const wasRunning = initial.view.status === 'running' || initial.view.status === 'starting'
      const latestRunning = latest.view.status === 'running' || latest.view.status === 'starting'
      let ok = false
      if (mode === 'steer') {
        ok = await store.steer(text, sessionId, prepared.encoded)
      } else if (latestRunning) {
        ok = await store.enqueue(text, sessionId, prepared.encoded)
      } else if (wasRunning) {
        if (!isNormalIdle(latest.view, latestSnapshot.cancellingIds.includes(sessionId))) {
          return { kind: 'error' as const, text: t('queueChanged') }
        }
        ok = await store.send(text, sessionId, prepared.encoded)
      } else {
        ok = await store.send(text, sessionId, prepared.encoded)
      }
      if (!ok) {
        const error = store.getSnapshot().error
        clearSendingError(this, sessionId, error)
        return { kind: 'error' as const, ...error ? { text: error } : {} }
      }
      accept?.()
      if (prepared.meta.length > 0) this.releaseDraftAttachments?.(prepared.meta)
      return { kind: 'success' as const }
    })

    patchMethod('send', original => async function wrappedSend(
      this: ConversationServiceLike,
      text: string,
    ) {
      const targetCtx = this.ctx ?? scope
      const sessionId = sessions?.scopeOf?.(targetCtx)
      if (sessionId === undefined || !store.isAcpOwned(sessionId)) {
        const block = sessionId && heroModelBlock(sessionId)
        if (block) throw new Error(block)
        return original.call(this, text as never)
      }
      const reason = readOnlyMessage(readConversationState(store.getSnapshot(), sessionId), t)
      if (reason !== undefined) throw new Error(reason)
      const ok = await store.send(text, sessionId)
      if (!ok) throw new Error(store.getSnapshot().error ?? 'ACP send failed')
    })

    patchMethod('cancel', original => async function wrappedCancel(
      this: ConversationServiceLike,
    ) {
      const targetCtx = this.ctx ?? scope
      const sessionId = sessions?.scopeOf?.(targetCtx)
      if (!store.isAcpOwned(sessionId)) {
        return original.call(this)
      }
      await store.cancel(sessionId, false)
    })

    ctx.effect(() => () => {
      detached = true
      for (const restore of restores.splice(0).reverse()) restore()
    }, 'acp-agents: conversation routing')
  })

  const offLocale = options.locale?.subscribe?.(() => { syncBlocks() })

  const clearAllBlocks = (): void => {
    const { conversation } = readScopeServices(scope)
    for (const id of [...ownedBlocks.keys()]) clearOwnedBlock(conversation?.blocks, id)
  }

  return {
    submitSession,
    syncBlocks,
    clearAllBlocks,
    dispose: () => {
      offLocale?.()
      clearAllBlocks()
      pendingHeroSubmit.clear()
    },
  }
}
