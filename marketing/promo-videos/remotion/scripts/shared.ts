import {createHash, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {createReadStream, existsSync} from 'node:fs';
import {copyFile, link, lstat, mkdir, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises';
import {basename, dirname, extname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const project = fileURLToPath(new URL('../', import.meta.url));
export const production = resolve(project, '..');
export const marketing = resolve(production, '..');
export const publicDir = join(project, 'public');
export const languages = ['en', 'pl'] as const;
export type Language = (typeof languages)[number];
export type Audio = {src: string; duration: number};
export type Visual = {src: string; kind: 'image' | 'video'; width: number; height: number; duration?: number};
export type Manifest = {
  visuals: Record<string, Visual>;
  narration: Record<Language, Record<string, Audio>>;
  effects: Record<string, Audio>;
  /** Generated beat-locked beds keyed by cut and language, e.g. ProductLaunch.en. */
  scores: Record<string, Audio>;
  music?: Audio;
};
export const mediaFolder = 'prepared';
export const manifestPath = join(publicDir, 'assets.json');
export const emptyManifest = (): Manifest => ({visuals: {}, narration: {en: {}, pl: {}}, effects: {}, scores: {}});

const localEnvironment = join(project, '.env');
if (existsSync(localEnvironment)) process.loadEnvFile(localEnvironment);

export const option = (name: string): string | undefined =>
  process.argv.slice(2).find(arg => arg.startsWith('--' + name + '='))?.slice(name.length + 3);
export const flag = (name: string): boolean => process.argv.includes('--' + name);
export const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
export const slug = (value: string): boolean => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
export const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export async function json(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8'));
}
export async function saveJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), {recursive: true});
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, JSON.stringify(value, null, 2) + '\n');
    await rename(tmp, path);
  } finally { await rm(tmp, {force: true}); }
}

export async function scripts(language: Language): Promise<Record<string, string>> {
  const values = await json(join(production, 'narration/scripts', language + '.json'));
  if (!record(values) || !Object.keys(values).length) throw Error('Empty script: ' + language);
  const entries: Record<string, string> = {};
  for (const [key, line] of Object.entries(values)) {
    if (!slug(key) || typeof line !== 'string' || !line.trim()) throw Error('Invalid script line: ' + key);
    entries[key] = line;
  }
  return entries;
}

export function executable(name: 'ffprobe' | 'ffmpeg'): string {
  const configured = process.env[name.toUpperCase() + '_PATH'];
  if (configured) return configured;
  // Remotion ships a minimal FFmpeg build for rendering on supported platforms.
  const pkg = {win32: 'win32-x64-msvc', darwin: 'darwin-' + process.arch,
    linux: 'linux-' + process.arch + '-gnu'}[process.platform as 'win32'|'darwin'|'linux'];
  const bundled = join(project, 'node_modules', '@remotion', 'compositor-' + pkg,
    name + (process.platform === 'win32' ? '.exe' : ''));
  return existsSync(bundled) ? bundled : name;
}
export function probe(file: string, stream: 'audio' | 'video'): number {
  const result = execFileSync(executable('ffprobe'), ['-v', 'error', '-select_streams',
    stream === 'audio' ? 'a:0' : 'v:0', '-show_entries', 'stream=codec_type:format=duration',
    '-of', 'json', file], {encoding: 'utf8', windowsHide: true, timeout: 30000});
  const data = JSON.parse(result);
  const duration = Number(data.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0 || data.streams?.[0]?.codec_type !== stream)
    throw Error('Expected measurable ' + stream + ' in ' + basename(file));
  return duration;
}
/** Pixel size of an image or the first video stream; the film's camera frames shots from it. */
export function dimensions(file: string): {width: number; height: number} {
  const result = execFileSync(executable('ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'stream=width,height', '-of', 'json', file], {encoding: 'utf8', windowsHide: true, timeout: 30000});
  const stream = JSON.parse(result).streams?.[0];
  const width = Number(stream?.width), height = Number(stream?.height);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0)
    throw Error('Expected measurable pixel dimensions in ' + basename(file));
  return {width, height};
}
export async function fileHash(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
export async function stage(path: string): Promise<string> {
  if (!(await lstat(path)).isFile()) throw Error('Expected regular file: ' + basename(path));
  const name = await fileHash(path) + extname(path).toLowerCase();
  const destination = join(publicDir, mediaFolder, name);
  await mkdir(dirname(destination), {recursive: true});
  if (!existsSync(destination)) {
    try { await link(path, destination); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await copyFile(path, destination);
    }
  }
  return mediaFolder + '/' + name;
}
export async function filesIn(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  return (await readdir(dir, {withFileTypes: true})).filter(s => s.isFile())
    .map(s => s.name).sort();
}

