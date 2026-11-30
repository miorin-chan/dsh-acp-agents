/**
 * Minimal browser microphone capture and 16 kHz mono PCM16 WAV encoder for ACP
 * composer voice dictation.
 *
 * Consumes browser `getUserMedia`, `MediaRecorder`, `AudioContext`, and
 * `OfflineAudioContext` only when `Recording.start()` runs, keeping `encodeWave`
 * pure and directly testable in Node.
 *
 * @module @miorin/dsh-acp-agents/client/voice/capture
 */

const SAMPLE_RATE = 16000
const WAVE_HEADER_BYTES = 44

export type RecordingFailure =
  | 'unavailable'
  | 'permission'
  | 'deviceMissing'
  | 'empty'
  | 'cancelled'
  | 'interrupted'

const FAILURE_MESSAGES: Record<RecordingFailure, string> = {
  unavailable: 'Audio recording is unavailable',
  permission: 'Microphone permission was denied',
  deviceMissing: 'No microphone is available',
  empty: 'The recording is empty',
  cancelled: 'The recording was cancelled',
  interrupted: 'The recording was interrupted',
}

export class RecordingError extends Error {
  readonly kind: RecordingFailure

  constructor(kind: RecordingFailure) {
    super(FAILURE_MESSAGES[kind])
    this.name = 'RecordingError'
    this.kind = kind
  }
}

function writeAscii(bytes: Uint8Array, offset: number, text: string): void {
  for (let index = 0; index < text.length; index += 1) {
    bytes[offset + index] = text.charCodeAt(index)
  }
}

/** Encode Float32 PCM samples into a canonical 16 kHz mono PCM16 RIFF/WAVE byte array. */
export function encodeWave(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(WAVE_HEADER_BYTES + samples.length * 2)
  const view = new DataView(bytes.buffer)
  writeAscii(bytes, 0, 'RIFF')
  view.setUint32(4, bytes.length - 8, true)
  writeAscii(bytes, 8, 'WAVE')
  writeAscii(bytes, 12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, SAMPLE_RATE, true)
  view.setUint32(28, SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(bytes, 36, 'data')
  view.setUint32(40, samples.length * 2, true)
  for (let index = 0; index < samples.length; index += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[index]!))
    const sample = Math.round(clamped * (clamped < 0 ? 0x8000 : 0x7fff))
    view.setInt16(WAVE_HEADER_BYTES + index * 2, sample, true)
  }
  return bytes
}

/** Encode WAV bytes as standard base64 for `remote.speech.transcribe`. */
export function encodeAudioBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  if (typeof btoa === 'function') return btoa(binary)
  return Buffer.from(bytes).toString('base64')
}

interface BrowserAudioScope {
  AudioContext?: typeof AudioContext
  webkitAudioContext?: typeof AudioContext
  OfflineAudioContext?: typeof OfflineAudioContext
  MediaRecorder?: typeof MediaRecorder
  navigator?: Navigator
}

function scopeOf(): BrowserAudioScope {
  return globalThis as unknown as BrowserAudioScope
}

function classifyStartFailure(error: unknown): RecordingFailure {
  const name = typeof error === 'object' && error !== null && 'name' in error
    ? (error as { name?: unknown }).name
    : undefined
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return 'permission'
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
    case 'NotReadableError':
      return 'deviceMissing'
    default:
      return 'unavailable'
  }
}

function stopTracks(stream: MediaStream | null): void {
  if (stream === null) return
  for (const track of stream.getTracks()) {
    try {
      track.stop()
    } catch {
      // Track was already stopped.
    }
  }
}

function decodeAudioBuffer(context: AudioContext, data: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise((resolve, reject) => {
    let settled = false
    const onDone = (buffer: AudioBuffer): void => {
      if (settled) return
      settled = true
      resolve(buffer)
    }
    const onFail = (error: unknown): void => {
      if (settled) return
      settled = true
      reject(error)
    }
    const pending = context.decodeAudioData(data, onDone, onFail)
    if (pending !== undefined && typeof pending.then === 'function') {
      pending.then(onDone, onFail)
    }
  })
}

async function resampleToWave(decoded: AudioBuffer, maxDurationSeconds: number): Promise<Uint8Array> {
  const OfflineCtx = scopeOf().OfflineAudioContext
  if (OfflineCtx === undefined) throw new RecordingError('unavailable')
  const duration = Number.isFinite(maxDurationSeconds) && maxDurationSeconds > 0
    ? Math.min(decoded.duration, maxDurationSeconds)
    : decoded.duration
  const frames = Math.max(1, Math.ceil(duration * SAMPLE_RATE))
  const offline = new OfflineCtx(1, frames, SAMPLE_RATE)
  const source = offline.createBufferSource()
  source.buffer = decoded
  source.connect(offline.destination)
  source.start(0)
  const rendered = await offline.startRendering()
  return encodeWave(rendered.getChannelData(0))
}

export interface VoiceRecordingHandle {
  start(onInterrupt?: (error: RecordingError) => void): Promise<void>
  stop(maxDurationSeconds: number): Promise<Uint8Array>
  amplitude(): number
  dispose(): Promise<void>
}

export class Recording implements VoiceRecordingHandle {
  private stream: MediaStream | null = null
  private recorder: MediaRecorder | null = null
  private chunks: Blob[] = []
  private context: AudioContext | null = null
  private analyser: AnalyserNode | null = null
  private silence: GainNode | null = null
  private samples: Float32Array<ArrayBuffer> | null = null
  private onInterrupt: ((error: RecordingError) => void) | undefined
  private disposed = false
  private releasing: Promise<void> | null = null
  private starting: Promise<void> | null = null
  private finishing = false

  start(onInterrupt?: (error: RecordingError) => void): Promise<void> {
    if (this.disposed) return Promise.reject(new RecordingError('cancelled'))
    if (this.starting !== null) return this.starting
    const task = this.begin(onInterrupt)
    this.starting = task
    task.then(
      () => { if (this.starting === task) this.starting = null },
      () => { if (this.starting === task) this.starting = null },
    )
    return task
  }

  async stop(maxDurationSeconds: number): Promise<Uint8Array> {
    if (this.disposed) throw new RecordingError('cancelled')
    const recorder = this.recorder
    if (recorder === null) throw new RecordingError('empty')
    const chunks = this.chunks

    if (recorder.state !== 'inactive') {
      const stopped = new Promise<void>(resolve => {
        recorder.addEventListener('stop', () => resolve(), { once: true })
      })
      try {
        recorder.stop()
      } catch {
        // Recorder already stopped.
      }
      await stopped
    }

    if (this.disposed) throw new RecordingError('cancelled')
    this.finishing = true

    stopTracks(this.stream)
    this.stream = null

    const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' })
    if (blob.size === 0) {
      await this.dispose()
      throw new RecordingError('empty')
    }

    const context = this.context
    if (context === null) {
      await this.dispose()
      throw new RecordingError('unavailable')
    }

    try {
      const decoded = await decodeAudioBuffer(context, await blob.arrayBuffer())
      if (decoded.length === 0) {
        await this.dispose()
        throw new RecordingError('empty')
      }
      const wave = await resampleToWave(decoded, maxDurationSeconds)
      await this.dispose()
      return wave
    } catch (error) {
      await this.dispose()
      if (error instanceof RecordingError) throw error
      throw new RecordingError('unavailable')
    }
  }

  amplitude(): number {
    const analyser = this.analyser
    const samples = this.samples
    if (analyser === null || samples === null) return 0
    analyser.getFloatTimeDomainData(samples)
    let sum = 0
    for (const sample of samples) sum += sample * sample
    return Math.sqrt(sum / samples.length)
  }

  dispose(): Promise<void> {
    this.disposed = true
    this.onInterrupt = undefined
    if (this.releasing === null) this.releasing = this.release()
    return this.releasing
  }

  private async begin(onInterrupt?: (error: RecordingError) => void): Promise<void> {
    if (this.disposed) throw new RecordingError('cancelled')
    if (this.recorder !== null) return

    const scope = scopeOf()
    const devices = scope.navigator?.mediaDevices
    const Recorder = scope.MediaRecorder
    const AudioCtx = scope.AudioContext ?? scope.webkitAudioContext
    if (devices === undefined || typeof devices.getUserMedia !== 'function' || Recorder === undefined || AudioCtx === undefined) {
      throw new RecordingError('unavailable')
    }

    this.onInterrupt = onInterrupt
    let stream: MediaStream
    try {
      stream = await devices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: false,
      })
    } catch (error) {
      this.onInterrupt = undefined
      if (this.disposed) throw new RecordingError('cancelled')
      throw new RecordingError(classifyStartFailure(error))
    }

    if (this.disposed) {
      stopTracks(stream)
      throw new RecordingError('cancelled')
    }
    this.stream = stream

    let context: AudioContext
    try {
      context = new AudioCtx()
    } catch {
      stopTracks(stream)
      this.stream = null
      this.onInterrupt = undefined
      throw new RecordingError('unavailable')
    }
    this.context = context

    try {
      void context.resume().catch(() => undefined)
      const analyser = context.createAnalyser()
      analyser.fftSize = 2048
      this.analyser = analyser
      this.samples = new Float32Array(analyser.fftSize)
      const source = context.createMediaStreamSource(stream)
      source.connect(analyser)
      const silence = context.createGain()
      silence.gain.value = 0
      analyser.connect(silence)
      silence.connect(context.destination)
      this.silence = silence
    } catch {
      await this.dispose()
      throw new RecordingError('unavailable')
    }

    const recorder = new Recorder(stream)
    const chunks: Blob[] = []
    this.chunks = chunks
    this.recorder = recorder
    recorder.addEventListener('dataavailable', event => {
      if (event.data && event.data.size > 0) chunks.push(event.data)
    })
    recorder.addEventListener('error', () => this.interrupt())
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => this.interrupt())
    }

    try {
      recorder.start()
    } catch {
      await this.dispose()
      throw new RecordingError('unavailable')
    }
  }

  private interrupt(): void {
    if (this.disposed || this.finishing) return
    const callback = this.onInterrupt
    this.onInterrupt = undefined
    void this.dispose().then(() => {
      callback?.(new RecordingError('interrupted'))
    })
  }

  private async release(): Promise<void> {
    const recorder = this.recorder
    this.recorder = null
    if (recorder !== null && recorder.state !== 'inactive') {
      try {
        recorder.stop()
      } catch {
        // Already stopping.
      }
    }
    this.chunks = []

    const stream = this.stream
    this.stream = null
    stopTracks(stream)

    const analyser = this.analyser
    this.analyser = null
    this.samples = null
    const silence = this.silence
    this.silence = null
    try { analyser?.disconnect() } catch { /* ignore */ }
    try { silence?.disconnect() } catch { /* ignore */ }

    const context = this.context
    this.context = null
    if (context !== null) {
      try {
        await context.close()
      } catch {
        // Ignore close failure after tracks have stopped.
      }
    }
  }
}
