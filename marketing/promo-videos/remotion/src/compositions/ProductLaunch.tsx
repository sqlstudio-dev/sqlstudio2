import {Film} from '../components/Film';
import type {FilmProps} from '../utils/timeline';

export function ProductLaunch(props: FilmProps) {
  return <Film {...props} cut="ProductLaunch"/>;
}
