import type {ReactNode} from 'react';
import {AbsoluteFill, interpolate, useCurrentFrame} from 'remotion';
import {clamp} from '../animations/reveal';

export function SceneFade({duration, children}: {duration: number; children: ReactNode}) {
  const f = useCurrentFrame();
  return <AbsoluteFill style={{opacity: interpolate(f, [0, 5, duration - 5, duration - 1], [0, 1, 1, 0], clamp)}}>{children}</AbsoluteFill>;
}
