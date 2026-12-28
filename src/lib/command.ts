/**
 * Per-profile slash commands for `dsh-acp-agents`.
 *
 * Web composer claims and standalone host commands share one handler for
 * `/acp-<profile.id> <task>`. Each command
 * starts a background (`delivery: 'parent'`) delegation through the shared
 * lifecycle module, using the profile's defaults without creating a model
 * message or changing the active agent.
 *
 * @module @miorin/dsh-acp-agents/command
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-settings'
import type enLocale from '../../locale/en.json'
import { AcpError, safeDiagnostic, startupCleanupDiagnostic } from './acp.js'
import { singleLineTitle, type PublishActivity } from './activity.js'
import type { AcpAgentsConfig, ProfileConfig } from './config.js'
import { resolveTimeoutMs } from './deadline.js'
import { DelegationStartError, delegationDepth, runAcpDelegation } from './delegation.js'
import type { AcpRunOverrides } from './provider.js'
import { mountCommandRoute } from './command-route.js'

export type CommandLocaleMessages = typeof enLocale.command
export type CommandLocale = 'en' | 'zh' | 'ja' | 'de' | 'es' | 'fr' | 'pt' | 'ru'

const LOCALE_ENTRY = 'locale'
const MAX_TITLE_CHARS = 80
const SUPPORTED_LOCALES: readonly CommandLocale[] = ['en', 'zh', 'ja', 'de', 'es', 'fr', 'pt', 'ru']

/** Prefix applied to every per-profile slash command name. */
export const COMMAND_PREFIX = 'acp-'

/** Return the registered slash command name (without leading `/`) for a profile id. */
export function profileCommandName(profileId: string): string {
  return `${COMMAND_PREFIX}${profileId}`
}

const FALLBACK_MESSAGES: CommandLocaleMessages = {
  description: 'Delegate one background task to ACP {profile}',
  hint: '<task>',
  usage: 'Usage: {command} {hint}',
  empty: 'Provide a task for {profile}. {usage}',
  noAttachments: '{command} does not accept attachments. {usage}',
  started: 'Started ACP {profile} as {agent}. Its answer arrives as a completion notice.',
  context: 'The user started ACP {profile} as {agent} with {command}.\n\nDelegated task:\n{task}',
  contextSummary: 'Started ACP {profile} as {agent} via {command}',
  depth: '{command} is unavailable at delegation depth {depth}; maxDepth is {maxDepth}.',
  option: '{command} does not support {option}. Remove it or ask the agent to use {tool}.',
  failure: 'Could not start {profile}. Check the DSH log for details.',
  spawn: 'Could not launch {profile}. Check the executable, its permissions and the working directory.',
  session: 'Could not open an ACP session with {profile}. Check your sign-in and ACP support.',
  configuration: 'Could not configure {profile}. Check the model, reasoning effort and session options.',
  cancelled: 'Startup cancelled for {profile}.',
  timeout: '{profile} did not start within {timeoutMs} ms. Check the timeout setting.',
  cleanup: 'The process may still be running. Check before retrying.',
}

interface TemplateVars {
  readonly profile: string
  readonly command: string
  readonly hint?: string
  readonly usage?: string
  readonly agent?: string
  readonly task?: string
  readonly depth?: string
  readonly maxDepth?: string
  readonly tool?: string
  readonly option?: string
  readonly timeoutMs?: string
}

const localeCache = new Map<CommandLocale, CommandLocaleMessages>()

function isCommandMessages(value: unknown): value is CommandLocaleMessages {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (Object.keys(FALLBACK_MESSAGES) as (keyof CommandLocaleMessages)[])
    .every((key) => typeof record[key] === 'string' && record[key] !== '')
}

function readLocaleFile(locale: CommandLocale): CommandLocaleMessages | undefined {
  if (!import.meta.url.startsWith('file:')) return undefined
  for (const relativePath of [`../locale/${locale}.json`, `../../locale/${locale}.json`]) {
    try {
      const raw = JSON.parse(readFileSync(new URL(relativePath, import.meta.url), 'utf8')) as unknown
      if (raw !== null && typeof raw === 'object' && 'command' in raw && isCommandMessages(raw.command)) {
        return raw.command
      }
    } catch {
      // Try the next candidate path or fall back to English.
    }
  }
  return undefined
}

/** Match a language or its base tag, falling back to English. */
export function resolveCommandLocale(preference: unknown): CommandLocale {
  const language = typeof preference === 'string' ? preference.toLowerCase().split('-')[0] : undefined
  if (language !== undefined && (SUPPORTED_LOCALES as readonly string[]).includes(language)) {
    return language as CommandLocale
  }
  return 'en'
}

/** Load localized command copy from `locale/*.json`, falling back to English. */
export function commandMessages(preference: unknown): CommandLocaleMessages {
  const locale = resolveCommandLocale(preference)
  const cached = localeCache.get(locale)
  if (cached !== undefined) return cached
  const loaded = readLocaleFile(locale)
    ?? (locale === 'en' ? FALLBACK_MESSAGES : readLocaleFile('en') ?? FALLBACK_MESSAGES)
  localeCache.set(locale, loaded)
  return loaded
}

/** Interpolate `{profile}`, `{agent}`, `{command}`, and contextual placeholders. */
export function formatTemplate(template: string, vars: TemplateVars): string {
  return template.replace(
    /\{(profile|agent|command|hint|usage|task|depth|maxDepth|tool|option|timeoutMs)\}/gu,
    (match, key: keyof TemplateVars) => vars[key] ?? match,
  )
}

/** Derive a single-line task title (at most 80 code points) from the first line of the task. */
export function commandTaskTitle(task: string, profileLabel: string): string {
  const firstLine = task.split(/\r\n|\r|\n|\u2028|\u2029/u, 1)[0] ?? ''
  const cleaned = singleLineTitle(firstLine)
  if (cleaned === '') return `ACP ${profileLabel}`
  const chars = Array.from(cleaned)
  if (chars.length <= MAX_TITLE_CHARS) return cleaned
  return chars.slice(0, MAX_TITLE_CHARS).join('').trimEnd()
}

function readLocale(ctx: Context): CommandLocale {
  try {
    const settings = typeof ctx.get === 'function' ? ctx.get('settings') : undefined
    const value = settings?.describe({ redactSecrets: true }).find((section) => section.ns === LOCALE_ENTRY)?.value
    const preference = typeof value === 'object' && value !== null && 'preference' in value ? value.preference : undefined
    return resolveCommandLocale(preference)
  } catch {
    return 'en'
  }
}

function startFailure(messages: CommandLocaleMessages, error: unknown): string {
  if (!(error instanceof DelegationStartError)) return messages.failure
  if (error.reason !== 'failed') return messages[error.reason]
  if (!(error.cause instanceof AcpError)) return messages.failure
  switch (error.cause.stage) {
    case 'spawn': return messages.spawn
    case 'configuration': return messages.configuration
    case 'initialize':
    case 'session': return messages.session
    default: return messages.failure
  }
}

/**
 * Durable attribution for the context notice a slash command injects when it
 * starts a background delegation. It tells the receiving Agent what the user
 * launched without waking an idle Agent.
 */
export interface AcpCommandContextSource {
  readonly kind: 'acp-command'
  readonly form: 'notice'
  /** One-line account shown on the collapsed context row. */
  readonly summary: string
  /** Slash command that started the delegation, including the leading slash. */
  readonly command: string
  /** Profile id, not its display label. */
  readonly profile: string
  /** DSH-assigned child name, when startup succeeded. */
  readonly agent?: string
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'acp-command': AcpCommandContextSource
  }
}

/** Mirrors `boundContextSummary` in `@deepseek-ai/dsh-llm` 0.2.2-rc.5 without a runtime dependency. */
const CONTEXT_SUMMARY_MAX_CHARS = 120

function boundContextSummary(summary: string): string {
  return summary.length <= CONTEXT_SUMMARY_MAX_CHARS
    ? summary
    : `${summary.slice(0, CONTEXT_SUMMARY_MAX_CHARS - 1)}…`
}

/**
 * Tell the receiving Agent that the user started a delegation, without waking
 * an idle driver. The notice lands in the next admitted step, normally the one
 * that also carries the child's completion notice.
 */
function announceStart(
  ctx: Context,
  agent: Agent,
  profile: ProfileConfig,
  command: string,
  task: string,
  agentName: string,
  messages: CommandLocaleMessages,
): void {
  const summary = boundContextSummary(formatTemplate(messages.contextSummary, {
    profile: profile.label,
    command,
    agent: agentName,
  }))
  const text = formatTemplate(messages.context, {
    profile: profile.label,
    command,
    agent: agentName,
    task,
  })
  const message: UserMessage = Object.freeze({
    id: randomUUID() as MessageId,
    role: 'user' as const,
    content: Object.freeze([{ type: 'text' as const, text }]),
    source: Object.freeze({
      kind: 'acp-command' as const,
      form: 'notice' as const,
      summary,
      command,
      profile: profile.id,
      agent: agentName,
    }),
  })
  try {
    agent.inject(message)
  } catch (error) {
    ctx.logger.warn(
      `acp-agents: could not inject the start notice for ${command}: `
        + `${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * Build one profile's slash command definition for a captured locale.
 */
export function createProfileCommand(
  ctx: Context,
  profile: ProfileConfig,
  config: AcpAgentsConfig,
  messages: CommandLocaleMessages,
  overrides?: AcpRunOverrides,
  publish?: PublishActivity,
) {
  const commandName = profileCommandName(profile.id)
  const command = `/${commandName}`
  const hint = formatTemplate(messages.hint, { profile: profile.label, command })
  const usage = formatTemplate(messages.usage, { profile: profile.label, command, hint })
  const baseVars: TemplateVars = { profile: profile.label, command, hint, usage }

  return {
    name: commandName,
    description: formatTemplate(messages.description, baseVars),
    input: { hint },
    // Activity and the start notice carry successful tasks. Rejections carry their own retry text.
    recordInput: false,
    async handler(invocation: Omit<CommandInvocation, 'commandId'> & { commandId?: string }): Promise<CommandResult> {
      if ((invocation.attachments?.length ?? 0) > 0) {
        return { kind: 'error', text: formatTemplate(messages.noAttachments, baseVars) }
      }
      const task = invocation.rawInput.trim()
      if (task === '') {
        return { kind: 'error', text: formatTemplate(messages.empty, baseVars) }
      }
      // Only the host registry issues a command id and records a retryable receipt.
      // The Web composer keeps the original draft on rejection.
      const reject = (text: string): CommandResult => ({
        kind: 'error', text: invocation.commandId === undefined ? text : `${text}\n\n${command} ${task}`,
      })
      const option = /^--(?:model|effort|wait|cwd)(?=$|[\s=])/u.exec(task)?.[0]
      if (option) {
        return reject(formatTemplate(messages.option, { ...baseVars, option, tool: config.toolName }))
      }
      const depth = delegationDepth(invocation.agent)
      if (depth >= config.maxDepth) {
        return reject(formatTemplate(messages.depth, {
          ...baseVars,
          depth: String(depth),
          maxDepth: String(config.maxDepth),
        }))
      }

      const title = commandTaskTitle(task, profile.label)
      const timeoutMs = resolveTimeoutMs(profile.timeoutMs, config.timeoutMs)
      try {
        const started = await runAcpDelegation(ctx, {
          parent: invocation.agent,
          profile,
          activityId: `command:${invocation.commandId ?? randomUUID()}`,
          title,
          prompt: task,
          ...timeoutMs === undefined ? {} : { timeoutMs },
          signal: invocation.signal,
          wait: false,
        }, { overrides, publish })
        announceStart(ctx, invocation.agent, profile, command, task, started.name, messages)
        return {
          kind: 'success',
          text: formatTemplate(messages.started, { ...baseVars, agent: started.name }),
        }
      } catch (error) {
        const failure = error instanceof DelegationStartError ? error : undefined
        const cleanup = failure?.cleanup ?? startupCleanupDiagnostic(error)
        if (cleanup || failure?.reason !== 'cancelled') {
          ctx.logger.warn(`acp-agents: ${command}: ${safeDiagnostic(error instanceof Error ? error.message : String(error))}`)
        }
        const text = formatTemplate(startFailure(messages, error), { ...baseVars, timeoutMs: timeoutMs?.toString() })
        return reject(cleanup ? `${text} ${messages.cleanup}` : text)
      }
    },
  }
}

/** Dynamic source of active ACP profiles for live command registration. */
export interface DynamicProfilesSource {
  readonly getProfiles: () => readonly ProfileConfig[]
  readonly subscribe?: (listener: () => void) => () => void
}

function registerBatch(
  scope: Context,
  profiles: readonly ProfileConfig[],
  config: AcpAgentsConfig,
  locale: CommandLocale,
  overrides?: AcpRunOverrides,
  publish?: PublishActivity,
): (() => void)[] {
  const messages = commandMessages(locale)
  const disposers: (() => void)[] = []
  for (const profile of profiles) {
    const commandName = profileCommandName(profile.id)
    try {
      disposers.push(scope.commands.register(
        createProfileCommand(scope, profile, config, messages, overrides, publish),
      ))
    } catch (error) {
      scope.logger.warn(
        `acp-agents: could not register slash command /${commandName}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return disposers
}

function disposeAll(scope: Context, disposers: readonly (() => void)[]): void {
  for (const dispose of disposers) {
    try {
      dispose()
    } catch (error) {
      scope.logger.warn(
        `acp-agents: could not unregister slash command: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
}

function commandSignature(profiles: readonly ProfileConfig[]): string {
  return profiles.map(profile => `${profile.id}:${profile.label}:${profile.permission}:${String(profile.timeoutMs ?? '')}`).join('\0')
}

/**
 * Web owns the only visible row when available. A standalone command registry
 * follows the Host locale and can be mounted before the Web runtime arrives.
 */
export function registerProfileCommands(
  ctx: Context,
  config: AcpAgentsConfig,
  overrides?: AcpRunOverrides,
  publish?: PublishActivity,
  profilesSource?: DynamicProfilesSource,
): void {
  const getProfiles = profilesSource?.getProfiles ?? (() => config.profiles)
  let web = false
  let syncHost: (() => void) | undefined
  ctx.inject(['webApp', 'connection', 'sessionController', 'agents'], browser => {
    browser.effect(() => {
      const close = mountCommandRoute(browser, config, (profile, language, invocation) =>
        createProfileCommand(browser, profile, config, commandMessages(language), overrides, publish).handler(invocation), getProfiles)
      web = true
      syncHost?.()
      return () => {
        web = false
        // During parent teardown the registry is also going away.
        queueMicrotask(() => syncHost?.())
        return close()
      }
    }, 'acp-agents: Web profile commands')
  })
  if (config.maxDepth === 0) return
  if (profilesSource === undefined && !config.profiles.length) return
  ctx.inject(['commands'], (scope) => {
    scope.effect(() => {
      let locale = readLocale(scope)
      let disposers: (() => void)[] = []
      let disposed = false
      let scheduled = false
      let lastSig = ''
      syncHost = () => {
        const current = getProfiles()
        lastSig = commandSignature(current)
        disposeAll(scope, disposers)
        disposers = web || current.length === 0 ? [] : registerBatch(scope, current, config, locale, overrides, publish)
      }
      syncHost()

      const unlistenProfiles = profilesSource?.subscribe?.(() => {
        if (disposed) return
        const nextSig = commandSignature(getProfiles())
        if (nextSig === lastSig) return
        syncHost?.()
      }) ?? (() => {})

      const unlisten = typeof scope.on === 'function'
        ? scope.on('settings/document-updated', (ns) => {
          if (ns !== LOCALE_ENTRY || disposed || scheduled) return
          scheduled = true
          // Settings emits from inside describe(). Read after that pass has finished.
          queueMicrotask(() => {
            scheduled = false
            if (disposed) return
            const nextLocale = readLocale(scope)
            if (nextLocale === locale) return
            locale = nextLocale
            syncHost?.()
          })
        })
        : () => {}

      return () => {
        disposed = true
        syncHost = undefined
        unlistenProfiles()
        unlisten()
        disposeAll(scope, disposers)
        disposers = []
      }
    }, 'acp-agents: profile commands')
  })
}
