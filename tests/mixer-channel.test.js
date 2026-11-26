import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Live } from '../server/live.js';
import { SRC } from '../server/scenes.js';

const input = SRC.overlay('waiting');

test('changing track name and color saves panel preferences while keeping OBS source identity', async () => {
  const live = Object.create(Live.prototype);
  const station = { mixerChannels: [], obs: {}, devices: { cameras: [], screens: [], mics: [] } };
  const channel = { name: input, label: 'เสียงคลิป Waiting', defaultColor: 'blue', volumeDb: 0, muted: true };
  let saves = 0;
  live.store = { show: {}, station, musicFile: () => null, saveStation: () => saves++ };
  live.state = { audio: [channel] };
  live.hub = { changed() {} };

  await live.action({ type: 'mixerChannel', input, alias: '  เพลงหน้ารอ  ', color: 'rose' });
  assert.deepEqual(station.mixerChannels, [{ input, alias: 'เพลงหน้ารอ', color: 'rose' }]);
  assert.deepEqual(live.snapshot('panel').live.audio, [{ ...channel, alias: 'เพลงหน้ารอ', color: 'rose', hidden: false }]);
  assert.equal(saves, 1);

  await assert.rejects(live.action({ type: 'mixerChannel', input, alias: 'ชื่อ', color: '#FFFFFF' }));
  assert.equal(saves, 1);
  await live.action({ type: 'mixerChannel', input, alias: '', color: '' });
  assert.deepEqual(station.mixerChannels, []);
  assert.deepEqual(live.snapshot('panel').live.audio, [{ ...channel, alias: '', color: '', hidden: false }]);
});
