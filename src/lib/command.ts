/**
 * Per-profile slash commands for `dsh-acp-agents`.
 *
 * Registers one global host command (`/<profile.id> <task>`) per configured
 * ACP profile when the optional `commands` service is present. Each command
 * starts a background (`delivery: 'parent'`) delegation through the shared
 * lifecycle module, using the profile's defaults without creating a model
 * message or changing the active agent.
 *
 * @module @miorin/dsh-acp-agents/command
 */

import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { CommandDefinition, CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-settings'
import type enLocale from '../../locale/en.json'
import { singleLineTitle, type PublishActivity } from './activity.js'
import type { AcpAgentsConfig, ProfileConfig } from './config.js'
import { delegationDepth, runAcpDelegation } from './delegation.js'
import type { AcpRunOverrides } from './provider.js'

export type CommandLocaleMessages = typeof enLocale.command
export type CommandLocale = 'en' | 'zh' | 'ja' | 'de' | 'es' | 'fr' | 'pt' | 'ru'

const LOCALE_ENTRY = 'locale'
const MAX_TITLE_CHARS = 80
const SUPPORTED_LOCALES: readonly CommandLocale[] = ['en', 'zh', 'ja', 'de', 'es', 'fr', 'pt', 'ru']

/** Built-in and client command names that a profile id must never shadow. */
export const RESERVED_COMMAND_NAMES: ReadonlySet<string> = new Set([
  'goal',
  'plan',
  'feedback',
  'compact',
  'permission',
  'export',
  'model',
  'file',
])

const FALLBACK_MESSAGES: CommandLocaleMessages = {
  description: 'Delegate one background task to ACP {profile}',
  hint: '<task>',
  usage: 'Usage: {command} {hint}',
  empty: 'Provide a task for {profile}. {usage}',
  noAttachments: '{command} does not accept attachments. {usage}',
  started: 'Started ACP {profile} as {agent}. Its answer arrives as a completion notice.',
  depth: '{command} is unavailable at delegation depth {depth}; maxDepth is {maxDepth}.',
  failure: 'Could not start ACP {profile}: {reason}',
}

interface TemplateVars {
  readonly profile: string
  readonly command: string
  readonly hint?: string
  readonly usage?: string
  readonly agent?: string
  readonly depth?: string
  readonly maxDepth?: string
  readonly reason?: string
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
    /\{(profile|agent|command|hint|usage|depth|maxDepth|reason)\}/gu,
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

function formatStartFailureReason(profileId: string, error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const prefix = `ACP ${profileId} could not start: `
  return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw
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
): CommandDefinition {
  const command = `/${profile.id}`
  const hint = formatTemplate(messages.hint, { profile: profile.label, command })
  const usage = formatTemplate(messages.usage, { profile: profile.label, command, hint })
  const baseVars: TemplateVars = { profile: profile.label, command, hint, usage }

  return {
    name: profile.id,
    description: formatTemplate(messages.description, baseVars),
    input: { hint },
    async handler(invocation: CommandInvocation): Promise<CommandResult> {
      if ((invocation.attachments?.length ?? 0) > 0) {
        return { kind: 'error', text: formatTemplate(messages.noAttachments, baseVars) }
      }
      const task = invocation.rawInput.trim()
      if (task === '') {
        return { kind: 'error', text: formatTemplate(messages.empty, baseVars) }
      }
      const depth = delegationDepth(invocation.agent)
      if (depth >= config.maxDepth) {
        return {
          kind: 'error',
          text: formatTemplate(messages.depth, {
            ...baseVars,
            depth: String(depth),
            maxDepth: String(config.maxDepth),
          }),
        }
      }

      const title = commandTaskTitle(task, profile.label)
      try {
        const started = await runAcpDelegation(ctx, {
          parent: invocation.agent,
          profile,
          activityId: `command:${invocation.commandId}`,
          title,
          prompt: task,
          timeoutMs: profile.timeoutMs ?? config.timeoutMs,
          signal: invocation.signal,
          wait: false,
        }, { overrides, publish })
        return {
          kind: 'success',
          text: formatTemplate(messages.started, { ...baseVars, agent: started.name }),
        }
      } catch (error) {
        const reason = formatStartFailureReason(profile.id, error)
        return {
          kind: 'error',
          text: formatTemplate(messages.failure, { ...baseVars, reason }),
        }
      }
    },
  }
}

function registerBatch(
  scope: Context,
  config: AcpAgentsConfig,
  locale: CommandLocale,
  warnReserved: boolean,
  overrides?: AcpRunOverrides,
  publish?: PublishActivity,
): (() => void)[] {
  const messages = commandMessages(locale)
  const disposers: (() => void)[] = []
  for (const profile of config.profiles) {
    if (RESERVED_COMMAND_NAMES.has(profile.id)) {
      if (warnReserved) {
        scope.logger.warn(
          `acp-agents: skipping slash command /${profile.id} because "${profile.id}" is a reserved DSH command name`,
        )
      }
      continue
    }
    try {
      disposers.push(scope.commands.register(
        createProfileCommand(scope, profile, config, messages, overrides, publish),
      ))
    } catch (error) {
      scope.logger.warn(
        `acp-agents: could not register slash command /${profile.id}: ${error instanceof Error ? error.message : String(error)}`,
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

/**
 * Register per-profile slash commands whenever the optional `commands` service
 * is available, re-registering on `settings/document-updated` locale changes.
 */
export function registerProfileCommands(
  ctx: Context,
  config: AcpAgentsConfig,
  overrides?: AcpRunOverrides,
  publish?: PublishActivity,
): void {
  ctx.inject(['commands'], (scope) => {
    scope.effect(() => {
      let locale = readLocale(scope)
      let disposers = registerBatch(scope, config, locale, true, overrides, publish)
      let disposed = false
      let scheduled = false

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
            disposeAll(scope, disposers)
            disposers = registerBatch(scope, config, nextLocale, false, overrides, publish)
            locale = nextLocale
          })
        })
        : () => {}

      return () => {
        disposed = true
        unlisten()
        disposeAll(scope, disposers)
        disposers = []
      }
    }, 'acp-agents: profile commands')
  })
}
