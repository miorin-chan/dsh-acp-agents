/**
 * On-demand tool-row chunk (`client.tool-row.js`) bundling `AcpToolRow` and its
 * stylesheet so startup `client.js` omits them until an `acp_tool` row mounts.
 *
 * @module @miorin/dsh-acp-agents/client/tool-row-chunk
 */

import toolRowCss from './styles/tool-row.css'

export { AcpToolRow } from './tool-row.js'
export const TOOL_ROW_STYLES = toolRowCss
