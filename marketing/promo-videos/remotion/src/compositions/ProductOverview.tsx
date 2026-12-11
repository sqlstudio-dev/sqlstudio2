import {Film} from '../components/Film';
import type {FilmProps} from '../utils/timeline';

export function ProductOverview(props: FilmProps) {
  return <Film {...props} cut="ProductOverview"/>;
}
