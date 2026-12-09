import {AbsoluteFill, useCurrentFrame} from 'remotion';
import {drift, useStage, vivid} from './kit';

type Tone = {base: string; blobs: [string, string, string]; dots: string; shapes: string};
export const tones = {
  ink: {base: `linear-gradient(160deg, ${vivid.ink}, ${vivid.inkSoft})`, blobs: ['#5B2EE6', '#FF4F64', '#2F7CF6'], dots: 'rgba(255,255,255,0.06)', shapes: 'rgba(255,255,255,0.07)'},
  dim: {base: 'linear-gradient(160deg, #16151A, #232129)', blobs: ['#3A3742', '#2C2A33', '#403C48'], dots: 'rgba(255,255,255,0.04)', shapes: 'rgba(255,255,255,0.04)'},
  light: {base: `linear-gradient(160deg, ${vivid.cream}, #FFFFFF 55%, #FFF1F6)`, blobs: [vivid.sun, vivid.pink, vivid.sky], dots: 'rgba(27,21,48,0.07)', shapes: 'rgba(255,122,26,0.14)'},
} satisfies Record<string, Tone>;

export function featureTone(from: string, to: string, glow: string, accent: string): Tone {
  return {base: `linear-gradient(135deg, ${from}, ${to})`, blobs: [glow, accent, '#FFFFFF'], dots: 'rgba(255,255,255,0.09)', shapes: 'rgba(255,255,255,0.12)'};
}

/** Layered, slowly breathing colour field: gradient base, drifting light blobs, dot grid and floating geometry. */
export function Backdrop({tone, intensity = 1, shapes = true}: {tone: Tone; intensity?: number; shapes?: boolean}) {
  const f = useCurrentFrame();
  const {W, H, fps} = useStage();
  const blob = (i: number, x: number, y: number, size: number, alpha: number) => {
    const dx = drift(f, fps, 0.35 + i * 0.07, i * 2.1) * W * 0.05;
    const dy = drift(f, fps, 0.28 + i * 0.05, i * 1.3 + 1) * H * 0.05;
    return <div key={i} style={{position: 'absolute', left: x * W - size / 2 + dx, top: y * H - size / 2 + dy, width: size, height: size, borderRadius: '50%',
      background: `radial-gradient(circle, ${tone.blobs[i]} 0%, transparent 66%)`, opacity: alpha * intensity}}/>;
  };
  const big = Math.max(W, H);
  return <AbsoluteFill style={{background: tone.base, overflow: 'hidden'}}>
    {blob(0, 0.82, 0.18, big * 0.95, 0.55)}
    {blob(1, 0.12, 0.92, big * 0.8, 0.45)}
    {blob(2, 0.5, 0.5, big * 0.6, 0.12)}
    <AbsoluteFill style={{backgroundImage: `radial-gradient(${tone.dots} 1.6px, transparent 1.6px)`, backgroundSize: '34px 34px',
      backgroundPosition: `${(f * 0.25) % 34}px ${(f * 0.15) % 34}px`,
      maskImage: 'radial-gradient(ellipse at 30% 40%, black 10%, transparent 75%)', WebkitMaskImage: 'radial-gradient(ellipse at 30% 40%, black 10%, transparent 75%)'}}/>
    {shapes && <Geometry color={tone.shapes}/>}
  </AbsoluteFill>;
}

/** Sparse rings and rounded squares drifting at different depths for parallax. */
function Geometry({color}: {color: string}) {
  const f = useCurrentFrame();
  const {W, H, fps} = useStage();
  const items = [
    {x: 0.07, y: 0.2, s: 120, ring: true, depth: 0.6},
    {x: 0.9, y: 0.78, s: 180, ring: false, depth: 0.9},
    {x: 0.62, y: 0.08, s: 60, ring: false, depth: 0.4},
    {x: 0.3, y: 0.88, s: 90, ring: true, depth: 0.75},
  ];
  return <>{items.map((it, i) => <div key={i} style={{position: 'absolute', left: it.x * W + drift(f, fps, 0.4, i) * 30 * it.depth,
    top: it.y * H - (f / fps) * 14 * it.depth, width: it.s, height: it.s, borderRadius: it.ring ? '50%' : it.s * 0.28,
    border: `${it.ring ? 3 : 2}px solid ${color}`, background: it.ring ? 'transparent' : color,
    transform: `rotate(${(f / fps) * 12 * (i % 2 ? -1 : 1) + i * 20}deg)`}}/>)}</>;
}
