import type {Language, Segment} from '../utils/timeline';

export type SceneProps = {segment: Segment; language: Language};
export type Words = readonly [en: string, pl: string];
export const localize = (words: Words, language: Language) => words[language === 'en' ? 0 : 1];
export type Shot = {at: number; motion?: boolean; label: Words; assets: string[]};
export type Direction = {label: Words; title: Words; shots?: Shot[]; art?: 'orbit' | 'split' | 'converge'; mark?: boolean; link?: boolean; roadmap?: boolean};
