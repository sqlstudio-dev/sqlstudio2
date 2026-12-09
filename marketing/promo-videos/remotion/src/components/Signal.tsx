import {interpolate, useCurrentFrame, useVideoConfig} from 'remotion';
import {theme} from '../utils/theme';
import {clamp, reveal} from '../animations/reveal';

// Editorial artwork. The traces carry no measurements or product UI.
export function Signal({variant}: {variant: 'orbit' | 'split' | 'converge'}) {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const progress = reveal(frame, fps);
  return <svg viewBox="0 0 720 580" width="100%" height="100%" aria-hidden>
    <defs><radialGradient id="core"><stop stopColor={theme.accent} stopOpacity=".24"/><stop offset="1" stopColor={theme.accent} stopOpacity="0"/></radialGradient></defs>
    <circle cx="360" cy="290" r="290" fill="url(#core)"/>
    {Array.from({length: 17}, (_, i) => {
      const o = i - 8;
      const path = variant === 'split'
        ? `M 40 ${270 + o * 6} C 255 ${270 + o * 5}, 300 ${215 + o * 31}, 665 ${190 + o * 26}`
        : variant === 'converge'
        ? `M 30 ${285 + o * 30} C 235 ${285 + o * 30}, 290 ${295 + o * 3}, 655 ${295 + o * 4}`
        : `M ${80 + i * 6} 315 C 145 ${35 + i * 6}, 650 ${40 + i * 7}, ${646 - i * 5} 277 C 585 ${565 - i * 5}, 102 ${618 - i * 11}, ${80 + i * 6} 315 Z`;
      const length = interpolate(frame, [i * 1.6, 48 + i * 1.4], [0, 1], clamp);
      return <path key={i} d={path} pathLength={1} stroke={i % 4 === 0 ? theme.lightAccent : theme.accent} strokeWidth={i % 4 === 0 ? 2.4 : 1.15} fill="none" strokeOpacity={0.35 + progress * 0.4} strokeDasharray={`${length} 1`} transform={`rotate(${variant === 'orbit' ? frame * 0.035 : 0} 360 290)`}/>;
    })}
  </svg>;
}
