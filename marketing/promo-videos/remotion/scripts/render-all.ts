import {bundle} from '@remotion/bundler';
import {renderMedia, renderStill, selectComposition} from '@remotion/renderer';
import {mkdtemp, mkdir, rename, rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import config from '../config/video.json';
import {option} from './shared';

type Cut = keyof typeof config.cuts;
type Format = keyof typeof config.formats;
type Job = [Cut, Format, string];
const launch: Job = ['ProductLaunch', 'landscape', 'youtube'];
const jobs: Record<string, Job> = {
  launch, youtube: launch, overview: ['ProductOverview','landscape','youtube'],
  modeling: ['ModelingShowcase','landscape','youtube'], migrations: ['MigrationShowcase','landscape','youtube'],
  short: ['SocialMediaShort','vertical','instagram'], instagram: ['SocialMediaShort','vertical','instagram'],
  linkedin: ['ProductLaunch60','square','linkedin'], website: ['WebsiteHero','landscape','website'],
  ai: ['AIShowcase','landscape','youtube'], editor: ['FeatureDemo','landscape','youtube'],
  workflow: ['DatabaseWorkflow','landscape','youtube'],
};
function script(file: string, ...args: string[]) {
  const result = spawnSync(process.execPath, ['--import','tsx', 'scripts/' + file + '.ts', ...args], {stdio:'inherit'});
  if (result.status !== 0) throw Error(file + ' failed.');
}
async function run() {
  const target = process.argv[2] ?? 'preview';
  const review = target === 'preview';
  const format = option('format'), language = option('lang') ?? config.language;
  if (!['en','pl'].includes(language) || (format && !Object.hasOwn(config.formats,format))) throw Error('Invalid language or format');
  const cut = option('cut');
  if (cut && !Object.hasOwn(config.cuts,cut)) throw Error('Unknown cut');
  const batch = target === 'all' ? [...new Set(Object.values(jobs).map(j=>JSON.stringify(j)))].map(j=>JSON.parse(j) as Job)
    : [review ? launch : jobs[target]];
  if (batch.some(j=>!j) || (target === 'all' && cut)) throw Error('Invalid render target or cut');
  script('prepare-assets');
  script('validate-assets');
  if (!review) for (const [id] of batch) script('check-cut',cut ?? id,'--lang='+language);
  const scratch = await mkdtemp(join(tmpdir(),'sqlstudio-film-render-'));
  try {
    const serveUrl = await bundle({entryPoint:resolve('src/index.ts'),outDir:join(scratch,'bundle')});
    for (const [id, nativeFormat, platform] of batch) {
      const inputProps = {language,format:format ?? nativeFormat};
      const browserExecutable = process.env.REMOTION_BROWSER || undefined;
      const common = {serveUrl,inputProps,browserExecutable};
      const composition = await selectComposition({...common,id:cut ?? id});
      const folder = resolve(review ? '../previews' : '../output/'+platform);
      await mkdir(folder,{recursive:true});
      const name = [composition.id,language,inputProps.format, ...(review?['preview']:[])].join('-');
      const scale = review ? 0.5 : 1;
      const still = option('still');
      if (still !== undefined) {
        const frame = Number(still);
        if (!Number.isInteger(frame) || frame < 0 || frame >= composition.durationInFrames) throw Error('Invalid still frame');
        await renderStill({...common,composition,scale,frame,output:join(folder,name+'-'+frame+'.png')});
        continue;
      }
      const outputLocation = join(folder,name+'.mp4');
      const tempFile = join(folder,'.'+name+'-'+process.pid+'.mp4');
      try {
        await renderMedia({...common,composition,scale,codec:'h264',pixelFormat:'yuv420p',outputLocation:tempFile,
          concurrency: 4,crf: review ? 23 : 18});
        await rename(tempFile,outputLocation);
      } finally { if (existsSync(tempFile)) await rm(tempFile); }
      console.log(outputLocation,composition.durationInFrames+' frames at '+composition.fps+' fps');
    }
  } finally {await rm(scratch,{recursive:true,force:true});}
}
run().catch(error=>{console.error(error.message);process.exitCode=1;});
