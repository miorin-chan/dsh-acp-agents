import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import type en from '../../locale/en.json'
import { buildHandoff, handoffLimits, type HandoffLevel } from './session-handoff.js'
import type { AcpConversationView } from './session-protocol.js'

export const handoffSchema = z.strictObject({
  confirmed: z.literal(true),
  id: z.string().min(1),
  revision: z.int().nonnegative(),
  level: z.enum(['brief', 'summary', 'detailed']),
  text: z.string().min(1).max(2 * handoffLimits.detailed),
  workspaceId: z.string().min(1),
  workspacePath: z.string().min(1),
})

type Handoff = z.infer<typeof handoffSchema>
type Result = { ok: true; id: SessionId; attached: boolean }
  | { ok: false; code: 'invalid-workspace' | 'stale-preview' | 'handoff-unavailable' }

// The first line is a fixed localized notice, never a path supplied by the browser.
const locales = new Map<string, typeof en.session>()
function previewMatches(view: AcpConversationView, { text, level, revision }: Handoff): boolean {
  if (view.revision !== revision) return false
  for (const locale of ['en', 'zh', 'ja', 'de', 'es', 'fr', 'pt', 'ru']) {
    const labels: typeof en.session = locales.get(locale)
      ?? JSON.parse(readFileSync(new URL(`../locale/${locale}.json`, import.meta.url), 'utf8')).session
    locales.set(locale, labels)
    if (!text.startsWith(`${labels.handoffSource}\n`)) continue
    const preview = buildHandoff(view, level, (key, params) =>
      labels[key].replace(/\{(\w+)\}/g, (_, name) => String(params?.[name])))
    return preview.text === text
  }
  return false
}

function nativeTitle(title: string): string {
  const name = title.replace(/\s+/g, ' ').trim()
  if (!name) return 'ACP'
  let result = 'ACP'
  for (const char of ` · ${name}`) {
    if (Buffer.byteLength(result + char) > 80) break
    result += char
  }
  return result.trim()
}

/** One closed import turn. Only the reviewed excerpt enters the assistant's inert text block. */
function history(view: AcpConversationView, level: HandoffLevel, text: string): SessionEvent[] {
  const time = Date.now()
  const messageId = () => randomUUID() as MessageId
  const { id, profileId, revision, updatedAt } = view
  const source = `ACP ${JSON.stringify({ id, profileId, revision, updatedAt, level })}`
  // Keep Markdown (including embedded code fences and remote images) literal in the transcript.
  const fence = '`'.repeat(Math.max(3, ...Array.from(text.matchAll(/`+/g), m => m[0].length + 1)))
  const position = { turn: 1, step: 1 }
  const events: SessionEvent[] = []
  const next = () => events.length as SessionSeq
  events.push({ seq: next(), time, type: 'turn/start', data: { turn: 1 } })
  events.push({ seq: next(), time, type: 'step/start', data: position })
  // The loop replaces this empty system head with the target's own prompt on continuation.
  events.push({ seq: next(), time, type: 'system/message', surfaceOp: 'append', data: { ...position,
    message: { id: messageId(), role: 'system', source: { kind: 'system-prompt' }, content: [] } } })
  events.push({ seq: next(), time, type: 'user/message', surfaceOp: 'append', data: {
    id: messageId(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: source }],
  } })
  events.push({ seq: next(), time, type: 'assistant/message', surfaceOp: 'append', data: { ...position,
    stream: [], message: { id: messageId(), role: 'assistant',
      source: { kind: 'model', provider: 'acp-handoff', model: 'acp-handoff' },
      content: [{ type: 'text', text: `${fence}text\n${text}\n${fence}` }] },
  } })
  events.push({ seq: next(), time, type: 'step/end', data: position })
  events.push({ seq: next(), time, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  events.push({ seq: next(), time, type: 'session/title', data: {
    title: nativeTitle(view.title), messageSeqs: [], source: { kind: 'user' },
  } })
  return events
}

export async function createNativeHandoff(ctx: Context, read: () => AcpConversationView | undefined,
  input: Handoff, signal: AbortSignal): Promise<Result> {
  const registry = ctx.get('workspaceRegistry')
  const agents = ctx.get('agents')
  if (!registry || !agents || !ctx.get('sessionPersistence')) return { ok: false, code: 'handoff-unavailable' }
  const workspaceId = input.workspaceId as Parameters<typeof registry.get>[0]
  const workspace = registry.get(workspaceId)
  if (!workspace || workspace.path !== input.workspacePath
    || await realpath(workspace.path).catch(() => null) !== workspace.path
    || !await stat(workspace.path).then(s => s.isDirectory(), () => false)
    || registry.get(workspaceId) !== workspace) return { ok: false, code: 'invalid-workspace' }

  const view = read()
  if (!view || view.id !== input.id || !previewMatches(view, input)) return { ok: false, code: 'stale-preview' }
  signal.throwIfAborted()
  const id = `session-${randomUUID()}` as SessionId
  const handle = await agents.create({ sessionId: id, meta: { cwd: workspace.path },
    seed: history(view, input.level, input.text), signal })
  try {
    await handle.dispose()
  } catch {
    // Creation published a durable seed. A teardown failure must not invite a second import.
    ctx.logger.warn(`acp-agents: could not release the new agent for ${id}`)
  }
  try {
    await workspace.attachSession(id)
    return { ok: true, id, attached: true }
  } catch {
    // Persistence has no rollback. Return the stored identity so opening it won't repeat the import.
    ctx.logger.warn(`acp-agents: stored ${id} but could not attach it to the workspace`)
    return { ok: true, id, attached: false }
  }
}
