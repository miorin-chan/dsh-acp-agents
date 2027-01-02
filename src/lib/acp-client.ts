/**
 * `@miorin/acp-client` core and Node runtime, bundled once into `lib/acp-client.js`
 * so every Host module shares one runtime instance and error hierarchy.
 *
 * @module @miorin/dsh-acp-agents/acp-client
 */

import { readFileSync } from 'node:fs'
import { isRecord, type AcpClientInfo } from '@miorin/acp-client/core'

export * from '@miorin/acp-client/core'
export * from '@miorin/acp-client/node'

/** Read this plugin's version from `package.json`, failing fast if missing or invalid. */
export function packageVersion(url: string = import.meta.url): string {
  const rel = url.includes('/src/lib/') ? '../../package.json' : '../package.json'
  const packageUrl = new URL(rel, url)
  const raw = JSON.parse(readFileSync(packageUrl, 'utf8')) as unknown
  if (!isRecord(raw) || typeof raw.version !== 'string' || raw.version === '') {
    throw new Error(`Invalid package.json version at ${packageUrl.href}`)
  }
  return raw.version
}

export const CLIENT_VERSION = packageVersion()

export const DSH_ACP_CLIENT_INFO: AcpClientInfo = {
  name: '@miorin/dsh-acp-agents',
  title: 'DSH ACP Agents',
  version: CLIENT_VERSION,
}
