import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ix-media-'));
process.env.IX_DATA = dir;
const { WAITING_DIR, SCENE_MUSIC_DIR } = await import('../server/store.js');
const { removeWaitingClip } = await import('../server/waiting-clip.js');
const { Installer } = await import('../server/installer.js');
const { Live } = await import('../server/live.js');

test('missing music and booth clip paths are emptied in OBS; present files and other inputs are left alone', async () => {
  const kept = path.join(dir, 'kept.mp3');
  fs.writeFileSync(kept, 'x');
  const settings = {
    'IX Music': { local_file: path.join(dir, 'gone.mp3') },
    'IX Music · BRB': { local_file: kept },
    'IX Booth Clip A': { local_file: path.join(dir, 'gone.mp4') },
    'IX Booth Clip B': { local_file: '' },
    'My Video': { local_file: path.join(dir, 'gone-too.mp4') }
  };
  const set = [];
  const installer = new Installer({ async call(type, data) {
    if (type === 'GetInputList') return { inputs: Object.keys(settings).map((inputName) => ({ inputName, inputKind: 'ffmpeg_source' })) };
    if (type === 'GetInputSettings') return { inputSettings: settings[data.inputName] };
    if (type === 'SetInputSettings') set.push(data);
    return {};
  } });
  assert.deepEqual(await installer.clearMissingMedia(), ['IX Music', 'IX Booth Clip A']);
  assert.deepEqual(set, [
    { inputName: 'IX Music', inputSettings: { local_file: '' } },
    { inputName: 'IX Booth Clip A', inputSettings: { local_file: '' } }
  ]);
});

test('deleting a clip removes its file, booth lists and rundown steps', async () => {
  const file = '11111111-1111-4111-8111-111111111111.mp4';
  const other = '22222222-2222-4222-8222-222222222222.mp4';
  fs.mkdirSync(WAITING_DIR, { recursive: true });
  fs.writeFileSync(path.join(WAITING_DIR, file), 'x');
  const store = {
    show: {
      waitingClips: [{ file }, { file: other }],
      booth: { loop: [file, other], inserts: [file] },
      rundown: { test: false, steps: [{ type: 'clip', file }, { type: 'scene', scene: 'main', seconds: 5 }, { type: 'clip', file: other }] }
    },
    saveShow() {}
  };
  assert.equal(await removeWaitingClip(store, file), true);
  assert.equal(fs.existsSync(path.join(WAITING_DIR, file)), false);
  assert.deepEqual(store.show.booth, { loop: [other], inserts: [] });
  assert.deepEqual(store.show.rundown.steps, [{ type: 'scene', scene: 'main', seconds: 5 }, { type: 'clip', file: other }]);
  assert.equal(await removeWaitingClip(store, file), false);
});

test('overlay switch only accepts real overlay keys', async () => {
  const live = Object.assign(Object.create(Live.prototype), {
    store: { show: { overlays: { logo: true } } }, state: {}, showSaved() {}
  });
  await assert.rejects(live.action({ type: 'overlay', key: 'constructor', on: true }), /overlay/);
  assert.equal(Object.hasOwn(live.store.show.overlays, 'constructor'), false);
});

test('replacing scene music deletes the old file unless another slot still plays it', async () => {
  const a = '33333333-3333-4333-8333-333333333333.mp3';
  const b = '44444444-4444-4444-8444-444444444444.mp3';
  fs.mkdirSync(SCENE_MUSIC_DIR, { recursive: true });
  for (const f of [a, b]) fs.writeFileSync(path.join(SCENE_MUSIC_DIR, f), 'x');
  const show = { sceneMusic: { waiting: { file: a, name: 'A' }, brb: { file: b, name: 'B' }, ending: { file: b, name: 'B' } } };
  const live = Object.assign(Object.create(Live.prototype), {
    store: { show, saveShow() {} }, state: { install: { running: false }, musicWarning: '' },
    hub: { changed() {} }, async syncSceneMusic() {}
  });
  const c = { file: '55555555-5555-4555-8555-555555555555.mp3', name: 'C' };
  await live.setSceneMusic(['waiting', 'brb'], c, show);
  assert.equal(fs.existsSync(path.join(SCENE_MUSIC_DIR, a)), false);
  assert.equal(fs.existsSync(path.join(SCENE_MUSIC_DIR, b)), true, 'ending still uses B');
});
