import type {CSSProperties} from 'react';
import {Img, OffthreadVideo, Sequence, interpolate, staticFile, useCurrentFrame, useVideoConfig} from 'remotion';
import product from '../../config/product.json';
import {theme} from '../utils/theme';
import {clamp, reveal} from '../animations/reveal';
import {useLayout} from '../hooks/useLayout';
import {assets, scripts} from '../utils/timeline';
import {isLegacyScene} from '../utils/schedule';
import {Signal} from './Signal';
import {localize, type Direction, type SceneProps, type Shot} from './sceneTypes';

const mono: CSSProperties = {fontFamily: theme.mono, letterSpacing: '0.07em'};
const corner: CSSProperties = {position: 'absolute', width: 20, height: 20, borderColor: theme.accent, borderStyle: 'solid'};

function MediaFrame({shots, segment, language}: SceneProps & {shots: Shot[]}) {
  const f = useCurrentFrame();
  const {fps} = useVideoConfig();
  const active = shots.reduce((index, shot, i) => f >= Math.round(shot.at * segment.duration) ? i : index, 0);
  const shot = shots[active];
  const start = Math.round(shot.at * segment.duration);
  const local = f - start;
  const key = shot.assets.find(id => {
    const asset = assets.visuals[id];
    if (!asset) return false;
    const playhead = id === 'database-modeling' ? f : local;
    return asset.kind === 'image' || asset.duration === undefined || playhead < Math.floor(asset.duration * fps);
  });
  const asset = key && assets.visuals[key];
  const imageMotion = interpolate(local, [0, Math.max(1, segment.duration * ((shots[active + 1]?.at ?? 1) - shot.at))], [0.965, 1], clamp);
  return <div style={{display: 'flex', flexDirection: 'column', width:'100%', height:'100%', minHeight:0}}>
    <div style={{...mono, color:theme.lightAccent, fontSize:22, display:'flex', alignItems:'center', gap:14, paddingBottom:16}}>
      <span style={{width:30, height:2, background:theme.accent}}/>{localize(shot.label, language)}
    </div>
    <div style={{position:'relative', flex:1, minHeight:0, background:theme.surface, border:'1px solid '+theme.line, overflow:'hidden', display:'grid', placeItems:'center'}}>
      {asset ? (asset.kind === 'image'
        ? <Img src={staticFile(asset.src)} style={{width:'100%', height:'100%', objectFit:'contain', transform:`scale(${imageMotion})`}}/>
        : <Sequence from={key === 'database-modeling' ? 0 : start}>
            <OffthreadVideo src={staticFile(asset.src)} muted style={{width:'100%', height:'100%', objectFit:'contain'}}/>
          </Sequence>)
        : <div style={{textAlign:'center', padding:24}}>
            <div style={{...mono, fontSize:21, color:theme.lightAccent}}>{language === 'en' ? 'PREVIEW  /  CAPTURE REQUIRED' : 'PODGLĄD  /  BRAK NAGRANIA'}</div>
            <div style={{fontSize:35, color:theme.text, marginTop:16}}>{localize(shot.label,language)}</div>
          </div>}
      <div style={{...corner,top:0,left:0,borderWidth:'2px 0 0 2px'}}/>
      <div style={{...corner,bottom:0,right:0,borderWidth:'0 2px 2px 0'}}/>
    </div>
  </div>;
}

export function SceneCard({direction, language, segment}: SceneProps & {direction:Direction}) {
  const {scale,width,height,compact,portrait} = useLayout();
  const f = useCurrentFrame();
  const {fps} = useVideoConfig();
  const entry = reveal(f, fps);
  const pad = compact ? 66 : 78;
  const media = Boolean(direction.shots);
  const mainTop = compact ? (portrait ? 255 : 130) : 180;
  const caption = isLegacyScene(segment.scene) ? scripts[language][segment.scene] : '';
  const displayCaption = !segment.voice || f < Math.ceil(segment.voice.duration * fps);
  const titleSize = compact ? (portrait ? 92 : 73) : media ? 84 : 103;
  const logo = assets.visuals.logo;
  const visual = direction.shots
    ? <MediaFrame shots={direction.shots} segment={segment} language={language}/>
    : <Signal variant={direction.art ?? 'orbit'}/>;
  return <div style={{width,height,transform:`scale(${scale})`,transformOrigin:'top left',position:'relative',
    color:theme.text,fontFamily:theme.font,background:`radial-gradient(ellipse at 86% 30%, #302820 0%, ${theme.background} 58%)`,overflow:'hidden'}}>
    <header style={{position:'absolute',top:compact?48:53,left:pad,right:pad,height:50,display:'flex',alignItems:'center',justifyContent:'space-between',borderBottom:'1px solid '+theme.line,paddingBottom:16}}>
      <div style={{display:'flex',gap:13,alignItems:'center',fontSize:32,fontWeight:670,letterSpacing:'-.04em'}}>
        {logo && <Img src={staticFile(logo.src)} style={{width:40,height:40,objectFit:'contain'}}/>}{product.name}
      </div>
      <span style={{...mono,fontSize:19,color:theme.muted}}>{direction.roadmap ? (language === 'en' ? 'PLANNED' : 'W PLANACH') : (language === 'en' ? 'DATABASE WORKSPACE' : 'ŚRODOWISKO BAZ DANYCH')}</span>
    </header>
    <main style={{position:'absolute',top:mainTop,left:pad,right:pad,bottom:compact?(portrait?330:214):215,display:'grid',
      gridTemplateColumns:compact?'1fr':media?'0.79fr 1.56fr':'1.22fr 1fr',gridTemplateRows:compact?'auto minmax(0,1fr)':'1fr',gap:compact?24:40,alignItems:compact?'stretch':'center'}}>
      <div style={{minWidth:0,alignSelf:compact?'start':'center',transform:`translateY(${(1-entry)*26}px)`,opacity:entry}}>
        {direction.mark && logo && <Img src={staticFile(logo.src)} style={{width:compact?58:88,height:compact?58:88,objectFit:'contain',marginBottom:15}}/>}
        <div style={{...mono,color:theme.lightAccent,fontSize:compact?20:19,marginBottom:20}}>{localize(direction.label,language)}</div>
        <h1 style={{fontSize:titleSize,lineHeight:1.04,letterSpacing:'-.054em',fontWeight:630,whiteSpace:'pre-line',margin:0}}>{localize(direction.title,language)}</h1>
        {direction.link && <div style={{fontSize:compact?25:29,marginTop:30,color:theme.lightAccent}}>{product.repository.replace('https://','')}</div>}
      </div>
      <div style={{height:compact?'100%':media?625:610,width:'100%',minHeight:0,display:'grid',alignItems:'center',opacity:reveal(f,fps,3)}}>{visual}</div>
    </main>
    <footer style={{position:'absolute',bottom:compact?62:52,left:pad,right:pad,borderTop:'1px solid '+theme.line,paddingTop:20}}>
      <div style={{fontSize:compact?31:30,lineHeight:1.33,maxWidth:compact?'100%':1450,color:theme.muted,minHeight:compact?123:82,opacity:displayCaption?1:0}}>{caption}</div>
      <div style={{height:3,marginTop:15,background:theme.line}}><div style={{height:'100%',width:`${(f+1)/segment.duration*100}%`,background:theme.accent}}/></div>
    </footer>
  </div>;
}
