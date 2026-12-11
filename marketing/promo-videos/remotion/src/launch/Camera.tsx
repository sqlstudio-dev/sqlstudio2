import type {ReactNode} from 'react';
import {Freeze, Img, OffthreadVideo, interpolate, staticFile} from 'remotion';
import type {Language} from '../utils/schedule';
import {assets, type Visual} from '../utils/timeline';
import {clamp, easeInOut, easeOut, fonts, pop, say, useStage, type Words} from './kit';

/** Normalised focus point (0–1 of the capture) and zoom relative to a cover fit, at a time in seconds. */
export type Key = {t: number; x: number; y: number; z: number};
export type Rect = readonly [x0: number, y0: number, x1: number, y1: number];
export type Highlight = {from: number; to: number; rect: Rect; label?: Words; below?: boolean};
/** Paints a plot region with its background, then sweeps it away so a captured chart appears to draw itself. */
export type Reveal = {from: number; to: number; rect: Rect; color: string};
export type Take = {media: string; from: number; trim?: number; keys: Key[]; highlights?: Highlight[]; reveal?: Reveal};

const FADE = 9;

function focusAt(keys: Key[], t: number): Omit<Key, 't'> {
  if (t <= keys[0].t) return keys[0];
  for (let i = 1; i < keys.length; i++) {
    const a = keys[i - 1], b = keys[i];
    if (t <= b.t) {
      const p = easeInOut((t - a.t) / (b.t - a.t));
      return {x: a.x + (b.x - a.x) * p, y: a.y + (b.y - a.y) * p, z: a.z * (b.z / a.z) ** p};
    }
  }
  return keys.at(-1)!;
}

type Projection = {s: number; tx: number; ty: number; iw: number; ih: number};
function project(visual: Visual, W: number, H: number, focus: Omit<Key, 't'>): Projection {
  const {width: iw, height: ih} = visual;
  const s = Math.max(W / iw, H / ih) * Math.max(1, focus.z);
  const tx = Math.min(0, Math.max(W - iw * s, W / 2 - focus.x * iw * s));
  const ty = Math.min(0, Math.max(H - ih * s, H / 2 - focus.y * ih * s));
  return {s, tx, ty, iw, ih};
}
const toScreen = (p: Projection, r: Rect) => ({left: p.tx + r[0] * p.iw * p.s, top: p.ty + r[1] * p.ih * p.s,
  width: (r[2] - r[0]) * p.iw * p.s, height: (r[3] - r[1]) * p.ih * p.s});

function TakeView({take, frame, W, H, accent, language, zoomScale}: {take: Take; frame: number; W: number; H: number; accent: string; language: Language; zoomScale: number}) {
  const {fps} = useStage();
  const visual = assets.visuals[take.media];
  if (!visual) return <Missing id={take.media} language={language}/>;
  const t = frame / fps;
  const focus = focusAt(take.keys, t);
  const p = project(visual, W, H, {...focus, z: 1 + (focus.z - 1) * zoomScale});
  const media = {position: 'absolute', left: 0, top: 0, width: p.iw, height: p.ih, transformOrigin: '0 0',
    transform: `translate(${p.tx}px, ${p.ty}px) scale(${p.s})`} as const;
  const trim = Math.round((take.trim ?? 0) * fps);
  const last = Math.max(0, Math.floor((visual.duration ?? 0) * fps) - trim - 1);
  return <div style={{position: 'absolute', inset: 0, overflow: 'hidden', background: '#1E1E1E'}}>
    {visual.kind === 'image'
      ? <Img src={staticFile(visual.src)} style={media}/>
      // Freeze holds the final recorded frame if a shot outlasts its clip.
      : <Freeze frame={Math.min(frame, last)}><OffthreadVideo src={staticFile(visual.src)} trimBefore={trim} muted style={media}/></Freeze>}
    {take.reveal && <RevealMask reveal={take.reveal} p={p} t={t} accent={accent}/>}
    {take.highlights?.map((h, i) => <HighlightBox key={i} h={h} p={p} frame={frame} accent={accent} language={language} W={W}/>)}
  </div>;
}

function RevealMask({reveal, p, t, accent}: {reveal: Reveal; p: Projection; t: number; accent: string}) {
  const progress = interpolate(t, [reveal.from, reveal.to], [0, 1], {...clamp, easing: easeInOut});
  if (progress >= 1) return null;
  const [x0, y0, x1, y1] = reveal.rect;
  const sweep = x0 + (x1 - x0) * progress;
  const box = toScreen(p, [sweep, y0, x1, y1]);
  return <>
    <div style={{position: 'absolute', ...box, background: reveal.color}}/>
    {progress > 0 && <div style={{position: 'absolute', left: box.left - 3, top: box.top, width: 6, height: box.height, borderRadius: 3,
      background: accent, boxShadow: `0 0 24px 6px ${accent}`}}/>}
  </>;
}

function HighlightBox({h, p, frame, accent, language, W}: {h: Highlight; p: Projection; frame: number; accent: string; language: Language; W: number}) {
  const {fps} = useStage();
  const t = frame / fps;
  if (t < h.from || t > h.to + 0.4) return null;
  const enter = pop(frame, fps, h.from * fps);
  const exit = interpolate(t, [h.to, h.to + 0.4], [1, 0], clamp);
  const box = toScreen(p, h.rect);
  const pad = 8;
  // Keep the label readable when the highlighted UI extends past the window edge (approximate text width).
  const label = h.label ? say(h.label, language) : '';
  const labelWidth = label.length * 13.5 + 40;
  const labelLeft = Math.min(Math.max(16, box.left - pad), W - 16 - labelWidth) - (box.left - pad);
  return <div style={{position: 'absolute', left: box.left - pad, top: box.top - pad, width: box.width + pad * 2, height: box.height + pad * 2,
    opacity: Math.min(1, enter) * exit, transform: `scale(${1.08 - 0.08 * enter})`}}>
    <div style={{position: 'absolute', inset: 0, borderRadius: 14, border: `3px solid ${accent}`,
      boxShadow: `0 0 0 6px ${accent}33, 0 0 40px ${accent}88, inset 0 0 30px ${accent}22`}}/>
    {label && <div style={{position: 'absolute', left: labelLeft, ...(h.below ? {top: '100%', marginTop: 12} : {bottom: '100%', marginBottom: 12}),
      whiteSpace: 'nowrap', padding: '9px 18px', borderRadius: 999, background: accent, color: '#120E1F', fontFamily: fonts.font,
      fontWeight: 700, fontSize: 24, boxShadow: '0 10px 30px rgba(0,0,0,0.35)',
      transform: `translateY(${(1 - interpolate(enter, [0, 1], [0, 1], clamp)) * 12}px)`}}>{label}</div>}
  </div>;
}

function Missing({id, language}: {id: string; language: Language}) {
  return <div style={{position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', background: '#2A1E2E', color: '#FFC23D',
    fontFamily: fonts.mono, fontSize: 26, textAlign: 'center', padding: 30}}>
    {language === 'en' ? 'CAPTURE REQUIRED' : 'BRAK NAGRANIA'}<br/>{id}</div>;
}

/** Plays a sequence of takes in a fixed viewport, dissolving between them with a small push-in. */
/** zoomScale damps key zooms for narrow viewports, whose cover fit already crops the capture's sides. */
export function Camera({takes, frame, width, height, accent, language, timeScale = 1, zoomScale = 1, children}: {
  takes: Take[]; frame: number; width: number; height: number; accent: string; language: Language; timeScale?: number; zoomScale?: number; children?: ReactNode;
}) {
  const {fps} = useStage();
  const starts = takes.map(take => Math.round(take.from * timeScale * fps));
  const active = starts.reduce((index, start, i) => frame >= start ? i : index, 0);
  const visible = [active - 1, active].filter(i => i >= 0 && (i === active || frame < starts[active] + FADE));
  return <div style={{position: 'relative', width, height, overflow: 'hidden'}}>
    {visible.map(i => {
      const local = frame - starts[i];
      const fadeIn = i === 0 ? 1 : interpolate(local, [0, FADE], [0, 1], {...clamp, easing: easeOut});
      return <div key={i} style={{position: 'absolute', inset: 0, opacity: fadeIn, transform: `scale(${1.04 - 0.04 * fadeIn})`}}>
        <TakeView take={takes[i]} frame={local} W={width} H={height} accent={accent} language={language} zoomScale={zoomScale}/>
      </div>;
    })}
    {children}
  </div>;
}
