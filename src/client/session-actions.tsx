/**
 * Shared status labels and context-menu builders for ACP session bindings.
 *
 * @module @miorin/dsh-acp-agents/client/session-actions
 */

import {
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
  IconNewChatOutlineRegular,
  IconRefreshOutlineRegular,
  IconSendOutlineRegular,
  IconTrashOutlineRegular,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { AcpConversationSummary, AcpProcessView } from '../lib/session-protocol.js'
import type { SessionT } from './locale.js'

export function summaryDotState(conv: AcpConversationSummary): 'done' | 'warning' | 'ongoing' | 'error' | 'idle' {
  if (conv.released) return 'done'
  if (conv.pendingPermission) return 'warning'
  if (conv.status === 'running' || conv.status === 'starting') return 'ongoing'
  if (conv.status === 'error') return 'error'
  return 'idle'
}

export function runtimeSummaryText(conv: AcpConversationSummary, t: SessionT): string {
  if (conv.released) return t('takeover.complete')
  if (conv.status === 'starting') return conv.hasSession ? t('resuming') : t('creating')
  if (conv.live) return conv.canLoadSession === false ? t('runtimeLiveMemoryOnly') : t('runtimeLive')
  if (conv.hasSession) return conv.canLoadSession === false ? t('runtimeEnded') : t('runtimeSleeping')
  return t('runtimeUnstarted')
}

export function processStatusText(process: AcpProcessView, t: SessionT): string {
  switch (process.status) {
    case 'starting': return t('creating')
    case 'running': return t('working')
    case 'idle': return t('processIdle')
    case 'stopping': return t('processStopping')
  }
}

export interface ConversationActionMenuOptions {
  readonly conversation: AcpConversationSummary
  readonly process?: AcpProcessView
  readonly profileMissing: boolean
  readonly busy: boolean
  readonly sending: boolean
  readonly t: SessionT
}

/** Shared action menu entries for the native session header and activity hub. */
export function buildConversationActionItems({
  conversation,
  process,
  profileMissing,
  busy,
  sending,
  t,
}: ConversationActionMenuOptions): MenuEntry[] {
  const starting = conversation.status === 'starting'
  const canWake = !process && !conversation.live
    && !starting
    && !profileMissing
    && conversation.hasSession
    && conversation.canLoadSession !== false
  const canDisconnect = !!process || conversation.live || starting

  // The runtime label speaks for the conversation, like the composer dock; process rows keep their own wording.
  const metadata: MenuEntry[] = [
    { type: 'label', id: 'meta-cwd', text: conversation.cwd },
    { type: 'label', id: 'meta-runtime', text: runtimeSummaryText(conversation, t) },
  ]
  if (conversation.released) return metadata
  return [
    ...metadata,
    { id: 'rename', label: t('rename'), icon: <IconEditOutlineRegular size={14} /> },
    {
      id: 'release',
      label: t('takeover.action'),
      icon: <IconSendOutlineRegular size={14} />,
      disabled: busy || sending,
    },
    ...!profileMissing ? [{
      id: 'newSame',
      label: t('newSameConfig'),
      icon: <IconNewChatOutlineRegular size={14} />,
    }] : [],
    ...canWake || canDisconnect ? [{ type: 'separator' as const, id: 'sep-1' }] : [],
    ...canWake ? [{
      id: 'wake',
      label: t('wakeProcess'),
      icon: <IconRefreshOutlineRegular size={14} />,
      disabled: busy || sending,
    }] : [],
    ...canDisconnect ? [{
      id: 'disconnect',
      label: t('disconnectProcess'),
      icon: <IconCloseOutlineRegular size={14} />,
      disabled: busy || process?.status === 'stopping',
    }] : [],
    { type: 'separator', id: 'sep-2' },
    {
      id: 'delete',
      label: t('deleteConversation'),
      icon: <IconTrashOutlineRegular size={14} />,
      danger: true,
    },
  ]
}
