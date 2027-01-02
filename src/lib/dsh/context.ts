/**
 * DSH workspace context seam for reading additional directory roots.
 *
 * @module @miorin/dsh-acp-agents/dsh/context
 */

import type { Context } from '@deepseek-ai/cordis'
import { normalizeAdditionalDirectories } from '../acp-client.js'

/** Read additional directory roots from DSH `workspaceRegistry.environments`, excluding `cwd`. */
export function readWorkspaceAdditionalDirectories(
  ctx: Pick<Context, 'get'>,
  cwd: string,
  workspaceId?: string,
): readonly string[] {
  const registry = (ctx as { get?: (name: string) => unknown }).get?.('workspaceRegistry') as {
    readonly get?: (id: string) => { readonly defaultEnvironmentId?: string } | undefined
    readonly list?: () => readonly { readonly defaultEnvironmentId?: string }[]
    readonly environments?: {
      readonly get?: (id: string) => { readonly resources?: readonly { readonly kind?: string; readonly path?: string }[] } | undefined
      readonly mainDirectory?: (id: string) => string
    }
  } | undefined
  if (registry?.environments?.get === undefined) return []
  let workspace = workspaceId !== undefined ? registry.get?.(workspaceId) : undefined
  if (workspace === undefined && typeof registry.list === 'function') {
    workspace = registry.list().find(entry => {
      if (typeof entry.defaultEnvironmentId !== 'string' || entry.defaultEnvironmentId === '') return false
      try {
        return registry.environments?.mainDirectory?.(entry.defaultEnvironmentId) === cwd
      } catch {
        return false
      }
    })
  }
  const envId = workspace?.defaultEnvironmentId
  if (typeof envId !== 'string' || envId === '') return []
  const env = registry.environments.get(envId)
  if (!Array.isArray(env?.resources)) return []
  const extras = env.resources.flatMap(resource =>
    resource.kind === 'dir' && typeof resource.path === 'string' && resource.path !== ''
      ? [resource.path]
      : [],
  )
  return normalizeAdditionalDirectories(extras, cwd)
}
