import {Film} from '../components/Film';
import type {FilmProps} from '../utils/timeline';

export function DatabaseWorkflow(props: FilmProps) {
  return <Film {...props} cut="DatabaseWorkflow"/>;
}
