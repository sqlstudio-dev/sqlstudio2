import {Film} from '../components/Film';
import type {FilmProps} from '../utils/timeline';

export function ModelingShowcase(props: FilmProps) {
  return <Film {...props} cut="ModelingShowcase"/>;
}
