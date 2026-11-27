import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { migrateStation, migrateShow, resolveLayout, newDevice, MANAGED_INPUT, speakingNow, SPEAK_HOLD, SPEAK_DB } from '../server/devices.js';
import { pngHasPicture } from '../server/png.js';
import { talkFrames } from '../server/scenes.js';
import { Live } from '../server/live.js';

test('v1 station and show migrate to lists without renaming anything in OBS', () => {
  const station = { devices: { camera: 'cam-1', screen: 'mon-2', mics: ['default', '', 'usb'] } };
  assert.equal(migrateStation(station), true);
  assert.deepEqual(station.devices.cameras.map((c) => [c.obs, c.device, c.res]), [['IX Camera', 'cam-1', 'auto']]);
  assert.deepEqual(station.devices.screens.map((c) => [c.obs, c.device]), [['IX Screen', 'mon-2']]);
  assert.deepEqual(station.devices.mics.map((m) => [m.obs, m.device]), [['IX Mic 1', 'default'], ['IX Mic 3', 'usb']]);
  assert.equal(migrateStation(station), false);

  const show = { talkSlots: 3, info: { guestUrls: ['https://a.example', ''] }, speakers: [{ id: 's1' }, { id: 's2' }] };
  assert.equal(migrateShow(show, station), true);
  assert.deepEqual(show.guests.map((g) => [g.obs, g.url]), [['IX Guest 2', 'https://a.example'], ['IX Guest 3', '']]);
  assert.equal(show.talk.count, 3);
  assert.deepEqual(show.talk.boxes.slice(0, 3).map((b) => [b.src?.split(':')[0], b.speakerId]), [['camera', 's1'], ['guest', 's2'], ['guest', null]]);
  assert.ok(!('talkSlots' in show) && !('guestUrls' in show.info));
  assert.equal(migrateShow(show, station), false);
});

test('an explicitly empty v1 mic list stays empty', () => {
  const station = { devices: { camera: '', screen: '', mics: [] } };
  migrateStation(station);
  assert.deepEqual(station.devices.mics, []);
});

test('layout falls back for missing ids and never shows one source twice', () => {
  const cams = [newDevice('camera', []), null].filter(Boolean);
  cams.push(newDevice('camera', cams));
  const station = { devices: { cameras: cams, screens: [], mics: [] } };
  const guest = newDevice('guest', []);
  const show = { activeCamera: 'gone', guests: [guest], talk: { count: 3, names: true, boxes: [
    { src: `camera:${cams[1].id}`, speakerId: null }, { src: `camera:${cams[1].id}`, speakerId: null }, { src: 'guest:nope', speakerId: null }, {}
  ] } };
  const layout = resolveLayout(show, station);
  assert.equal(layout.camera.id, cams[0].id);
  assert.deepEqual(layout.talk.map((b) => b.obs), [cams[1].obs, cams[0].obs, guest.obs]);
  assert.equal(layout.talk[2].waiting, true);
  assert.ok(MANAGED_INPUT.test(cams[1].obs) && !MANAGED_INPUT.test('IX Music') && !MANAGED_INPUT.test('My Camera'));
});

test('picking a source another Talk box shows swaps the two boxes', async () => {
  const cams = [newDevice('camera', [])];
  cams.push(newDevice('camera', cams));
  const store = {
    station: { devices: { cameras: cams, screens: [], mics: [] } },
    show: { guests: [], speakers: [], talk: { count: 2, names: true, boxes: [{ src: `camera:${cams[0].id}` }, { src: `camera:${cams[1].id}` }, {}, {}] } },
    saveShow() {}
  };
  const live = Object.assign(Object.create(Live.prototype), { store, state: { installed: false }, hub: { changed() {} } });
  await live.action({ type: 'talk', box: { index: 0, src: `camera:${cams[1].id}` } });
  assert.deepEqual(store.show.talk.boxes.slice(0, 2).map((b) => b.src), [`camera:${cams[1].id}`, `camera:${cams[0].id}`]);
  await assert.rejects(live.action({ type: 'talk', count: 5 }));
});

test('removing a device is refused while live', async () => {
  const store = { station: { devices: { cameras: [], screens: [], mics: [newDevice('mic', [])] }, mixerChannels: [] }, show: {} };
  const live = Object.assign(Object.create(Live.prototype), { store, state: { stream: { active: true }, record: { active: false } } });
  await assert.rejects(live.action({ type: 'deviceRemove', kind: 'mic', id: store.station.devices.mics[0].id }), /ระหว่างไลฟ์/);
  assert.equal(store.station.devices.mics.length, 1);
});

test('Talk frames stay inside the canvas and never overlap', () => {
  for (const n of [1, 2, 3, 4]) {
    const f = talkFrames(n);
    assert.equal(f.length, n);
    for (const a of f) {
      assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.w <= 1920 && a.y + a.h <= 1080);
      for (const b of f) if (a !== b) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
    }
  }
});

function png(w, h, pixel) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const out = Buffer.alloc(12 + data.length); out.writeUInt32BE(data.length, 0); out.write(type, 4, 'latin1'); data.copy(out, 8); out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length); return out; };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(h * (1 + w * 4));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) Buffer.from(pixel).copy(raw, y * (1 + w * 4) + 1 + x * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('camera probe tells a transparent frame from a picture', () => {
  assert.equal(pngHasPicture(png(4, 3, [0, 0, 0, 0])), false);
  assert.equal(pngHasPicture(png(4, 3, [0, 0, 0, 255])), true);
  assert.equal(pngHasPicture(Buffer.from('nope')), false);
});

test('full-screen Presentation masks the camera before moving it, and unmasks last going back', async () => {
  const { Installer } = await import('../server/installer.js');
  const { PRES_CAM_SCENE, PRES_FULL } = await import('../server/scenes.js');
  const calls = [];
  const obs = { async call(type, data) {
    calls.push([type, data]);
    if (type === 'GetSceneItemList') {
      const items = data.sceneName === PRES_CAM_SCENE ? [{ sourceName: 'IX Camera a', sceneItemId: 1 }] : [{ sourceName: 'IX Screen b', sceneItemId: 2 }];
      return { sceneItems: items };
    }
    if (type === 'GetSceneItemTransform') return { sceneItemTransform: { sourceWidth: 1920, sourceHeight: 1080 } };
    return {};
  } };
  const devices = { cameras: [{ obs: 'IX Camera a' }], screens: [{ obs: 'IX Screen b' }] };
  const installer = new Installer(obs);
  await installer.applyPresLayout({ pres: 'full' }, devices);
  const kinds = calls.map(([t]) => t);
  assert.equal(kinds[0], 'SetSourceFilterEnabled');
  assert.equal(calls[0][1].filterEnabled, true);
  const placed = calls.filter(([t]) => t === 'SetSceneItemTransform').map(([, d]) => [d.sceneItemId, d.sceneItemTransform.boundsWidth, d.sceneItemTransform.boundsHeight]);
  assert.deepEqual(placed, [[1, PRES_FULL.camera.w, PRES_FULL.camera.h], [2, 1920, 1080]]);

  calls.length = 0;
  await installer.applyPresLayout({ pres: 'split' }, devices);
  assert.equal(calls.at(-1)[0], 'SetSourceFilterEnabled');
  assert.equal(calls.at(-1)[1].filterEnabled, false);
  assert.equal(resolveLayout({ presLayout: 'full' }, { devices: { cameras: [], screens: [] } }).pres, 'full');
  assert.equal(resolveLayout({ presLayout: 'nonsense' }, { devices: { cameras: [], screens: [] } }).pres, 'split');
});

test('a camera resolution the device does not list counts as unsupported', async () => {
  const { Installer } = await import('../server/installer.js');
  const obs = { async call(type) {
    if (type === 'GetInputSettings') return { inputSettings: { video_device_id: 'sony' } };
    if (type === 'GetInputPropertiesListPropertyItems') return { propertyItems: [{ itemValue: '1024x576' }] };
    return {};
  } };
  const installer = new Installer(obs);
  assert.equal(await installer.hasResolution('IX Camera a', { video_device_id: 'sony', resolution: '1920x1080' }), false);
  assert.equal(await installer.hasResolution('IX Camera a', { video_device_id: 'sony', resolution: '1024x576' }), true);
  assert.equal(await installer.hasResolution('IX Camera a', { video_device_id: 'other', resolution: '1920x1080' }), true);
});

test('speakingNow: linked, unmuted mic above the gate speaks, and holds through short pauses', () => {
  const mics = [
    { obs: 'IX Mic a', speakerId: 'host' },
    { obs: 'IX Mic b', speakerId: 'guest' },
    { obs: 'IX Mic c' } // not linked
  ];
  const heard = {};
  const loud = { 'IX Mic a': [-12, -14], 'IX Mic b': [-12], 'IX Mic c': [-5] };
  assert.deepEqual(speakingNow(mics, loud, new Set(['IX Mic b']), heard, 1000), ['host']);
  // Quiet 1.5 s later: still inside the hold.
  assert.deepEqual(speakingNow(mics, { 'IX Mic a': [-60] }, new Set(), heard, 1000 + SPEAK_HOLD - 500), ['host']);
  // Past the hold: nobody.
  assert.deepEqual(speakingNow(mics, { 'IX Mic a': [-60] }, new Set(), heard, 1000 + SPEAK_HOLD + 1), []);
  assert.deepEqual(speakingNow(mics, { 'IX Mic a': [SPEAK_DB] }, new Set(), {}, 0), [], 'at the gate is not speaking');
});
