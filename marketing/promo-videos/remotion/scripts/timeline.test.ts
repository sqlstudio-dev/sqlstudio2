import assert from 'node:assert/strict';
import test from 'node:test';
import {gridFrames, isLaunchScene, isLegacyScene, launchScenes, parseShot, schedule, transitionFrames} from '../src/utils/schedule';
import {scripts} from '../src/utils/timeline';

const silent = {en: {}, pl: {}};

test('the original 75-second launch is preserved for comparison in both languages', () => {
  for (const lang of ['en', 'pl'] as const) {
    const cut = schedule('ProductLaunchV1', lang, silent);
    assert.deepEqual(cut.map(s => s.from), [0, 150, 300, 660, 1020, 1320, 1680, 2040]);
    assert.equal(cut.at(-1)?.end, 2250);
    assert.ok(cut.every(s => s.tail === 0 && s.transition === 'cut'));
    assert.ok(cut.every(s => s.voice === undefined && scripts[lang][s.scene as keyof typeof scripts.en].length));
  }
});

test('a long voice moves the following v1 shot without truncating speech', () => {
  const cut = schedule('ProductLaunchV1', 'en', {en: {intro: {src: 'intro.mp3', duration: 8}}, pl: {}});
  assert.ok(cut[1].from >= 240);
  assert.equal(cut[1].from, cut[0].end);
});

test('beat-locked cuts start every scene on a bar line, even when a take runs long', () => {
  const bar = gridFrames('ProductLaunch');
  assert.equal(bar, 60);
  const cut = schedule('ProductLaunch', 'en', {en: {'launch-design': {src: 'd.mp3', duration: 12.9}}, pl: {}});
  assert.ok(cut.every(s => s.from % bar === 0 && s.duration % bar === 0));
  const design = cut.find(s => s.scene === 'design')!;
  assert.ok(design.duration >= design.voice!.at + 12.9 * 30, 'design scene holds the whole take');
});

test('the first approved take wins and fallbacks are reported', () => {
  const voices = {en: {modeling: {src: 'm.mp3', duration: 9}, 'launch-design': {src: 'd.mp3', duration: 7}}, pl: {modeling: {src: 'm.mp3', duration: 9}}};
  const en = schedule('ProductLaunch', 'en', voices).find(s => s.scene === 'design')!;
  assert.equal(en.voice?.key, 'launch-design');
  assert.equal(en.voice?.fallback, false);
  const pl = schedule('ProductLaunch', 'pl', voices).find(s => s.scene === 'design')!;
  assert.equal(pl.voice?.key, 'modeling');
  assert.equal(pl.voice?.fallback, true);
  assert.equal(pl.voice?.at, 24);
});

test('each scene renders under the next scene for exactly the incoming transition', () => {
  const cut = schedule('ProductLaunch', 'en', silent);
  cut.forEach((segment, i) => assert.equal(segment.tail, i + 1 < cut.length ? transitionFrames[cut[i + 1].transition] : 0));
  assert.equal(cut[0].scene, 'hook');
});

test('launch scenes never take over an original scene of the preserved cut', () => {
  const v1 = schedule('ProductLaunchV1', 'en', silent);
  assert.ok(v1.every(s => !isLaunchScene(s.scene)), 'v1 must render only SceneCard scenes');
  assert.ok(launchScenes.every(id => !isLegacyScene(id)));
});

test('cut entries are validated at the configuration boundary', () => {
  assert.throws(() => parseShot({scene: 'launch-design', seconds: 4}), /Unknown scene/);
  assert.throws(() => parseShot({scene: 'design', seconds: 4, transition: 'spin'}), /transition/);
  assert.throws(() => parseShot({scene: 'design', seconds: 4, voice: ['not-a-line']}), /voice/);
  assert.throws(() => parseShot({scene: 'design', seconds: 4, voiceAt: 5}), /voiceAt/);
  assert.deepEqual(parseShot({scene: 'intro', seconds: 5}).voices, ['intro']);
  assert.deepEqual(parseShot({scene: 'hook', seconds: 4, voice: null}).voices, []);
});
