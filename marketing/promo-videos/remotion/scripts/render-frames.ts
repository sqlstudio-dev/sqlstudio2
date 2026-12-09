// Renders review stills for every scene of a cut from a single bundle:
//   npm run preview:frames -- --cut=ProductLaunch --format=square --at=0.2,0.5,0.85 --scale=0.5
import {bundle} from '@remotion/bundler';
import {renderStill, selectComposition} from '@remotion/renderer';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import config from '../config/video.json';
import {timeline, type Cut} from '../src/utils/timeline';
import {option} from './shared';

async function run(): Promise<void> {
  const cut = option('cut') ?? 'ProductLaunch';
  const language = option('lang') ?? 'en';
  const format = option('format') ?? 'landscape';
  if (!Object.hasOwn(config.cuts, cut) || (language !== 'en' && language !== 'pl') || !Object.hasOwn(config.formats, format))
    throw Error('Unsupported cut, language or format');
  const points = (option('at') ?? '0.2,0.55,0.9').split(',').map(Number);
  const scale = Number(option('scale') ?? '0.5');
  if (points.some(p => !(p >= 0 && p <= 1)) || !(scale > 0 && scale <= 1)) throw Error('Use --at with fractions 0–1 and --scale in (0, 1]');
  const extra = (option('frames') ?? '').split(',').filter(Boolean).map(Number);
  const segments = timeline(cut as Cut, language);
  const frames = [...new Set([...segments.flatMap(s => points.map(p => Math.min(s.end - 1, s.from + Math.round(p * (s.duration - 1))))), ...extra])].sort((a, b) => a - b);
  const folder = resolve('../previews', [cut, language, format].join('-'));
  await mkdir(folder, {recursive: true});
  const scratch = await mkdtemp(join(tmpdir(), 'sqlstudio-film-frames-'));
  try {
    const serveUrl = await bundle({entryPoint: resolve('src/index.ts'), outDir: join(scratch, 'bundle')});
    const inputProps = {language, format};
    const browserExecutable = process.env.REMOTION_BROWSER || undefined;
    const composition = await selectComposition({serveUrl, id: cut, inputProps, browserExecutable});
    for (const frame of frames) {
      const scene = segments.find(s => frame >= s.from && frame < s.end)?.scene ?? 'end';
      const output = join(folder, String(frame).padStart(5, '0') + '-' + scene + '.png');
      await renderStill({serveUrl, composition, inputProps, browserExecutable, frame, scale, output});
      console.log(output);
    }
  } finally { await rm(scratch, {recursive: true, force: true}); }
}
run().catch((error: Error) => {console.error(error.message); process.exitCode = 1;});
