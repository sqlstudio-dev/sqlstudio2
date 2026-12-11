import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir, open, rename, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {digest, flag, option, probe, production, saveJson, scripts} from './shared';

// Official API: https://elevenlabs.io/docs/api-reference/text-to-speech/convert
function setting(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env['ELEVENLABS_' + name];
  const value = raw?.trim() ? Number(raw) : fallback;
  if (!Number.isFinite(value) || value < min || value > max) throw Error('Invalid speech setting: ' + name);
  return value;
}

async function generate(): Promise<void> {
  const lang = option('lang') ?? 'en';
  if (lang !== 'en' && lang !== 'pl') throw Error('Use --lang=en or --lang=pl');
  const requested = option('scene');
  const lines = await scripts(lang);
  if (requested && !Object.hasOwn(lines, requested)) throw Error('Unknown narration scene: ' + requested);
  const voice = process.env['ELEVENLABS_VOICE_ID_' + lang.toUpperCase()];
  if (!voice || !/^[a-zA-Z0-9_-]+$/.test(voice))
    throw Error('Set ELEVENLABS_VOICE_ID_' + lang.toUpperCase() + ' in .env to generate narration.');
  const model = process.env.ELEVENLABS_MODEL_ID || 'eleven_multilingual_v2';
  const boost = process.env.ELEVENLABS_SPEAKER_BOOST || 'true';
  if (boost !== 'true' && boost !== 'false') throw Error('Set ELEVENLABS_SPEAKER_BOOST to true or false.');
  const settings = {stability: setting('STABILITY', 0.5, 0, 1),
    similarity_boost: setting('SIMILARITY_BOOST', 0.75, 0, 1), style: setting('STYLE', 0, 0, 1),
    speed: setting('SPEED', 1, 0.7, 1.2), use_speaker_boost: boost === 'true'};
  const dir = join(production, 'narration', lang);
  await mkdir(dir, {recursive: true});
  for (const [scene, text] of Object.entries(lines)) {
    if (requested && scene !== requested) continue;
    const format = process.env.ELEVENLABS_OUTPUT_FORMAT || 'mp3_44100_128';
    if (!/^mp3_[0-9]+_[0-9]+$/.test(format)) throw Error('Expected an MP3 output format.');
    const payload = {text, model_id: model, voice_settings: settings};
    const cacheKey = digest(JSON.stringify({voice, lang, format, payload}));
    const output = join(dir, scene + '-' + cacheKey + '.mp3');
    const lockPath = join(dir, scene + '.lock');
    const lock = await open(lockPath, 'wx');
    const part = join(dir, scene + '-' + randomUUID() + '.tmp.mp3');
    try {
      if (!existsSync(output) || flag('force')) {
        const apiKey = process.env.ELEVENLABS_API_KEY;
        if (!apiKey || !flag('approve-cost'))
          throw Error('Generating speech uses ElevenLabs credits. Set ELEVENLABS_API_KEY and pass --approve-cost to authorize this run.');
        const response = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + voice + '?output_format=' + format,
          {method: 'POST', headers: {'xi-api-key': apiKey, 'Content-Type': 'application/json', Accept: 'audio/mpeg'},
            body: JSON.stringify(payload), redirect: 'error', signal: AbortSignal.timeout(90000)});
        if (!response.ok) throw Error('ElevenLabs returned HTTP ' + response.status + ' for ' + lang + '/' + scene);
        await writeFile(part, Buffer.from(await response.arrayBuffer()));
        probe(part, 'audio');
        await rename(part, output);
      }
      const duration = probe(output, 'audio');
      await saveJson(join(dir, scene + '.json'), {cacheKey, textHash: digest(text), duration});
      console.log(lang + '/' + scene + ' ' + duration.toFixed(2) + 's');
    } finally {
      await lock.close();
      await rm(lockPath, {force: true});
      await rm(part, {force: true});
    }
  }
}

generate().catch((error: Error) => {console.error(error.message); process.exitCode = 1;});

