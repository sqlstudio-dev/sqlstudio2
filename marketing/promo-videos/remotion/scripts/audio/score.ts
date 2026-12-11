// Original, beat-locked music bed composed from a cut's section plan.
// 120 BPM in D major: bright I–V–vi–IV progression, side-chained pads, plucked arpeggio,
// four-on-the-floor groove and a bell hook. Every section boundary falls on a bar line.
import {Biquad, RATE, Saw, Stereo, adsr, midiHz, pingPong, reverb, rng} from './dsp';
import type {Mood} from '../../src/utils/schedule';

export type Section = {mood: Mood; start: number; length: number};
export type ScorePlan = {bpm: number; sections: Section[]; total: number};

type Chord = {root: number; pad: number[]};
const D: Chord = {root: 38, pad: [57, 62, 66, 69]};
const A: Chord = {root: 33, pad: [57, 61, 64, 69]};
const Bm: Chord = {root: 35, pad: [54, 59, 62, 66]};
const G: Chord = {root: 31, pad: [55, 59, 62, 67]};
const bright = [D, A, Bm, G];
const tender = [Bm, G, D, A];

type Layers = {kick: boolean; clap: boolean; hats: 0 | 8 | 16; bass: boolean; arp: boolean; bell: boolean; padCutoff: number; padLevel: number; stabs: boolean};
const layers: Record<Mood, Layers> = {
  build: {kick: true, clap: false, hats: 8, bass: false, arp: true, bell: false, padCutoff: 900, padLevel: 0.55, stabs: true},
  drop: {kick: true, clap: true, hats: 8, bass: true, arp: true, bell: true, padCutoff: 3200, padLevel: 0.8, stabs: false},
  low: {kick: false, clap: false, hats: 0, bass: false, arp: false, bell: false, padCutoff: 520, padLevel: 0.75, stabs: false},
  groove: {kick: true, clap: true, hats: 8, bass: true, arp: true, bell: false, padCutoff: 2400, padLevel: 0.65, stabs: false},
  lift: {kick: true, clap: true, hats: 16, bass: true, arp: true, bell: true, padCutoff: 3600, padLevel: 0.7, stabs: false},
  break: {kick: false, clap: false, hats: 0, bass: false, arp: true, bell: false, padCutoff: 1100, padLevel: 0.85, stabs: false},
  finale: {kick: true, clap: true, hats: 16, bass: true, arp: true, bell: true, padCutoff: 4200, padLevel: 0.85, stabs: false},
};
const energetic = (mood: Mood) => mood === 'drop' || mood === 'finale';

// ---------- instruments (mono renders, placed by the arranger) ----------
function kick(): Float32Array {
  const n = Math.round(0.42 * RATE), out = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    phase += 2 * Math.PI * (48 + 110 * Math.exp(-t * 38)) / RATE;
    out[i] = Math.sin(phase) * Math.exp(-t * 7.5) + (t < 0.004 ? (1 - t / 0.004) * 0.35 : 0);
  }
  return out;
}
/** Filtered noise shaped by an envelope; a clap stacks three quick bursts before its tail. */
function noiseHit(seconds: number, decay: number, filter: Biquad, seed: number, bursts = 0): Float32Array {
  const n = Math.round(seconds * RATE), out = new Float32Array(n), rand = rng(seed);
  const gap = 0.011, tailStart = bursts * gap;
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    let env = t >= tailStart ? Math.exp(-(t - tailStart) * decay) : 0;
    for (let k = 0; k < bursts; k++) if (t >= k * gap) env += 0.7 * Math.exp(-(t - k * gap) * 90);
    out[i] = filter.run(rand() * 2 - 1) * env;
  }
  return out;
}
const clap = (seed: number) => noiseHit(0.32, 13, new Biquad('bandpass', 1350, 1.1), seed, 3);
const hat = (seed: number, open = false) => noiseHit(open ? 0.22 : 0.06, open ? 16 : 70, new Biquad('highpass', 7600, 0.8), seed);

function bassNote(note: number, seconds: number): Float32Array {
  const n = Math.round(seconds * RATE), out = new Float32Array(n);
  const saw = new Saw(), lp = new Biquad('lowpass', 340, 0.9), f = midiHz(note);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    phase += 2 * Math.PI * f / RATE;
    const env = adsr(t, seconds - 0.03, 0.004, 0.12, 0.7, 0.03);
    out[i] = (Math.sin(phase) * 0.8 + lp.run(saw.next(f)) * 0.55) * env;
  }
  return out;
}
function pluck(note: number, seed: number): Float32Array {
  const n = Math.round(0.34 * RATE), out = new Float32Array(n);
  const a = new Saw(rng(seed)()), b = new Saw(rng(seed + 1)()), lp = new Biquad('lowpass', 3000, 1.6), f = midiHz(note);
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    if (i % 32 === 0) lp.set(380 + 3600 * Math.exp(-t * 26));
    out[i] = lp.run(a.next(f) + b.next(f * 1.004)) * 0.5 * Math.exp(-t * 11) * Math.min(1, t / 0.002);
  }
  return out;
}
function bell(note: number, seconds = 1.6): Float32Array {
  const n = Math.round(seconds * RATE), out = new Float32Array(n), f = midiHz(note);
  let pc = 0, pm = 0;
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    pm += 2 * Math.PI * f * 3.5 / RATE;
    pc += 2 * Math.PI * f / RATE + Math.sin(pm) * 2.2 * Math.exp(-t * 6) * 2 * Math.PI * f / RATE;
    out[i] = Math.sin(pc) * Math.exp(-t * 2.6) * Math.min(1, t / 0.003);
  }
  return out;
}
/** Detuned supersaw chord with a swept low-pass; returns stereo with voices spread. */
function padChord(notes: number[], seconds: number, cutoffFrom: number, cutoffTo: number, seed: number): Stereo {
  const out = Stereo.seconds(seconds + 0.6);
  const rand = rng(seed);
  const detune = [-0.11, 0, 0.11];
  for (const note of notes) {
    detune.forEach((cents, v) => {
      const saw = new Saw(rand()), lp = new Biquad('lowpass', cutoffFrom, 0.8), f = midiHz(note + cents);
      const sig = new Float32Array(out.length);
      for (let i = 0; i < out.length; i++) {
        const t = i / RATE;
        if (i % 64 === 0) lp.set(cutoffFrom + (cutoffTo - cutoffFrom) * Math.min(1, t / seconds));
        sig[i] = lp.run(saw.next(f)) * adsr(t, seconds, 0.06, 0.4, 0.8, 0.5);
      }
      out.addMono(sig, 0, 0.09, (v - 1) * 0.7);
    });
  }
  return out;
}
function riser(seconds: number, seed: number): Float32Array {
  const n = Math.round(seconds * RATE), out = new Float32Array(n), rand = rng(seed), bp = new Biquad('bandpass', 400, 2.2);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const p = i / n;
    if (i % 32 === 0) bp.set(400 * (16 ** p));
    phase += 2 * Math.PI * (220 * 2 ** (p * 2)) / RATE;
    out[i] = (bp.run(rand() * 2 - 1) * 1.6 + Math.sin(phase) * 0.08) * p ** 2.2;
  }
  return out;
}
function crash(seed: number): Float32Array {
  const n = Math.round(2.4 * RATE), out = new Float32Array(n), rand = rng(seed), hp = new Biquad('highpass', 4200, 0.7);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    phase += 2 * Math.PI * (52 * (1 + Math.exp(-t * 20))) / RATE;
    out[i] = hp.run(rand() * 2 - 1) * 0.55 * Math.exp(-t * 1.9) + Math.sin(phase) * Math.exp(-t * 3.2) * 0.9;
  }
  return out;
}

// ---------- arranger ----------
export function compose(plan: ScorePlan): Stereo {
  const beat = 60 / plan.bpm, bar = beat * 4;
  const total = plan.total + 2.5;
  const drums = Stereo.seconds(total), music = Stereo.seconds(total), fx = Stereo.seconds(total), sends = Stereo.seconds(total);
  const side = new Float32Array(drums.length).fill(1);
  // Section dynamics: builds swell from half level so the following drop lands harder.
  const swell = new Float32Array(drums.length).fill(1);
  const at = (seconds: number) => Math.round(seconds * RATE);
  const kickSample = kick();
  let seed = 11;
  let barIndex = 0;

  plan.sections.forEach((section, si) => {
    const L = layers[section.mood];
    const bars = Math.max(1, Math.round(section.length / bar));
    const next = plan.sections[si + 1];
    const isLast = si === plan.sections.length - 1;
    const progression = section.mood === 'low' || section.mood === 'break' ? tender : bright;
    if (section.mood === 'build') {
      const a = at(section.start), b = Math.min(swell.length, at(section.start + section.length));
      for (let i = a; i < b; i++) swell[i] = 0.45 + 0.45 * ((i - a) / (b - a)) ** 1.5;
    }
    if (energetic(section.mood) || section.mood === 'lift') fx.addMono(crash(seed++), at(section.start), energetic(section.mood) ? 0.55 : 0.3);
    for (let b = 0; b < bars; b++, barIndex++) {
      const t0 = section.start + b * bar;
      const chord = progression[barIndex % 4];
      const ending = section.mood === 'finale' && isLast && b >= bars - 2;
      // Pads carry harmony throughout; the finale's last two bars hold one resolving D chord.
      if (!(ending && b === bars - 1)) {
        const length = ending ? bar * 2 : bar;
        const chordNotes = ending ? [...D.pad, 74] : chord.pad;
        const cutFrom = section.mood === 'build' ? L.padCutoff * (0.6 + 0.4 * b / bars) : L.padCutoff * 0.85;
        const pad = padChord(chordNotes, length, cutFrom, ending ? 5200 : L.padCutoff, seed++);
        music.mix(pad, L.padLevel, at(t0));
        sends.mix(pad, L.padLevel * 0.5, at(t0));
      }
      if (ending) {
        if (b === bars - 2) { fx.addMono(crash(seed++), at(t0), 0.6); drums.addMono(kickSample, at(t0), 0.9); music.addMono(bassNote(D.root, bar * 1.6), at(t0), 0.5); }
        continue;
      }
      for (let k = 0; k < 4; k++) {
        const tb = t0 + k * beat;
        // The final bar before a drop turns into a snare roll and drops the kick for a breath.
        const preDrop = b === bars - 1 && next && (energetic(next.mood) || next.mood === 'lift') && !energetic(section.mood);
        if (L.kick && !(preDrop && k === 3)) {
          drums.addMono(kickSample, at(tb), 0.95);
          for (let i = 0; i < at(beat); i++) { const x = at(tb) + i; if (x < side.length) side[x] = Math.min(side[x], 1 - 0.62 * Math.exp(-(i / RATE) / 0.11)); }
        }
        if (L.clap && (k === 1 || k === 3)) { const c = clap(seed++); drums.addMono(c, at(tb), 0.5); sends.addMono(c, at(tb), 0.25); }
        if (L.hats) for (let h = 0; h < L.hats / 4; h++) {
          const th = tb + h * beat * 4 / L.hats;
          if (L.hats === 8 && h === 0) continue;
          drums.addMono(hat(seed++, L.hats === 8 && h === 1 && k === 3), at(th), L.hats === 16 ? (h % 2 ? 0.2 : 0.11) : 0.22, h % 2 ? 0.25 : -0.2);
        }
        if (L.bass) {
          if (section.mood === 'finale' || section.mood === 'drop') music.addMono(bassNote(chord.root, beat * 0.92), at(tb), 0.55);
          else music.addMono(bassNote(chord.root + 12, beat * 0.45), at(tb + beat / 2), 0.5);
        }
        if (preDrop) for (let r = 0; r < 4; r++) drums.addMono(clap(seed++), at(tb + r * beat / 4), 0.12 + 0.1 * (k + r / 4));
        if (L.stabs && k % 2 === 0) { const s = padChord(chord.pad.map(n => n + 12), beat * 0.6, 2600, 1200, seed++); music.mix(s, 0.55, at(tb)); sends.mix(s, 0.35, at(tb)); }
      }
      if (L.arp) {
        const tones = [chord.pad[0] + 12, chord.pad[1] + 12, chord.pad[2] + 12, chord.pad[3] + 12];
        const pattern = [0, 1, 2, 3, 2, 1, 2, 3, 0, 2, 1, 3, 2, 3, 1, 2];
        for (let s = 0; s < 16; s++) {
          const p = pluck(tones[pattern[s]], seed++);
          const level = section.mood === 'low' ? 0 : (s % 4 === 0 ? 0.32 : 0.22) * (section.mood === 'break' ? 0.8 : 1);
          music.addMono(p, at(t0 + s * beat / 4), level, s % 2 ? 0.35 : -0.35);
          sends.addMono(p, at(t0 + s * beat / 4), level * 0.6);
        }
      }
      if (L.bell && barIndex % 2 === 0) {
        const motif = [[0, 78], [0.75, 81], [1.5, 83], [2.5, 81], [4, 86], [4.75, 83], [5.5, 81], [6.5, 78]];
        for (const [offset, note] of motif) {
          const tb = t0 + offset * beat;
          if (tb < section.start + section.length - 0.05) { const s = bell(note); music.addMono(s, at(tb), 0.16, 0.1); sends.addMono(s, at(tb), 0.2); }
        }
      }
    }
    if (next && (energetic(next.mood) || next.mood === 'lift') && !energetic(section.mood)) {
      const length = Math.min(section.length, bar * 1.5);
      fx.addMono(riser(length, seed++), at(next.start - length), section.mood === 'low' ? 0.5 : 0.38);
    }
  });

  // Side-chain the musical bus to the kick for a modern pumping feel.
  for (let i = 0; i < music.length; i++) {
    music.l[i] *= side[i] * swell[i]; music.r[i] *= side[i] * swell[i];
    drums.l[i] *= swell[i]; drums.r[i] *= swell[i];
  }
  const space = reverb(sends, 0.84, 0.3, 1);
  const echo = pingPong(sends, beat * 0.75, 0.38, 0.5);
  const master = Stereo.seconds(total);
  master.mix(drums, 1);
  master.mix(music, 0.95);
  master.mix(fx, 0.8);
  master.mix(space, 0.42);
  master.mix(echo, 0.22);
  // A soft high-pass keeps sub rumble out of laptop speakers.
  for (const ch of [master.l, master.r]) { const hp = new Biquad('highpass', 32, 0.7); for (let i = 0; i < master.length; i++) ch[i] = hp.run(ch[i]); }
  master.master(0.89, 1.25);
  return master;
}
