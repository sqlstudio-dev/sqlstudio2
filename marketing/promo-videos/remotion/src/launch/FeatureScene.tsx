import {AbsoluteFill, interpolate, useCurrentFrame} from 'remotion';
import type {Language, Segment} from '../utils/schedule';
import {Backdrop, featureTone} from './Backdrop';
import {Camera} from './Camera';
import {featureSpecs, type FeatureSpec} from './features';
import {clamp, drift, features, fonts, glide, say, useStage, type StageKind} from './kit';
import {AppWindow, Chip, Headline, Pill, StatusBadge} from './ui';

type Layout = {
  chip: {x: number; y: number};
  title: {x: number; y: number; w: number; size: number};
  window: {x: number; y: number; w: number; h: number};
  pills: {x: number; y: number; row: boolean};
};
const layouts: Record<StageKind, Layout> = {
  landscape: {chip: {x: 96, y: 196}, title: {x: 96, y: 272, w: 540, size: 84}, window: {x: 640, y: 170, w: 1190, h: 690}, pills: {x: 96, y: 690, row: false}},
  square: {chip: {x: 64, y: 58}, title: {x: 64, y: 124, w: 960, size: 64}, window: {x: 50, y: 352, w: 980, h: 540}, pills: {x: 64, y: 930, row: true}},
  vertical: {chip: {x: 72, y: 170}, title: {x: 72, y: 250, w: 940, size: 92}, window: {x: 40, y: 700, w: 1000, h: 860}, pills: {x: 72, y: 1660, row: false}},
};

export const featureTimeScale = (spec: FeatureSpec, segment: Segment, fps: number) => Math.min(1, segment.duration / fps / spec.nominal);

export function FeatureScene({segment, language, spec}: {segment: Segment; language: Language; spec: FeatureSpec}) {
  const f = useCurrentFrame();
  const {kind, W, H, scale, fps} = useStage();
  const L = layouts[kind];
  const colors = features[spec.key];
  const timeScale = featureTimeScale(spec, segment, fps);
  const enter = glide(f, fps, 4);
  const settle = interpolate(f, [0, segment.duration], [0, 1], clamp);
  // The window flies in with perspective, then keeps a slow parallax float for the rest of the shot.
  const rotY = kind === 'landscape' ? -16 * (1 - enter) - 5 + 3 * settle : -10 * (1 - enter);
  const rotX = kind === 'landscape' ? 4 * (1 - settle) : 6 * (1 - enter);
  const floatY = drift(f, fps, 0.9) * 6;
  const tail = Math.max(0, f - segment.duration);
  const exitPush = 1 + tail * 0.006;
  const {x, y, w, h} = L.window;
  return <AbsoluteFill style={{width: W, height: H, transform: `scale(${scale})`, transformOrigin: 'top left'}}>
    <Backdrop tone={featureTone(colors.from, colors.to, colors.glow, colors.accent)}/>
    <AbsoluteFill style={{transform: `scale(${exitPush})`}}>
      <div style={{position: 'absolute', left: L.chip.x, top: L.chip.y, display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap'}}>
        <Chip icon={spec.key} label={say(spec.label, language)} color={colors.glow} delay={2}/>
        {spec.status && kind !== 'landscape' && <StatusBadge status={spec.status} language={language} delay={10}/>}
      </div>
      <div style={{position: 'absolute', left: L.title.x, top: L.title.y, width: L.title.w}}>
        <Headline text={say(spec.title, language)} size={L.title.size} color="#FFFFFF" accent={['#FFFFFF', colors.accent]} delay={6}/>
        <div style={{marginTop: 22, fontFamily: fonts.font, fontSize: kind === 'square' ? 26 : 30, color: 'rgba(255,255,255,0.86)',
          opacity: glide(f, fps, 18), transform: `translateY(${(1 - glide(f, fps, 18)) * 16}px)`}}>{say(spec.sub, language)}</div>
        {spec.status && kind === 'landscape' && <div style={{marginTop: 22}}><StatusBadge status={spec.status} language={language} delay={14}/></div>}
      </div>
      <div style={{position: 'absolute', left: x, top: y + floatY, width: w, height: h + 40, perspective: 2600,
        opacity: Math.min(1, enter * 1.6), transform: `translate(${(1 - enter) * (kind === 'landscape' ? 260 : 0)}px, ${(1 - enter) * (kind === 'landscape' ? 40 : 220)}px)`}}>
        <AppWindow width={w} height={h} title={spec.window} glow={colors.glow} style={{transform: `rotateY(${rotY}deg) rotateX(${rotX}deg)`, transformOrigin: 'left center'}}>
          <Camera takes={spec.takes} frame={f} width={w} height={h} accent={colors.glow} language={language} timeScale={timeScale} zoomScale={kind === 'landscape' ? 1 : 0.6}/>
        </AppWindow>
      </div>
      <div style={{position: 'absolute', left: L.pills.x, top: L.pills.y, display: 'flex', flexDirection: L.pills.row ? 'row' : 'column', gap: 16, alignItems: 'flex-start'}}>
        {spec.pills.map((pill, i) => <Pill key={i} spec={{...pill, at: pill.at * timeScale}} language={language} color={colors.glow} frame={f}/>)}
      </div>
    </AbsoluteFill>
  </AbsoluteFill>;
}

export const DesignScene = (p: {segment: Segment; language: Language}) => <FeatureScene {...p} spec={featureSpecs.design}/>;
export const QueryScene = (p: {segment: Segment; language: Language}) => <FeatureScene {...p} spec={featureSpecs.query}/>;
export const VisualizeScene = (p: {segment: Segment; language: Language}) => <FeatureScene {...p} spec={featureSpecs.visualize}/>;
export const MigrateScene = (p: {segment: Segment; language: Language}) => <FeatureScene {...p} spec={featureSpecs.migrate}/>;
