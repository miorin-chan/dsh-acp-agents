#!/usr/bin/env node
// soundtrack.mts — 合成《隔壁的琴声》的配乐与音效，输出 48 kHz 立体声 16-bit WAV。
//
// 用法: node soundtrack.mts <promo.html> <out.wav>
//
// 所有时间点读自 promo.html 里的 <script id="timeline">，与画面共用一份 cue sheet。
// 旋律为本片原创；合成过程不依赖外部素材，同一输入输出按字节一致。
// 合成原语与母带沿用 dsh-next-actions 的 assets/promo/soundtrack.mts，本片新增吉他、钢琴、弦乐、人声与风声。
//
// 80 BPM，一小节 3 s。同一段旋律从练习走到合奏，揭晓后换成 lo-fi 编曲：
//   0–9      风声；吉他独自练习，在同一个地方弹错
//   9–24     隔着墙的钢琴跟上来，替它弹对那几个音；切到隔壁后两边远近对调
//   24–57    钢琴为主，敲门、来电
//   57–69    祭典之后，钢琴很慢；她醒来，吉他从弹错的地方接着弹
//   69–87    机场：两件乐器和弦乐；她走后只剩吉他，这一次弹对了
//   87–99    先安静，只有鼠标和键盘；DSH 接手后吉他轻轻接着弹
//   99–126   lo-fi 鼓组与电钢琴，落在 D 大九和弦
//   126–141  天台：两个声部的哼唱

import { readFileSync, writeFileSync } from 'node:fs';

const [page, outPath] = process.argv.slice(2);
if (!page || !outPath) {
  console.error('usage: node soundtrack.mts <promo.html> <out.wav>');
  process.exit(64);
}
const block = readFileSync(page, 'utf8').match(/<script id="timeline" type="application\/json">([\s\S]*?)<\/script>/);
if (!block) {
  console.error(`soundtrack: no <script id="timeline"> block in ${page}`);
  process.exit(1);
}
type CueRange = [number, number];
type Scene = 'campus' | 'ensemble' | 'score' | 'door' | 'phone' | 'sleep' | 'airport' | 'folder' | 'reveal' | 'recap' | 'end' | 'roof';
interface CueSheet {
  duration: number;
  bpm: number;
  scenes: Record<Scene, CueRange>;
  nextDoor: CueRange;
  knocks: number[];
  choice1: number;
  choose1: number;
  enter: CueRange;
  ring: CueRange;
  window: CueRange;
  wake: CueRange;
  choice2: number;
  choose2: number;
  takeover: number;
  confirm: number;
  typing: CueRange;
  send: number;
  recapStep: number;
  icon: number;
  sulk: CueRange;
  out: number;
}

const C = JSON.parse(block[1]) as CueSheet;
const T = { duration: C.duration };

const SR = 48000;
const N = Math.round(T.duration * SR);
const BEAT = 60 / C.bpm;
const BAR = 4 * BEAT;
const SIX = BEAT / 4;
const SWING = SIX * 0.18;
/** Bar 0 starts with the film. */
const at = (bar: number, sixteenth: number) => bar * BAR + sixteenth * SIX;

// ------------------------------------------------------------------ primitives

// Two buses: `keys` is ducked under the kick, `main` is not; both feed the reverb send.
const bus = {
  main: [new Float32Array(N), new Float32Array(N)],
  keys: [new Float32Array(N), new Float32Array(N)],
  mainSend: [new Float32Array(N), new Float32Array(N)],
  keysSend: [new Float32Array(N), new Float32Array(N)],
};

let seed = 0x2f6b1d3c;
function rand() {
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
}
const noise = () => rand() * 2 - 1;
const mtof = (m: number) => 440 * 2 ** ((m - 69) / 12);
const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
const TAU = 2 * Math.PI;

function render(seconds: number, fn: (seconds: number, frame: number) => number) {
  const buf = new Float32Array(Math.max(1, Math.round(seconds * SR)));
  for (let i = 0; i < buf.length; i++) buf[i] = fn(i / SR, i);
  return buf;
}

/** Overall level of what is being placed; the recap's band sits lower so it does not jump out after the story. */
let level = 1;
/** Mix a mono buffer in at `t0` with equal-power pan and an optional reverb send. */
function place(buf: Float32Array, t0: number, { gain = 1, pan = 0, verb = 0, keys = false } = {}) {
  const [dry, send] = keys ? [bus.keys, bus.keysSend] : [bus.main, bus.mainSend];
  const i0 = Math.round(t0 * SR);
  const a = ((clamp(pan, -1, 1) + 1) * Math.PI) / 4;
  const gl = Math.cos(a) * gain * level, gr = Math.sin(a) * gain * level;
  for (let i = 0; i < buf.length; i++) {
    const j = i0 + i;
    if (j < 0) continue;
    if (j >= N) break;
    const s = buf[i];
    dry[0][j] += s * gl;
    dry[1][j] += s * gr;
    if (verb) {
      send[0][j] += s * gl * verb;
      send[1][j] += s * gr * verb;
    }
  }
}

/** RBJ biquad; `tune` keeps state so filters can sweep. */
type FilterType = 'lp' | 'hp' | 'bp';
interface Filter {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

function biquad(type: FilterType, f: number, q = Math.SQRT1_2) {
  const fl: Filter = { x1: 0, x2: 0, y1: 0, y2: 0, b0: 0, b1: 0, b2: 0, a1: 0, a2: 0 };
  tune(fl, type, f, q);
  return fl;
}
function tune(fl: Filter, type: FilterType, f: number, q: number) {
  const w = (TAU * clamp(f, 10, SR * 0.45)) / SR, c = Math.cos(w), s = Math.sin(w), al = s / (2 * q), a0 = 1 + al;
  let b0, b1, b2;
  if (type === 'lp') [b0, b1, b2] = [(1 - c) / 2, 1 - c, (1 - c) / 2];
  else if (type === 'hp') [b0, b1, b2] = [(1 + c) / 2, -(1 + c), (1 + c) / 2];
  else [b0, b1, b2] = [al, 0, -al];
  Object.assign(fl, { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: (-2 * c) / a0, a2: (1 - al) / a0 });
}
function run(fl: Filter, x: number) {
  const y = fl.b0 * x + fl.b1 * fl.x1 + fl.b2 * fl.x2 - fl.a1 * fl.y1 - fl.a2 * fl.y2;
  fl.x2 = fl.x1; fl.x1 = x; fl.y2 = fl.y1; fl.y1 = y;
  return y;
}

function polyBlep(p: number, dt: number) {
  if (p < dt) { p /= dt; return p + p - p * p - 1; }
  if (p > 1 - dt) { p = (p - 1) / dt; return p * p + p + p + 1; }
  return 0;
}

// ------------------------------------------------------------------ instruments

/**
 * Mellow electric-piano note: FM at ratio 1 with a low, fast-decaying index (warmth, no bell partials),
 * a little second harmonic, slow tremolo and a velocity-dependent low-pass.
 */
function epNote(m: number, dur: number, vel: number) {
  const f = mtof(m), lp = biquad('lp', 1100 + 900 * vel, 0.7), rel = 0.12;
  return render(dur + rel, (tt) => {
    const env = (1 - Math.exp(-tt / 0.005)) * Math.exp(-tt / 1.6) * (tt > dur ? Math.exp(-(tt - dur) / (rel / 4)) : 1);
    const idx = (0.3 + 0.5 * vel) * Math.exp(-tt / 0.25);
    const x = Math.sin(TAU * f * tt + idx * Math.sin(TAU * f * tt)) + 0.12 * Math.sin(2 * TAU * f * tt) * Math.exp(-tt / 0.3);
    return run(lp, x) * env * (1 + 0.12 * Math.sin(TAU * 4.8 * tt)) * vel;
  });
}

/** Strummed chord: notes 12 ms apart, spread across the stereo field. Returns the mono sum when `bounce`. */
function epChord(notes: number[], t0: number, dur: number, vel: number, { gain = 0.13, bounce = false } = {}) {
  const strum = 0.012;
  const sum = bounce ? new Float32Array(Math.round((dur + 0.15 + strum * notes.length) * SR)) : null;
  notes.forEach((m, k) => {
    const buf = epNote(m, dur - k * strum, vel * (k === 0 ? 1 : 0.85));
    if (sum) buf.forEach((s, i) => { sum[i + Math.round(k * strum * SR)] += s; });
    else place(buf, t0 + k * strum, { gain, pan: (k / (notes.length - 1) - 0.5) * 0.6, verb: 0.3, keys: true });
  });
  return sum;
}

/** Soft, dark detuned-saw pad under the keys. */
function pad(notes: number[], t0: number, t1: number, { attack = 0.4, release = 0.7, gain = 0.035 } = {}) {
  const hold = t1 - t0;
  notes.forEach((m, k) => {
    for (const cents of [-6, 6]) {
      const f = mtof(m) * 2 ** (cents / 1200), dt = f / SR, lp = biquad('lp', 750, 0.6);
      let p = rand();
      const buf = render(hold + release, (tt) => {
        const v = 2 * p - 1 - polyBlep(p, dt);
        p += dt;
        if (p >= 1) p -= 1;
        const rise = Math.sin((Math.PI / 2) * Math.min(1, tt / attack)) ** 2;
        const fall = tt > hold ? Math.exp(-(tt - hold) / (release / 4)) : 1;
        return run(lp, v) * rise * fall;
      });
      place(buf, t0, { gain, pan: Math.sign(cents) * (k % 2 ? 0.5 : 0.3), verb: 0.4, keys: true });
    }
  });
}

const KICKS: number[] = [];
function kick(t0: number, gain = 0.42) {
  KICKS.push(t0);
  let ph = 0;
  const lp = biquad('lp', 1800);
  const buf = render(0.45, (tt) => {
    ph += (TAU * (42 + 70 * Math.exp(-tt / 0.04))) / SR;
    return run(lp, Math.tanh(1.4 * Math.sin(ph) * Math.exp(-tt / 0.22) * (1 - Math.exp(-tt / 0.002))));
  });
  place(buf, t0, { gain });
}

interface NoiseHitOptions {
  len: number;
  decay: number;
  type: FilterType;
  f: number;
  q?: number;
  gain: number;
  pan?: number;
  verb?: number;
}

function noiseHit(t0: number, { len, decay, type, f, q = Math.SQRT1_2, gain, pan = 0, verb = 0 }: NoiseHitOptions) {
  const fl = biquad(type, f, q);
  const buf = render(len, (tt) => run(fl, noise()) * (1 - Math.exp(-tt / 0.0005)) * Math.exp(-tt / decay));
  place(buf, t0, { gain, pan, verb });
}

/** Short low sine thump; the "body" under taps, clicks and the snare. */
function thump(t0: number, f0: number, f1: number, decay: number, gain: number, pan = 0) {
  let ph = 0;
  const buf = render(decay * 6, (tt) => {
    ph += (TAU * (f1 + (f0 - f1) * Math.exp(-tt / 0.02))) / SR;
    return Math.sin(ph) * Math.exp(-tt / decay) * (1 - Math.exp(-tt / 0.001));
  });
  place(buf, t0, { gain, pan });
}

const hat = (t0: number, gain: number) => noiseHit(t0, { len: 0.1, decay: 0.022, type: 'bp', f: 6500, q: 0.7, gain, pan: 0.2 });
function snare(t0: number, gain = 0.12) {
  noiseHit(t0, { len: 0.35, decay: 0.08, type: 'bp', f: 1600, q: 0.8, gain, pan: -0.08, verb: 0.25 });
  thump(t0, 230, 185, 0.04, gain * 0.7);
}

function bass(m: number, t0: number, dur: number, gain = 0.22, decay = 1.4) {
  const f = mtof(m), lp = biquad('lp', 700);
  const buf = render(dur + 0.15, (tt) => {
    const body = Math.exp(-Math.min(tt, dur) / decay) * (tt > dur ? Math.exp(-(tt - dur) / 0.03) : 1);
    const x = Math.sin(TAU * f * tt) + 0.25 * Math.sin(2 * TAU * f * tt);
    return run(lp, Math.tanh(1.4 * x) * Math.min(1, tt / 0.015) * body);
  });
  place(buf, t0, { gain });
}

/** Soft fingertip tap: a short noise tick over a low thump; no pitch you could hum. */
function tap(t0: number, gain: number, { f = 2400, pan = 0 } = {}) {
  noiseHit(t0, { len: 0.03, decay: 0.005, type: 'bp', f, q: 1.0, gain, pan });
  thump(t0, 170, 120, 0.012, gain * 0.8, pan);
}

/** Mouse click. */
function click(t0: number, gain = 0.28, pan = 0) {
  noiseHit(t0, { len: 0.02, decay: 0.0022, type: 'hp', f: 3000, gain, pan });
  thump(t0, 210, 160, 0.01, gain * 0.7, pan);
}

function boom(t0: number, gain = 0.3) {
  thump(t0, 60, 38, 0.6, gain);
}

// ------------------------------------------------------------------ guitar, piano, strings, voices, wind

/** What is left of a note after a plaster wall: the low end, a little louder, mostly room. */
const throughWall = (buf: Float32Array) => {
  const a = biquad('lp', 620, 0.6), b = biquad('lp', 900, 0.6);
  return buf.map((x) => run(b, run(a, x)) * 1.25);
};
interface Touch {
  pan?: number;
  wall?: boolean;
}

/** Nylon-string guitar: Karplus–Strong with a dark pluck and two body resonances. `choke` is a string that did not sound. */
function guitar(m: number, t0: number, dur: number, vel: number, { pan = -0.22, wall = false, choke = false }: Touch & { choke?: boolean } = {}) {
  const period = SR / mtof(m) - 0.5, size = Math.floor(period), frac = period - size, c = (1 - frac) / (1 + frac);
  const pluck = biquad('lp', 1500 + 2600 * vel, 0.7), string = Float32Array.from({ length: size }, () => run(pluck, noise()));
  const mean = string.reduce((x, y) => x + y, 0) / size, comb = Math.max(1, Math.round(size * 0.18));
  const decay = choke ? 0.93 : 0.9962 ** (110 / mtof(m)) , low = biquad('bp', 118, 2.2), high = biquad('bp', 226, 2.6);
  let i = 0, last = 0, apX = 0, apY = 0;
  const buf = render(Math.min(dur + 0.5, 5), (tt) => {
    const x = string[i] - mean, damped = decay * (0.52 * x + 0.48 * last), y = c * damped + apX - c * apY;
    last = x; apX = damped; apY = y; string[i] = y + mean;
    const out = x - 0.6 * (string[(i + comb) % size] - mean);
    i = (i + 1) % size;
    return (out + 0.9 * run(low, out) + 0.6 * run(high, out)) * Math.min(1, tt / 0.002) * (tt > dur ? Math.exp(-(tt - dur) / 0.12) : 1) * vel;
  });
  // The pluck position nearly cancels some notes, so level every note by the energy of its attack.
  const attack = buf.subarray(0, Math.round(0.08 * SR)), loud = (0.2 * vel) / Math.sqrt(attack.reduce((sum, x) => sum + x * x, 0) / attack.length);
  place(wall ? throughWall(buf) : buf, t0, { gain: 0.3 * loud * (choke ? 0.6 : 1), pan, verb: wall ? 0.7 : 0.35, keys: true });
}

/** Felt piano: slightly stretched partials, the upper ones dying first, plus a soft hammer. */
function piano(m: number, t0: number, dur: number, vel: number, { pan = (m - 66) / 60, wall = false }: Touch = {}) {
  const f = mtof(m), body = 2.6 * 2 ** ((60 - m) / 24), len = Math.min(dur + 1.4, 7);
  const parts = [1, 0.52, 0.26, 0.15, 0.08, 0.045].map((a, k) => {
    const n = k + 1;
    return { a: a * vel ** (k * 0.35), w: TAU * f * n * Math.sqrt(1 + 0.0004 * n * n), d: body / (1 + 0.75 * k) };
  });
  const hammer = biquad('lp', 900);
  const buf = render(len, (tt) => {
    let x = 0;
    for (const p of parts) x += p.a * Math.sin(p.w * tt) * Math.exp(-tt / p.d);
    const release = tt > dur ? Math.exp(-(tt - dur) / 0.35) : 1;
    return (x * (1 - Math.exp(-tt / 0.004)) + run(hammer, noise()) * 0.5 * Math.exp(-tt / 0.012)) * release * vel;
  });
  place(wall ? throughWall(buf) : buf, t0, { gain: 0.17, pan: wall ? 0.35 : pan, verb: wall ? 0.8 : 0.55, keys: true });
}

/** Bowed ensemble voice: two detuned saws with vibrato, slow attack. */
function strings(m: number, t0: number, t1: number, gain = 0.03, { bright = 1500, attack = 0.5 } = {}) {
  const hold = t1 - t0;
  for (const cents of [-5, 6]) {
    const lp = biquad('lp', bright, 0.6), phase = rand() * TAU;
    let p = rand();
    const buf = render(hold + 0.9, (tt) => {
      const f = mtof(m) * 2 ** ((cents + 9 * Math.min(1, tt / 0.8) * Math.sin(TAU * 5.1 * tt + phase)) / 1200), dt = f / SR;
      const v = 2 * p - 1 - polyBlep(p, dt);
      p += dt;
      if (p >= 1) p -= 1;
      return run(lp, v) * Math.sin((Math.PI / 2) * Math.min(1, tt / attack)) ** 2 * (tt > hold ? Math.exp(-(tt - hold) / 0.22) : 1);
    });
    place(buf, t0, { gain, pan: Math.sign(cents) * 0.45, verb: 0.5, keys: true });
  }
}

/** A hummed "ah": a soft saw through three formants, with vibrato that arrives late. */
function hum(m: number, t0: number, dur: number, gain: number, pan: number) {
  const formants = ([[760, 5, 1], [1180, 7, 0.5], [2850, 9, 0.16]] as const).map(([f, q, a]) => ({ fl: biquad('bp', f, q), a })), phase = rand() * TAU;
  let p = 0;
  const buf = render(dur + 0.35, (tt) => {
    const f = mtof(m) * 2 ** ((-35 * Math.exp(-tt / 0.05) + 16 * Math.min(1, Math.max(0, tt - 0.25) / 0.5) * Math.sin(TAU * 5.3 * tt + phase)) / 1200), dt = f / SR;
    const v = 2 * p - 1 - polyBlep(p, dt) + 0.05 * noise();
    p += dt;
    if (p >= 1) p -= 1;
    return formants.reduce((sum, { fl, a }) => sum + a * run(fl, v), 0) * Math.min(1, tt / 0.09) * (tt > dur ? Math.exp(-(tt - dur) / 0.09) : 1);
  });
  place(buf, t0, { gain, pan, verb: 0.8 });
}

function wind(t0: number, t1: number, gain: number) {
  for (const side of [-1, 1]) {
    const fl = biquad('bp', 420, 1.1), k = rand() * TAU, len = t1 - t0;
    const buf = render(len, (tt, i) => {
      if (i % 64 === 0) tune(fl, 'bp', 430 + 190 * Math.sin(tt * 0.7 + k) + 90 * Math.sin(tt * 1.9 + k), 1.1);
      return run(fl, noise()) * (0.65 + 0.35 * Math.sin(tt * 0.9 + k)) * Math.min(1, tt / 1.2, (len - tt) / 0.6);
    });
    place(buf, t0, { gain, pan: side * 0.7 });
  }
}

// ------------------------------------------------------------------ story music

const bar = (t: number) => Math.round(t / BAR);
type Chord = [root: number, ...upper: number[]];
const BM9: Chord = [35, 54, 59, 61, 62], G7: Chord = [31, 54, 59, 62, 66], D9: Chord = [38, 57, 61, 64, 66];
const A4: Chord = [33, 52, 57, 59, 64], EM9: Chord = [40, 55, 59, 62, 66];

const PEDAL = [0, 2, 4, 6, 8, 10, 12, 14], SPARSE = [0, 4, 8, 12];
/** Eighth-note arpeggio with the pedal down. */
const arp = (b: number, [root, ...up]: Chord, vel: number, { steps = PEDAL, ...touch }: Touch & { steps?: number[] } = {}) => {
  piano(root + 12, at(b, 0), BAR * 0.95, vel * 0.9, touch);
  steps.slice(1).forEach((step, i) => piano(up[[0, 1, 2, 3, 2, 1, 2][i]], at(b, step), BAR - step * SIX, vel * (i % 2 ? 0.5 : 0.62), touch));
};
type Note = [step: number, midi: number, length: number];
const sing = (b: number, notes: Note[], vel: number, touch?: Touch) => notes.forEach(([step, m, n]) => piano(m, at(b, step), n * SIX, vel, touch));

const MOTIF: Record<string, Note[]> = {
  a: [[0, 78, 6], [6, 76, 2], [8, 73, 4], [12, 74, 4]],
  b: [[0, 71, 10], [10, 74, 2], [12, 81, 4]],
  c: [[0, 79, 4], [4, 78, 8], [12, 74, 4]],
  d: [[0, 76, 12], [12, 73, 4]],
  e: [[0, 71, 6], [6, 79, 6], [12, 78, 4]],
};

/** One bar of fingerpicking: thumb on the beat, fingers between. `until` stops the hand early. */
const pick = (b: number, [root, ...up]: Chord, vel: number, { until = 16, ...touch }: Touch & { until?: number } = {}) => {
  const bass = root + (root < 40 ? 12 : 0);
  for (const step of [0, 8]) if (step < until) guitar(step ? bass + 7 : bass, at(b, step), 8 * SIX, vel, touch);
  [0, 1, 3, 2, 3, 1].forEach((n, i) => { const step = [2, 4, 6, 10, 12, 14][i]; if (step < until) guitar(up[n], at(b, step), (16 - step) * SIX, vel * (i % 2 ? 0.7 : 0.85), touch); });
};
/** The hard passage, two beats long. The guitar rushes it and hits a dead string until the very end of the film. */
const PASSAGE: Note[] = [[8, 78, 2], [10, 79, 1], [11, 78, 1], [12, 76, 2], [14, 73, 2]];
const wrong = (b: number, vel: number, touch?: Touch) => {
  [[8, 78], [9.6, 79], [10.5, 78]].forEach(([step, m]) => guitar(m, at(b, step), SIX * 1.5, vel, touch));
  guitar(75, at(b, 11.4), 0.3, vel * 0.9, touch); guitar(76, at(b, 11.5), 0.2, vel * 0.8, { ...touch, choke: true });
};
const right = (b: number, vel: number, touch?: Touch) => PASSAGE.forEach(([step, m, n]) => guitar(m, at(b, step), (n + 1) * SIX, vel, touch));

const start = (scene: Scene) => bar(C.scenes[scene][0]);

// Alone: a phrase, the same stumble twice.
wind(0, C.scenes.ensemble[0] + 1, 0.075);
pick(1, D9, 0.62); pick(2, G7, 0.62, { until: 8 }); wrong(2, 0.62);
// From the other side of the wall somebody plays it right; then the film moves next door and the guitar is the far one.
{
  const b = start('ensemble');
  pick(b, D9, 0.66); piano(66, at(b, 12), 1.2, 0.5, { wall: true }); piano(69, at(b, 14), 1.2, 0.5, { wall: true });
  pick(b + 1, G7, 0.6, { until: 8 }); wrong(b + 1, 0.5); PASSAGE.forEach(([step, m, n]) => piano(m, at(b + 1, step), n * SIX * 1.6, 0.85, { wall: true }));
  arp(b + 2, BM9, 0.6, { wall: true, steps: SPARSE }); pick(b + 2, BM9, 0.4, { until: 8 });
  [BM9, G7, A4].forEach((chord, i) => { if (i) { pick(b + 2 + i, chord, 0.62, { wall: true }); arp(b + 2 + i, chord, 0.46); sing(b + 2 + i, MOTIF[['a', 'b', 'd'][i]], 0.5); } });
}
// The piano leads; the tune only comes forward where nobody speaks.
const story: [Scene, Chord[], (keyof typeof MOTIF | '')[], number, number[]][] = [
  ['score', [EM9, A4, D9], ['', '', 'c'], 0.46, PEDAL],
  ['door', [G7, A4, D9], ['', '', 'a'], 0.4, SPARSE],
  ['sleep', [G7, BM9], ['', ''], 0.34, SPARSE],
  ['airport', [G7, D9, EM9, A4], ['c', '', '', 'd'], 0.5, PEDAL],
];
for (const [scene, chords, tunes, vel, steps] of story) chords.forEach((chord, i) => {
  const b = start(scene) + i;
  arp(b, chord, vel * 0.85, { steps });
  if (tunes[i]) sing(b, MOTIF[tunes[i]], vel);
  pad(chord.slice(1), at(b, 0), at(b + 1, 0), { attack: 0.8, gain: 0.013 });
  if (scene === 'airport') { chord.slice(1).forEach((m) => strings(m, at(b, 0), at(b + 1, 0), 0.012, { bright: 1300, attack: 0.9 })); pick(b, chord, 0.36); }
});
// The phone: low notes until it is answered, then a few chords under the talk, with the snow outside.
{
  const b = start('phone');
  piano(43, at(b, 0), 3, 0.4);
  [D9, G7, D9, A4].forEach((chord, i) => arp(b + 1 + i, chord, 0.36, { steps: SPARSE }));
  wind(C.window[0], C.scenes.phone[1] + 0.4, 0.05);
}
// She says "go on", and the guitar goes on from the place where it always stopped.
{
  const b = start('sleep') + 2;
  arp(b, G7, 0.34, { steps: SPARSE }); pick(b, G7, 0.44, { until: 8 });
  pick(b + 1, A4, 0.54); sing(b + 1, MOTIF.d, 0.4);
}
// She has gone. The passage, alone, and right this time; the last chord rings into the white.
{
  const b = start('folder');
  pick(b, G7, 0.64, { until: 8 }); right(b, 0.7);
  [38, 57, 61, 64, 66, 74].forEach((m, i) => guitar(m, at(b + 1, i * 0.35), 3.2, 0.62));
}
// DSH carries on with the second half: the same hand, quietly, under the screen.
{
  const b = bar(C.send);
  pick(b, G7, 0.34, { until: 8 }); right(b, 0.36); pick(b + 1, A4, 0.38, { until: 12 });
}

// ------------------------------------------------------------------ recap: the same tune, no longer sad

level = 0.56;
const recap = bar(C.scenes.recap[0]), last = bar(C.icon);
const LOFI: [number, number[], string][] = [[38, [54, 57, 61, 66], 'c'], [33, [52, 57, 61, 64], 'd'], [35, [54, 57, 62, 66], 'a'], [31, [54, 59, 62, 66], 'b'], [40, [55, 59, 62, 66], 'e'], [33, [52, 55, 59, 64], 'd']];
snare(at(recap, -4), 0.06); snare(at(recap, -2), 0.08); snare(at(recap, -1), 0.1);
LOFI.forEach(([root, notes, tune], i) => {
  const b = recap + i;
  ([[0, 0.9], [6, 0.5], [10, 0.65]] as CueRange[]).forEach(([step, vel], k) => epChord(notes, at(b, step), [6, 4, 6][k] * SIX, vel));
  MOTIF[tune].forEach(([step, m, n]) => place(epNote(m, n * SIX, 0.8), at(b, step), { gain: 0.1, pan: 0.15, verb: 0.35, keys: true }));
  for (const step of [0, 6, 10]) kick(at(b, step));
  for (const step of [4, 12]) snare(at(b, step));
  for (const step of [0, 2, 4, 6, 8, 10, 12, 14]) hat(at(b, step) + (step % 4 === 2 ? SWING : 0), step % 4 ? 0.035 : 0.02);
  bass(root, at(b, 0), 5 * SIX); bass(root, at(b, 6), 3 * SIX); bass(root, at(b, 10), 5 * SIX);
});
kick(C.icon, 0.48); boom(C.icon); bass(38, C.icon, 3, 0.2, 1.4);
epChord([54, 57, 61, 64, 69], C.icon, 3, 0.9);
pad([54, 57, 61, 64], C.icon, C.scenes.end[1] - 1.6, { attack: 0.05, release: 1.6, gain: 0.035 });
epChord([54, 59, 62, 66], at(last + 1, 0), 2.8, 0.6);
([[0, 78, 6], [6, 76, 2], [8, 74, 8]] as Note[]).forEach(([step, m, n]) => place(epNote(m, n * SIX, 0.7), at(last + 1, step), { gain: 0.09, verb: 0.4, keys: true }));

level = 1;

// ------------------------------------------------------------------ sounds in the room

const knock = (t: number, gain: number) => { thump(t, 210, 105, 0.045, 0.5 * gain); noiseHit(t, { len: 0.12, decay: 0.014, type: 'bp', f: 720, q: 1.4, gain: 0.4 * gain, verb: 0.5 }); };
C.knocks.forEach((t) => knock(t, 0.6));                                                               // 敲琴房的门
tap(C.choice1, 0.05, { f: 2000 });                                                                    // 选项出现
click(C.choose1, 0.3);
thump(C.enter[0], 150, 70, 0.06, 0.2);                                                                 // 门开
noiseHit(C.enter[0], { len: 0.12, decay: 0.02, type: 'bp', f: 900, gain: 0.12, verb: 0.3 });
tap(C.choice2, 0.05, { f: 2000 });
click(C.choose2, 0.34);
click(C.takeover, 0.3);
click(C.confirm, 0.3);
for (let i = 0; i < 7; i++) tap(C.typing[0] + (i + 0.5) * (C.typing[1] - C.typing[0]) / 7, 0.05 + 0.02 * rand(), { f: 2300 + 500 * rand(), pan: 0.1 });  // 打字
tap(C.send, 0.09, { f: 1900, pan: 0.1 });
for (let t = C.ring[0]; t < C.ring[1] - 0.2; t += 1) {                                              // 手机在琴盖上震动
  const lp = biquad('lp', 620), len = Math.min(0.6, C.ring[1] - t);
  place(render(len, (tt) => run(lp, Math.tanh(3 * Math.sin(TAU * 148 * tt)) * (0.7 + 0.3 * Math.sin(TAU * 27 * tt)) + noise() * 0.12) * Math.min(1, tt / 0.02, (len - tt) / 0.03)), t, { gain: 0.1, pan: -0.05, verb: 0.15 });
}
tap(C.ring[1], 0.06, { f: 1800 });
for (let i = 0; i < 6; i++) { tap(C.scenes.recap[0] + i * C.recapStep + 0.05, 0.05, { f: 2200, pan: -0.3 }); tap(C.scenes.recap[0] + i * C.recapStep + 0.65, 0.05, { f: 2700, pan: 0.3 }); }

// The roof: the tune hummed in two parts, until somebody at the door has a word to say.
{
  const b = start('roof');
  wind(C.scenes.roof[0] - 0.3, T.duration, 0.08);
  const under: Record<number, number> = { 78: 74, 76: 73, 73: 69, 74: 71, 79: 74, 71: 66 };
  (['a', 'c'] as const).forEach((tune, i) => MOTIF[tune].forEach(([step, m, n]) => { hum(m - 12, at(b + i, step), n * SIX * 0.96, 0.2, -0.3); hum(under[m] - 12, at(b + i, step), n * SIX * 0.96, 0.13, 0.35); }));
  [D9, G7].forEach((chord, i) => pad(chord.slice(1), at(b + i, 0), at(b + i + 1, 0), { attack: 1, gain: 0.014 }));
  piano(73, C.sulk[0], 0.25, 0.5); piano(72, C.sulk[0] + 0.3, 0.9, 0.46);
  arp(b + 3, G7, 0.4, { steps: SPARSE });
  [50, 57, 61, 64, 66, 74].forEach((m, i) => { piano(m, C.out - 1.1 + i * 0.06, 3, 0.42); guitar(m, C.out - 1.1 + i * 0.06, 3, 0.4); });
}

// ------------------------------------------------------------------ master

function freeverb(inL: Float32Array, inR: Float32Array, { room = 0.82, damp = 0.4 } = {}) {
  const k = SR / 44100;
  const line = (d: number) => ({ buf: new Float32Array(Math.round(d * k)), i: 0, store: 0 });
  const chan = (spread: number) => ({
    combs: [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617].map((d) => line(d + spread)),
    aps: [556, 441, 341, 225].map((d) => line(d + spread)),
  });
  const chans = [chan(0), chan(23)];
  const out = [new Float32Array(N), new Float32Array(N)];
  for (let n = 0; n < N; n++) {
    const x = (inL[n] + inR[n]) * 0.015;
    for (let c = 0; c < 2; c++) {
      let y = 0;
      for (const cb of chans[c].combs) {
        const o = cb.buf[cb.i];
        cb.store = o * (1 - damp) + cb.store * damp;
        cb.buf[cb.i] = x + cb.store * room;
        if (++cb.i >= cb.buf.length) cb.i = 0;
        y += o;
      }
      for (const ap of chans[c].aps) {
        const b = ap.buf[ap.i];
        ap.buf[ap.i] = y + b * 0.5;
        if (++ap.i >= ap.buf.length) ap.i = 0;
        y = b - y;
      }
      out[c][n] = y;
    }
  }
  return out;
}

// Keys duck under each kick (fast dip, 140 ms recovery) so the groove breathes.
const duck = new Float32Array(N).fill(1);
for (const tk of KICKS) {
  const i0 = Math.round(tk * SR);
  for (let i = i0; i < Math.min(N, i0 + SR); i++) duck[i] = Math.min(duck[i], 1 - 0.3 * Math.exp(-(i - i0) / (0.14 * SR)));
}
const sendL = bus.mainSend[0].map((x, n) => x + bus.keysSend[0][n] * duck[n]);
const sendR = bus.mainSend[1].map((x, n) => x + bus.keysSend[1][n] * duck[n]);
const wet = freeverb(sendL, sendR);
const mix = [0, 1].map((c) => {
  const hp = biquad('hp', 28);
  return bus.main[c].map((x, n) => run(hp, x + bus.keys[c][n] * duck[n] + wet[c][n] * 1.1));
});

// Level: RMS to TARGET_RMS dBFS, soft knee above 0.7, peak at -1 dBFS; short fade at both ends.
const TARGET_RMS = -20;
let sum = 0;
for (let n = 0; n < N; n++) sum += (mix[0][n] ** 2 + mix[1][n] ** 2) / 2;
const scale = 10 ** (TARGET_RMS / 20) / Math.sqrt(sum / N);
const knee = (x: number) => {
  const a = Math.abs(x);
  return a < 0.7 ? x : Math.sign(x) * (0.7 + 0.3 * Math.tanh((a - 0.7) / 0.3));
};
let peak = 0;
for (const ch of mix) for (let n = 0; n < N; n++) {
  const fade = Math.min(1, n / (0.01 * SR), (N - n) / (0.25 * SR));
  ch[n] = knee(ch[n] * scale) * fade;
  peak = Math.max(peak, Math.abs(ch[n]));
}
const ceiling = 10 ** (-1 / 20);
if (peak > ceiling) for (const ch of mix) for (let n = 0; n < N; n++) ch[n] *= ceiling / peak;

const wav = Buffer.alloc(44 + N * 4);
wav.write('RIFF', 0);
wav.writeUInt32LE(36 + N * 4, 4);
wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(2, 22);
wav.writeUInt32LE(SR, 24);
wav.writeUInt32LE(SR * 4, 28);
wav.writeUInt16LE(4, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36);
wav.writeUInt32LE(N * 4, 40);
for (let n = 0; n < N; n++) {
  wav.writeInt16LE(Math.round(clamp(mix[0][n], -1, 1) * 32767), 44 + n * 4);
  wav.writeInt16LE(Math.round(clamp(mix[1][n], -1, 1) * 32767), 46 + n * 4);
}
writeFileSync(outPath, wav);
console.error(`soundtrack: ${T.duration}s, peak ${(20 * Math.log10(Math.min(peak, ceiling))).toFixed(1)} dBFS → ${outPath}`);
