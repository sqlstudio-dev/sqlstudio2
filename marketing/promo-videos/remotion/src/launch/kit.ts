import {Easing, interpolate, spring, useVideoConfig} from 'remotion';
import palette from '../../../../branding/colors.json';
import typography from '../../config/theme.json';
import type {Language} from '../utils/schedule';

export const vivid = palette.vivid;
export const features = palette.features;
export type FeatureKey = keyof typeof features;
export const fonts = typography;

export type Words = readonly [en: string, pl: string];
export const say = (words: Words, language: Language) => words[language === 'en' ? 0 : 1];

export type StageKind = 'landscape' | 'square' | 'vertical';
/** Design space: 1920 wide for landscape, 1080 wide otherwise; content scales to the output size. */
export function useStage() {
  const {width, height, fps} = useVideoConfig();
  const kind: StageKind = width > height * 1.2 ? 'landscape' : height > width * 1.2 ? 'vertical' : 'square';
  const scale = width / (kind === 'landscape' ? 1920 : 1080);
  return {kind, scale, W: width / scale, H: height / scale, fps};
}

export const clamp = {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'} as const;
export const easeOut = Easing.bezier(0.16, 1, 0.3, 1);
export const easeInOut = Easing.bezier(0.65, 0, 0.35, 1);
export const tween = (f: number, from: number, to: number, a: number, b: number, easing = easeInOut) =>
  interpolate(f, [from, to], [a, b], {...clamp, easing});
/** Lively spring for things popping into place. */
export const pop = (f: number, fps: number, delay = 0) =>
  spring({frame: f - delay, fps, config: {damping: 13, mass: 0.7, stiffness: 160}});
/** Calm, overshoot-free spring for large surfaces. */
export const glide = (f: number, fps: number, delay = 0) =>
  spring({frame: f - delay, fps, config: {damping: 26, mass: 1, stiffness: 90}});
/** Deterministic smooth drift for ambient motion. */
export const drift = (f: number, fps: number, speed: number, phase = 0) => Math.sin((f / fps) * speed + phase);

export const gradientText = (from: string, to: string) => ({
  backgroundImage: `linear-gradient(100deg, ${from}, ${to})`,
  WebkitBackgroundClip: 'text', backgroundClip: 'text', color: 'transparent',
}) as const;
