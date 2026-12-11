import {interpolate, spring} from 'remotion';

export const clamp = {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'} as const;
export function reveal(frame: number, fps: number, delay = 0) {
  return spring({frame: Math.max(0, frame - delay), fps, config: {mass: 0.8, damping: 24, stiffness: 110}});
}
export function opacityIn(frame: number) {
  return interpolate(frame, [0, 9], [0, 1], clamp);
}
