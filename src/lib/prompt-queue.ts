/** Durable ACP follow-ups. A browser only requests mutations and observes the committed view. */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import { AcpError } from './acp-core.js'
import type { ActionRequest, ConversationRecord, StoredPrompt } from './session-schema.js'
import type { AcpQueuedPrompt } from './session-protocol.js'

type QueueTable = KvTable<string, StoredPrompt>
type QueueAction = Extract<ActionRequest, { itemId: string }>
type QueueTarget = Pick<ConversationRecord, 'id' | 'profileId' | 'acpSessionId'>
type Deliver = (item: StoredPrompt, mode: 'prompt' | 'steer') => Promise<void>

/** No RPC was sent. A dispatch claim can safely revert even if the configuration changed during a write. */
export class AcpModelConflictError extends AcpError {
  constructor(message: string) { super('configuration', message) }
}

interface SessionQueue {
  readonly rows: Map<string, StoredPrompt>
  readonly blocked: Set<string>
  revision: string
  sending?: string | undefined
}

export class AcpQueueStorageError extends AcpError {
  constructor(cause?: unknown) {
    super('session', 'Could not save the ACP queue. Check storage and try again.', { cause })
  }
}

export class AcpQueueChangedError extends AcpError {
  constructor(message = 'The queue changed. Review the current messages and try again.') {
    super('session', message)
  }
}

function changed(): never {
  throw new AcpQueueChangedError()
}

function matches(target: QueueTarget, row: StoredPrompt): boolean {
  return target.id === row.sessionId && target.profileId === row.profileId
    && (row.remoteId === null || row.remoteId === target.acpSessionId)
}

/** One write chain per conversation. A stalled agent cannot block another session's queue. */
export class AcpPromptQueue {
  private readonly queues = new Map<string, SessionQueue>()
  private readonly tails = new Map<string, Promise<void>>()
  private readonly reserved = new Set<string>()
  private table: QueueTable | undefined

  constructor(private readonly notify: (id: string) => void) {}

  attach(table: QueueTable, records: ReadonlyMap<string, ConversationRecord>): void {
    this.table = table
    this.queues.clear()
    for (const [itemId, row] of [...table.entries()].sort((a, b) => a[1].position - b[1].position)) {
      const owner = records.get(row.sessionId)
      if (owner === undefined) continue
      if (owner.released) {
        // The process may have stopped between committing a force handoff and cleaning up its queue.
        void table.delete(itemId).catch(() => {})
        continue
      }
      this.ensure(row.sessionId).rows.set(itemId, row)
    }
  }

  async detach(): Promise<void> {
    this.table = undefined
    await Promise.all(this.tails.values())
  }

  private ensure(id: string): SessionQueue {
    let queue = this.queues.get(id)
    if (!queue) {
      queue = { rows: new Map(), blocked: new Set(), revision: randomUUID() }
      this.queues.set(id, queue)
    }
    return queue
  }

  summary(id: string) {
    const queue = this.queues.get(id)
    return queue?.rows.size ? { count: queue.rows.size, revision: queue.revision } : undefined
  }

  view(id: string): AcpQueuedPrompt[] | undefined {
    const queue = this.queues.get(id)
    if (!queue?.rows.size) return undefined
    return Array.from(queue.rows, ([itemId, row]) => ({
      id: itemId, version: row.version, text: row.text,
      attachmentNames: row.attachments?.map(a => a.name || (a.type === 'image' ? a.mediaType : 'file')) ?? [],
      state: queue.sending === itemId ? 'sending' : row.state === 'sending' ? 'review'
        : queue.blocked.has(itemId) ? 'blocked' : 'pending',
    }))
  }

  private publish(id: string, queue: SessionQueue): void {
    if (queue.rows.size === 0) this.queues.delete(id)
    else queue.revision = randomUUID()
    this.notify(id)
  }

  busy(id: string): boolean { return this.tails.has(id) }

  private serialize(id: string, run: (table: QueueTable) => Promise<void>): Promise<void> {
    const result = (this.tails.get(id) ?? Promise.resolve()).then(() => {
      if (!this.table) throw new AcpQueueStorageError()
      return run(this.table)
    })
    const done = (): void => { if (this.tails.get(id) === tail) this.tails.delete(id) }
    const tail = result.then(done, done)
    this.tails.set(id, tail)
    return result
  }

  private async save(table: QueueTable, itemId: string, row?: StoredPrompt): Promise<void> {
    try {
      if (row) await table.put(itemId, row)
      else await table.delete(itemId)
    } catch (error) {
      throw new AcpQueueStorageError(error)
    }
  }

  act(
    request: QueueAction,
    getTarget: () => ConversationRecord,
    prepare: () => Promise<void>,
    deliver: Deliver,
    canSendIdle?: (target: ConversationRecord) => boolean,
  ): Promise<void> {
    const { id, itemId } = request
    return this.serialize(id, async table => {
      const target = getTarget()
      const queue = this.queues.get(id)
      const item = queue?.rows.get(itemId)
      if (request.action === 'enqueue') {
        if (target.profileId !== request.profileId || (request.remoteId !== null && request.remoteId !== target.acpSessionId)) {
          throw new AcpQueueChangedError('The ACP session changed. Review the recipient and try again.')
        }
        if (item) {
          if (!matches(target, item) || item.text !== request.text.trim() || !isDeepStrictEqual(item.attachments, request.attachments)) changed()
          return
        }
        if (this.reserved.has(itemId) || table.get(itemId)) changed()
        let enqueueTarget = target
        if (target.status !== 'running' && target.status !== 'starting') {
          if (queue?.rows.size || canSendIdle?.(target) !== true) {
            throw new AcpQueueChangedError('The turn has ended. Review your draft and send again.')
          }
          await prepare()
          const latest = getTarget()
          if (latest.profileId !== request.profileId || (request.remoteId !== null && request.remoteId !== latest.acpSessionId)) {
            changed()
          }
          if (latest.status !== 'running' && latest.status !== 'starting') {
            if (this.queues.get(id)?.rows.size || !canSendIdle(latest)) changed()
            const transientRow: StoredPrompt = {
              sessionId: id, profileId: latest.profileId, remoteId: latest.acpSessionId ?? null,
              position: 0, version: 0, state: 'pending',
              text: request.text.trim(), ...request.attachments ? { attachments: request.attachments } : {},
            }
            await deliver(transientRow, 'prompt')
            return
          }
          enqueueTarget = latest
        }
        const activeQueue = this.queues.get(id)
        const previous = activeQueue ? [...activeQueue.rows.values()].at(-1) : undefined
        const row: StoredPrompt = {
          sessionId: id, profileId: enqueueTarget.profileId, remoteId: enqueueTarget.acpSessionId ?? null,
          position: (previous?.position ?? 0) + 1, version: 0, state: 'pending',
          text: request.text.trim(), ...request.attachments ? { attachments: request.attachments } : {},
        }
        this.reserved.add(itemId)
        try { await this.save(table, itemId, row) } finally { this.reserved.delete(itemId) }
        const current = this.ensure(id)
        current.rows.set(itemId, row)
        this.publish(id, current)
        return
      }
      if (!queue || !item || item.version !== request.version) changed()
      if (request.action === 'queue_send') {
        if (!matches(target, item)) changed()
        if (request.mode === 'steer' && (item.state !== 'pending' || queue.blocked.has(itemId))) changed()
        await prepare()
        if (!matches(getTarget(), item)) changed()
        await this.dispatch(table, queue, itemId, item, request.mode, deliver)
        return
      }
      if (request.action === 'queue_edit') {
        const text = request.text.trim()
        if (!text && !item.attachments?.length) throw new AcpError('prompt', 'A queued prompt cannot be empty.')
        const edited = { ...item, text, version: item.version + 1 }
        await this.save(table, itemId, edited)
        queue.rows.set(itemId, edited)
      } else {
        await this.save(table, itemId)
        queue.rows.delete(itemId)
        queue.blocked.delete(itemId)
      }
      this.publish(id, queue)
    })
  }

  /** Called once by the completed turn, including when no browser is connected. */
  advance(target: QueueTarget, ready: () => boolean, deliver: Deliver): Promise<void> {
    const id = target.id
    if (!this.queues.has(id) && !this.busy(id)) return Promise.resolve()
    return this.serialize(id, async table => {
      const queue = this.queues.get(id)
      const head = queue?.rows.entries().next().value
      if (!queue || !head || !ready()) return
      const [itemId, item] = head
      if (item.state !== 'pending' || queue.blocked.has(itemId) || !matches(target, item)) return
      await this.dispatch(table, queue, itemId, item, 'prompt', deliver)
    })
  }

  private async dispatch(table: QueueTable, queue: SessionQueue, itemId: string, item: StoredPrompt, mode: 'prompt' | 'steer', deliver: Deliver): Promise<void> {
    // A crash between remote admission and local removal leaves a visible, non-replaying row.
    const claimed: StoredPrompt = { ...item, state: 'sending', version: item.version + 1 }
    try {
      await this.save(table, itemId, claimed)
    } catch (error) {
      queue.blocked.add(itemId)
      this.publish(item.sessionId, queue)
      throw error
    }
    queue.blocked.delete(itemId)
    queue.rows.set(itemId, claimed)
    queue.sending = itemId
    this.publish(item.sessionId, queue)
    try {
      try {
        await deliver(claimed, mode)
      } catch (error) {
        if (error instanceof AcpModelConflictError) {
          await this.save(table, itemId, item)
          queue.rows.set(itemId, item)
        }
        throw error
      }
      await this.save(table, itemId)
      queue.rows.delete(itemId)
    } finally {
      queue.sending = undefined
      this.publish(item.sessionId, queue)
    }
  }

  /** Only called after durable release. The release record also fences recovery after a crash. */
  async discard(id: string): Promise<void> {
    if (!this.queues.has(id) && !this.busy(id)) return
    await this.serialize(id, async table => {
      const queue = this.queues.get(id)
      if (!queue) return
      this.queues.delete(id)
      for (const itemId of queue.rows.keys()) await table.delete(itemId)
    })
  }
}
