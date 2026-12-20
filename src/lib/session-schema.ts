/**
 * Zod schemas for persisted ACP interactive conversations and action requests.
 *
 * Uses the `acp_session` storage domain (`per-record`, `backup-and-skip`).
 *
 * @module @miorin/dsh-acp-agents/session-schema
 */

import { z } from 'zod'
import type { DomainSpec, DomainTableSpec } from '@deepseek-ai/dsh-storage-domain'
import { handoffLimits } from './session-handoff.js'
import { NATIVE_TARGET_ID, type AcpTakeover } from './session-protocol.js'

const configValue = z.union([z.string(), z.boolean()])

const choiceSchema = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().optional(),
})

const diffSchema = z.object({
  path: z.string(),
  oldText: z.string().nullable(),
  newText: z.string(),
})

const locationSchema = z.object({
  path: z.string(),
  line: z.number().int().optional(),
})

const usageSchema = z.object({
  used: z.number().optional(),
  size: z.number().optional(),
  cost: z.object({ amount: z.number(), currency: z.string() }).optional(),
})

const turnFields = {
  endedAt: z.number().optional(),
  stopReason: z.string().optional(),
  turnUsage: usageSchema.optional(),
}

const entrySchema = z.discriminatedUnion('kind', [
  z.object({
    id: z.string(),
    at: z.number(),
    kind: z.literal('user'),
    text: z.string(),
    steered: z.boolean().optional(),
    ...turnFields,
  }),
  z.object({
    id: z.string(),
    at: z.number(),
    kind: z.literal('wake'),
    source: z.string().min(1),
    trigger: z.string().optional(),
    summary: z.string(),
    ...turnFields,
  }),
  z.object({
    id: z.string(),
    at: z.number(),
    kind: z.literal('assistant'),
    text: z.string(),
    messageId: z.string().optional(),
    streaming: z.boolean(),
    truncated: z.boolean().optional(),
  }),
  z.object({
    id: z.string(),
    at: z.number(),
    kind: z.literal('thought'),
    text: z.string(),
    streaming: z.boolean(),
    truncated: z.boolean().optional(),
  }),
  z.object({
    id: z.string(),
    at: z.number(),
    kind: z.literal('tool'),
    toolCallId: z.string(),
    title: z.string(),
    toolKind: z.string().optional(),
    status: z.enum(['pending', 'in_progress', 'completed', 'failed']),
    command: z.string().optional(),
    output: z.string().optional(),
    exitCode: z.number().nullable().optional(),
    diffs: z.array(diffSchema).optional(),
    locations: z.array(locationSchema).optional(),
    rawInput: z.unknown().optional(),
    detail: z.string().optional(),
    truncated: z.boolean().optional(),
  }),
  z.object({
    id: z.string(),
    at: z.number(),
    kind: z.literal('plan'),
    entries: z.array(z.object({
      content: z.string(),
      status: z.string(),
      priority: z.string().optional(),
    })),
  }),
  z.object({
    id: z.string(),
    at: z.number(),
    kind: z.literal('permission'),
    requestId: z.string(),
    title: z.string(),
    toolKind: z.string().optional(),
    command: z.string().optional(),
    diffs: z.array(diffSchema).optional(),
    detail: z.string().optional(),
    options: z.array(z.object({
      optionId: z.string(),
      name: z.string(),
      kind: z.string(),
    })),
    status: z.enum(['pending', 'selected', 'cancelled']),
    selectedOptionId: z.string().optional(),
  }),
  z.object({
    id: z.string(),
    at: z.number(),
    kind: z.literal('notice'),
    code: z.enum(['restarted_new', 'restarted_resumed', 'cancelling', 'closed', 'interrupted']).optional(),
    message: z.string(),
  }),
  z.object({
    id: z.string(),
    at: z.number(),
    kind: z.literal('error'),
    code: z.string().optional(),
    message: z.string(),
  }),
])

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

export const transferLocale = z.enum(['en', 'zh', 'ja', 'de', 'es', 'fr', 'pt', 'ru'])
const selection = {
  workspaceId: z.string().min(1),
  workspacePath: z.string().min(1),
  level: z.enum(['brief', 'summary', 'detailed']),
  locale: transferLocale,
  revision: z.int().nonnegative(),
}
const takeoverSchema = z.strictObject({
  version: z.literal(1),
  phase: z.enum(['pending', 'complete']),
  historyVerified: z.literal(true).optional(),
  operationId: z.uuid(),
  targetId: z.string().regex(NATIVE_TARGET_ID),
  ...selection,
  createdAt: z.int().nonnegative(),
  previewDigest: z.string().regex(/^[0-9a-f]{64}$/),
}) satisfies z.ZodType<AcpTakeover>

const confirmation = { id: z.string().min(1), confirmed: z.literal(true) }
const review = {
  ...confirmation, ...selection,
  // Compare the echo with the Host projection. Never use browser input as native history.
  notice: z.string().min(1).max(2048),
  turns: z.array(z.unknown()).min(1).max(handoffLimits.detailed),
}
export const transferSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('takeover'), ...review }),
  z.strictObject({ mode: z.literal('copy'), ...review }),
  z.strictObject({ mode: z.literal('branch'), ...review, cutId: z.string().min(1) }),
  z.strictObject({ mode: z.enum(['retry', 'cancel']), ...confirmation, operationId: z.uuid() }),
])
export type TransferRequest = z.infer<typeof transferSchema>
export type RecoveryRequest = Extract<TransferRequest, { operationId: string }>
export type HandoffRequest = Exclude<TransferRequest, RecoveryRequest>
export type TakeoverInput = Extract<HandoffRequest, { mode: 'takeover' }>

const conversationSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  ownerToken: z.uuid().optional(),
  takeover: takeoverSchema.optional(),
  profileId: z.string().min(1),
  profileLabel: z.string().min(1),
  title: z.string(),
  titlePinned: z.boolean().optional(),
  cwd: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  status: z.enum(['starting', 'idle', 'running', 'error', 'closed']),
  acpSessionId: z.string().optional(),
  canLoadSession: z.boolean().optional(),
  canSteer: z.boolean().optional(),
  stopReason: z.string().optional(),
  lastError: z.string().optional(),
  entries: z.array(entrySchema),
  configOptions: z.array(configOptionSchema),
  usage: usageSchema.optional(),
})

/** One persisted ACP conversation. */
export type ConversationRecord = z.infer<typeof conversationSchema>

const conversationsTable: DomainTableSpec<string, ConversationRecord> = {
  valueSchema: conversationSchema,
}

/** The storage domain owned by interactive ACP sessions. */
export const conversationDomain = {
  name: 'acp_session',
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    conversations: conversationsTable,
  },
} as const satisfies DomainSpec

const owner = { id: z.string().min(1), ownerToken: z.uuid().optional() }

/** One Client action, validated before it reaches the session manager. */
export const actionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('create'),
    profileId: z.string().min(1),
    cwd: z.string().min(1),
    workspaceId: z.string().min(1).optional(),
    title: z.string().max(200).optional(),
    initialPrompt: z.string().min(1).max(200_000),
    stagedId: z.string().min(1).optional(),
  }),
  z.object({ action: z.literal('stage'), profileId: z.string().min(1), cwd: z.string().min(1) }),
  z.strictObject({ action: z.literal('stop_process'), id: z.uuid() }),
  z.object({ action: z.literal('unstage'), id: z.string().min(1).optional() }),
  z.object({ action: z.literal('stage_config'), id: z.string().min(1), optionId: z.string().min(1), value: configValue }),
  z.object({ action: z.literal('prompt'), ...owner, text: z.string().min(1).max(200_000) }),
  z.object({ action: z.literal('steer'), ...owner, text: z.string().min(1).max(200_000) }),
  z.object({ action: z.literal('cancel'), ...owner, force: z.boolean().optional() }),
  z.object({ action: z.literal('config'), ...owner, optionId: z.string().min(1), value: configValue }),
  z.object({ action: z.literal('permission'), ...owner, requestId: z.string().min(1), optionId: z.string().optional() }),
  z.object({ action: z.literal('disconnect'), ...owner }),
  z.object({ action: z.literal('restart'), ...owner, fresh: z.boolean().optional() }),
  z.object({ action: z.literal('rename'), ...owner, title: z.string().min(1).max(200) }),
  z.object({ action: z.literal('delete'), ...owner }),
])

/** A validated action request. */
export type ActionRequest = z.infer<typeof actionSchema>
