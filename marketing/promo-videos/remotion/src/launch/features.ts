// Feature scenes are data: real captures, camera keys and callouts in capture-normalised coordinates.
// Coordinates were measured on gridded frames of the processed captures (see ../../storyboards).
import type {Take} from './Camera';
import type {FeatureKey, Words} from './kit';
import type {PillSpec, Status} from './ui';

export type FeatureSpec = {
  key: Exclude<FeatureKey, 'roadmap'>;
  label: Words;
  title: Words;
  sub: Words;
  window: string;
  status?: Status;
  /** Designed length in seconds; shorter cuts compress take starts proportionally. */
  nominal: number;
  takes: Take[];
  pills: PillSpec[];
  /** Extra sound cues in scene seconds beyond the automatic whoosh, pops and ticks. */
  cues?: {at: number; sound: string; gain?: number}[];
};

export const featureSpecs: Record<FeatureSpec['key'], FeatureSpec> = {
  design: {
    key: 'design', label: ['DESIGN', 'PROJEKTUJ'], window: 'SQLStudio — Modeling · Commerce and Logistics',
    title: ['Design your\ndatabase *visually.*', 'Projektuj bazę\n*wizualnie.*'],
    sub: ['Model · relate · generate SQL', 'Modeluj · łącz · generuj SQL'],
    nominal: 12,
    takes: [
      // Pull back from the Sales domain to the whole five-domain model.
      {media: 'modeling-overview', from: 0, keys: [{t: 0, x: 0.5, y: 0.3, z: 2.4}, {t: 0.6, x: 0.5, y: 0.3, z: 2.4}, {t: 3.6, x: 0.49, y: 0.47, z: 1.06}]},
      // Real designer recording: the dispatch_priority column is typed, applied, then shown on the canvas.
      {media: 'schema-design', from: 3.9, trim: 0.5, keys: [{t: 0, x: 0.52, y: 0.5, z: 1.35}, {t: 1.0, x: 0.5, y: 0.6, z: 1.9}, {t: 3.1, x: 0.5, y: 0.62, z: 1.9}, {t: 4.1, x: 0.53, y: 0.63, z: 1.5}],
        highlights: [{from: 1.7, to: 3.1, rect: [0.205, 0.628, 0.825, 0.662], label: ['New column · dispatch_priority', 'Nowa kolumna · dispatch_priority']}]},
      {media: 'modeling-ddl', from: 8.3, keys: [{t: 0, x: 0.5, y: 0.47, z: 1.3}, {t: 3.7, x: 0.42, y: 0.42, z: 1.75}],
        highlights: [{from: 0.6, to: 3.6, rect: [0.243, 0.222, 0.375, 0.25], label: ['SQL script generated', 'Wygenerowany skrypt SQL'], below: true}]},
    ],
    pills: [{at: 1.5, value: 20, text: ['tables', 'tabel']}, {at: 2.1, value: 26, text: ['relationships', 'relacji']}],
  },
  query: {
    key: 'query', label: ['QUERY', 'PYTAJ'], window: 'SQLStudio — Console: Commerce source',
    title: ['Results stay\n*in context.*', 'Wyniki zostają\n*w kontekście.*'],
    sub: ['One continuous SQL notebook', 'Jeden ciągły notatnik SQL'],
    nominal: 10,
    takes: [
      {media: 'endless-editor', from: 0, keys: [{t: 0, x: 0.3, y: 0.28, z: 2.0}, {t: 1.6, x: 0.32, y: 0.32, z: 2.0}, {t: 3.6, x: 0.36, y: 0.7, z: 1.7}, {t: 6.3, x: 0.4, y: 0.66, z: 1.5}],
        highlights: [{from: 2.6, to: 6.0, rect: [0.105, 0.615, 0.95, 0.83], label: ['Each result sits under its query', 'Wynik tuż pod swoim zapytaniem']}]},
      {media: 'editor-results', from: 6.2, keys: [{t: 0, x: 0.4, y: 0.66, z: 1.5}, {t: 3.6, x: 0.5, y: 0.55, z: 1.1}],
        highlights: [{from: 1.0, to: 3.6, rect: [0.08, 0.862, 0.953, 0.914], label: ['Keep going — the next query lands below', 'Pisz dalej — kolejne zapytanie trafia niżej']}]},
    ],
    pills: [{at: 3.2, text: ['Results inline', 'Wyniki w notatniku'], icon: 'check'}, {at: 6.8, text: ['↑ ↓ command history', '↑ ↓ historia poleceń'], icon: 'spark'}],
  },
  visualize: {
    key: 'visualize', label: ['VISUALIZE', 'WIZUALIZUJ'], window: 'SQLStudio — Result explorer',
    title: ['See the *shape*\nof your data.', 'Zobacz *kształt*\nswoich danych.'],
    sub: ['Time series · statistics · live polling', 'Szeregi czasowe · statystyki · odczyt na żywo'],
    nominal: 10,
    takes: [
      {media: 'time-series', from: 0, keys: [{t: 0, x: 0.5, y: 0.5, z: 1.3}, {t: 3.6, x: 0.5, y: 0.45, z: 1.05}],
        reveal: {from: 0.3, to: 2.1, rect: [0.062, 0.125, 0.985, 0.862], color: '#1E1E1E'}},
      {media: 'statistics', from: 3.7, keys: [{t: 0, x: 0.12, y: 0.2, z: 3.0}, {t: 2.8, x: 0.42, y: 0.26, z: 2.1}],
        highlights: [{from: 0.8, to: 2.8, rect: [0.02, 0.258, 0.985, 0.326], label: ['Min · max · average · std dev', 'Min · maks · średnia · odchylenie'], below: true}]},
      {media: 'live-polling', from: 6.6, trim: 2.0, keys: [{t: 0, x: 0.55, y: 0.13, z: 2.6}, {t: 1.6, x: 0.55, y: 0.13, z: 2.6}, {t: 3.4, x: 0.5, y: 0.42, z: 1.15}],
        highlights: [{from: 0.5, to: 2.8, rect: [0.23, 0.105, 0.715, 0.152], label: ['Read-only polling · every 5 s', 'Odczyt cykliczny · co 5 s'], below: true}]},
    ],
    pills: [{at: 1.2, text: ['Any result → time series', 'Dowolny wynik → szereg czasowy'], icon: 'spark'}, {at: 7.4, text: ['Live', 'Na żywo'], icon: 'live'}],
  },
  migrate: {
    key: 'migrate', label: ['MIGRATE', 'MIGRUJ'], window: 'SQLStudio — Migration · Commerce copy review', status: 'experimental',
    title: ['Move data\nwith a *plan.*', 'Przenoś dane\nwedług *planu.*'],
    sub: ['Map · review · copy · verify', 'Mapuj · sprawdzaj · kopiuj · weryfikuj'],
    nominal: 10,
    takes: [
      {media: 'migration-mapping', from: 0, keys: [{t: 0, x: 0.35, y: 0.3, z: 1.5}, {t: 2.6, x: 0.42, y: 0.3, z: 1.85}],
        highlights: [{from: 0.5, to: 2.5, rect: [0.025, 0.3, 0.7, 0.395], label: ['commerce_demo → commerce_copy', 'commerce_demo → commerce_copy'], below: true}]},
      // Recorded copy into a disposable target: confirm, stream 55 rows, verify every table's count.
      {media: 'migration-execution', from: 2.5, trim: 2.0, keys: [{t: 0, x: 0.5, y: 0.5, z: 1.9}, {t: 1.0, x: 0.5, y: 0.5, z: 1.9}, {t: 1.8, x: 0.68, y: 0.3, z: 1.6}, {t: 3.6, x: 0.7, y: 0.58, z: 1.35}, {t: 7.5, x: 0.72, y: 0.62, z: 1.45}],
        highlights: [{from: 1.6, to: 2.55, rect: [0.355, 0.232, 0.995, 0.262], label: ['55 / 55 rows · 100%', '55 / 55 wierszy · 100%'], below: true},
          {from: 3.8, to: 7.4, rect: [0.78, 0.385, 0.995, 0.955], label: ['Row counts verified', 'Liczby wierszy zweryfikowane']}]},
    ],
    pills: [{at: 4.6, value: 55, text: ['rows copied', 'wierszy skopiowanych']}, {at: 5.2, value: 20, text: ['/ 20 tables verified', '/ 20 tabel zweryfikowanych']}],
    cues: [{at: 4.5, sound: 'chime', gain: 0.9}],
  },
};
