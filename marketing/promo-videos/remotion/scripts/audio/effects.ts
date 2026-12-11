// Original interface sound design. Each recipe is short, soft and tuned to D major to sit with the score.
import {Biquad, RATE, Stereo, midiHz, reverb, rng} from './dsp';

const render = (seconds: number, fn: (t: number, i: number) => number): Float32Array => {
  const n = Math.round(seconds * RATE), out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = fn(i / RATE, i);
  return out;
};
const withSpace = (dry: Stereo, wet: number): Stereo => { dry.mix(reverb(dry, 0.78, 0.35, 1), wet); return dry; };

/** Airy whoosh for windows flying in: band-passed noise swept up then down, panned across. */
function whoosh(seed: number, seconds = 0.55): Stereo {
  const rand = rng(seed), bp = new Biquad('bandpass', 400, 1.4), n = Math.round(seconds * RATE);
  const out = new Stereo(n);
  for (let i = 0; i < n; i++) {
    const p = i / n;
    if (i % 32 === 0) bp.set(350 + 2600 * Math.sin(Math.PI * Math.min(1, p * 1.15)));
    const s = bp.run(rand() * 2 - 1) * Math.sin(Math.PI * p) ** 1.6;
    const pan = (p * 2 - 1) * 0.8, a = (pan + 1) * Math.PI / 4;
    out.l[i] = s * Math.cos(a); out.r[i] = s * Math.sin(a);
  }
  return withSpace(out, 0.25);
}
/** Quick high swipe for wipe transitions. */
function swipe(seed: number): Stereo {
  const rand = rng(seed), hp = new Biquad('highpass', 2000, 0.8), n = Math.round(0.28 * RATE), out = new Stereo(n);
  for (let i = 0; i < n; i++) {
    const p = i / n;
    if (i % 32 === 0) hp.set(1500 + 6000 * p);
    const s = hp.run(rand() * 2 - 1) * Math.sin(Math.PI * p) ** 2;
    out.l[i] = s * (1 - p * 0.6); out.r[i] = s * (0.4 + p * 0.6);
  }
  return withSpace(out, 0.2);
}
/** Rounded pop for callouts appearing. */
function pop(): Stereo {
  let phase = 0;
  const s = render(0.12, t => { phase += 2 * Math.PI * (620 + 900 * (1 - Math.exp(-t * 60))) / RATE; return Math.sin(phase) * Math.exp(-t * 38) * Math.min(1, t / 0.002); });
  const out = new Stereo(s.length); out.addMono(s, 0, 1); return withSpace(out, 0.15);
}
/** Crisp digital tick for counters. */
function tick(): Stereo {
  let phase = 0;
  const s = render(0.04, t => { phase += 2 * Math.PI * 2350 / RATE; return Math.sin(phase) * Math.exp(-t * 160); });
  const out = new Stereo(s.length); out.addMono(s, 0, 0.8); return out;
}
/** Two-note success chime (A5 → D6), FM bell timbre. */
function chime(): Stereo {
  const out = Stereo.seconds(1.6);
  for (const [delay, note] of [[0, 81], [0.11, 86]] as const) {
    const f = midiHz(note);
    let pc = 0, pm = 0;
    const s = render(1.4, t => {
      pm += 2 * Math.PI * f * 2 / RATE;
      pc += 2 * Math.PI * f / RATE * (1 + Math.sin(pm) * 0.9 * Math.exp(-t * 9));
      return Math.sin(pc) * Math.exp(-t * 3.4) * Math.min(1, t / 0.003);
    });
    out.addMono(s, Math.round(delay * RATE), 0.6, delay ? 0.25 : -0.25);
  }
  return withSpace(out, 0.35);
}
/** Punchy thump with a noise transient for kinetic word slams. */
function hit(seed: number): Stereo {
  const rand = rng(seed), lp = new Biquad('lowpass', 2400, 0.7);
  let phase = 0;
  const s = render(0.35, t => {
    phase += 2 * Math.PI * (58 + 90 * Math.exp(-t * 30)) / RATE;
    return Math.sin(phase) * Math.exp(-t * 12) + lp.run(rand() * 2 - 1) * Math.exp(-t * 55) * 0.45;
  });
  const out = new Stereo(s.length); out.addMono(s, 0, 1); return withSpace(out, 0.2);
}
/** Glittering upward arpeggio for the logo reveal. */
function shimmer(): Stereo {
  const out = Stereo.seconds(1.8);
  [74, 78, 81, 86, 90, 93].forEach((note, k) => {
    const f = midiHz(note);
    let phase = 0;
    const s = render(1.1, t => { phase += 2 * Math.PI * f / RATE; return (Math.sin(phase) + 0.3 * Math.sin(phase * 2.01)) * Math.exp(-t * 4.5) * Math.min(1, t / 0.004); });
    out.addMono(s, Math.round(k * 0.045 * RATE), 0.22, (k / 5) * 1.2 - 0.6);
  });
  return withSpace(out, 0.6);
}
/** Gentle tonal swell, used to lift into the roadmap teaser. */
function swell(): Stereo {
  const out = Stereo.seconds(1.4);
  for (const note of [62, 69, 74]) {
    const f = midiHz(note);
    let phase = 0;
    const s = render(1.2, t => { phase += 2 * Math.PI * f / RATE; const p = t / 1.2; return Math.sin(phase) * Math.sin(Math.PI * p) ** 1.5; });
    out.addMono(s, 0, 0.3, note === 69 ? 0 : note === 62 ? -0.4 : 0.4);
  }
  return withSpace(out, 0.5);
}

export const effectRecipes: Record<string, () => Stereo> = {
  whoosh: () => whoosh(3),
  'whoosh-long': () => whoosh(7, 0.9),
  swipe: () => swipe(5),
  pop,
  tick,
  chime,
  hit: () => hit(9),
  shimmer,
  swell,
};
