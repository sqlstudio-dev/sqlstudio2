import {existsSync} from 'node:fs';
import {mkdir, readFile, rename, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import config from '../../config/video.json';
import {schedule, type Cut, type Voices} from '../../src/utils/schedule';
import {digest, probe, project, stage, type Audio} from '../shared';
import {writeWav, type Stereo} from './dsp';
import {effectRecipes} from './effects';
import {compose, type ScorePlan} from './score';

const cacheDir = join(project, '.cache', 'audio');
const sources = ['dsp.ts', 'effects.ts', 'score.ts'].map(name => join(project, 'scripts', 'audio', name));

/** Renders once per (generator source, recipe input) and stages the WAV by content hash. */
async function cached(label: string, input: unknown, render: () => Stereo): Promise<Audio> {
  const code = (await Promise.all(sources.map(path => readFile(path, 'utf8')))).join('\n');
  const key = digest(code + JSON.stringify({label, input}));
  const path = join(cacheDir, key + '.wav');
  await mkdir(cacheDir, {recursive: true});
  const audio = existsSync(path) ? undefined : render();
  if (audio) {
    const tmp = path + '.' + randomUUID() + '.tmp';
    try { await writeWav(tmp, audio); await rename(tmp, path); } finally { await rm(tmp, {force: true}); }
  }
  return {src: await stage(path), duration: probe(path, 'audio')};
}

export async function generatedEffects(): Promise<Record<string, Audio>> {
  const out: Record<string, Audio> = {};
  for (const [name, recipe] of Object.entries(effectRecipes)) out[name] = await cached('effect:' + name, null, recipe);
  return out;
}

/** One beat-locked score per scored cut and language, planned from the measured narration. */
export async function generatedScores(voices: Voices): Promise<Record<string, Audio>> {
  const out: Record<string, Audio> = {};
  for (const [cut, {bpm}] of Object.entries(config.scores) as [Cut, {bpm: number}][]) {
    for (const language of ['en', 'pl'] as const) {
      const segments = schedule(cut, language, voices);
      const plan: ScorePlan = {bpm, total: segments.at(-1)!.end / config.fps,
        sections: segments.map(s => ({mood: s.mood, start: s.from / config.fps, length: s.duration / config.fps}))};
      out[cut + '.' + language] = await cached('score', plan, () => compose(plan));
    }
  }
  return out;
}
