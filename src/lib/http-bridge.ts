/**
 * Re-exported `@miorin/dsh-http-bridge` helpers bundled into `lib/http-bridge.js`
 * so published `lib/*.js` modules carry no runtime devDependency imports.
 */

export {
  SSE_RESPONSE_HEADERS,
} from '@miorin/dsh-http-bridge'

export {
  noContentResponse as emptyResponse,
  jsonResponse,
  readJsonBody,
  registerFetchRoute,
  registerFetchRoutes,
} from '@miorin/dsh-http-bridge/host'

export {
  formatSseComment as encodeSseComment,
  formatSseFrame as encodeSseEvent,
} from '@miorin/dsh-http-bridge/sse'
