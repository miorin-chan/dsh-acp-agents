/**
 * On-demand interaction chunk (`client.interactions.js`) bundling approval
 * docks, question docks/reviews, Activity Hub review panels, takeover/rename
 * modals, `@miorin/dsh-interaction-ui`, and their stylesheets.
 *
 * @module @miorin/dsh-acp-agents/client/interactions-chunk
 */

import approvalDialogsCss from './styles/approval-dialogs.css'
import questionCss from './styles/question.css'

export { AcpApprovalDock, buildDiffLabels } from './approval-dock.js'
export { PermissionNotice, PermissionReview } from './permission-review.js'
export { AcpQuestionDock } from './question-dock.js'
export { QuestionNotice, QuestionReview } from './question-review-panel.js'
export { AcpSessionDialogs } from './session-dialogs.js'

export const INTERACTIONS_STYLES = `${approvalDialogsCss}\n${questionCss}\n`
