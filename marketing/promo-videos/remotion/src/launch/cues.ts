import type {Segment} from '../utils/schedule';
import {featureSpecs} from './features';
import {featureTimeScale} from './FeatureScene';
import {HOOK_BEAT} from './StoryScenes';

/** A sound effect at a scene-local frame. Effects are mixed under the score and voice. */
export type Cue = {at: number; sound: string; gain: number};

const entrySounds: Partial<Record<Segment['transition'], Cue>> = {
  wipe: {at: 0, sound: 'swipe', gain: 0.55},
  zoom: {at: 0, sound: 'whoosh', gain: 0.5},
  iris: {at: 0, sound: 'whoosh-long', gain: 0.55},
};

export function sceneCues(segment: Segment, fps: number): Cue[] {
  const cues: Cue[] = [];
  const entry = entrySounds[segment.transition];
  if (entry) cues.push(entry);
  const s = (seconds: number) => Math.round(seconds * fps);
  switch (segment.scene) {
    case 'hook':
      for (let i = 0; i < 4; i++) cues.push({at: i * HOOK_BEAT, sound: 'hit', gain: 0.75});
      cues.push({at: 2, sound: 'whoosh', gain: 0.45});
      break;
    case 'brand':
      cues.push({at: 2, sound: 'shimmer', gain: 0.8}, {at: 12, sound: 'whoosh-long', gain: 0.45});
      break;
    case 'scatter':
      cues.push({at: segment.duration - 80, sound: 'swell', gain: 0.6}, {at: segment.duration - 18, sound: 'whoosh', gain: 0.5});
      break;
    case 'roadmap':
      cues.push({at: 4, sound: 'swell', gain: 0.55});
      break;
    case 'finale':
      for (let i = 0; i < 4; i++) cues.push({at: 8 + i * 15, sound: 'pop', gain: 0.6});
      cues.push({at: 96, sound: 'shimmer', gain: 0.7}, {at: 116, sound: 'pop', gain: 0.5});
      break;
    case 'design': case 'query': case 'visualize': case 'migrate': {
      const spec = featureSpecs[segment.scene];
      const k = featureTimeScale(spec, segment, fps);
      cues.push({at: 4, sound: 'whoosh', gain: 0.55});
      for (const take of spec.takes) {
        const start = take.from * k;
        if (start > 0) cues.push({at: s(start), sound: 'swipe', gain: 0.3});
        for (const h of take.highlights ?? []) cues.push({at: s(start + h.from), sound: 'pop', gain: 0.45});
      }
      for (const pill of spec.pills) {
        cues.push({at: s(pill.at * k), sound: 'pop', gain: 0.5});
        if (pill.value !== undefined) for (let t = 0; t < 4; t++) cues.push({at: s(pill.at * k) + 6 + t * 4, sound: 'tick', gain: 0.22});
      }
      for (const cue of spec.cues ?? []) cues.push({at: s(cue.at * k), sound: cue.sound, gain: cue.gain ?? 0.6});
      break;
    }
    default:
      break;
  }
  return cues.filter(cue => cue.at >= 0 && cue.at < segment.duration + segment.tail);
}
