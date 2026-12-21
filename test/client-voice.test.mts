import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clampSelectionRange,
  createVoiceRuntime,
  encodeAudioBase64,
  encodeWave,
  insertTranscript,
} from '@miorin/dsh-voice-dictation'

test('clampSelectionRange orders reversed bounds and clamps invalid offsets', () => {
  assert.deepEqual(clampSelectionRange({ start: 8, end: 3 }, 10), { start: 3, end: 8 })
  assert.deepEqual(clampSelectionRange({ start: -5, end: 99 }, 6), { start: 0, end: 6 })
  assert.deepEqual(clampSelectionRange({ start: Number.NaN, end: 4 }, 0), { start: 0, end: 0 })
})

test('insertTranscript handles empty text, Latin word spacing, CJK adjacency, punctuation, and emoji boundaries', () => {
  assert.deepEqual(insertTranscript('hello', '   \n\t  ', { start: 5, end: 5 }), { kind: 'empty' })

  assert.deepEqual(insertTranscript('', '  inspect race conditions  ', { start: 0, end: 0 }), {
    kind: 'inserted',
    text: '  inspect race conditions  ',
    inserted: '  inspect race conditions  ',
    start: 0, end: 27, truncated: 0,
  })

  // Adjacent Latin words gain single boundary spaces without doubling existing whitespace.
  assert.deepEqual(insertTranscript('fix bug', 'now', { start: 7, end: 7 }), {
    kind: 'inserted',
    text: 'fix bug now',
    inserted: ' now',
    start: 7, end: 11, truncated: 0,
  })
  assert.deepEqual(insertTranscript('fix ', 'bug', { start: 4, end: 4 }), {
    kind: 'inserted',
    text: 'fix bug',
    inserted: 'bug',
    start: 4, end: 7, truncated: 0,
  })
  assert.deepEqual(insertTranscript('hello world', 'dear', { start: 5, end: 5 }), {
    kind: 'inserted',
    text: 'hello dear world',
    inserted: ' dear',
    start: 5, end: 10, truncated: 0,
  })

  // Replacing a selection range preserves surrounding text cleanly.
  assert.deepEqual(insertTranscript('hello old world', 'new', { start: 6, end: 9 }), {
    kind: 'inserted',
    text: 'hello new world',
    inserted: 'new',
    start: 6, end: 9, truncated: 0,
  })

  // CJK characters and leading punctuation sit flush without extra spaces.
  assert.deepEqual(insertTranscript('检查', '构建脚本', { start: 2, end: 2 }), {
    kind: 'inserted',
    text: '检查构建脚本',
    inserted: '构建脚本',
    start: 2, end: 6, truncated: 0,
  })
  assert.deepEqual(insertTranscript('检查', 'ACP', { start: 2, end: 2 }), {
    kind: 'inserted',
    text: '检查ACP',
    inserted: 'ACP',
    start: 2, end: 5, truncated: 0,
  })
  assert.deepEqual(insertTranscript('hello', ', world', { start: 5, end: 5 }), {
    kind: 'inserted',
    text: 'hello, world',
    inserted: ', world',
    start: 5, end: 12, truncated: 0,
  })

  // Surrogate pair before insertion offset stays intact.
  const draftWithEmoji = 'Ship 🚀'
  assert.deepEqual(insertTranscript(draftWithEmoji, 'today', { start: draftWithEmoji.length, end: draftWithEmoji.length }), {
    kind: 'inserted',
    text: 'Ship 🚀 today',
    inserted: ' today',
    start: draftWithEmoji.length, end: 'Ship 🚀 today'.length, truncated: 0,
  })
})

test('encodeWave writes canonical 16 kHz mono PCM16 RIFF header and clamps out-of-range samples', () => {
  const samples = new Float32Array([-2.5, -1, 0, 0.5, 1, 3.2])
  const wave = encodeWave(samples)
  assert.equal(wave.byteLength, 44 + samples.length * 2)

  const view = new DataView(wave.buffer, wave.byteOffset, wave.byteLength)
  const ascii = (start: number, len: number) =>
    String.fromCharCode(...wave.subarray(start, start + len))

  assert.equal(ascii(0, 4), 'RIFF')
  assert.equal(view.getUint32(4, true), wave.byteLength - 8)
  assert.equal(ascii(8, 4), 'WAVE')
  assert.equal(ascii(12, 4), 'fmt ')
  assert.equal(view.getUint32(16, true), 16)
  assert.equal(view.getUint16(20, true), 1)
  assert.equal(view.getUint16(22, true), 1)
  assert.equal(view.getUint32(24, true), 16000)
  assert.equal(view.getUint32(28, true), 32000)
  assert.equal(view.getUint16(32, true), 2)
  assert.equal(view.getUint16(34, true), 16)
  assert.equal(ascii(36, 4), 'data')
  assert.equal(view.getUint32(40, true), samples.length * 2)

  assert.equal(view.getInt16(44, true), -32768)
  assert.equal(view.getInt16(46, true), -32768)
  assert.equal(view.getInt16(48, true), 0)
  assert.equal(view.getInt16(50, true), 16384)
  assert.equal(view.getInt16(52, true), 32767)
  assert.equal(view.getInt16(54, true), 32767)

  const b64 = encodeAudioBase64(wave)
  assert.deepEqual(new Uint8Array(Buffer.from(b64, 'base64')), wave)
})

test('VoiceRuntime tracks speech attachment, settings callback, and detached fallback errors', async () => {
  const runtime = createVoiceRuntime()
  let notifications = 0
  const unsub = runtime.subscribe(() => { notifications += 1 })

  assert.deepEqual(runtime.getSnapshot(), { available: false, canOpenSettings: false })
  const detachedCatalog = await runtime.catalog()
  assert.equal(detachedCatalog.ok, false)
  const detachedTx = await runtime.transcribe({ audioBase64: 'AAAA' })
  assert.equal(detachedTx.ok, false)

  const fakeSpeech = {
    catalog: async () => ({
      ok: true as const,
      value: {
        providers: [],
        selection: { providerId: 'qwen', language: 'auto' },
        maxAudioBytes: 1024,
        maxDurationSeconds: 60,
      },
    }),
    transcribe: async () => ({
      ok: true as const,
      value: { text: 'ok', audioSeconds: 1, inferenceSeconds: 0.1 },
    }),
  }

  runtime.attach(fakeSpeech)
  assert.equal(notifications, 1)
  assert.deepEqual(runtime.getSnapshot(), { available: true, canOpenSettings: false })

  let opened = 0
  const openFn = () => { opened += 1 }
  runtime.setOpenSettings(openFn)
  assert.equal(notifications, 2)
  assert.deepEqual(runtime.getSnapshot(), { available: true, canOpenSettings: true })
  runtime.openSettings()
  assert.equal(opened, 1)

  runtime.clearOpenSettings(() => {})
  assert.equal(runtime.getSnapshot().canOpenSettings, true)
  runtime.clearOpenSettings(openFn)
  assert.equal(runtime.getSnapshot().canOpenSettings, false)

  runtime.detach(fakeSpeech)
  assert.deepEqual(runtime.getSnapshot(), { available: false, canOpenSettings: false })
  unsub()
})
