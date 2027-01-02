/**
 * Pre-loaded (staged) Hero ACP client state and idle/disposal timer helpers.
 *
 * @module @miorin/dsh-acp-agents/dsh/sessions/staged-client
 */

import { AcpError, type AcpSessionProcess, type ProfileConfig } from '../../acp-client.js'
import type { AcpMcpServerConfig } from '../../session-protocol.js'
import type { ConversationRecord } from './schema.js'

export interface StagedSink {
  record: ConversationRecord | undefined
}

export type StagedLifecycle =
  | { readonly status: 'starting' }
  | {
      readonly status: 'ready'
      readonly process: AcpSessionProcess
      promoting: boolean
      idleTimer: ReturnType<typeof setTimeout> | undefined
    }
  | { readonly status: 'failed' }
  | { readonly status: 'cancelled' }

export interface StagedRuntime {
  readonly id: string
  readonly profileId: string
  readonly profileLabel: string
  readonly profileSnapshot: ProfileConfig
  readonly mcpServersSnapshot: readonly AcpMcpServerConfig[]
  readonly cwd: string
  lifecycle: StagedLifecycle
  configOptions: ConversationRecord['configOptions']
  modelConfigConflict?: string
  readonly controller: AbortController
  readonly sink: StagedSink
  readonly ready: Promise<AcpSessionProcess>
}


export interface StagedHost {
  readonly isDisposed: boolean
  readonly current: StagedRuntime | undefined
  clearCurrentIf(target: StagedRuntime): void
  isApplying(target: StagedRuntime): boolean
  idleTimeoutMsOf(profileId: string): number
  markChildStopping(id: string): void
  notifyStateChanged(): void
  disposeProcess(process: AcpSessionProcess | undefined): Promise<void>
}

export function clearStagedIdleTimer(target: StagedRuntime): void {
  if (target.lifecycle.status === 'ready' && target.lifecycle.idleTimer !== undefined) {
    clearTimeout(target.lifecycle.idleTimer)
    target.lifecycle.idleTimer = undefined
  }
}

export function scheduleStagedIdleTimer(host: StagedHost, target: StagedRuntime): void {
  clearStagedIdleTimer(target)
  const timeoutMs = host.idleTimeoutMsOf(target.profileId)
  if (
    host.isDisposed
    || timeoutMs <= 0
    || host.current !== target
    || target.lifecycle.status !== 'ready'
    || target.lifecycle.promoting
    || host.isApplying(target)
  ) {
    return
  }
  const lifecycle = target.lifecycle
  const timer = setTimeout(() => {
    if (lifecycle.idleTimer === timer) lifecycle.idleTimer = undefined
    if (
      host.isDisposed
      || host.current !== target
      || target.lifecycle !== lifecycle
      || lifecycle.promoting
      || host.isApplying(target)
    ) {
      return
    }
    void disposeStaged(host, target)
  }, timeoutMs)
  timer.unref?.()
  lifecycle.idleTimer = timer
}

export async function disposeStaged(host: StagedHost, target: StagedRuntime): Promise<void> {
  clearStagedIdleTimer(target)
  host.markChildStopping(target.id)
  const process = target.lifecycle.status === 'ready' ? target.lifecycle.process : undefined
  target.lifecycle = { status: 'cancelled' }
  if (host.current === target) {
    host.clearCurrentIf(target)
    host.notifyStateChanged()
  }
  target.controller.abort(new AcpError('session', 'ACP client loading was cancelled'))
  const [settled] = await Promise.allSettled([target.ready, host.disposeProcess(process)])
  if (settled.status === 'fulfilled' && settled.value !== process) {
    await host.disposeProcess(settled.value)
  }
}
