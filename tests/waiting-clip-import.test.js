import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ix-import-'));
process.env.IX_DATA = dir;
const { WAITING_DIR } = await import('../server/store.js');
const { IMPORT_DIR, importWaitingClips } = await import('../server/waiting-clip.js');

test('import folder moves valid clips into the library and leaves the rest', async () => {
  fs.mkdirSync(IMPORT_DIR, { recursive: true });
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(32)]);
  fs.writeFileSync(path.join(IMPORT_DIR, 'Intro.mp4'), mp4);
  fs.writeFileSync(path.join(IMPORT_DIR, 'broken.mp4'), 'not a video');
  fs.writeFileSync(path.join(IMPORT_DIR, 'notes.txt'), 'hi');
  const store = { show: { waitingClips: [] }, saveShow() { this.saved = true; } };
  const result = await importWaitingClips(store, false);
  assert.deepEqual(result, { added: 1, skipped: ['broken.mp4'] });
  const [clip] = store.show.waitingClips;
  assert.equal(clip.name, 'Intro.mp4');
  assert.equal(clip.waiting, false);
  assert.ok(store.saved);
  assert.deepEqual(fs.readFileSync(path.join(WAITING_DIR, clip.file)), mp4);
  assert.deepEqual(fs.readdirSync(IMPORT_DIR).sort(), ['broken.mp4', 'notes.txt']);
});
