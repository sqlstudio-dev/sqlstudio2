import {Film} from '../components/Film';
import type {FilmProps} from '../utils/timeline';

/** The original 75-second launch edit, kept renderable for side-by-side comparison. */
export function ProductLaunchV1(props: FilmProps) {
  return <Film {...props} cut="ProductLaunchV1"/>;
}
