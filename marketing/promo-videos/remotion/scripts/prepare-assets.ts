import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir, rename, rm} from 'node:fs/promises';
import {basename, extname, join} from 'node:path';
import {licensedFiles} from './shared-licenses';
import {generatedEffects, generatedScores} from './audio/generate';
import {digest, dimensions, emptyManifest, executable, filesIn, flag, json, languages, manifestPath, marketing,
  mediaFolder, option, probe, production, publicDir, record, saveJson, scripts, slug, stage} from './shared';
import type {Audio, Manifest} from './shared';

const recordings = join(production, 'recordings');
async function processRecording(name: string): Promise<void> {
  const id = basename(name, extname(name));
  if (!slug(id) || name !== id + '.mp4') throw Error('Use a lowercase, hyphenated raw MP4 basename.');
  const source = join(recordings, 'raw', name);
  const targetDir = join(recordings, 'processed');
  const target = join(targetDir, name);
  if (existsSync(target) && !flag('force')) throw Error('Processed recording exists, use --force to replace it.');
  await mkdir(targetDir, {recursive: true});
  const tmp = join(targetDir, '.' + randomUUID() + '.mp4');
  try {
    execFileSync(executable('ffmpeg'), ['-nostdin', '-v', 'error', '-i', source, '-map', '0:v:0',
      '-an', '-map_metadata', '-1', '-map_chapters', '-1', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-r', '30',
      '-c:v', 'libx264', '-crf', '17', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', tmp],
      {stdio: 'inherit', windowsHide: true, timeout: 600000});
    probe(tmp, 'video');
    await rename(tmp, target);
  } finally { await rm(tmp, {force: true}); }
}

async function prepare(): Promise<void> {
  const processName = option('process');
  if (processName) await processRecording(processName);
  const manifest: Manifest = emptyManifest();
  const audio = async (path: string): Promise<Audio> => ({duration: probe(path, 'audio'), src: await stage(path)});
  for (const [dir, kind] of [
    [join(marketing, 'branding/logos'), 'image'],
    [join(marketing, 'screenshots/processed'), 'image'],
    [join(recordings, 'processed'), 'video'],
  ] as const) {
    for (const name of await filesIn(dir)) {
      const ext = extname(name).toLowerCase();
      if (!(kind === 'video' ? ['.mp4', '.webm'] : ['.png', '.jpg', '.jpeg', '.webp', '.svg']).includes(ext)) continue;
      const id = basename(name, ext);
      if (!slug(id)) throw Error('Invalid visual ID: ' + name);
      if (manifest.visuals[id]?.kind === kind) throw Error('Duplicate visual ID: ' + id);
      const path = join(dir, name);
      const src = await stage(path);
      const size = dimensions(path);
      manifest.visuals[id] = kind === 'video' ? {src, kind, ...size, duration: probe(path, 'video')} : {src, kind, ...size};
    }
  }
  for (const lang of languages) {
    const dir = join(production, 'narration', lang);
    const lines = await scripts(lang);
    for (const [scene, text] of Object.entries(lines)) {
      const metadataPath = join(dir, scene + '.json');
      if (!existsSync(metadataPath)) continue;
      const data = await json(metadataPath);
      if (!record(data) || typeof data.cacheKey !== 'string' || !/^[a-f0-9]{64}$/.test(data.cacheKey))
        throw Error('Invalid narration metadata: ' + lang + '/' + scene);
      if (data.textHash !== digest(text)) {
        console.warn('Omitting stale narration: ' + lang + '/' + scene);
        continue;
      }
      manifest.narration[lang][scene] = await audio(join(dir, scene + '-' + data.cacheKey + '.mp3'));
    }
  }
  // Original generated effects come first; a licensed file with the same stem replaces its recipe.
  Object.assign(manifest.effects, await generatedEffects());
  for (const category of ['music', 'sound-effects'] as const) {
    const dir = join(production, category);
    const files = await licensedFiles(dir);
    if (category === 'music' && files.length > 1) throw Error('Choose one music bed in the active registry.');
    for (const name of files) {
      const clip = await audio(join(dir, name));
      if (category === 'music') manifest.music = clip;
      else manifest.effects[basename(name, extname(name))] = clip;
    }
  }
  manifest.scores = await generatedScores(manifest.narration);
  await saveJson(manifestPath, manifest);
  // Only content-addressed generated files are eligible for removal.
  const used = new Set([...Object.values(manifest.visuals), ...Object.values(manifest.narration.en),
    ...Object.values(manifest.narration.pl), ...Object.values(manifest.effects), ...Object.values(manifest.scores), ...(manifest.music ? [manifest.music] : [])]
    .map(asset => basename(asset.src)));
  for (const file of await filesIn(join(publicDir, mediaFolder))) {
    if (/^[a-f0-9]{64}\.[a-z0-9]+$/.test(file) && !used.has(file))
      await rm(join(publicDir, mediaFolder, file));
  }
  console.log('Prepared ' + Object.keys(manifest.visuals).length + ' visuals and ' +
    (Object.keys(manifest.narration.en).length + Object.keys(manifest.narration.pl).length) + ' narration clips, ' +
    Object.keys(manifest.effects).length + ' effects and ' + Object.keys(manifest.scores).length + ' scores.');
}
prepare().catch((error: Error) => {console.error(error.message); process.exitCode = 1;});

