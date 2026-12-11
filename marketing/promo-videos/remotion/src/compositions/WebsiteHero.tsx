import {Film} from '../components/Film';
import type {FilmProps} from '../utils/timeline';

export function WebsiteHero(props: FilmProps) {
  return <Film {...props} cut="WebsiteHero"/>;
}
