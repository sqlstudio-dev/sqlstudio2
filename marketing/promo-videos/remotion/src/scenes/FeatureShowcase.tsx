import {SceneCard} from '../components/SceneCard';
import type {SceneProps} from '../components/sceneTypes';
import {directionFor} from '../utils/directions';

export function FeatureShowcase(props: SceneProps) {
  return <SceneCard {...props} direction={directionFor(props.segment.scene)}/>;
}
