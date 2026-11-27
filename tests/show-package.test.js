import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ix-pkg-'));
process.env.IX_DATA = dir;
const { Store, PARTNER_DIR, WAITING_DIR, SCENE_MUSIC_DIR } = await import('../server/store.js');
const { exportPackage, importPackage, readZip } = await import('../server/show-package.js');

const CLIP = '0f8fad5b-d9cb-469f-a165-70867728950e.mp4';

async function exportTo(store, file) {
  const res = new PassThrough();
  res.writeHead = (code, headers) => { res.status = code; res.headers = headers; };
  const done = pipeline(res, fs.createWriteStream(file));
  await exportPackage(res, store);
  await done;
  return res;
}

const upload = (file) => Object.assign(fs.createReadStream(file), { headers: {}, setTimeout() {} });

test('export then import brings back the show, logos and clips', async () => {
  const store = new Store();
  fs.mkdirSync(WAITING_DIR, { recursive: true });
  fs.writeFileSync(path.join(PARTNER_DIR, 'p1-1.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  fs.writeFileSync(path.join(WAITING_DIR, CLIP), Buffer.alloc(70000, 7));
  store.show.info.topic = 'ทดสอบ Show Package';
  store.show.partners = [{ id: 'p1', name: 'A', tier: 'main', on: true, logo: 'p1-1.svg' }, { id: 'p2', name: 'B', tier: 'partner', on: true, logo: 'demo-x.svg' }];
  store.show.waitingClips = [{ file: CLIP, name: 'intro.mp4' }];
  store.show.booth = { loop: [CLIP], inserts: [CLIP], sponsorId: 'p1' };
  store.saveShow();

  const zip = path.join(dir, 'out.zip');
  const res = await exportTo(store, zip);
  assert.equal(res.headers['Content-Length'], fs.statSync(zip).size);
  assert.deepEqual((await readZip(zip)).map((e) => e.name).sort(), ['iconnex.json', 'partners/p1-1.svg', 'show.json', `waiting-clips/${CLIP}`]);

  // Lose everything, then import.
  fs.rmSync(path.join(PARTNER_DIR, 'p1-1.svg'));
  fs.rmSync(path.join(WAITING_DIR, CLIP));
  store.show.info.topic = 'อื่น';
  store.show.partners = [];
  store.show.waitingClips = [];
  store.show.booth = { loop: [], inserts: [], sponsorId: '' };
  const result = await importPackage(upload(zip), store);
  assert.deepEqual(result, { partners: 2, clips: 1, files: 2 });
  assert.equal(store.show.info.topic, 'ทดสอบ Show Package');
  assert.equal(store.show.partners[1].logo, 'demo-x.svg');
  assert.deepEqual(store.show.booth, { loop: [CLIP], inserts: [CLIP], sponsorId: 'p1' });
  assert.equal(fs.readFileSync(path.join(WAITING_DIR, CLIP)).length, 70000);
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('show-before-import-')));
  assert.ok(!fs.readdirSync(dir).some((f) => f.startsWith('import-')));
});

test('a damaged or foreign zip is refused and the show stays', async () => {
  const store = new Store();
  const zip = path.join(dir, 'out.zip');
  await exportTo(store, zip);
  const bytes = fs.readFileSync(zip);
  const at = bytes.indexOf('show.json', 40) + 'show.json'.length + 5; // inside show.json's data
  bytes[at] ^= 0xff;
  fs.writeFileSync(path.join(dir, 'bad.zip'), bytes);
  const before = JSON.stringify(store.show);
  await assert.rejects(importPackage(upload(path.join(dir, 'bad.zip')), store), /เสียหาย|ไม่ใช่ Show Package/);
  fs.writeFileSync(path.join(dir, 'junk.zip'), 'not a zip');
  await assert.rejects(importPackage(upload(path.join(dir, 'junk.zip')), store), /ไม่ใช่ Show Package/);
  assert.equal(JSON.stringify(store.show), before);
});

test('a recording started during import keeps the current show and removes staged assets', async () => {
  const store = new Store();
  const zip = path.join(dir, 'guarded.zip');
  const logo = path.join(PARTNER_DIR, 'p9-1.svg');
  fs.writeFileSync(logo, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  store.show.partners = [{ id: 'p9', name: 'Guarded', tier: 'main', on: true, logo: 'p9-1.svg' }];
  await exportTo(store, zip);
  fs.rmSync(logo);
  store.show.partners = [];
  store.show.info.topic = 'รายการที่กำลังอัด';
  store.saveShow();
  let checks = 0;
  await assert.rejects(importPackage(upload(zip), store, () => {
    if (++checks === 2) throw new Error('Recording started during import');
  }), /Recording started/);
  assert.equal(store.show.info.topic, 'รายการที่กำลังอัด');
  assert.equal(store.show.partners.length, 0);
  assert.equal(fs.existsSync(logo), false);
});

test('package stores shared scene music once and restores the silent slot', async () => {
  const store = new Store();
  const file = '0f8fad5b-d9cb-469f-a165-70867728950e.wav';
  const media = path.join(SCENE_MUSIC_DIR, file);
  const zip = path.join(dir, 'music.zip');
  const track = { file, name: 'เพลงพัก.wav' };
  fs.mkdirSync(SCENE_MUSIC_DIR, { recursive: true });
  fs.writeFileSync(media, 'RIFF0000WAVE');
  store.show.sceneMusic = { brb: track, ending: track, waiting: null };
  await exportTo(store, zip);
  assert.deepEqual((await readZip(zip)).filter(({ name }) => name.startsWith('scene-music/')).map(({ name }) => name), ['scene-music/' + file]);
  fs.rmSync(media);
  store.show.sceneMusic = {};
  await importPackage(upload(zip), store);
  assert.deepEqual(store.show.sceneMusic, { brb: track, ending: track, waiting: null });
  assert.equal(fs.readFileSync(media, 'utf8'), 'RIFF0000WAVE');
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
