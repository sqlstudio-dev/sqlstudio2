import config from '../config/video.json';
import {featureSpecs} from '../src/launch/features';
import {directionFor} from '../src/utils/directions';
import {isLaunchScene, type LaunchScene} from '../src/utils/schedule';
import {assets, timeline, type Cut} from '../src/utils/timeline';
import {option} from './shared';

// Captures each launch scene frames directly; master renders must not fall back to placeholders.
const storyMedia: Record<Exclude<LaunchScene, keyof typeof featureSpecs>, string[]> = {
  hook: ['modeling-relationships', 'editor-results', 'time-series', 'migration-execution'],
  brand: ['logo', 'modeling-overview', 'editor-results', 'time-series'],
  scatter: [],
  roadmap: [],
  finale: ['logo'],
};

const cut = process.argv[2];
const language = option('lang') ?? 'en';
if (!Object.hasOwn(config.cuts, cut) || (language !== 'en' && language !== 'pl')) throw Error('Unsupported cut or language');
const missing: string[] = [];
for (const segment of timeline(cut as Cut, language)) {
  const scene = segment.scene;
  if (isLaunchScene(scene)) {
    const ids = scene in featureSpecs ? featureSpecs[scene as keyof typeof featureSpecs].takes.map(t => t.media)
      : storyMedia[scene as keyof typeof storyMedia];
    for (const id of ids) if (!assets.visuals[id]) missing.push(scene + ' / ' + id);
    continue;
  }
  const {mark, shots = []} = directionFor(scene);
  if (mark && !assets.visuals.logo) missing.push(scene + ' / logo');
  for (const [i, shot] of shots.entries()) {
    const start = Math.round(shot.at * segment.duration);
    const end = Math.round((shots[i + 1]?.at ?? 1) * segment.duration);
    const available = shot.assets.map(id => ({id, asset: assets.visuals[id]})).filter(x => x.asset);
    const hasMotion = available.some(x => x.asset.kind === 'video' && (x.asset.duration ?? 0) * config.fps > (x.id === 'database-modeling' ? start : 0));
    const covered = available.some(({id, asset}) => asset.kind === 'image' || Math.floor((asset.duration ?? 0) * config.fps) >= (id === 'database-modeling' ? end : end - start));
    if (!covered || (shot.motion && !hasMotion)) missing.push(scene + ' / ' + shot.label[0]);
  }
}
if (Object.hasOwn(config.scores, cut) && !assets.scores[cut + '.' + language]) missing.push('generated score ' + cut + '.' + language);
if (missing.length) throw Error('Missing shot coverage: ' + missing.join(', '));
console.log(cut + ' has coverage for all shots.');
