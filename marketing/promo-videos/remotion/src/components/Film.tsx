import type {ComponentType} from 'react';
import {AbsoluteFill, Audio, Loop, Sequence, staticFile, useCurrentFrame, useVideoConfig} from 'remotion';
import config from '../../config/video.json';
import {theme} from '../utils/theme';
import {Intro} from '../scenes/Intro';
import {Problem} from '../scenes/Problem';
import {Solution} from '../scenes/Solution';
import {ProductDemo} from '../scenes/ProductDemo';
import {AIShowcase} from '../scenes/AIShowcase';
import {FeatureShowcase} from '../scenes/FeatureShowcase';
import {DatabaseWorkflow} from '../scenes/DatabaseWorkflow';
import {DatabaseModeling} from '../scenes/DatabaseModeling';
import {DatabaseMigration} from '../scenes/DatabaseMigration';
import {SceneFade} from '../transitions/SceneFade';
import {Outro} from '../scenes/Outro';
import {BrandScene, FinaleScene, HookScene, ProblemScene, RoadmapScene} from '../launch/StoryScenes';
import {DesignScene, MigrateScene, QueryScene, VisualizeScene} from '../launch/FeatureScene';
import {EntryTransition} from '../launch/Transition';
import {sceneCues} from '../launch/cues';
import {isLaunchScene, type LegacyScene, type LaunchScene} from '../utils/schedule';
import {assets, timeline, type Cut, type FilmProps, type Segment} from '../utils/timeline';
import type {SceneProps} from './sceneTypes';

const legacy: Record<LegacyScene, ComponentType<SceneProps>> = {
  intro: Intro, problem: Problem, modeling: DatabaseModeling, migrations: DatabaseMigration,
  editor: ProductDemo, visualization: FeatureShowcase, ai: AIShowcase, outro: Outro, solution: Solution, workflow: DatabaseWorkflow,
  'modeling-overview': DatabaseModeling, 'modeling-relationships': DatabaseModeling, 'modeling-edit': DatabaseModeling,
  'modeling-fulfillment': DatabaseModeling, 'modeling-ddl': DatabaseModeling,
  'migrations-source': DatabaseMigration, 'migrations-mapping': DatabaseMigration, 'migrations-review': DatabaseMigration,
  'migrations-transfer': DatabaseMigration,
};
const launch: Record<LaunchScene, ComponentType<SceneProps>> = {
  hook: HookScene, brand: BrandScene, scatter: ProblemScene, design: DesignScene, query: QueryScene,
  visualize: VisualizeScene, migrate: MigrateScene, roadmap: RoadmapScene, finale: FinaleScene,
};

/** Bed level at a frame: fades at the film's edges and ducks smoothly under every voice take. */
export function musicLevel(f: number, fps: number, end: number, segments: Segment[],
  {level = config.audio.music, ducked = config.audio.ducked, fadeIn = 1} = {}) {
  const edge = Math.max(0, Math.min(1, f / fps / fadeIn, (end - 1 - f) / fps));
  let duck = 0;
  for (const {from, voice} of segments) {
    if (!voice) continue;
    const start = from + voice.at, voiceEnd = start + Math.ceil(voice.duration * fps);
    const attack = (f - start + fps * 0.22) / (fps * 0.22);
    const release = 1 - (f - voiceEnd) / (fps * 0.48);
    duck = Math.max(duck, Math.min(1, attack, release));
  }
  return edge * (level + (ducked - level) * duck);
}

const legacyCues: Partial<Record<LegacyScene, string>> = {intro: 'logo-reveal', editor: 'click', visualization: 'data-pulse', ai: 'rise', outro: 'success'};

export function Film({cut, language}: FilmProps & {cut: Cut}) {
  const f = useCurrentFrame();
  const {fps, durationInFrames} = useVideoConfig();
  const segments = timeline(cut, language);
  const score = assets.scores[cut + '.' + language];
  return <AbsoluteFill style={{background: theme.background}}>
    {score
      ? <Audio src={staticFile(score.src)} volume={musicLevel(f, fps, durationInFrames, segments, {level: config.audio.score, ducked: config.audio.scoreDucked, fadeIn: 0.05})}/>
      : assets.music && <Loop durationInFrames={Math.max(1, Math.floor(assets.music.duration * fps))}>
          <Audio src={staticFile(assets.music.src)} volume={musicLevel(f, fps, durationInFrames, segments)}/>
        </Loop>}
    {segments.map(segment => {
      const scene = segment.scene;
      const props = {segment, language};
      if (isLaunchScene(scene)) {
        const Scene = launch[scene];
        return <Sequence key={segment.from} from={segment.from} durationInFrames={segment.duration + segment.tail} name={scene}>
          <EntryTransition type={segment.transition}><Scene {...props}/></EntryTransition>
          {segment.voice && <Sequence from={segment.voice.at} name={'voice ' + segment.voice.key}>
            <Audio src={staticFile(segment.voice.src)} volume={config.audio.narration}/></Sequence>}
          {sceneCues(segment, fps).map((cue, i) => {
            const effect = assets.effects[cue.sound];
            return effect && <Sequence key={i} from={cue.at} durationInFrames={Math.ceil(effect.duration * fps)} name={'sfx ' + cue.sound}>
              <Audio src={staticFile(effect.src)} volume={config.audio.effects * cue.gain}/></Sequence>;
          })}
        </Sequence>;
      }
      const Scene = legacy[scene];
      const effect = assets.effects[legacyCues[scene] ?? 'whoosh-soft'];
      return <Sequence key={segment.from} from={segment.from} durationInFrames={segment.duration} name={scene}>
        <SceneFade duration={segment.duration}><Scene {...props}/></SceneFade>
        {segment.voice && <Audio src={staticFile(segment.voice.src)} volume={config.audio.narration}/>}
        {effect && <Audio src={staticFile(effect.src)} volume={config.audio.effects}/>}
      </Sequence>;
    })}
  </AbsoluteFill>;
}
