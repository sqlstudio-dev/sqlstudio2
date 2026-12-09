import {basename, extname, join} from 'node:path';
import {licensedFiles} from './shared-licenses';
import {fileHash, flag, json, languages, manifestPath, mediaFolder, option, probe, production, publicDir, record, scripts, slug} from './shared';

const launchVisuals = ['logo', 'modeling-overview', 'modeling-relationships', 'schema-design', 'migration-setup', 'migration-execution', 'editor-results', 'time-series', 'statistics', 'live-polling'];
const list = (name: string): string[] => (option(name) ?? '').split(',').filter(Boolean);

async function validate(): Promise<void> {
  const manifest = await json(manifestPath);
  if (!record(manifest) || !record(manifest.visuals) || !record(manifest.effects) || !record(manifest.narration))
    throw Error('Invalid public/assets.json. Run npm run assets:prepare.');
  for (const dir of ['music', 'sound-effects']) await licensedFiles(join(production, dir));
  const checked = new Set<string>();
  async function check(value: unknown, type: 'audio' | 'image' | 'video'): Promise<void> {
    if (!record(value) || typeof value.src !== 'string' || value.src !== mediaFolder + '/' + basename(value.src) ||
        !/^[a-f0-9]{64}\.[a-z0-9]+$/.test(basename(value.src))) throw Error('Invalid prepared asset path');
    const file = join(publicDir, value.src);
    if (!checked.has(file)) {
      if (await fileHash(file) !== basename(file, extname(file))) throw Error('Prepared asset changed: ' + value.src);
      checked.add(file);
    }
    if (type !== 'image' && (typeof value.duration !== 'number' || Math.abs(probe(file, type) - value.duration) > 0.02))
      throw Error('Invalid measured duration: ' + value.src);
  }
  for (const [id, value] of Object.entries(manifest.visuals)) {
    if (!slug(id) || !record(value) || (value.kind !== 'image' && value.kind !== 'video')) throw Error('Invalid visual: ' + id);
    await check(value, value.kind);
  }
  for (const lang of languages) {
    const lines = await scripts(lang);
    const narration = manifest.narration[lang];
    if (!record(narration)) throw Error('Missing narration map: ' + lang);
    for (const [key, clip] of Object.entries(narration)) {
      if (!Object.hasOwn(lines, key)) throw Error('Unknown narration key: ' + key);
      await check(clip, 'audio');
    }
    if (option('require-voice') === lang) {
      const keys = list('scenes').length ? list('scenes') : Object.keys(lines);
      for (const key of keys) if (!narration[key]) throw Error('Missing ' + lang + ' narration: ' + key);
    }
  }
  if (option('require-voice') && !['en', 'pl'].includes(option('require-voice')!)) throw Error('Invalid --require-voice language.');
  for (const clip of Object.values(manifest.effects)) await check(clip, 'audio');
  if (!record(manifest.scores)) throw Error('Missing generated scores. Run npm run assets:prepare.');
  for (const clip of Object.values(manifest.scores)) await check(clip, 'audio');
  if (manifest.music) await check(manifest.music, 'audio');
  const required = option('require') !== undefined ? list('require') : launchVisuals;
  const missing = required.filter(id => !Object.hasOwn(manifest.visuals as object, id));
  const needsMotion = ['schema-design', 'migration-execution', 'live-polling'];
  for (const id of required.filter(id => needsMotion.includes(id))) {
    const visual = manifest.visuals[id];
    if (record(visual) && visual.kind !== 'video') missing.push(id + ' (action recording)');
  }
  if (missing.length) {
    const message = 'Missing capture assets: ' + missing.join(', ');
    if (flag('final')) throw Error(message);
    console.warn('PREVIEW: ' + message);
  }
  console.log('Validated ' + checked.size + ' prepared files; music and sound-effects license registries checked.');
}
validate().catch((error: Error) => {console.error(error.message); process.exitCode = 1;});

