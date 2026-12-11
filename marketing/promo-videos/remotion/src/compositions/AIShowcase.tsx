import {Film} from '../components/Film';
import type {FilmProps} from '../utils/timeline';

export function AIShowcase(props: FilmProps) {
  return <Film {...props} cut="AIShowcase"/>;
}
