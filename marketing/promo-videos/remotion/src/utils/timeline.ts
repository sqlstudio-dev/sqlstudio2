import config from '../../config/video.json';
import media from '../../public/assets.json';
import en from '../../../narration/scripts/en.json';
import pl from '../../../narration/scripts/pl.json';
import {schedule, type Clip, type Cut, type Language, type NarrationKey, type Voices} from './schedule';

export type {Clip, Cut, Language, NarrationKey, Segment, SceneId} from './schedule';
export type SceneKey = NarrationKey;
export type Format = keyof typeof config.formats;
export type FilmProps = {language: Language; format: Format};
export type Visual = {src: string; kind: 'video' | 'image'; width: number; height: number; duration?: number};
export type Assets = {
  visuals: Record<string, Visual>;
  narration: Voices;
  music?: Clip;
  scores: Record<string, Clip>;
  effects: Record<string, Clip>;
};
type RawManifest = {visuals: Record<string, {src: string; kind: string; width?: number; height?: number; duration?: number}>; narration: Voices;
  music?: Clip; scores?: Record<string, Clip>; effects: Record<string, Clip>};

// JSON imports widen string literals, so narrow the discriminator at this boundary.
function parseVisuals(input: RawManifest['visuals']): Assets['visuals'] {
  return Object.fromEntries(Object.entries(input).map(([id, visual]) => {
    const {kind, width, height} = visual;
    if (kind !== 'video' && kind !== 'image') throw new Error('Unsupported asset kind for ' + id);
    if (!width || !height) throw new Error('Missing pixel size for ' + id + '. Run npm run assets:prepare.');
    return [id, {...visual, kind, width, height}];
  }));
}
const raw: RawManifest = media;
export const assets: Assets = {...raw, scores: raw.scores ?? {}, visuals: parseVisuals(raw.visuals)};
export const scripts: Record<Language, Record<NarrationKey, string>> = {en, pl};
export const defaultProps: FilmProps = {language: 'en', format: 'landscape'};

export function timeline(cut: Cut, language: Language, voices: Voices = assets.narration) {
  return schedule(cut, language, voices);
}
