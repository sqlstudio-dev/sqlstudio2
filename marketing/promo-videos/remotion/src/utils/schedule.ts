import config from '../../config/video.json';
import en from '../../../narration/scripts/en.json';

// Pure scheduling: no manifest import, so asset scripts can plan cuts before public/assets.json exists.
export type Language = 'en' | 'pl';
export type NarrationKey = keyof typeof en;
export type Cut = keyof typeof config.cuts;
export type Clip = {src: string; duration: number};
export type Voices = Record<Language, Record<string, Clip>>;

export const launchScenes = ['hook', 'brand', 'scatter', 'design', 'query', 'visualize', 'migrate', 'roadmap', 'finale'] as const;
export type LaunchScene = (typeof launchScenes)[number];
/** Original SceneCard scenes, named after their narration lines; launch-* lines are voice-only. */
export type LegacyScene = Exclude<NarrationKey, `launch-${string}`>;
export type SceneId = LegacyScene | LaunchScene;

export const transitions = ['cut', 'fade', 'flash', 'zoom', 'iris', 'wipe'] as const;
export type Transition = (typeof transitions)[number];
export const moods = ['build', 'drop', 'low', 'groove', 'lift', 'break', 'finale'] as const;
export type Mood = (typeof moods)[number];

export type Shot = {
  scene: SceneId;
  seconds: number;
  /** Narration keys in preference order; the first approved take is used. Null keeps the scene silent. */
  voices: NarrationKey[];
  voiceAt: number;
  transition: Transition;
  mood: Mood;
};

/** Frames an incoming scene overlaps the outgoing one. */
export const transitionFrames: Record<Transition, number> = {cut: 0, fade: 8, flash: 6, zoom: 12, iris: 16, wipe: 14};

export const isLaunchScene = (value: string): value is LaunchScene => (launchScenes as readonly string[]).includes(value);
// Launch scene IDs must never shadow an original scene, or the preserved cuts would change.
for (const id of launchScenes) if (Object.hasOwn(en, id)) throw new Error('Launch scene shadows an original scene: ' + id);
const isNarrationKey = (value: string): value is NarrationKey => Object.hasOwn(en, value);
export const isLegacyScene = (value: string): value is LegacyScene => isNarrationKey(value) && !value.startsWith('launch-');
const oneOf = <T extends string>(list: readonly T[], value: unknown, fallback: T, what: string): T => {
  if (value === undefined) return fallback;
  if (typeof value === 'string' && (list as readonly string[]).includes(value)) return value as T;
  throw new Error('Unsupported ' + what + ': ' + String(value));
};

/** Validates one configured cut entry at the JSON boundary. */
export function parseShot(entry: Record<string, unknown>): Shot {
  const {scene, seconds} = entry;
  if (typeof scene !== 'string' || !(isLaunchScene(scene) || isLegacyScene(scene))) throw new Error('Unknown scene ' + String(scene));
  if (typeof seconds !== 'number' || !(seconds > 0)) throw new Error('Invalid duration for ' + scene);
  let voices: NarrationKey[];
  if (entry.voice === null) voices = [];
  else if (entry.voice === undefined) voices = isLegacyScene(scene) ? [scene] : [];
  else if (Array.isArray(entry.voice) && entry.voice.every(v => typeof v === 'string' && isNarrationKey(v))) voices = entry.voice as NarrationKey[];
  else throw new Error('Invalid voice list for ' + scene);
  const voiceAt = entry.voiceAt ?? 0;
  if (typeof voiceAt !== 'number' || voiceAt < 0 || voiceAt >= seconds) throw new Error('Invalid voiceAt for ' + scene);
  return {scene, seconds, voices, voiceAt,
    // Unconfigured entries (the original cuts) keep back-to-back scenes; SceneCard fades itself.
    transition: oneOf(transitions, entry.transition, 'cut', 'transition'),
    mood: oneOf(moods, entry.mood ?? entry.music, 'groove', 'music mood')};
}

export const shots = (cut: Cut): Shot[] => (config.cuts[cut] as Record<string, unknown>[]).map(parseShot);

/** Bar length in frames for beat-locked cuts, or 1 for free timing. */
export function gridFrames(cut: Cut): number {
  const score = (config.scores as Partial<Record<Cut, {bpm: number}>>)[cut];
  return score ? Math.round((4 * 60 / score.bpm) * config.fps) : 1;
}

export type Segment = {
  scene: SceneId;
  from: number;
  end: number;
  duration: number;
  transition: Transition;
  /** Overlap the next scene draws over this one, so this scene renders that many extra frames. */
  tail: number;
  mood: Mood;
  voice?: Clip & {key: NarrationKey; at: number; fallback: boolean};
};

export function schedule(cut: Cut, language: Language, voices: Voices): Segment[] {
  const grid = gridFrames(cut);
  const {fps} = config;
  let end = 0;
  const planned = shots(cut).map(shot => {
    const key = shot.voices.find(k => voices[language][k]);
    const clip = key && voices[language][key];
    const at = Math.round(shot.voiceAt * fps);
    const needed = clip ? at + Math.ceil((clip.duration + 0.25) * fps) : 0;
    // Long takes extend a scene by whole bars so later cuts stay on the beat.
    const duration = Math.ceil(Math.max(Math.round(shot.seconds * fps), needed) / grid) * grid;
    const from = end;
    end += duration;
    const voice = clip && key ? {...clip, key, at, fallback: key !== shot.voices[0]} : undefined;
    return {scene: shot.scene, from, end, duration, transition: shot.transition, tail: 0, mood: shot.mood, voice};
  });
  planned.forEach((segment, i) => { segment.tail = i + 1 < planned.length ? transitionFrames[planned[i + 1].transition] : 0; });
  return planned;
}
