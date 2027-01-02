/**
 * Attaches an existing external ACP CLI session into a new native DSH
 * `Session`, replaying `session/load` history with duplicate re-check and
 * bridge rollback on late failure.
 *
 * @module @miorin/dsh-acp-agents/dsh/sessions/external-attach
 */

import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  AcpError,
  contentBlockText,
  truncateSafe,
  type AcpSessionProcess,
  type NewSessionLaunch,
  type ProfileConfig,
  type ResumeSessionLaunch,
} from '../../acp-client.js'
import type { AcpAttachExternalSessionInput } from '../../session-protocol.js'
import type { NativeSessionBridge } from '../bridge/index.js'
import { decodeSessionContentUpdate, parseIsoTimestampMs } from './autonomous-turn.js'
import type { ConversationRecord } from './schema.js'
import type { StagedSink } from './staged-client.js'

const TITLE_LIMIT = 80

function newId(): string {
  return randomUUID()
}

function newSessionId(): string {
  return `session-${randomUUID()}`
}

function firstLine(text: string): string {
  const line = text.trim().split(/\r?\n/, 1)[0]?.trim() ?? ''
  return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT - 1)}…` : line
}

export interface ExternalAttachHost {
  readonly ctx: Pick<Context, 'logger'>
  readonly bridge: NativeSessionBridge
  readonly records: Map<string, ConversationRecord>
  readonly children: Map<string, { conversationId?: string }>
  readonly disposal: Promise<void> | undefined
  assertSessionsEnabled(): void
  profileOf(id: string): ProfileConfig
  assertWorkspaceMatchesCwd(workspaceId: string | undefined, cwd: string): void
  startSessionProcess(params: {
    readonly profile: ProfileConfig
    readonly cwd: string
    readonly workspaceId?: string
    readonly childId: string
    readonly signal: AbortSignal
    readonly getRecord: () => ConversationRecord | undefined
    readonly launchOverrides?: Partial<Pick<NewSessionLaunch, 'mcpServers' | 'preferredModel' | 'preferredEffort' | 'preferredOptions' | 'onStalePreference'>>
      & Partial<Pick<ResumeSessionLaunch, 'resumeSessionId' | 'resumeHistoryMode' | 'onReplayUpdate' | 'restoreConfigOptions'>>
  }): Promise<AcpSessionProcess>
  bindProcessToRecord(record: ConversationRecord, process: AcpSessionProcess, preserveConfigWhenEmpty?: boolean): void
  activeModelOf(record: ConversationRecord, process?: AcpSessionProcess): string
  setActiveRuntime(id: string, process: AcpSessionProcess): void
  syncBridgeModelAndContext(record: ConversationRecord, process?: AcpSessionProcess): void
  notifyStateChanged(): void
  scheduleIdleTimer(record: ConversationRecord): void
  persist(id: string): Promise<boolean>
  disposeProcess(process: AcpSessionProcess | undefined): Promise<void>
}

export async function attachExternalSessionImpl(
  host: ExternalAttachHost,
  input: AcpAttachExternalSessionInput,
): Promise<string> {
  host.assertSessionsEnabled()
  const profile = host.profileOf(input.profileId)
  if (!isAbsolute(input.cwd)) throw new AcpError('configuration', 'the working directory must be absolute')
  const externalSessionId = input.sessionId.trim()
  if (externalSessionId === '') throw new AcpError('configuration', 'external sessionId is required')
  for (const existing of host.records.values()) {
    if (existing.profileId === profile.id && existing.acpSessionId === externalSessionId) {
      throw new AcpError('session', `external ACP session "${externalSessionId}" is already attached in DSH`)
    }
  }
  host.assertWorkspaceMatchesCwd(input.workspaceId, input.cwd)

  const id = newSessionId()
  const childId = newId()
  const sink: StagedSink = { record: undefined }
  const replayUpdates: Record<string, unknown>[] = []
  const controller = new AbortController()

  let process: AcpSessionProcess | undefined
  let nativeAttempted = false
  let registered = false
  const assertNotDuplicateExternal = (): void => {
    for (const existing of host.records.values()) {
      if (existing.profileId === profile.id && existing.acpSessionId === externalSessionId) {
        throw new AcpError('session', `external ACP session "${externalSessionId}" is already attached in DSH`)
      }
    }
  }
  try {
    process = await host.startSessionProcess({
      profile,
      cwd: input.cwd,
      workspaceId: input.workspaceId,
      childId,
      signal: controller.signal,
      getRecord: () => sink.record,
      launchOverrides: {
        resumeSessionId: externalSessionId,
        resumeHistoryMode: 'replay',
        onReplayUpdate: update => { replayUpdates.push(update) },
      },
    })

    if (host.disposal !== undefined) {
      throw new AcpError('session', 'the ACP session manager is closed')
    }
    assertNotDuplicateExternal()

    let derivedTitle = input.title?.trim().slice(0, TITLE_LIMIT) ?? ''
    let titlePinned = derivedTitle !== ''
    let replayedUpdatedAt: number | undefined
    for (const update of replayUpdates) {
      if (update.sessionUpdate !== 'session_info_update') continue
      const parsedUpdatedAt = parseIsoTimestampMs(update.updatedAt)
      if (parsedUpdatedAt !== undefined) replayedUpdatedAt = parsedUpdatedAt
      if (!titlePinned) {
        if (typeof update.title === 'string' && update.title.trim() !== '') {
          derivedTitle = truncateSafe(update.title.trim(), TITLE_LIMIT)
        } else if (update.title === null) {
          derivedTitle = ''
        }
      }
    }
    if (derivedTitle === '') {
      let firstText: string | undefined
      for (const update of replayUpdates) {
        if (update.sessionUpdate !== 'user_message_chunk') continue
        const text = contentBlockText(update.content)
        if (text !== undefined && text.trim() !== '') {
          firstText = text
          break
        }
      }
      derivedTitle = firstText !== undefined ? firstLine(firstText) : externalSessionId.slice(0, TITLE_LIMIT)
    }

    const now = Date.now()
    const record: ConversationRecord = {
      id,
      profileId: profile.id,
      profileLabel: profile.label,
      title: derivedTitle,
      cwd: input.cwd,
      ...input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId },
      createdAt: now,
      updatedAt: replayedUpdatedAt ?? now,
      revision: 1,
      status: 'idle',
      configOptions: [],
      ...titlePinned ? { titlePinned: true } : {},
    }
    host.bindProcessToRecord(record, process)
    const model = host.activeModelOf(record, process)

    let openedNative = false
    let turnOpen = false
    let pendingUserText = ''
    const flushUserTurn = async (): Promise<void> => {
      if (pendingUserText === '') return
      const prompt = pendingUserText
      pendingUserText = ''
      if (turnOpen) {
        await host.bridge.settleTurn(id, { kind: 'completed' })
        turnOpen = false
      }
      if (!openedNative) {
        nativeAttempted = true
        await host.bridge.createSession({
          sessionId: id,
          cwd: input.cwd,
          ...input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId },
          title: derivedTitle,
          prompt,
          profileId: profile.id,
          model,
        })
        openedNative = true
        turnOpen = true
      } else {
        await host.bridge.openTurn({
          sessionId: id,
          cwd: input.cwd,
          profileId: profile.id,
          model,
          prompt,
        })
        turnOpen = true
      }
    }

    const ensureTurnForReplay = async (): Promise<void> => {
      await flushUserTurn()
      if (!openedNative) {
        nativeAttempted = true
        await host.bridge.createEmptySession({
          sessionId: id,
          cwd: input.cwd,
          ...input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId },
          title: derivedTitle,
        })
        openedNative = true
      }
      if (!turnOpen) {
        await host.bridge.openTurn({
          sessionId: id,
          cwd: input.cwd,
          profileId: profile.id,
          model,
        })
        turnOpen = true
      }
    }

    for (const update of replayUpdates) {
      const decoded = decodeSessionContentUpdate(update)
      if (decoded === undefined) continue
      switch (decoded.kind) {
        case 'user_text':
          pendingUserText += decoded.text
          break
        case 'message':
          await ensureTurnForReplay()
          host.bridge.pushMessageDelta(id, decoded.text, decoded.messageId)
          break
        case 'thought':
          await ensureTurnForReplay()
          host.bridge.pushThoughtDelta(id, decoded.text)
          break
        case 'tool':
          await ensureTurnForReplay()
          host.bridge.upsertTool(id, decoded.toolCallId, decoded.fields, decoded.status)
          break
        case 'plan':
          record.plan = { entries: decoded.entries, updatedAt: Date.now() }
          await ensureTurnForReplay()
          host.bridge.writeTodos(id, decoded.entries)
          break
        case 'usage':
          record.usage = decoded.usage
          break
      }
    }

    await flushUserTurn()
    if (turnOpen) {
      await host.bridge.settleTurn(id, { kind: 'completed' })
    }
    if (!openedNative) {
      nativeAttempted = true
      await host.bridge.createEmptySession({
        sessionId: id,
        cwd: input.cwd,
        ...input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId },
        title: derivedTitle,
      })
    }

    assertNotDuplicateExternal()
    const child = host.children.get(childId)
    if (child) child.conversationId = id
    sink.record = record
    host.records.set(id, record)
    host.setActiveRuntime(id, process)
    registered = true
    host.syncBridgeModelAndContext(record, process)
    host.notifyStateChanged()
    host.scheduleIdleTimer(record)
    await host.persist(id)
    return id
  } catch (error) {
    if (nativeAttempted && !registered) {
      await host.bridge.hibernate(id, false).catch(cleanupError => {
        host.ctx.logger.warn(`acp-agents: failed to clean up native session during attach rollback: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
      })
    }
    await host.disposeProcess(process)
    throw error
  }
}
