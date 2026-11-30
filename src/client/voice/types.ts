/**
 * Minimal client-side contracts for DSH's optional `remote.speech` service (`0.2.2-rc.5`).
 *
 * Kept self-contained so `@miorin/dsh-acp-agents` consumes the speech bundle
 * dynamically when mounted without taking a hard dependency on experimental packages.
 *
 * @module @miorin/dsh-acp-agents/client/voice/types
 */

export interface SpeechProviderView {
  readonly id: string
  readonly name: string
  readonly location: 'host-local' | 'cloud'
  readonly languages: readonly string[]
  readonly preparation: { readonly phase: string }
}

export interface SpeechSelection {
  readonly providerId: string
  readonly language: string
}

export interface SpeechCatalog {
  readonly providers: readonly SpeechProviderView[]
  readonly selection: SpeechSelection
  readonly maxAudioBytes: number
  readonly maxDurationSeconds: number
}

export interface SpeechTranscript {
  readonly text: string
  readonly audioSeconds: number
  readonly inferenceSeconds: number
}

export interface SpeechRequest {
  readonly audioBase64: string
  readonly providerId?: string
  readonly language?: string
}

export type SpeechRemoteResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code?: string; readonly message: string } }

export interface SpeechRemote {
  catalog(): Promise<SpeechRemoteResult<SpeechCatalog>>
  transcribe(request: SpeechRequest, signal?: AbortSignal): Promise<SpeechRemoteResult<SpeechTranscript>>
}
