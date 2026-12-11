import type {ReactNode} from 'react';
import {AbsoluteFill, interpolate, useCurrentFrame} from 'remotion';
import {transitionFrames, type Transition} from '../utils/schedule';
import {clamp, easeInOut, easeOut, vivid} from './kit';

/** Reveals an incoming scene over the still-playing outgoing scene beneath it. */
export function EntryTransition({type, children}: {type: Transition; children: ReactNode}) {
  const f = useCurrentFrame();
  const length = transitionFrames[type];
  if (length === 0 || f >= length + 2) return <AbsoluteFill>{children}</AbsoluteFill>;
  const p = interpolate(f, [0, length], [0, 1], {...clamp, easing: type === 'zoom' ? easeOut : easeInOut});
  switch (type) {
    case 'iris':
      return <AbsoluteFill style={{clipPath: `circle(${p * 120}% at 50% 50%)`}}>{children}</AbsoluteFill>;
    case 'wipe': {
      // Diagonal sweep with a bright leading edge.
      const edge = -25 + p * 150;
      return <AbsoluteFill>
        <AbsoluteFill style={{clipPath: `polygon(0 0, ${edge}% 0, ${edge - 25}% 100%, 0 100%)`}}>{children}</AbsoluteFill>
        {p < 1 && <AbsoluteFill style={{clipPath: `polygon(${edge}% 0, ${edge + 2.5}% 0, ${edge - 22.5}% 100%, ${edge - 25}% 100%)`,
          background: `linear-gradient(90deg, ${vivid.sun}, #FFFFFF)`, opacity: 0.9}}/>}
      </AbsoluteFill>;
    }
    case 'zoom':
      return <AbsoluteFill style={{opacity: p, transform: `scale(${1.25 - 0.25 * p})`}}>{children}</AbsoluteFill>;
    case 'flash':
      return <AbsoluteFill style={{transform: `scale(${1.06 - 0.06 * p})`}}>
        {children}
        <AbsoluteFill style={{background: '#FFFFFF', opacity: 1 - p}}/>
      </AbsoluteFill>;
    case 'fade':
      return <AbsoluteFill style={{opacity: p}}>{children}</AbsoluteFill>;
    case 'cut':
      return <AbsoluteFill>{children}</AbsoluteFill>;
  }
}
