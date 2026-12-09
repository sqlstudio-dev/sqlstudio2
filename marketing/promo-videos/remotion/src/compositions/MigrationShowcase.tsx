import {Film} from '../components/Film';
import type {FilmProps} from '../utils/timeline';

export function MigrationShowcase(props: FilmProps) {
  return <Film {...props} cut="MigrationShowcase"/>;
}
