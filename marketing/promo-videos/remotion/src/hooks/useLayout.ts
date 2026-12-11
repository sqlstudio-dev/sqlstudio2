import {useVideoConfig} from 'remotion';

export function useLayout() {
  const {width, height} = useVideoConfig();
  const scale = width > height ? width / 1920 : width / 1080;
  return {scale, width: width / scale, height: height / scale, compact: width <= height, portrait: height > width};
}
