import type {ComponentType} from 'react';
import {Composition} from 'remotion';
import config from '../config/video.json';
import {defaultProps, timeline, type Cut, type FilmProps} from './utils/timeline';
import {ProductLaunch} from './compositions/ProductLaunch';
import {ProductLaunch60} from './compositions/ProductLaunch60';
import {ProductLaunchV1} from './compositions/ProductLaunchV1';
import {ProductOverview} from './compositions/ProductOverview';
import {AIShowcase} from './compositions/AIShowcase';
import {FeatureDemo} from './compositions/FeatureDemo';
import {DatabaseWorkflow} from './compositions/DatabaseWorkflow';
import {ModelingShowcase} from './compositions/ModelingShowcase';
import {MigrationShowcase} from './compositions/MigrationShowcase';
import {SocialMediaShort} from './compositions/SocialMediaShort';
import {WebsiteHero} from './compositions/WebsiteHero';

const films: Record<Cut, ComponentType<FilmProps>> = {ProductLaunch, ProductLaunchV1, ProductLaunch60, ProductOverview, AIShowcase, FeatureDemo, DatabaseWorkflow, ModelingShowcase, MigrationShowcase, SocialMediaShort, WebsiteHero};

export function Root() {
  return <>{(Object.keys(films) as Cut[]).map(id => {
    const defaults = id === 'SocialMediaShort' ? {...defaultProps, format:'vertical' as const} : defaultProps;
    const [width,height] = config.formats[defaults.format];
    return <Composition key={id} id={id} component={films[id]} defaultProps={defaults} fps={config.fps} width={width} height={height}
      durationInFrames={timeline(id,defaults.language).at(-1)!.end}
      calculateMetadata={({props}) => {
        if (!Object.hasOwn(config.formats,props.format) || !['en','pl'].includes(props.language)) throw new Error('Unsupported film format or language');
        const [width,height] = config.formats[props.format];
        return {width,height,durationInFrames:timeline(id,props.language).at(-1)!.end};
      }}/>;
  })}</>;
}
