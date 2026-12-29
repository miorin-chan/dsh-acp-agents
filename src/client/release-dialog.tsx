import {
  Button,
  IconTrashOutlineRegular,
  Modal,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { AcpConversationSummary } from '../lib/session-protocol.js'
import { releaseBlockers, remoteDeleteTarget, type AcpReleaseBlocker } from '../lib/release-policy.js'
import type { ConversationT, SessionLocaleKey, SessionT } from './locale.js'

const BLOCKER_LABEL: Record<AcpReleaseBlocker, SessionLocaleKey> = {
  starting: 'takeover.blockerStarting',
  running: 'takeover.blockerRunning',
  cancelling: 'takeover.blockerCancelling',
  'pending-permissions': 'takeover.blockerPendingPermissions',
  'pending-questions': 'takeover.blockerPendingQuestions',
  'queued-prompts': 'takeover.blockerQueuedPrompts',
  'request-in-flight': 'takeover.blockerRequestInFlight',
}

export interface ReleaseDialogProps {
  readonly conversation: AcpConversationSummary
  readonly showTitle: boolean
  readonly queuedPrompts?: number
  readonly requestInFlight?: boolean
  readonly submitting?: boolean | undefined
  readonly error?: string | undefined
  readonly onClose: () => void
  readonly onConfirm: (confirmedDeleteId: string | null, force: boolean) => void
  readonly t: SessionT
  readonly tConv: ConversationT
}

/** Blocker list derived from the same policy the Host release guard enforces. */
export function releaseBlockersForConversation(
  conversation: AcpConversationSummary,
  options: { readonly queuedPrompts?: number; readonly requestInFlight?: boolean } = {},
): AcpReleaseBlocker[] {
  return releaseBlockers({
    status: conversation.status,
    cancelling: conversation.cancelling,
    pendingPermissions: conversation.pendingPermissions?.length ?? (conversation.pendingPermission ? 1 : 0),
    pendingQuestions: conversation.pendingQuestions?.length ?? (conversation.pendingQuestion ? 1 : 0),
    queuedPrompts: options.queuedPrompts ?? 0,
    requestInFlight: options.requestInFlight ?? false,
  })
}

/** Confirmation surface shared by the header menu, hub menu, and read-only banners. */
export function ReleaseDialog({
  conversation,
  showTitle,
  queuedPrompts = 0,
  requestInFlight = false,
  submitting = false,
  error,
  onClose,
  onConfirm,
  t,
  tConv,
}: ReleaseDialogProps) {
  const confirmedDeleteId = remoteDeleteTarget(conversation)
  const blockers = releaseBlockersForConversation(conversation, { queuedPrompts, requestInFlight })
  const unsafe = blockers.length > 0
  const actionsDisabled = requestInFlight || submitting

  return (
    <Modal
      open
      onClose={() => { if (!submitting) onClose() }}
      title={t('takeover.confirmTitle')}
      {...showTitle ? { description: conversation.title } : {}}
      closeLabel={tConv('close')}
      footer={(
        <div className="acp-modal-footer">
          <Button variant="outline" size="sm" disabled={submitting} onClick={onClose}>{tConv('cancel')}</Button>
          {unsafe ? (
            <Button
              variant="outline"
              size="sm"
              data-acp-release-force=""
              disabled={actionsDisabled}
              onClick={() => onConfirm(confirmedDeleteId, true)}
            >
              {submitting ? t('working') : t('takeover.forceAction')}
            </Button>
          ) : (
            <Button
              variant="primary"
              size="sm"
              data-acp-release-confirm=""
              disabled={actionsDisabled}
              onClick={() => onConfirm(confirmedDeleteId, false)}
            >
              {submitting ? t('working') : t('takeover.confirmAction')}
            </Button>
          )}
        </div>
      )}
    >
      <div className="acp-release-dialog">
        <p>{t('takeover.confirmBody')}</p>
        {confirmedDeleteId !== null ? (
          <p className="acp-release-delete">
            <IconTrashOutlineRegular size={14} />
            <span>{t('takeover.deleteRemote')}</span>
          </p>
        ) : null}
        {unsafe ? (
          <div className="acp-release-blockers" role="alert">
            <p>{t('takeover.blockedLead')}</p>
            <ul>
              {blockers.map(blocker => (
                <li key={blocker}>{t(BLOCKER_LABEL[blocker])}</li>
              ))}
            </ul>
            <p>{t('takeover.forceHint')}</p>
          </div>
        ) : null}
        {error !== undefined && error !== '' ? (
          <div className="acp-release-error" role="alert">{error}</div>
        ) : null}
      </div>
    </Modal>
  )
}
