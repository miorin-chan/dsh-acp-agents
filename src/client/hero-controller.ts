/**
 * Hero executor selection, draft option, auto-load budget, and main-session
 * context state machine extracted from `AcpSessionStore`.
 *
 * @module @miorin/dsh-acp-agents/client/hero-controller
 */

import type { AcpConfigValue } from '../lib/session-protocol.js'
import { runAction } from './session-api.js'
import {
  EMPTY_BLANK_ENTRY,
  NATIVE_HERO_MODE,
  blankEntryProfileId,
  heroKeyOf,
  omitRecordKey,
  resolveAcpProfileForBlank,
  resolveHeroModeForBlank,
  sameHeroMode,
  writeStoredLastExecutor,
  type BlankSessionHeroEntry,
  type HeroExecutorMode,
  type MainSessionContext,
  type SessionStorePatch,
  type SessionStoreSnapshot,
} from './session-selectors.js'

export interface HeroControllerHost {
  readonly isDisposed: () => boolean
  readonly getSnapshot: () => SessionStoreSnapshot
  readonly update: (patch: SessionStorePatch) => void
  readonly isAcpOwned: (id: string | undefined) => boolean
  readonly unstageHero: (id?: string) => Promise<void>
  readonly trackBlankWorkspace: (sessionId: string, workspaceId: string) => void
  readonly deleteBlankWorkspace: (sessionId: string) => void
}

export class HeroController {
  private mainSessionContext: MainSessionContext = {
    sessionId: undefined,
    isBlank: false,
    cwd: undefined,
    workspaceId: undefined,
  }
  private lastHeroAutoLoadKey: string | undefined

  constructor(private readonly host: HeroControllerHost) {}

  getMainSessionContext(): MainSessionContext {
    return this.mainSessionContext
  }

  clearAutoLoadBudget(): void {
    this.lastHeroAutoLoadKey = undefined
  }

  resetOnDispose(): void {
    this.lastHeroAutoLoadKey = undefined
    this.mainSessionContext = { sessionId: undefined, isBlank: false, cwd: undefined, workspaceId: undefined }
  }

  recordLastExecutor(mode: HeroExecutorMode): void {
    writeStoredLastExecutor(mode)
    if ((this.host.getSnapshot().state?.defaultMode ?? 'native') === 'last') {
      void runAction({ action: 'hero_select', target: mode }, new AbortController().signal).catch(() => {})
    }
  }

  setHeroMode(
    mode: HeroExecutorMode,
    options?: {
      readonly sessionId?: string | undefined
      readonly workspaceId?: string | undefined
      readonly userInitiated?: boolean | undefined
    },
  ): void {
    const snapshot = this.host.getSnapshot()
    const targetSessionId = options?.sessionId ?? this.mainSessionContext.sessionId
    const targetWorkspaceId = options?.workspaceId ?? this.mainSessionContext.workspaceId
    const key = heroKeyOf(targetSessionId)
    const prevEntry = snapshot.blankSessions[key] ?? EMPTY_BLANK_ENTRY
    const prevMode = resolveHeroModeForBlank(snapshot, targetSessionId, targetWorkspaceId)
    const modeChanged = !sameHeroMode(prevMode, mode)
    const staged = snapshot.state?.staged
    const { cwd } = this.mainSessionContext
    // Keep warm staged clients alive across ACP <-> native tab switches; only tear
    // down when switching to a different ACP profile or a mismatched directory.
    if (
      mode.kind === 'acp'
      && staged !== undefined
      && (staged.profileId !== mode.profileId || (cwd !== undefined && cwd !== '' && staged.cwd !== cwd))
    ) {
      void this.host.unstageHero(staged.id)
    }
    const selectionSeq = modeChanged ? prevEntry.selectionSeq + 1 : prevEntry.selectionSeq
    const nextEntry: BlankSessionHeroEntry = mode.kind === 'acp'
      ? {
          kind: 'acp',
          profileId: mode.profileId,
          explicitProfile: true,
          draftOptions: prevEntry.draftOptions,
          selectionSeq,
        }
      : {
          kind: 'native',
          acpProfileId: blankEntryProfileId(prevEntry) ?? resolveAcpProfileForBlank(snapshot, targetSessionId, targetWorkspaceId),
          explicitProfile: prevEntry.kind !== 'unset' && prevEntry.explicitProfile,
          draftOptions: prevEntry.draftOptions,
          selectionSeq,
        }
    const recordLocal = options?.userInitiated === true
    if (recordLocal) {
      this.recordLastExecutor(mode)
    }
    this.host.update({
      blankSessions: { ...snapshot.blankSessions, [key]: nextEntry },
      stagedFocus: undefined,
      ...recordLocal ? { localLastExecutor: mode } : {},
    })
  }

  /** Transfer a blank session's Hero executor selection and draft options when switching workspaces on Hero. */
  transferHeroSession(fromSessionId: string, toSessionId: string, fromWorkspaceId?: string): void {
    if (this.host.isDisposed() || fromSessionId === '' || toSessionId === '' || fromSessionId === toSessionId) return
    const snapshot = this.host.getSnapshot()
    const fromKey = heroKeyOf(fromSessionId)
    const toKey = heroKeyOf(toSessionId)
    const fromEntry = snapshot.blankSessions[fromKey]
    const effectiveMode = resolveHeroModeForBlank(snapshot, fromSessionId, fromWorkspaceId)
    const draftOptions = fromEntry?.draftOptions ?? {}
    if (
      effectiveMode.kind !== 'acp'
      && (fromEntry === undefined || (fromEntry.kind === 'unset' && Object.keys(draftOptions).length === 0))
    ) {
      return
    }
    const prevTo = snapshot.blankSessions[toKey]
    const selectionSeq = (prevTo?.selectionSeq ?? 0) + 1
    const nextTo: BlankSessionHeroEntry = effectiveMode.kind === 'acp'
      ? {
          kind: 'acp',
          profileId: effectiveMode.profileId,
          explicitProfile: true,
          draftOptions,
          selectionSeq,
        }
      : {
          kind: 'native',
          acpProfileId: blankEntryProfileId(fromEntry) ?? resolveAcpProfileForBlank(snapshot, fromSessionId, fromWorkspaceId),
          explicitProfile: fromEntry !== undefined && fromEntry.kind !== 'unset' && fromEntry.explicitProfile
            && blankEntryProfileId(fromEntry) !== undefined,
          draftOptions,
          selectionSeq,
        }
    this.host.update({
      blankSessions: { ...snapshot.blankSessions, [toKey]: nextTo },
    })
  }

  /** Record a temporary non-model Hero draft option (`mode`, extra options) for a blank session and profile. */
  setHeroDraftOption(
    sessionId: string | undefined,
    profileId: string,
    optionId: string,
    value: AcpConfigValue,
  ): void {
    if (this.host.isDisposed() || profileId === '' || optionId === '') return
    const snapshot = this.host.getSnapshot()
    const key = heroKeyOf(sessionId)
    const prevEntry = snapshot.blankSessions[key] ?? EMPTY_BLANK_ENTRY
    const prevProfileDraft = prevEntry.draftOptions[profileId] ?? {}
    if (prevProfileDraft[optionId] === value) return
    const nextEntry: BlankSessionHeroEntry = {
      ...prevEntry,
      draftOptions: {
        ...prevEntry.draftOptions,
        [profileId]: { ...prevProfileDraft, [optionId]: value },
      },
    }
    this.host.update({
      blankSessions: { ...snapshot.blankSessions, [key]: nextEntry },
    })
  }

  /**
   * Claim the single automatic Hero preload budget for `key` (`sessionId`,
   * selection generation, `profileId`, `cwd`), preventing retry loops after
   * cancellation, close, failure, or process exit.
   */
  claimHeroAutoLoad(key: string): boolean {
    if (this.host.isDisposed() || this.lastHeroAutoLoadKey === key) return false
    this.lastHeroAutoLoadKey = key
    return true
  }

  /** Synchronize the current main-view session id, blank flag, workspace id, and working directory. */
  setMainSessionContext(next: MainSessionContext): void {
    if (this.host.isDisposed()) return
    const cleanId = next.sessionId !== undefined && next.sessionId !== '' ? next.sessionId : undefined
    const cleanCwd = next.cwd !== undefined && next.cwd !== '' ? next.cwd : undefined
    const cleanWorkspaceId = next.workspaceId !== undefined && next.workspaceId !== '' ? next.workspaceId : undefined
    if (
      this.mainSessionContext.sessionId === cleanId
      && this.mainSessionContext.isBlank === next.isBlank
      && this.mainSessionContext.cwd === cleanCwd
      && this.mainSessionContext.workspaceId === cleanWorkspaceId
    ) {
      return
    }
    const prev = this.mainSessionContext
    this.mainSessionContext = {
      sessionId: cleanId,
      isBlank: next.isBlank,
      cwd: cleanCwd,
      workspaceId: cleanWorkspaceId,
    }
    if (next.isBlank && cleanId !== undefined && cleanWorkspaceId !== undefined) {
      this.host.trackBlankWorkspace(cleanId, cleanWorkspaceId)
    }

    const snapshot = this.host.getSnapshot()
    // The exact blank session transitioned to a started conversation.
    if (prev.sessionId !== undefined && prev.sessionId === cleanId && prev.isBlank && !next.isBlank) {
      this.host.deleteBlankWorkspace(cleanId)
      const nextBlankSessions = omitRecordKey(snapshot.blankSessions, cleanId)
      const startedNative = !this.host.isAcpOwned(cleanId)
      if (startedNative) {
        this.recordLastExecutor(NATIVE_HERO_MODE)
        const staged = snapshot.state?.staged
        if (staged !== undefined && (prev.cwd === undefined || staged.cwd === prev.cwd)) {
          void this.host.unstageHero(staged.id)
        }
      }
      this.host.update({
        blankSessions: nextBlankSessions,
        stagedFocus: undefined,
        ...startedNative ? { localLastExecutor: NATIVE_HERO_MODE } : {},
      })
      return
    }

    if (next.isBlank && cleanCwd !== undefined) {
      const activeMode = resolveHeroModeForBlank(snapshot, cleanId, cleanWorkspaceId)
      const staged = snapshot.state?.staged
      if (activeMode.kind === 'acp' && staged !== undefined && staged.profileId === activeMode.profileId && staged.cwd !== cleanCwd) {
        const profile = snapshot.state?.profiles.find(p => p.id === activeMode.profileId)
        if (profile?.autoLoad !== true) {
          void this.host.unstageHero(staged.id)
        }
      }
    }

    this.host.update({})
  }

  /** Temporarily point Hero at a live preloaded ACP client. */
  focusStagedHero(profileId: string, cwd: string): void {
    if (profileId === '' || cwd === '') return
    const current = this.host.getSnapshot().stagedFocus
    if (current?.profileId === profileId && current.cwd === cwd) return
    this.host.update({ stagedFocus: { profileId, cwd } })
  }
}
