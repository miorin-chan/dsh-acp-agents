/**
 * Client-side validation and base64 encoding for ACP prompt attachments.
 *
 * @module @miorin/dsh-acp-agents/client/draft-attachments
 */

import type {
  ComposerAttachment,
  DraftFileUploads,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  MAX_IMAGE_BASE64_LENGTH,
  type AcpPromptAttachment,
} from '../lib/session-protocol.js'
import type { ConversationT, SessionT } from './locale.js'

const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

type ImageMediaType = Extract<AcpPromptAttachment, { readonly type: 'image' }>['mediaType']

function base64OfFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result
      if (typeof result !== 'string') {
        reject(new Error('Image read produced unexpected result'))
        return
      }
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.onerror = () => {
      reject(reader.error ?? new Error('Failed to read image attachment'))
    }
    reader.readAsDataURL(file)
  })
}

export async function encodeAttachments(
  attachments: readonly ComposerAttachment[],
  uploads: DraftFileUploads,
  t: SessionT,
): Promise<readonly AcpPromptAttachment[]> {
  if (attachments.length === 0) return []
  // Base64 turns every 3 bytes into 4 characters. Check before reading, since the Host refuses a larger image.
  if (attachments.some(({ kind, file }) => kind === 'image' && Math.ceil(file.size / 3) * 4 > MAX_IMAGE_BASE64_LENGTH)) {
    throw new Error(t('imageTooLarge', { size: Math.floor(MAX_IMAGE_BASE64_LENGTH / 4 * 3 / 1_000_000) }))
  }
  return Promise.all(attachments.map(async (attachment): Promise<AcpPromptAttachment> => {
    if (attachment.kind === 'image') {
      if (!IMAGE_MEDIA_TYPES.has(attachment.file.type)) {
        throw new Error(t('imageUnsupported'))
      }
      const data = await base64OfFile(attachment.file)
      return {
        type: 'image',
        mediaType: attachment.file.type as ImageMediaType,
        data,
        ...(attachment.file.name !== '' ? { name: attachment.file.name } : {}),
      }
    }
    const upload = uploads[attachment.id]
    const uploadFile = upload !== undefined && 'file' in upload
      ? (upload.file as { readonly path?: unknown; readonly uri?: unknown; readonly name?: unknown; readonly mimeType?: unknown })
      : undefined
    const filePath = typeof (attachment.file as File & { readonly path?: unknown }).path === 'string'
      && (attachment.file as File & { readonly path: string }).path !== ''
      ? (attachment.file as File & { readonly path: string }).path
      : (typeof uploadFile?.path === 'string' && uploadFile.path !== '' ? uploadFile.path : undefined)
    const fileUri = typeof uploadFile?.uri === 'string' && uploadFile.uri !== '' ? uploadFile.uri : undefined
    const fileName = attachment.file.name !== ''
      ? attachment.file.name
      : (typeof uploadFile?.name === 'string' && uploadFile.name !== '' ? uploadFile.name : 'file')
    const mimeType = attachment.file.type !== ''
      ? attachment.file.type
      : (typeof uploadFile?.mimeType === 'string' && uploadFile.mimeType !== '' ? uploadFile.mimeType : undefined)
    return {
      type: 'file',
      name: fileName,
      ...(filePath !== undefined ? { path: filePath } : {}),
      ...(fileUri !== undefined ? { uri: fileUri } : {}),
      ...(mimeType !== undefined ? { mimeType } : {}),
    }
  }))
}

export function uploadsPendingText(
  attachments: readonly ComposerAttachment[],
  uploads: DraftFileUploads,
  tConv: ConversationT,
): string | undefined {
  // ACP image attachments are encoded locally from `attachment.file` as base64
  // and do not depend on Host file-upload receipts.
  const fileAttachments = attachments.filter(attachment => attachment.kind === 'file')
  const pending = fileAttachments.some(attachment => uploads[attachment.id]?.status !== 'ready')
  if (!pending) return undefined
  const failed = fileAttachments
    .map(attachment => uploads[attachment.id])
    .find(upload => upload?.status === 'error')
  if (failed?.status === 'error') {
    return failed.message !== '' ? failed.message : tConv('file.uploadFailed')
  }
  return tConv('file.stillUploading')
}
