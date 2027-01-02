import { singleLineTitle, type AcpActivity, type AcpActivityTerminalState } from '@miorin/acp-client/core'

export { singleLineTitle }
export type TerminalState = AcpActivityTerminalState

export interface ActivityRow {
  readonly id: string
  readonly title: string
  readonly profile: string
  /** Original task text, before delegation constraints. Older history may omit it. */
  readonly prompt?: string
  /** DSH assigns the catalog name when startup succeeds. Older records can omit it. */
  readonly agentName?: string
  readonly model?: string
  readonly startedAt: number
  readonly endedAt?: number
  readonly state: 'starting' | 'running' | 'awaitingApproval' | TerminalState
  readonly currentTool?: string
  readonly toolCalls: number
}

export type PublishActivity = (sessionId: string, row: ActivityRow) => void

/** Each tool invocation owns its clock and only publishes allowlisted display fields. */
export function startActivity(initial: Pick<ActivityRow, 'id' | 'title' | 'profile'> & { prompt: string }, publish: (row: ActivityRow) => void) {
  let row: ActivityRow = { ...initial, startedAt: Date.now(), state: 'starting', toolCalls: 0 }
  publish(row)
  return {
    published(agentName: string) {
      row = { ...row, state: row.state === 'starting' ? 'running' : row.state, agentName }
      publish(row)
    },
    running(update: AcpActivity) {
      if (row.endedAt !== undefined) return
      row = {
        ...row, state: update.awaitingApproval ? 'awaitingApproval' : 'running', model: update.model,
        currentTool: update.currentTool, toolCalls: update.toolCalls,
      }
      publish(row)
    },
    finish(state: TerminalState) {
      if (row.endedAt !== undefined) return
      row = { ...row, state, endedAt: Math.max(row.startedAt, Date.now()), currentTool: undefined }
      publish(row)
    },
  }
}
