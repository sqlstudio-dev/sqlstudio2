// Small deterministic synthesis toolkit for original film audio. No randomness escapes the seeded generator.
import {writeFile} from 'node:fs/promises';

export const RATE = 44100;
export const midiHz = (note: number): number => 440 * 2 ** ((note - 69) / 12);

export class Stereo {
  readonly l: Float32Array;
  readonly r: Float32Array;
  constructor(readonly length: number) {
    this.l = new Float32Array(length);
    this.r = new Float32Array(length);
  }
  static seconds(seconds: number): Stereo { return new Stereo(Math.max(1, Math.ceil(seconds * RATE))); }
  /** Adds a mono signal at a sample offset with constant-power panning (-1 left, 1 right). */
  addMono(signal: Float32Array, offset: number, gain = 1, pan = 0): void {
    const angle = (pan + 1) * Math.PI / 4;
    const gl = Math.cos(angle) * gain, gr = Math.sin(angle) * gain;
    const start = Math.max(0, offset), stop = Math.min(this.length, offset + signal.length);
    for (let i = start; i < stop; i++) { const s = signal[i - offset]; this.l[i] += s * gl; this.r[i] += s * gr; }
  }
  mix(other: Stereo, gain = 1, offset = 0): void {
    const stop = Math.min(this.length, offset + other.length);
    for (let i = Math.max(0, offset); i < stop; i++) { this.l[i] += other.l[i - offset] * gain; this.r[i] += other.r[i - offset] * gain; }
  }
  peak(): number {
    let p = 0;
    for (let i = 0; i < this.length; i++) p = Math.max(p, Math.abs(this.l[i]), Math.abs(this.r[i]));
    return p;
  }
  /** Normalises, then applies a gentle tanh limiter so transients never clip. */
  master(ceiling = 0.89, drive = 1.4): void {
    const p = this.peak() || 1;
    const norm = Math.tanh(drive);
    for (const ch of [this.l, this.r]) for (let i = 0; i < this.length; i++) ch[i] = Math.tanh(drive * ch[i] / p) / norm * ceiling;
  }
}

/** Mulberry32: tiny seeded PRNG so every render is bit-identical. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type FilterType = 'lowpass' | 'highpass' | 'bandpass';
/** RBJ biquad with cheap coefficient updates for swept filters. */
export class Biquad {
  private b0 = 1; private b1 = 0; private b2 = 0; private a1 = 0; private a2 = 0;
  private x1 = 0; private x2 = 0; private y1 = 0; private y2 = 0;
  constructor(private readonly type: FilterType, freq: number, private readonly q = 0.707) { this.set(freq); }
  set(freq: number): void {
    const f = Math.min(Math.max(freq, 20), RATE * 0.45);
    const w = 2 * Math.PI * f / RATE, cos = Math.cos(w), alpha = Math.sin(w) / (2 * this.q);
    let b0: number, b1: number, b2: number;
    if (this.type === 'lowpass') { b1 = 1 - cos; b0 = b1 / 2; b2 = b0; }
    else if (this.type === 'highpass') { b1 = -(1 + cos); b0 = (1 + cos) / 2; b2 = b0; }
    else { b0 = alpha; b1 = 0; b2 = -alpha; }
    const a0 = 1 + alpha;
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0; this.a1 = -2 * cos / a0; this.a2 = (1 - alpha) / a0;
  }
  run(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y;
    return y;
  }
}

const polyBlep = (t: number, dt: number): number => {
  if (t < dt) { const x = t / dt; return x + x - x * x - 1; }
  if (t > 1 - dt) { const x = (t - 1) / dt; return x * x + x + x + 1; }
  return 0;
};
/** Band-limited sawtooth oscillator. */
export class Saw {
  private phase: number;
  constructor(phase = 0) { this.phase = phase; }
  next(freq: number): number {
    const dt = freq / RATE;
    const out = 2 * this.phase - 1 - polyBlep(this.phase, dt);
    this.phase += dt;
    if (this.phase >= 1) this.phase -= 1;
    return out;
  }
}

/** Linear attack, exponential-ish decay to sustain, linear release envelope value at time t. */
export function adsr(t: number, length: number, a: number, d: number, s: number, r: number): number {
  if (t < 0) return 0;
  let level: number;
  if (t < a) level = t / a;
  else if (t < a + d) level = 1 - (1 - s) * ((t - a) / d);
  else level = s;
  if (t > length) level *= Math.max(0, 1 - (t - length) / r);
  return level;
}

/** Freeverb-style stereo reverb (8 damped combs, 4 allpasses per channel). */
export function reverb(input: Stereo, room = 0.82, damp = 0.25, wet = 0.3): Stereo {
  const combs = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
  const passes = [556, 441, 341, 225];
  const out = new Stereo(input.length);
  for (const [channel, spread] of [[0, 0], [1, 23]] as const) {
    const src = channel ? input.r : input.l, dst = channel ? out.r : out.l;
    const combState = combs.map(c => ({buf: new Float32Array(c + spread), i: 0, store: 0}));
    const passState = passes.map(c => ({buf: new Float32Array(c + spread), i: 0}));
    for (let n = 0; n < input.length; n++) {
      const x = src[n] * 0.015;
      let sum = 0;
      for (const c of combState) {
        const y = c.buf[c.i];
        c.store = y * (1 - damp) + c.store * damp;
        c.buf[c.i] = x + c.store * room;
        if (++c.i >= c.buf.length) c.i = 0;
        sum += y;
      }
      for (const p of passState) {
        const b = p.buf[p.i];
        p.buf[p.i] = sum + b * 0.5;
        sum = b - sum;
        if (++p.i >= p.buf.length) p.i = 0;
      }
      dst[n] = sum * wet;
    }
  }
  return out;
}

/** Ping-pong feedback delay. */
export function pingPong(input: Stereo, seconds: number, feedback: number, wet: number): Stereo {
  const d = Math.round(seconds * RATE);
  const left = new Float32Array(input.length), right = new Float32Array(input.length);
  for (let i = d; i < input.length; i++) {
    // The dry mono sum enters the left line; each repeat crosses to the opposite side.
    left[i] = (input.l[i - d] + input.r[i - d]) * 0.5 + right[i - d] * feedback;
    right[i] = left[i - d] * feedback;
  }
  const out = new Stereo(input.length);
  for (let i = 0; i < input.length; i++) { out.l[i] = left[i] * wet; out.r[i] = right[i] * wet; }
  return out;
}

/** Writes 16-bit PCM stereo WAV. */
export async function writeWav(path: string, audio: Stereo): Promise<void> {
  const bytes = audio.length * 4;
  const buf = Buffer.alloc(44 + bytes);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + bytes, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(RATE, 24); buf.writeUInt32LE(RATE * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(bytes, 40);
  for (let i = 0; i < audio.length; i++) {
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, audio.l[i])) * 32767), 44 + i * 4);
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, audio.r[i])) * 32767), 46 + i * 4);
  }
  await writeFile(path, buf);
}
