import type {CSSProperties, ReactNode} from 'react';
import {Img, interpolate, staticFile, useCurrentFrame} from 'remotion';
import type {Language} from '../utils/schedule';
import {assets} from '../utils/timeline';
import {clamp, fonts, gradientText, pop, say, useStage, vivid, type FeatureKey, type Words} from './kit';

/** Floating application frame: neutral chrome, layered shadow and a coloured glow. */
export function AppWindow({width, height, title, glow, children, style}: {width: number; height: number; title: string; glow: string; children: ReactNode; style?: CSSProperties}) {
  const bar = 40;
  return <div style={{position: 'absolute', width, height: height + bar, borderRadius: 20, overflow: 'hidden', background: '#16141D',
    boxShadow: `0 50px 120px rgba(8,4,20,0.55), 0 0 0 1px rgba(255,255,255,0.12), 0 0 110px ${glow}66`, ...style}}>
    <div style={{height: bar, display: 'flex', alignItems: 'center', gap: 9, padding: '0 18px', background: 'linear-gradient(#24212D, #1C1A24)',
      borderBottom: '1px solid rgba(255,255,255,0.07)'}}>
      {[vivid.coral, vivid.sun, vivid.mint].map(c => <span key={c} style={{width: 13, height: 13, borderRadius: '50%', background: c, opacity: 0.9}}/>)}
      <span style={{flex: 1, textAlign: 'center', marginRight: 60, fontFamily: fonts.font, fontSize: 16, color: 'rgba(255,255,255,0.55)', letterSpacing: '0.02em'}}>{title}</span>
    </div>
    {children}
  </div>;
}

/**
 * Kinetic headline. Lines are separated by newlines; words wrapped in *asterisks* get the accent gradient.
 * Each word rises out of its own mask on a short stagger.
 */
export function Headline({text, size, color, accent, delay = 0, stagger = 3, align = 'left', weight = 700}: {
  text: string; size: number; color: string; accent: readonly [string, string]; delay?: number; stagger?: number; align?: 'left' | 'center'; weight?: number;
}) {
  const f = useCurrentFrame();
  const {fps} = useStage();
  let index = 0;
  return <div style={{fontFamily: fonts.font, fontWeight: weight, fontSize: size, lineHeight: 1.04, letterSpacing: '-0.035em', color, textAlign: align}}>
    {text.split('\n').map((line, li) => <div key={li} style={{display: 'flex', flexWrap: 'wrap', justifyContent: align === 'center' ? 'center' : 'flex-start', columnGap: size * 0.26}}>
      {line.split(' ').map((raw, wi) => {
        const accented = raw.startsWith('*') && raw.endsWith('*');
        const word = raw.replaceAll('*', '');
        const p = pop(f, fps, delay + index++ * stagger);
        return <span key={wi} style={{display: 'inline-block', overflow: 'hidden', paddingBottom: size * 0.12, marginBottom: -size * 0.12}}>
          <span style={{display: 'inline-block', transform: `translateY(${(1 - Math.min(1, p)) * 105}%) rotate(${(1 - Math.min(1, p)) * 4}deg)`,
            ...(accented ? gradientText(accent[0], accent[1]) : {})}}>{word}</span>
        </span>;
      })}
    </div>)}
  </div>;
}

export function Icon({name, size = 30, color = 'currentColor'}: {name: FeatureKey | 'check' | 'live' | 'spark' | 'arrow'; size?: number; color?: string}) {
  const common = {width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: color, strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round'} as const;
  switch (name) {
    case 'design': return <svg {...common}><rect x="3" y="3" width="7" height="6" rx="1.5"/><rect x="14" y="15" width="7" height="6" rx="1.5"/><rect x="14" y="3" width="7" height="6" rx="1.5"/><path d="M10 6h4M17.5 9v6"/></svg>;
    case 'query': return <svg {...common}><path d="M4 7l4 4-4 4M11 17h9"/></svg>;
    case 'visualize': return <svg {...common}><path d="M3 20h18M5 16l4-5 4 3 6-8"/></svg>;
    case 'migrate': return <svg {...common}><path d="M4 8h13l-3-3M20 16H7l3 3"/></svg>;
    case 'roadmap': return <svg {...common}><path d="M12 3l2.2 5.4L20 9l-4.4 3.8L17 19l-5-3-5 3 1.4-6.2L4 9l5.8-.6z"/></svg>;
    case 'check': return <svg {...common}><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>;
    case 'live': return <svg {...common}><circle cx="12" cy="12" r="3.5" fill={color}/><path d="M6.3 6.3a8 8 0 000 11.4M17.7 6.3a8 8 0 010 11.4"/></svg>;
    case 'spark': return <svg {...common}><path d="M12 3v5M12 16v5M3 12h5M16 12h5M6 6l3 3M15 15l3 3M18 6l-3 3M9 15l-3 3"/></svg>;
    case 'arrow': return <svg {...common}><path d="M5 12h14M13 6l6 6-6 6"/></svg>;
  }
}

/** Feature label with icon; springs in from the left. */
export function Chip({icon, label, color, delay = 0, dark = false}: {icon: FeatureKey; label: string; color: string; delay?: number; dark?: boolean}) {
  const f = useCurrentFrame();
  const {fps} = useStage();
  const p = pop(f, fps, delay);
  return <div style={{display: 'inline-flex', alignItems: 'center', gap: 12, padding: '10px 20px 10px 12px', borderRadius: 999,
    background: dark ? 'rgba(18,14,31,0.08)' : 'rgba(255,255,255,0.16)', border: `1px solid ${dark ? 'rgba(18,14,31,0.12)' : 'rgba(255,255,255,0.3)'}`,
    color: dark ? vivid.inkText : '#fff', fontFamily: fonts.font, fontWeight: 700, fontSize: 22, letterSpacing: '0.16em',
    opacity: Math.min(1, p), transform: `translateX(${(1 - Math.min(1, p)) * -30}px)`}}>
    <span style={{display: 'grid', placeItems: 'center', width: 40, height: 40, borderRadius: 999, background: color}}><Icon name={icon} size={24} color="#fff"/></span>
    {label}
  </div>;
}

export type Status = 'experimental' | 'planned';
export function StatusBadge({status, language, delay = 0}: {status: Status; language: Language; delay?: number}) {
  const f = useCurrentFrame();
  const {fps} = useStage();
  const p = Math.min(1, pop(f, fps, delay));
  const text: Words = status === 'experimental' ? ['EXPERIMENTAL · BRANCH PREVIEW', 'EKSPERYMENTALNE · WERSJA ROZWOJOWA'] : ['ON THE ROADMAP · NOT YET AVAILABLE', 'W PLANACH · JESZCZE NIEDOSTĘPNE'];
  return <div style={{display: 'inline-flex', alignItems: 'center', gap: 10, padding: '8px 16px', borderRadius: 10,
    background: status === 'experimental' ? vivid.sun : 'transparent', border: status === 'planned' ? '2px dashed rgba(255,255,255,0.7)' : 'none',
    color: status === 'experimental' ? '#2A1A00' : '#fff', fontFamily: fonts.mono, fontWeight: 700, fontSize: 19, letterSpacing: '0.08em',
    opacity: p, transform: `scale(${0.9 + 0.1 * p})`, transformOrigin: 'left center'}}>{say(text, language)}</div>;
}

export type PillSpec = {at: number; value?: number; text: Words; icon?: 'check' | 'live' | 'spark'};
/** Glassy stat pill; numeric values count up from zero after the pill lands. */
export function Pill({spec, language, color, frame}: {spec: PillSpec; language: Language; color: string; frame: number}) {
  const {fps} = useStage();
  const start = spec.at * fps;
  const p = pop(frame, fps, start);
  if (frame < start) return null;
  const count = spec.value === undefined ? undefined : Math.round(interpolate(frame, [start + 4, start + 22], [0, spec.value], clamp));
  return <div style={{display: 'inline-flex', alignItems: 'center', gap: 14, padding: '14px 26px 14px 16px', borderRadius: 999,
    background: 'rgba(255,255,255,0.94)', color: vivid.inkText, fontFamily: fonts.font, fontSize: 28, fontWeight: 600,
    boxShadow: `0 18px 50px rgba(10,6,30,0.35), 0 0 0 4px ${color}55`, opacity: Math.min(1, p * 1.4),
    transform: `translateY(${(1 - Math.min(1, p)) * 40}px) scale(${0.85 + 0.15 * p})`, transformOrigin: 'left center'}}>
    <span style={{display: 'grid', placeItems: 'center', width: 42, height: 42, borderRadius: 999, background: color}}>
      <Icon name={spec.icon ?? 'check'} size={24} color="#fff"/></span>
    {count !== undefined && <span style={{fontWeight: 800, fontVariantNumeric: 'tabular-nums'}}>{count}</span>}
    <span>{say(spec.text, language)}</span>
  </div>;
}

export function Logo({size, style}: {size: number; style?: CSSProperties}) {
  const logo = assets.visuals.logo;
  return logo ? <Img src={staticFile(logo.src)} style={{width: size, height: size, objectFit: 'contain', ...style}}/> : null;
}
