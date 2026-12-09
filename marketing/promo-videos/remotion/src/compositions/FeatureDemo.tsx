import {Film} from '../components/Film';
import type {FilmProps} from '../utils/timeline';

export function FeatureDemo(props: FilmProps) {
  return <Film {...props} cut="FeatureDemo"/>;
}
