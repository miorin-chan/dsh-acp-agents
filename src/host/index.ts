/**
 * Host half of `dsh-acp-agents`.
 *
 * Registers one subagent provider per configured ACP profile, one model-facing
 * `ask_acp` tool and interactive multi-turn ACP sessions when `connection` is
 * present and `sessions !== false`. DSH native v4 `Session`s back the interactive
 * sessions. Each resource is bound
 * to Cordis effect scope so disabling the bundle removes everything cleanly.
 *
 * @module @miorin/dsh-acp-agents
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRegistry } from '@deepseek-ai/dsh-tools'
import { openActivityStore } from '../lib/dsh/delegation/activity.js'
import { ACP_SESSIONS_SERVICE } from '../lib/companion.js'
import { normalizeConfig } from '../lib/acp-client.js'
import { DelegationPermissions } from '../lib/dsh/delegation/permissions.js'
import { createProvider, createRunOverrides } from '../lib/dsh/delegation/provider.js'
import { AcpRuntimeSettingsStore } from '../lib/dsh/sessions/runtime-settings.js'
import { AcpSessionManager } from '../lib/dsh/sessions/manager.js'
import { registerSessionRoutes } from '../lib/dsh/sessions/routes.js'
import { canDelegate, createTool } from '../lib/dsh/delegation/tool.js'

export const name = 'acp-agents'
export const inject = ['subagents', 'subprocess', 'tools'] satisfies (keyof Context)[]
type PluginContext = Pick<Context, (typeof inject)[number] | 'effect' | 'fiber' | 'get' | 'inject' | 'logger'>

/** Longest time a native `agent/pre-step` waits for ACP bindings before proceeding without them. */
const PRE_STEP_READY_TIMEOUT_MS = 10_000

/**
 * Register the configured profiles, interactive session routes and delegation tool.
 * @param ctx - Host context with the subagent, subprocess, and tool services.
 * @param rawConfig - the bundle row's `config` mapping.
 */
export function apply(ctx: PluginContext, rawConfig: unknown): void {
  const config = normalizeConfig(rawConfig)
  const settingsStore = new AcpRuntimeSettingsStore(ctx, config)
  const settingsReady = settingsStore.open()
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => settingsStore.dispose(), 'acp-agents: runtime settings')
  }

  ctx.inject(['connection'], (scope: PluginContext & Pick<Context, 'connection' | 'emit' | 'on' | 'provide'>) => {
    const manager = new AcpSessionManager(scope, config, spec => ctx.subprocess.spawn(spec), settingsStore)
    let isReady = false
    const ready = Promise.all([manager.open(), settingsReady]).then(() => {
      isReady = true
    }, error => {
      // Unblock every waiter: an unrelated native conversation must never hang on ACP storage.
      scope.logger.error(`acp-agents: interactive session storage failed to initialize: ${error instanceof Error ? error.message : String(error)}`)
      isReady = true
    })
    let boundedReady: Promise<void> | undefined
    const waitReadyBounded = (): Promise<void> =>
      boundedReady ??= new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          scope.logger.warn(`acp-agents: interactive session bindings are still loading after ${String(PRE_STEP_READY_TIMEOUT_MS)} ms; native steps proceed without them`)
          resolve()
        }, PRE_STEP_READY_TIMEOUT_MS)
        timer.unref?.()
        void ready.then(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    registerSessionRoutes(scope, manager, ready, settingsStore)
    const provide = (scope as { provide?: (name: string, value: unknown) => unknown }).provide
    if (typeof provide === 'function') {
      provide.call(scope, ACP_SESSIONS_SERVICE, manager.createCompanionService(ready))
    }

    // Keep DSH's native agent loop from executing LLM steps for ACP-owned sessions.
    const on = (scope as { on?: (event: string, listener: (...args: unknown[]) => unknown) => () => void }).on
    if (typeof on === 'function') {
      const offPreStep = on.call(scope, 'agent/pre-step', (payload: unknown, next: unknown) => {
        const check = (): unknown => {
          const sessionId = (payload as { agent?: { session?: { id?: string } } })?.agent?.session?.id
          if (typeof sessionId === 'string' && manager.isAcpOwned(sessionId)) {
            return Promise.resolve({ kind: 'reject' })
          }
          return typeof next === 'function' ? (next as () => unknown)() : undefined
        }
        if (isReady || (!settingsStore.sessionsEnabled() && config.sessions === false)) return check()
        return waitReadyBounded().then(check)
      })
      const offSessionEvent = on.call(scope, 'session/event', (session: unknown, event: unknown) => {
        const typedSession = session as { id?: string } | undefined
        const typedEvent = event as { type?: string; data?: { title?: string } } | undefined
        if (
          typeof typedSession?.id === 'string'
          && typedEvent?.type === 'session/title'
          && typeof typedEvent.data?.title === 'string'
        ) {
          manager.syncExternalTitle(typedSession.id, typedEvent.data.title)
        }
      })
      const offWorkspaceActivity = on.call(scope, 'workspace/session-activity', async (request: unknown, next: unknown) => {
        const sessionId = (request as { sessionId?: string })?.sessionId
        const rest = typeof next === 'function' ? await (next as () => Promise<readonly unknown[]>)() : []
        if (typeof sessionId === 'string' && manager.isRunning(sessionId)) {
          return [{ kind: 'turn' }, ...rest]
        }
        return rest
      })
      const stopSession = async (request: unknown): Promise<void> => {
        if (!isReady) await ready
        const typed = request as { sessionIds?: readonly unknown[]; sessionId?: unknown } | undefined
        const rawIds = Array.isArray(typed?.sessionIds)
          ? typed.sessionIds
          : (typeof typed?.sessionId === 'string' ? [typed.sessionId] : [])
        const ids = rawIds.filter((id): id is string => typeof id === 'string' && manager.isAcpOwned(id))
        await Promise.all(ids.map(id => manager.stopForArchive(id)))
      }
      const archiveSession = (request: unknown): void => {
        const sessionId = (request as { sessionId?: string })?.sessionId
        // Passive archives skip session-stop. Register the work and return to the workspace write queue,
        // deferring only the ownership check until persisted bindings have loaded.
        const register = (): void => {
          if (typeof sessionId !== 'string' || !manager.isAcpOwned(sessionId)) return
          void manager.stopForArchive(sessionId).catch(error => {
            scope.logger.warn(`acp-agents: could not stop archived session: ${error instanceof Error ? error.message : String(error)}`)
          })
        }
        if (isReady) register()
        else void ready.then(register)
      }
      const offWorkspaceStop = on.call(scope, 'workspace/session-stop', stopSession)
      const offWorkspaceArchived = on.call(scope, 'workspace/session-archived', archiveSession)
      const offWorkspaceUnarchiving = scope.on('workspace/session-unarchiving', async ({ sessionId }) => {
        await ready
        await manager.restoreAfterArchive(sessionId)
      })
      const offWorkspaceDeleted = scope.on('workspace/session-deleted', async ({ sessionIds }) => {
        await ready
        await Promise.all([
          manager.deleteSessions(sessionIds),
          store?.deleteSessions(sessionIds),
        ])
      })
      scope.effect(() => () => {
        offPreStep?.()
        offSessionEvent?.()
        offWorkspaceActivity?.()
        offWorkspaceStop?.()
        offWorkspaceArchived?.()
        offWorkspaceUnarchiving?.()
        offWorkspaceDeleted?.()
      }, 'acp-agents: native session hooks')
    }

    scope.effect(() => () => manager.dispose(), 'acp-agents: interactive sessions')
  })

  const overrides = createRunOverrides()
  const permissions = new DelegationPermissions(config.toolName === 'answer_acp_permission'
    ? 'answer_acp_request' : 'answer_acp_permission')
  const resolvePermission = (profile: (typeof config.profiles)[number]) => settingsStore.delegationPermissionOf(profile)
  const store = config.maxDepth === 0 ? undefined : openActivityStore(ctx, config.toolName)
  const isDelegableAgent = (scope: unknown): boolean =>
    typeof scope === 'object'
    && scope !== null
    && 'session' in scope
    && canDelegate(scope as Agent, config.maxDepth)

  const registeredProviders = new Map<string, () => void>()
  let toolIdsKey = ''
  let disposeTool: (() => void) | undefined
  let disposed = false

  const syncDelegation = (): void => {
    if (disposed) return
    const active = settingsStore.activeProfiles()
    const activeIds = new Set(active.map(profile => profile.id))

    for (const [id, dispose] of [...registeredProviders]) {
      if (!activeIds.has(id)) {
        registeredProviders.delete(id)
        try { dispose() } catch { /* provider already unregistered */ }
      }
    }
    for (const profile of active) {
      if (registeredProviders.has(profile.id)) continue
      const dispose = ctx.subagents.registerProvider(
        createProvider(
          ctx,
          profile,
          config,
          overrides,
          resolvePermission,
          () => settingsStore.activeProfile(profile.id),
          () => settingsStore.globalMcpServers(),
          permissions,
          settingsReady,
        ),
      )
      registeredProviders.set(profile.id, typeof dispose === 'function' ? dispose : () => {})
    }

    const canExposeTool = settingsStore.delegationEnabled() && config.maxDepth > 0 && store !== undefined
    const nextToolIdsKey = canExposeTool ? active.map(profile => profile.id).join('\0') : ''
    if (nextToolIdsKey === toolIdsKey) return
    toolIdsKey = nextToolIdsKey
    try { disposeTool?.() } catch { /* inclusion already removed */ }
    disposeTool = undefined
    if (!canExposeTool || active.length === 0) return
    const tool = createTool(
      ctx,
      config,
      overrides,
      store.publish,
      () => settingsStore.activeProfiles(),
      () => settingsStore.delegationEnabled(),
      settingsReady,
    )
    const registry: Pick<ToolRegistry, 'get' | 'getAll'> = {
      get: (name, scope) => (
        settingsStore.delegationEnabled()
        && name === tool.name
        && (scope === undefined || isDelegableAgent(scope))
          ? tool
          : undefined
      ),
      getAll: (scope) => (
        settingsStore.delegationEnabled()
        && (scope === undefined || isDelegableAgent(scope))
          ? [tool]
          : []
      ),
    }
    const remove = ctx.tools.include(registry)
    disposeTool = typeof remove === 'function' ? remove : undefined
  }

  syncDelegation()
  void settingsReady.then(() => {
    if (disposed) return
    // Warn only after stored custom profiles and delegation overrides have hydrated.
    if (settingsStore.delegationEnabled()) {
      if (settingsStore.activeProfiles().length === 0) {
        ctx.logger.warn(`acp-agents: no profiles configured; the ${config.toolName} tool is not registered`)
      } else if (config.maxDepth === 0) {
        ctx.logger.warn(`acp-agents: maxDepth is 0; the ${config.toolName} tool is not registered`)
      }
    }
    syncDelegation()
  }, error => {
    ctx.logger.warn(`acp-agents: runtime settings failed to initialize: ${error instanceof Error ? error.message : String(error)}`)
  })
  const unsubscribeDelegation = settingsStore.subscribe(syncDelegation)
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      disposed = true
      permissions.dispose()
      unsubscribeDelegation()
      try { disposeTool?.() } catch { /* ignore */ }
      disposeTool = undefined
      for (const dispose of registeredProviders.values()) {
        try { dispose() } catch { /* ignore */ }
      }
      registeredProviders.clear()
    }, 'acp-agents: dynamic delegation registry')
  }
}
