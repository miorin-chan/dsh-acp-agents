/**
 * Zod schemas for persisted ACP session bindings and action requests.
 *
 * Uses the `acp_session` storage domain (`version: 2`, `per-record`,
 * `backup-and-skip`). Transcript history lives exclusively inside the DSH
 * native `Session` log (`session-<uuid>`).
 *
 * @module @miorin/dsh-acp-agents/session-schema
 */

import { z } from 'zod'
import type { DomainSpec, DomainTableSpec } from '@deepseek-ai/dsh-storage-domain'
import { MAX_IMAGE_BASE64_LENGTH, NATIVE_TARGET_ID } from '../../session-protocol.js'

const configValue = z.union([z.string(), z.boolean()])
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=|[A-Za-z0-9+/][AQgw]==)$/

const promptAttachmentSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('image'),
    mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    data: z.string().min(1).max(MAX_IMAGE_BASE64_LENGTH).refine(
      value => value.length % 4 === 0 && CANONICAL_BASE64.test(value),
      { message: 'Image data must be canonical base64.' },
    ),
    name: z.string().min(1).max(500).optional(),
  }),
  z.object({
    type: z.literal('file'),
    name: z.string().min(1).max(500),
    path: z.string().min(1).max(4_096).optional(),
    uri: z.string().min(1).max(4_096).optional(),
    mimeType: z.string().min(1).max(200).optional(),
    text: z.string().max(200_000).optional(),
  }),
])

const choiceSchema = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().optional(),
})

const usageSchema = z.object({
  used: z.number().optional(),
  size: z.number().optional(),
  cost: z.object({ amount: z.number(), currency: z.string() }).optional(),
})

const planSchema = z.object({
  entries: z.array(z.object({
    content: z.string(),
    status: z.string(),
    priority: z.string().optional(),
  })),
  updatedAt: z.number().int().nonnegative(),
})

const configOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  category: z.string().optional(),
  type: z.enum(['select', 'boolean']),
  currentValue: configValue,
  options: z.array(choiceSchema).optional(),
  groups: z.array(z.object({
    group: z.string().optional(),
    name: z.string(),
    options: z.array(choiceSchema),
  })).optional(),
})

const modelChoice = {
  model: z.string().regex(/\S/u),
  effort: z.string().optional(),
}

const observedChoice = z.object({ id: z.string(), name: z.string() })
const observedCatalogSchema = z.object({
  models: z.array(observedChoice.extend({ group: z.string().optional() })),
  effortsByModel: z.record(z.string(), z.array(observedChoice)),
})
export type ObservedCatalogRecord = z.infer<typeof observedCatalogSchema>

const conversationSchema = z.object({
  id: z.string().min(1),
  lastUsed: z.object(modelChoice).optional(),
  modelConfigConflict: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  released: z.literal(true).optional(),
  handoffPrepared: z.literal(true).optional(),
  profileId: z.string().min(1),
  profileLabel: z.string().min(1),
  title: z.string(),
  titlePinned: z.boolean().optional(),
  cwd: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  status: z.enum(['starting', 'idle', 'running', 'error', 'closed', 'released']),
  acpSessionId: z.string().optional(),
  canLoadSession: z.boolean().optional(),
  canDeleteSession: z.boolean().optional(),
  canSteer: z.boolean().optional(),
  stopReason: z.string().optional(),
  lastError: z.string().optional(),
  configOptions: z.array(configOptionSchema),
  usage: usageSchema.optional(),
  releasedPressureTokens: z.number().int().nonnegative().optional(),
  plan: planSchema.optional(),
})

/** One persisted thin binding record linking a DSH native `Session` to an ACP session. */
export type ConversationRecord = z.infer<typeof conversationSchema>

const profilePreferenceSchema = z.object({
  model: z.string().min(1).optional(),
  effort: z.string().optional(),
})

/** Persisted per-profile interactive model and reasoning-effort preference. */
export type ProfilePreference = z.infer<typeof profilePreferenceSchema>

const conversationsTable: DomainTableSpec<string, ConversationRecord> = {
  valueSchema: conversationSchema,
}

const queuedPromptSchema = z.object({
  sessionId: z.string().min(1),
  profileId: z.string().min(1),
  remoteId: z.string().min(1).nullable(),
  position: z.number().int().nonnegative(),
  version: z.number().int().nonnegative(),
  text: z.string().max(200_000),
  attachments: z.array(promptAttachmentSchema).max(32).optional(),
  state: z.enum(['pending', 'sending']),
})

export type StoredPrompt = z.infer<typeof queuedPromptSchema>

const queuedPromptsTable: DomainTableSpec<string, StoredPrompt> = {
  valueSchema: queuedPromptSchema,
}

const preferencesTable: DomainTableSpec<string, ProfilePreference> = {
  valueSchema: profilePreferenceSchema,
}

const observedOptionsSchema = z.array(configOptionSchema)
export type ObservedOptionsRecord = z.infer<typeof observedOptionsSchema>

const heroPreferenceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('native') }),
  z.object({ kind: z.literal('acp'), profileId: z.string().min(1) }),
])
export type HeroPreferenceRecord = z.infer<typeof heroPreferenceSchema>

/** Large, temporary prompt bodies are kept out of frequently checkpointed binding records. */
export const conversationDomain = {
  name: 'acp_session',
  version: 2,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    conversations: conversationsTable,
    preferences: preferencesTable,
    observed_catalog: { valueSchema: observedCatalogSchema },
    observed_options: { valueSchema: observedOptionsSchema },
    ui_state: { valueSchema: heroPreferenceSchema },
    queued_prompts: queuedPromptsTable,
  },
} as const satisfies DomainSpec

const queuedTarget = { id: z.string().min(1), itemId: z.uuid(), version: z.number().int().nonnegative() }

/** One Client action, validated before it reaches the session manager. */
export const actionSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('create'),
    profileId: z.string().min(1),
    cwd: z.string().min(1),
    workspaceId: z.string().min(1).optional(),
    sessionId: z.string().regex(NATIVE_TARGET_ID).optional(),
    title: z.string().max(200).optional(),
    initialPrompt: z.string().max(200_000),
    attachments: z.array(promptAttachmentSchema).max(32).optional(),
    stagedId: z.string().min(1).optional(),
    preferredOptions: z.record(z.string().min(1), configValue).optional(),
  }),
  z.strictObject({
    action: z.literal('attach_external'),
    profileId: z.string().min(1),
    sessionId: z.string().min(1),
    cwd: z.string().min(1),
    workspaceId: z.string().min(1).optional(),
    title: z.string().max(200).optional(),
  }),
  z.strictObject({
    action: z.literal('stage'),
    profileId: z.string().min(1),
    cwd: z.string().min(1),
    preferredOptions: z.record(z.string().min(1), configValue).optional(),
  }),
  z.strictObject({ action: z.literal('hero_select'), target: heroPreferenceSchema }),
  z.strictObject({ action: z.literal('profile_config'), profileId: z.string().min(1), optionId: z.string().min(1), value: configValue }),
  z.strictObject({ action: z.literal('profile_model'), profileId: z.string().min(1), ...modelChoice }),
  z.strictObject({ action: z.literal('stop_process'), id: z.uuid() }),
  z.strictObject({ action: z.literal('unstage'), id: z.string().min(1).optional() }),
  z.strictObject({ action: z.literal('stage_config'), id: z.string().min(1), optionId: z.string().min(1), value: configValue }),
  z.strictObject({ action: z.literal('stage_config_model'), id: z.string().min(1), ...modelChoice }),
  z.strictObject({ action: z.literal('config_model'), id: z.string().min(1), ...modelChoice }),
  z.strictObject({ action: z.literal('stage_config_confirm'), id: z.string().min(1) }),
  z.strictObject({ action: z.literal('config_confirm'), id: z.string().min(1) }),
  z.strictObject({
    action: z.literal('prompt'),
    id: z.string().min(1),
    text: z.string().max(200_000),
    attachments: z.array(promptAttachmentSchema).max(32).optional(),
  }),
  z.strictObject({
    action: z.literal('steer'),
    id: z.string().min(1),
    text: z.string().max(200_000),
    attachments: z.array(promptAttachmentSchema).max(32).optional(),
  }),
  z.strictObject({
    action: z.literal('enqueue'),
    id: z.string().min(1),
    itemId: z.uuid(),
    profileId: z.string().min(1),
    remoteId: z.string().min(1).nullable(),
    text: z.string().max(200_000),
    attachments: z.array(promptAttachmentSchema).max(32).optional(),
  }),
  z.strictObject({ action: z.literal('queue_edit'), ...queuedTarget, text: z.string().max(200_000) }),
  z.strictObject({ action: z.literal('queue_remove'), ...queuedTarget }),
  z.strictObject({ action: z.literal('queue_send'), ...queuedTarget, mode: z.enum(['prompt', 'steer']) }),
  z.strictObject({ action: z.literal('cancel'), id: z.string().min(1), force: z.boolean().optional() }),
  z.strictObject({ action: z.literal('config'), id: z.string().min(1), optionId: z.string().min(1), value: configValue }),
  z.strictObject({ action: z.literal('permission'), id: z.string().min(1), requestId: z.string().min(1), optionId: z.string().optional() }),
  z.strictObject({
    action: z.literal('question'),
    id: z.string().min(1),
    requestId: z.string().min(1),
    outcome: z.enum(['accept', 'decline']),
    answers: z.array(z.strictObject({
      id: z.string().min(1),
      selected: z.array(z.string()),
      custom: z.string().max(100_000).optional(),
    })).max(100).optional(),
  }),
  z.strictObject({ action: z.literal('disconnect'), id: z.string().min(1) }),
  z.strictObject({ action: z.literal('restart'), id: z.string().min(1) }),
  z.strictObject({ action: z.literal('rename'), id: z.string().min(1), title: z.string().min(1).max(200) }),
  z.strictObject({
    action: z.literal('release'),
    id: z.string().min(1),
    confirmedDeleteId: z.string().regex(/\S/u).nullable(),
    confirmedQueue: z.uuid().optional(),
    force: z.boolean().optional(),
  }),
]).superRefine((req, ctx) => {
  if (req.action === 'create') {
    if (req.initialPrompt.trim().length === 0 && (req.attachments?.length ?? 0) === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['initialPrompt'],
        message: 'initialPrompt or attachments is required',
      })
    }
  } else if (req.action === 'prompt' || req.action === 'steer' || req.action === 'enqueue') {
    if (req.text.trim().length === 0 && (req.attachments?.length ?? 0) === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['text'],
        message: 'text or attachments is required',
      })
    }
  }
})

/** A validated action request. */
export type ActionRequest = z.infer<typeof actionSchema>
