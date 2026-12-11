import {basename, extname, join} from 'node:path';
import {lstat} from 'node:fs/promises';
import {filesIn, json, record, slug} from './shared';

export const audioTypes = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.flac']);
const required = ['title', 'author', 'source', 'license'] as const;

export async function licensedFiles(dir: string): Promise<string[]> {
  const registry = await json(join(dir, 'licenses.json'));
  if (!record(registry) || !Array.isArray(registry.assets)) throw Error('Invalid registry: ' + dir);
  const approved = new Set<string>();
  for (const asset of registry.assets) {
    if (!record(asset) || typeof asset.file !== 'string') throw Error('Invalid license entry: ' + dir);
    const file = asset.file;
    if (basename(file) !== file || !slug(basename(file, extname(file))) ||
        !audioTypes.has(extname(file)) || approved.has(file)) throw Error('Invalid audio filename: ' + file);
    for (const key of required) {
      if (typeof asset[key] !== 'string' || !asset[key].trim()) throw Error('Missing ' + key + ' for ' + file);
    }
    for (const key of ['sourceUrl', 'licenseUrl']) {
      if (typeof asset[key] !== 'string' || !/^https?:\/\//i.test(asset[key])) throw Error('Missing ' + key + ' for ' + file);
      new URL(asset[key]);
    }
    if (asset.commercialUse !== true || typeof asset.attributionRequired !== 'boolean')
      throw Error('Commercial use and attribution must be verified for ' + file);
    if (asset.attributionRequired && (typeof asset.attribution !== 'string' || !asset.attribution.trim()))
      throw Error('Record required attribution text for ' + file);
    if (typeof asset.downloadedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(asset.downloadedAt) ||
        !Number.isFinite(Date.parse(asset.downloadedAt)) || new Date(asset.downloadedAt).toISOString().slice(0,10) !== asset.downloadedAt)
      throw Error('Expected a valid download date for ' + file);
    if (![true, false, null].includes(asset.contentIdRegistered as boolean | null))
      throw Error('Record Content ID status (true, false or null) for ' + file);
    if (asset.licenseCertificate != null) {
      if (typeof asset.licenseCertificate !== 'string' || basename(asset.licenseCertificate) !== asset.licenseCertificate ||
          !(await lstat(join(dir, asset.licenseCertificate))).isFile()) throw Error('Invalid license certificate: ' + file);
    }
    if (!(await lstat(join(dir, file))).isFile()) throw Error('Missing licensed audio: ' + file);
    approved.add(file);
  }
  for (const name of await filesIn(dir)) {
    if (audioTypes.has(extname(name).toLowerCase()) && !approved.has(name))
      throw Error('Audio without license metadata: ' + name);
  }
  return [...approved];
}

