import {AbsoluteFill, interpolate, useCurrentFrame} from 'remotion';
import product from '../../config/product.json';
import type {Language, Segment} from '../utils/schedule';
import {Backdrop, featureTone, tones} from './Backdrop';
import {Camera, type Take} from './Camera';
import {clamp, drift, easeInOut, features, fonts, glide, gradientText, pop, say, tween, useStage, vivid, type FeatureKey, type Words} from './kit';
import {AppWindow, Headline, Icon, Logo, StatusBadge} from './ui';

type SceneProps = {segment: Segment; language: Language};
const Stage = ({children}: {children: React.ReactNode}) => {
  const {W, H, scale} = useStage();
  return <AbsoluteFill style={{width: W, height: H, transform: `scale(${scale})`, transformOrigin: 'top left', overflow: 'hidden'}}>{children}</AbsoluteFill>;
};

export const verbs: {key: Exclude<FeatureKey, 'roadmap'>; word: Words}[] = [
  {key: 'design', word: ['Design.', 'Projektuj.']},
  {key: 'query', word: ['Query.', 'Pytaj.']},
  {key: 'visualize', word: ['Visualize.', 'Wizualizuj.']},
  {key: 'migrate', word: ['Migrate.', 'Migruj.']},
];

// ---------------- Hook: four verbs slam in on the beat over real product glimpses ----------------
const glimpses: Take[] = [
  {media: 'modeling-relationships', from: 0, keys: [{t: 0, x: 0.42, y: 0.3, z: 1.15}, {t: 1, x: 0.48, y: 0.32, z: 1.35}]},
  {media: 'editor-results', from: 0, keys: [{t: 0, x: 0.32, y: 0.36, z: 1.9}, {t: 1, x: 0.36, y: 0.42, z: 2.2}]},
  {media: 'time-series', from: 0, keys: [{t: 0, x: 0.45, y: 0.45, z: 1.25}, {t: 1, x: 0.5, y: 0.45, z: 1.4}], reveal: {from: 0, to: 0.75, rect: [0.062, 0.125, 0.985, 0.862], color: '#1E1E1E'}},
  {media: 'migration-execution', from: 0, trim: 9, keys: [{t: 0, x: 0.7, y: 0.5, z: 1.5}, {t: 1, x: 0.72, y: 0.58, z: 1.7}]},
];
export const HOOK_BEAT = 30;

export function HookScene({language}: SceneProps) {
  const f = useCurrentFrame();
  const {kind, W, H, fps} = useStage();
  const beat = Math.min(3, Math.floor(f / HOOK_BEAT));
  const local = f - beat * HOOK_BEAT;
  const {key, word} = verbs[beat];
  const c = features[key];
  const hit = pop(local, fps, 0);
  const flash = interpolate(local, [0, 8], [0.32, 0], clamp);
  const dir = [[1, 0], [0, 1], [-1, 0], [0, -1]][beat];
  const slide = 1 - glide(local, fps);
  const outro = tween(f, 104, 122, 0, 1);
  const win = kind === 'landscape' ? {x: 880, y: 170, w: 1000, h: 600} : kind === 'square' ? {x: 80, y: 90, w: 920, h: 520} : {x: 60, y: 240, w: 960, h: 760};
  const wordSize = kind === 'landscape' ? 190 : kind === 'square' ? 150 : 150;
  const wordPos = kind === 'landscape' ? {left: 110, top: 430} : kind === 'square' ? {left: 70, top: 700} : {left: 70, top: 1140};
  return <Stage>
    <Backdrop tone={featureTone(vivid.ink, c.from, c.glow, c.accent)} intensity={0.8}/>
    <div style={{position: 'absolute', left: win.x + dir[0] * slide * 220, top: win.y + dir[1] * slide * 160, width: win.w, height: win.h + 40,
      transform: `perspective(2400px) rotateY(${kind === 'landscape' ? -14 : 0}deg) rotateZ(${(beat % 2 ? 1 : -1) * 2}deg) scale(${1 + outro * 0.25})`, opacity: 1 - outro}}>
      <AppWindow width={win.w} height={win.h} title="SQLStudio" glow={c.glow}>
        <Camera key={beat} takes={[glimpses[beat]]} frame={local} width={win.w} height={win.h} accent={c.glow} language={language}/>
      </AppWindow>
    </div>
    <div style={{position: 'absolute', ...wordPos, fontFamily: fonts.font, fontWeight: 700, fontSize: wordSize, letterSpacing: '-0.05em', lineHeight: 1,
      transform: `scale(${1.35 - 0.35 * Math.min(1.2, hit)}) translateY(${outro * -40}px)`, transformOrigin: 'left center', opacity: 1 - outro,
      textShadow: '0 20px 60px rgba(0,0,0,0.35)'}}>
      <span style={gradientText('#FFFFFF', c.accent)}>{say(word, language)}</span>
    </div>
    <div style={{position: 'absolute', left: wordPos.left, top: wordPos.top + wordSize * 1.12, display: 'flex', gap: 12, opacity: 1 - outro}}>
      {verbs.map((v, i) => <span key={v.key} style={{width: i === beat ? 64 : 22, height: 8, borderRadius: 4, background: i <= beat ? features[v.key].glow : 'rgba(255,255,255,0.25)'}}/>)}
    </div>
    <AbsoluteFill style={{background: c.glow, opacity: flash, mixBlendMode: 'screen'}}/>
    <AbsoluteFill style={{background: vivid.cream, opacity: outro}}/>
  </Stage>;
}

// ---------------- Brand: logo burst on a light field, product windows fan up beneath ----------------
export function BrandScene({language}: SceneProps) {
  const f = useCurrentFrame();
  const {kind, W, H, fps} = useStage();
  const logoIn = pop(f, fps, 2);
  const tag = glide(f, fps, 22);
  const fan = glide(f, fps, 12);
  const centerY = kind === 'vertical' ? 560 : kind === 'square' ? 300 : 300;
  const logoSize = kind === 'landscape' ? 150 : 140;
  const wordSize = kind === 'landscape' ? 150 : 118;
  const windows: {media: string; keys: Take['keys']; color: string}[] = [
    {media: 'modeling-overview', keys: [{t: 0, x: 0.5, y: 0.4, z: 1.2}, {t: 6, x: 0.5, y: 0.45, z: 1.35}], color: features.design.glow},
    {media: 'editor-results', keys: [{t: 0, x: 0.35, y: 0.4, z: 1.5}, {t: 6, x: 0.38, y: 0.45, z: 1.7}], color: features.query.glow},
    {media: 'time-series', keys: [{t: 0, x: 0.5, y: 0.45, z: 1.15}, {t: 6, x: 0.5, y: 0.45, z: 1.3}], color: features.visualize.glow},
  ];
  const ww = kind === 'landscape' ? 760 : 560, wh = Math.round(ww * 0.58);
  const fanTop = kind === 'vertical' ? 1080 : kind === 'square' ? 640 : 610;
  return <Stage>
    <Backdrop tone={tones.light}/>
    {[0, 1, 2].map(i => {
      const ring = interpolate(f - 2 - i * 5, [0, 40], [0, 1], {...clamp, easing: easeInOut});
      return <div key={i} style={{position: 'absolute', left: W / 2 - 400, top: centerY - 400, width: 800, height: 800, borderRadius: '50%',
        border: `${6 - i * 1.5}px solid ${[vivid.orange, vivid.pink, vivid.sky][i]}`, opacity: (1 - ring) * 0.7, transform: `scale(${0.2 + ring * 1.1})`}}/>;
    })}
    {windows.map((w, i) => {
      const spread = (i - 1);
      const x = W / 2 - ww / 2 + spread * (kind === 'landscape' ? 560 : 330) * fan;
      const y = fanTop + (1 - fan) * 500 + Math.abs(spread) * 50 + drift(f, fps, 0.8, i) * 6;
      return <div key={w.media} style={{position: 'absolute', left: x, top: y, width: ww, zIndex: i === 1 ? 2 : 1,
        transform: `rotate(${spread * 7 * fan}deg)`, transformOrigin: 'center bottom'}}>
        <AppWindow width={ww} height={wh} title="SQLStudio" glow={w.color} style={{position: 'relative'}}>
          <Camera takes={[{media: w.media, from: 0, keys: w.keys}]} frame={f} width={ww} height={wh} accent={w.color} language={language}/>
        </AppWindow>
      </div>;
    })}
    <div style={{position: 'absolute', left: 0, right: 0, top: centerY - logoSize / 2, display: 'flex', flexDirection: kind === 'landscape' ? 'row' : 'column',
      alignItems: 'center', justifyContent: 'center', gap: kind === 'landscape' ? 40 : 24, zIndex: 3}}>
      <Logo size={logoSize} style={{transform: `scale(${logoIn}) rotate(${(1 - Math.min(1, logoIn)) * -40}deg)`, filter: 'drop-shadow(0 20px 40px rgba(255,122,26,0.45))', borderRadius: 30}}/>
      <Headline text={'SQL*Studio*'} size={wordSize} color={vivid.inkText} accent={[vivid.orange, vivid.coral]} delay={8} weight={700}/>
    </div>
    <div style={{position: 'absolute', left: 0, right: 0, top: centerY + (kind === 'landscape' ? 120 : 250), textAlign: 'center', zIndex: 3,
      fontFamily: fonts.font, fontSize: kind === 'landscape' ? 44 : 40, color: vivid.inkText, opacity: tag, transform: `translateY(${(1 - tag) * 24}px)`}}>
      {say(['The open-source database workspace', 'Otwarte środowisko baz danych'], language)}
    </div>
  </Stage>;
}

// ---------------- Problem: the scattered "before" state collapses into one bright point ----------------
const ghostCards: {label: Words; icon: 'grid' | 'code' | 'boxes'; x: number; y: number; r: number}[] = [
  {label: ['Diagrams', 'Diagramy'], icon: 'boxes', x: 0.2, y: 0.3, r: -9},
  {label: ['Queries', 'Zapytania'], icon: 'code', x: 0.8, y: 0.28, r: 7},
  {label: ['Spreadsheets', 'Arkusze'], icon: 'grid', x: 0.52, y: 0.74, r: -4},
];
function GhostContent({icon}: {icon: 'grid' | 'code' | 'boxes'}) {
  const line = (w: number, key: number) => <div key={key} style={{height: 14, width: `${w}%`, borderRadius: 7, background: 'rgba(255,255,255,0.13)', marginBottom: 16}}/>;
  if (icon === 'code') return <div style={{padding: 28}}>{[70, 45, 82, 30, 60, 52].map(line)}</div>;
  if (icon === 'grid') return <div style={{padding: 24, display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8}}>
    {Array.from({length: 20}, (_, i) => <div key={i} style={{height: 30, borderRadius: 4, background: `rgba(255,255,255,${i < 4 ? 0.18 : 0.08})`}}/>)}</div>;
  return <div style={{position: 'relative', height: '100%'}}>
    {[[20, 25], [62, 18], [40, 62]].map(([x, y], i) => <div key={i} style={{position: 'absolute', left: `${x}%`, top: `${y}%`, width: '26%', height: '24%',
      borderRadius: 8, border: '2px solid rgba(255,255,255,0.2)', background: 'rgba(255,255,255,0.06)'}}/>)}
    <svg style={{position: 'absolute', inset: 0}} width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none">
      <path d="M 46 37 L 62 30 M 40 49 L 50 62" stroke="rgba(255,255,255,0.2)" strokeWidth="0.5" strokeDasharray="1.5 1.5" vectorEffect="non-scaling-stroke"/></svg>
  </div>;
}

export function ProblemScene({segment, language}: SceneProps) {
  const f = useCurrentFrame();
  const {kind, W, H, fps} = useStage();
  const total = segment.duration;
  // Cards converge, the line reads for about a second, then the light blooms into the next scene's iris.
  const gather = tween(f, total - 80, total - 48, 0, 1);
  const bloom = tween(f, total - 16, total, 0, 1);
  const cw = kind === 'landscape' ? 460 : 400, ch = Math.round(cw * 0.66);
  const textTop = kind === 'landscape' ? 430 : kind === 'square' ? 440 : 820;
  return <Stage>
    <Backdrop tone={tones.dim} shapes={false}/>
    {ghostCards.map((card, i) => {
      const wobble = drift(f, fps, 1.3, i * 2) * 8;
      const spread = 1 + interpolate(f, [0, total - 80], [0, 0.08], clamp);
      const cx = W / 2 + (card.x * W - W / 2) * spread * (1 - gather);
      const cy = H / 2 + (card.y * H - H / 2) * spread * (1 - gather);
      const enter = glide(f, fps, i * 6);
      return <div key={i} style={{position: 'absolute', left: cx - cw / 2, top: cy - ch / 2 + wobble, width: cw, height: ch, borderRadius: 18,
        background: '#24222B', border: '1px solid rgba(255,255,255,0.12)', boxShadow: '0 30px 70px rgba(0,0,0,0.5)', overflow: 'hidden',
        transform: `rotate(${card.r * (1 - gather)}deg) scale(${(0.9 + 0.1 * enter) * (1 - gather * 0.75)})`, opacity: enter * (1 - bloom)}}>
        <div style={{height: 46, display: 'flex', alignItems: 'center', padding: '0 18px', gap: 10, borderBottom: '1px solid rgba(255,255,255,0.08)',
          fontFamily: fonts.font, fontSize: 22, color: 'rgba(255,255,255,0.65)'}}>
          <span style={{width: 10, height: 10, borderRadius: 5, background: 'rgba(255,255,255,0.3)'}}/>{say(card.label, language)}</div>
        <div style={{height: ch - 46}}><GhostContent icon={card.icon}/></div>
      </div>;
    })}
    <div style={{position: 'absolute', left: W / 2 - 160, top: H / 2 - 160, width: 320, height: 320, borderRadius: '50%',
      background: `radial-gradient(circle, #FFFFFF 0%, ${vivid.sun} 25%, ${vivid.orange} 50%, ${vivid.violet}00 72%)`,
      transform: `scale(${gather * 0.6 + bloom * 6})`, opacity: gather}}/>
    <div style={{position: 'absolute', left: 0, right: 0, top: textTop, display: 'grid', placeItems: 'center', opacity: 1 - gather}}>
      <Headline text={say(['Your work,\n*scattered.*', 'Twoja praca,\n*rozproszona.*'], language)} size={kind === 'landscape' ? 120 : 100}
        color="#E9E6F0" accent={['#8E8A99', '#C9C4D6']} align="center" delay={10} stagger={4}/>
    </div>
    <div style={{position: 'absolute', left: 0, right: 0, top: kind === 'vertical' ? 420 : kind === 'square' ? 150 : 170, display: 'grid', placeItems: 'center', opacity: interpolate(f, [total - 58, total - 50], [0, 1], clamp) * (1 - bloom), textShadow: '0 6px 30px rgba(0,0,0,0.45)'}}>
      <Headline text={say(['Bring it *together.*', 'Zbierz ją *razem.*'], language)} size={kind === 'landscape' ? 120 : 96}
        color="#FFFFFF" accent={[vivid.sun, vivid.coral]} align="center" delay={total - 58} stagger={3}/>
    </div>
  </Stage>;
}

// ---------------- Roadmap: clearly labelled, abstract, short ----------------
export function RoadmapScene({language}: SceneProps) {
  const f = useCurrentFrame();
  const {kind, W, H, fps} = useStage();
  const c = features.roadmap;
  const cx = kind === 'landscape' ? W * 0.72 : W / 2, cy = kind === 'landscape' ? H * 0.5 : kind === 'square' ? H * 0.66 : H * 0.68;
  const nodes = Array.from({length: 9}, (_, i) => {
    const a = (i / 9) * Math.PI * 2 + (f / fps) * 0.25;
    const r = (i % 3 === 0 ? 300 : i % 3 === 1 ? 220 : 150) * (kind === 'landscape' ? 1 : 0.8);
    return {x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r * 0.7, d: i};
  });
  const enter = glide(f, fps, 4);
  return <Stage>
    <Backdrop tone={featureTone(c.from, c.to, c.glow, '#FF5FB4')}/>
    <svg style={{position: 'absolute', inset: 0}} width={W} height={H}>
      {nodes.map((n, i) => <line key={i} x1={cx} y1={cy} x2={n.x} y2={n.y} stroke={c.accent} strokeOpacity={0.35 * enter} strokeWidth={2}
        strokeDasharray="8 10" strokeDashoffset={-f * 0.8}/>)}
      {nodes.map((n, i) => { const p = pop(f, fps, 6 + i * 3); return <circle key={'n' + i} cx={n.x} cy={n.y} r={Math.max(0, (10 + (i % 3) * 5) * Math.min(1, p))} fill={i % 2 ? c.accent : vivid.pink} opacity={0.9}/>; })}
    </svg>
    <div style={{position: 'absolute', left: cx - 110, top: cy - 110, width: 220, height: 220, borderRadius: '50%', display: 'grid', placeItems: 'center',
      background: `radial-gradient(circle, ${vivid.pink} 0%, ${c.glow} 55%, transparent 72%)`, transform: `scale(${0.9 + 0.08 * drift(f, fps, 3) + 0.1 * enter})`}}>
      <Icon name="spark" size={84} color="#fff"/></div>
    <div style={{position: 'absolute', left: kind === 'landscape' ? 110 : 72, top: kind === 'landscape' ? 300 : kind === 'square' ? 70 : 240,
      width: kind === 'landscape' ? 820 : 940}}>
      <StatusBadge status="planned" language={language} delay={2}/>
      <div style={{height: 30}}/>
      <Headline text={say(['Coming next:\n*AI agents* for\nyour team’s data.', 'Wkrótce:\n*agenci AI* dla\ndanych zespołu.'], language)}
        size={kind === 'landscape' ? 96 : 78} color="#FFFFFF" accent={[c.accent, vivid.pink]} delay={8}/>
    </div>
  </Stage>;
}

// ---------------- Finale: the four verbs assemble, then the brand and the call to action ----------------
export function FinaleScene({language}: SceneProps) {
  const f = useCurrentFrame();
  const {kind, W, H, fps} = useStage();
  const collapse = tween(f, 84, 108, 0, 1);
  const brand = glide(f, fps, 96);
  const cta = glide(f, fps, 116);
  const tile = kind === 'landscape' ? 330 : kind === 'square' ? 230 : 420;
  const gap = kind === 'landscape' ? 36 : 22;
  const cols = kind === 'vertical' ? 2 : 4;
  const gridW = cols * tile + (cols - 1) * gap;
  const small = kind === 'vertical' ? 200 : 200;
  const rowTop = kind === 'landscape' ? 230 : kind === 'square' ? 170 : 380;
  return <Stage>
    <Backdrop tone={tones.light} intensity={1.2}/>
    {verbs.map((v, i) => {
      const c = features[v.key];
      const p = pop(f, fps, 8 + i * 15);
      const col = i % cols, row = Math.floor(i / cols);
      const bigX = W / 2 - gridW / 2 + col * (tile + gap), bigY = (kind === 'vertical' ? 520 : H / 2 - tile / 2 - 40) + row * (tile + gap);
      const smallX = W / 2 - (4 * small + 3 * 16) / 2 + i * (small + 16), smallY = rowTop;
      const x = bigX + (smallX - bigX) * collapse, y = bigY + (smallY - bigY) * collapse;
      const s = tile + (small - tile) * collapse;
      const h = s + (64 - s) * collapse;
      return <div key={v.key} style={{position: 'absolute', left: x, top: y, width: s, height: h, borderRadius: 28 - collapse * 0, display: 'flex',
        flexDirection: collapse > 0.5 ? 'row' : 'column', alignItems: collapse > 0.5 ? 'center' : 'flex-start', justifyContent: collapse > 0.5 ? 'center' : 'space-between',
        gap: 10, padding: collapse > 0.5 ? 0 : 30, background: `linear-gradient(135deg, ${c.from}, ${c.to})`, color: '#fff',
        boxShadow: `0 30px 70px ${c.glow}55`, transform: `scale(${Math.min(1.1, p)}) rotate(${(1 - Math.min(1, p)) * (i % 2 ? 8 : -8)}deg)`, opacity: Math.min(1, p * 1.5)}}>
        <Icon name={v.key} size={collapse > 0.5 ? 28 : tile * 0.22} color="#fff"/>
        <span style={{fontFamily: fonts.font, fontWeight: 700, fontSize: collapse > 0.5 ? 26 : tile * 0.15, letterSpacing: '-0.02em'}}>{say(v.word, language)}</span>
      </div>;
    })}
    <div style={{position: 'absolute', left: 0, right: 0, top: kind === 'vertical' ? 640 : kind === 'square' ? 330 : 400, display: 'flex', flexDirection: 'column',
      alignItems: 'center', gap: 26, opacity: brand, transform: `translateY(${(1 - brand) * 50}px)`}}>
      <div style={{display: 'flex', alignItems: 'center', gap: 32, flexDirection: kind === 'vertical' ? 'column' : 'row'}}>
        <Logo size={kind === 'landscape' ? 150 : 140} style={{borderRadius: 30, filter: 'drop-shadow(0 20px 40px rgba(255,122,26,0.4))'}}/>
        <div style={{fontFamily: fonts.font, fontWeight: 700, fontSize: kind === 'landscape' ? 150 : 120, letterSpacing: '-0.05em', color: vivid.inkText}}>
          SQL<span style={gradientText(vivid.orange, vivid.coral)}>Studio</span></div>
      </div>
      <div style={{display: 'flex', alignItems: 'center', gap: 22, marginTop: 20, opacity: cta, transform: `scale(${0.9 + 0.1 * cta})`, flexDirection: kind === 'landscape' ? 'row' : 'column'}}>
        <div style={{display: 'flex', alignItems: 'center', gap: 16, padding: '22px 40px', borderRadius: 999, color: '#fff', fontFamily: fonts.font, fontWeight: 700, fontSize: 40,
          background: `linear-gradient(100deg, ${vivid.orange}, ${vivid.coral})`, boxShadow: `0 20px 50px ${vivid.coral}66`}}>
          {say(['Explore on GitHub', 'Zobacz na GitHubie'], language)}<Icon name="arrow" size={38} color="#fff"/></div>
        <div style={{fontFamily: fonts.mono, fontSize: 32, color: vivid.inkText}}>{product.repository.replace('https://', '')}</div>
      </div>
      <div style={{fontFamily: fonts.font, fontSize: 28, color: 'rgba(27,21,48,0.65)', opacity: cta, letterSpacing: '0.12em'}}>
        {say(['OPEN SOURCE · MYSQL · MARIADB · POSTGRESQL · QUESTDB', 'OPEN SOURCE · MYSQL · MARIADB · POSTGRESQL · QUESTDB'], language)}</div>
    </div>
  </Stage>;
}
