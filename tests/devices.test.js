import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { migrateStation, migrateShow, resolveLayout, newDevice, MANAGED_INPUT, speakingNow, SPEAK_HOLD, SPEAK_DB } from '../server/devices.js';
import { pngHasPicture } from '../server/png.js';
import { CANVAS, PRESENTATION, PRES_CAM_SCENE, PRES_FULL, inner, sceneById, talkFrames } from '../server/scenes.js';
import { CIRCLE_MASK, CIRCLE_MASK_MATTE, Installer } from '../server/installer.js';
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
  const calls = [];
  let failMask = false;
  let mask = false;
  const obs = { async call(type, data) {
    calls.push([type, data]);
    if (type === 'GetSceneItemList') {
      const items = data.sceneName === PRES_CAM_SCENE ? [{ sourceName: 'IX Camera a', sceneItemId: 1 }] : [
        { sourceName: 'IX Screen b', sceneItemId: 2 }, { sourceName: PRES_CAM_SCENE, sceneItemId: 3, sceneItemEnabled: true }
      ];
      return { sceneItems: items };
    }
    if (type === 'SetSourceFilterEnabled' && failMask) throw new Error('OBS mask missing');
    if (type === 'GetSourceFilterList') return { filters: mask == null ? [] : [{ filterName: 'IX Circle Mask', filterEnabled: mask }] };
    if (type === 'SetSourceFilterEnabled') mask = data.filterEnabled;
    if (type === 'GetSceneItemTransform') return { sceneItemTransform: { sourceWidth: 0, sourceHeight: 0, cropToBounds: false } };
    return {};
  } };
  const devices = { cameras: [{ obs: 'IX Camera a' }], screens: [{ obs: 'IX Screen b' }] };
  const installer = new Installer(obs);
  await installer.applyPresLayout({ pres: 'full' }, devices);
  assert.equal(calls.find(([t]) => t.startsWith('Set'))[0], 'SetSourceFilterEnabled');
  assert.equal(calls.find(([t]) => t === 'SetSourceFilterEnabled')[1].filterEnabled, true);
  const placed = calls.filter(([t]) => t === 'SetSceneItemTransform').map(([, d]) => [d.sceneItemId, d.sceneItemTransform.boundsWidth, d.sceneItemTransform.boundsHeight]);
  assert.deepEqual(placed, [[1, PRES_FULL.camera.w, PRES_FULL.camera.h], [2, 1920, 1080]]);

  calls.length = 0;
  await installer.applyPresLayout({ pres: 'split' }, devices);
  assert.equal(calls.at(-1)[0], 'SetSourceFilterEnabled');
  assert.equal(calls.at(-1)[1].filterEnabled, false);
  const camera = calls.find(([type, data]) => type === 'SetSceneItemTransform' && data.sceneItemId === 1)[1].sceneItemTransform;
  assert.ok(camera.cropLeft + camera.cropRight < 1024, 'crop must leave a picture when the camera starts at 1024×576');
  assert.deepEqual([camera.cropLeft, camera.cropRight, camera.cropTop, camera.cropBottom], [0, 0, 0, 0]);
  assert.equal(camera.boundsType, 'OBS_BOUNDS_SCALE_OUTER');
  assert.equal(camera.cropToBounds, true);
  assert.equal(camera.boundsAlignment, 0);
  assert.equal(resolveLayout({ presLayout: 'full' }, { devices: { cameras: [], screens: [] } }).pres, 'full');
  assert.equal(resolveLayout({ presLayout: 'nonsense' }, { devices: { cameras: [], screens: [] } }).pres, 'split');

  calls.length = 0;
  failMask = true;
  await assert.rejects(installer.applyPresLayout({ pres: 'full' }, devices), /mask missing/);
  assert.equal(calls.some(([type]) => type === 'SetSceneItemTransform'), false);
  calls.length = 0;
  mask = null;
  await installer.applyPresLayout({ pres: 'split' }, devices);
  assert.equal(calls.some(([type]) => type === 'SetSourceFilterEnabled'), false);
  await assert.rejects(installer.applyPresLayout({ pres: 'full' }, devices), /ขาด Mask/);
});

test('a camera resolution the device does not list counts as unsupported', async () => {
  const obs = { async call(type) {
    if (type === 'GetInputSettings') return { inputSettings: { video_device_id: 'sony' } };
    if (type === 'GetInputPropertiesListPropertyItems') return { propertyItems: [{ itemValue: '1024x576' }] };
    return {};
  } };
  const installer = new Installer(obs);
  assert.equal(await installer.hasResolution('IX Camera a', { video_device_id: 'sony', resolution: '1920x1080' }), false);
  assert.equal(await installer.hasResolution('IX Camera a', { resolution: '1920x1080' }), false);
  assert.equal(await installer.hasResolution('IX Camera a', { video_device_id: 'sony', resolution: '1024x576' }), true);
  assert.equal(await installer.hasResolution('IX Camera a', { video_device_id: 'other', resolution: '1920x1080' }), true);
});

test('camera selection preserves the previous cameras and saved choice until OBS accepts the change', async () => {
  const cameras = [{ id: 'old', obs: 'IX Camera old', device: 'old' }, { id: 'new', obs: 'IX Camera new', device: 'new' }];
  const main = sceneById('main').obs;
  const items = new Map([main, PRES_CAM_SCENE].map((scene) => [scene, cameras.map(({ obs }, i) => ({
    sourceName: obs, sceneItemId: i + 1, sceneItemEnabled: i === 0
  }))]));
  const missing = items.get(PRES_CAM_SCENE).pop();
  let failure;
  let writes = 0;
  const obs = { status: { connected: true }, async call(type, data) {
    const sceneItems = items.get(data.sceneName);
    if (type === 'GetSceneItemList') return { sceneItems: sceneItems.map((item) => ({ ...item, sceneItemTransform: {
      positionX: 0, positionY: 0, boundsWidth: 1920, boundsHeight: 1080, rotation: 0, alignment: 5, boundsAlignment: 0,
      boundsType: 'OBS_BOUNDS_SCALE_INNER', cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0
    } })) };
    if (type === 'GetSourceScreenshot') return { imageData: `data:image/png;base64,${png(16, 9, [0, 0, 0, 255]).toString('base64')}` };
    const item = sceneItems.find((item) => item.sceneItemId === data.sceneItemId);
    if (type === 'GetSceneItemEnabled') return { sceneItemEnabled: item.sceneItemEnabled };
    assert.equal(type, 'SetSceneItemEnabled');
    writes++;
    if (failure === 'restore' && data.sceneName === main && item.sceneItemId === 1 && data.sceneItemEnabled) throw new Error('old camera unavailable');
    item.sceneItemEnabled = data.sceneItemEnabled;
    if (failure && data.sceneName === PRES_CAM_SCENE && item.sceneItemId === 1 && !data.sceneItemEnabled) throw new Error('lost OBS acknowledgement');
    return {};
  } };
  const saved = [];
  const store = { station: { devices: { cameras, screens: [] } }, show: { activeCamera: 'old' }, saveShow() { saved.push(this.show.activeCamera); } };
  const live = Object.assign(Object.create(Live.prototype), { store, state: { installed: true, program: 'main', cameraConfigured: [], cameraFrames: {}, down: [] },
    events: { scene: 0 }, obs, hub: { changed() {} }, installer: new Installer(obs) });

  await assert.rejects(live.action({ type: 'camera', id: 'new' }), /ไม่พบกล้อง/);
  assert.equal(writes, 0);
  assert.equal(store.show.activeCamera, 'old');
  items.get(PRES_CAM_SCENE).push(missing);
  failure = 'switch';
  await assert.rejects(live.action({ type: 'camera', id: 'new' }), /lost OBS/);
  for (const sceneItems of items.values()) assert.deepEqual(sceneItems.map((item) => item.sceneItemEnabled), [true, false]);
  assert.deepEqual(saved, []);

  failure = 'restore';
  await assert.rejects(live.action({ type: 'camera', id: 'new' }), /คืนกล้องเดิม/);
  assert.deepEqual(items.get(main).map((item) => item.sceneItemEnabled), [false, true]);
  assert.equal(live.cameraNeedsRestore, true);
  await live.probeCameras();
  assert.deepEqual(live.state.cameraOnAir, { main: 'new' });
  assert.deepEqual(live.state.cameraFrames, {});
  failure = false;
  await live.restoreVideoLayout();
  for (const sceneItems of items.values()) assert.deepEqual(sceneItems.map((item) => item.sceneItemEnabled), [true, false]);
  assert.equal(live.cameraNeedsRestore, false);
  await live.action({ type: 'camera', id: 'new' });
  for (const sceneItems of items.values()) assert.deepEqual(sceneItems.map((item) => item.sceneItemEnabled), [false, true]);
  assert.deepEqual(saved, ['new']);
});

test('failed Presentation mode changes keep the saved mode and allow the same request to retry', async () => {
  const observed = [];
  const saved = [];
  const store = { station: { devices: { cameras: [], screens: [] } }, show: { presLayout: 'split' }, saveShow() { saved.push(this.show.presLayout); } };
  const live = Object.assign(Object.create(Live.prototype), {
    store, state: { installed: false, install: { running: false } }, hub: { changed() {} }, installer: { async applyPresLayout(layout) {
      observed.push([layout.pres, store.show.presLayout]);
      if (observed.length === 1) throw new Error('OBS could not place camera');
    } }
  });
  const action = { type: 'presLayout', mode: 'full' };
  await assert.rejects(live.action(action), /เชื่อมต่อ OBS/);
  assert.equal(store.show.presLayout, 'split');
  live.state.installed = true;
  live.state.install.running = true;
  await assert.rejects(live.action(action), /ติดตั้ง Scene/);
  await assert.rejects(live.action({ type: 'camera', id: 'other' }), /ติดตั้ง Scene/);
  live.state.install.running = false;
  await assert.rejects(live.queueDevices(() => live.install()), /ทำงานปัจจุบัน/);
  assert.deepEqual(observed, []);
  await assert.rejects(live.action(action), /could not place/);
  assert.equal(store.show.presLayout, 'split');
  assert.deepEqual(saved, []);
  await live.action(action);
  assert.deepEqual(observed, [['full', 'split'], ['split', 'split'], ['full', 'split']]);
  assert.deepEqual(saved, ['full']);
});

test('Presentation restores the saved mode on reconnect after an interrupted change', async () => {
  const store = { station: { devices: { cameras: [], screens: [] } }, show: { presLayout: 'split' }, saveShow() { assert.fail('failed layout should not be saved'); } };
  let mode = 'split';
  let connected = true;
  const live = Object.assign(Object.create(Live.prototype), {
    store, state: { installed: true }, obs: { status: { connected: true } }, hub: { changed() {} }, installer: { async applyPresLayout(layout) {
      if (!connected) throw new Error('disconnected');
      mode = layout.pres;
      if (mode === 'full') { connected = false; throw new Error('disconnected'); }
    } }
  });
  await assert.rejects(live.action({ type: 'presLayout', mode: 'full' }), /คืนรูปแบบเดิม/);
  assert.equal(mode, 'full');
  assert.equal(store.show.presLayout, 'split');
  connected = true;
  live.state.installed = false;
  await live.restoreVideoLayout();
  assert.equal(live.presentationNeedsRestore, true);
  live.state.installed = true;
  await live.restoreVideoLayout();
  assert.equal(mode, 'split');
  assert.equal(live.presentationNeedsRestore, false);
});

test('live Presentation waits for the correct overlay frame before shrinking', async () => {
  const store = { station: { devices: { cameras: [], screens: [] } }, show: { presLayout: 'full' }, saveShow() {} };
  const applied = [];
  const live = Object.assign(Object.create(Live.prototype), {
    store, state: { installed: true, program: 'presentation' }, hub: { changed() {} }, installer: { async applyPresLayout({ pres }) { applied.push(pres); } }
  });
  const change = live.action({ type: 'presLayout', mode: 'split' });
  await new Promise((resolve) => setImmediate(resolve));
  live.presentationCovered('stale');
  assert.equal(store.show.presLayout, 'full');
  assert.deepEqual(applied, []);
  live.presentationCovered(live.presentationCover.id);
  await change;
  assert.deepEqual(applied, ['split']);
  assert.equal(store.show.presLayout, 'split');
});

test('selecting a missing screen keeps the old share visible and saved', async () => {
  const screens = [{ id: 'old', obs: 'IX Screen old' }, { id: 'new', obs: 'IX Screen new' }];
  const store = { station: { devices: { screens, cameras: [] } }, show: { activeScreen: 'old' }, saveShow() { assert.fail('should not save'); } };
  const obs = { async call(type) {
    assert.equal(type, 'GetSceneItemList');
    return { sceneItems: [{ sourceName: screens[0].obs, sceneItemEnabled: true }] };
  } };
  const live = Object.assign(Object.create(Live.prototype), { store, state: { installed: true }, installer: new Installer(obs) });
  await assert.rejects(live.action({ type: 'screen', id: 'new' }), /ไม่พบจอแชร์/);
  assert.equal(store.show.activeScreen, 'old');
});

test('adding an input that OBS refuses leaves no saved entry when retried', async () => {
  const store = { station: { devices: { cameras: [], screens: [] } }, show: {}, saveStation() { assert.fail('should not save'); } };
  const live = Object.assign(Object.create(Live.prototype), {
    store, state: { installed: true }, obs: { status: { connected: true } }, installer: { async syncDevices({ devices }) {
      if (devices.cameras.length) throw new Error('OBS rejected the input');
    } }
  });
  const action = { type: 'deviceAdd', kind: 'camera', name: 'Camera' };
  await assert.rejects(live.action(action), /rejected the input/);
  await assert.rejects(live.action(action), /rejected the input/);
  assert.deepEqual(store.station.devices.cameras, []);
});

test('a camera selected in OBS reports a bad Presentation frame separately from signal loss', async () => {
  const camera = { id: 'camera', name: 'กล้อง A', obs: 'IX Camera a', device: '' };
  const transform = (rect, sourceWidth, sourceHeight) => ({
    positionX: rect.x, positionY: rect.y, boundsWidth: rect.w, boundsHeight: rect.h, boundsAlignment: 0, alignment: 5, rotation: 0,
    boundsType: 'OBS_BOUNDS_SCALE_INNER', cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, sourceWidth, sourceHeight
  });
  const nested = { sourceName: PRES_CAM_SCENE, sceneItemId: 2, sceneItemEnabled: true, sceneItemTransform: transform({ x: 0, y: 0, ...CANVAS }, 1920, 1080) };
  const item = { sourceName: camera.obs, sceneItemEnabled: true, sceneItemTransform: {
    ...transform(inner(PRESENTATION.camera), 1024, 576), cropLeft: 531, cropRight: 531
  } };
  let picture = png(16, 9, [0, 0, 0, 255]);
  let frameOffline = false;
  let filters = [{ filterName: 'IX Circle Mask', filterEnabled: false }];
  const obs = { status: { connected: true }, async call(type, args) {
    if (type === 'GetInputSettings') return { inputKind: 'dshow_input', inputSettings: { video_device_id: 'linked in OBS' } };
    if (type === 'GetSourceScreenshot') return { imageData: `data:image/png;base64,${picture.toString('base64')}` };
    if (type === 'GetSceneItemList') {
      if (frameOffline) throw new Error('frame request timed out');
      return { sceneItems: [args.sceneName === PRES_CAM_SCENE ? item : nested] };
    }
    if (type === 'GetSourceFilterList') return { filters };
    if (type === 'GetSceneList') return { scenes: [{ sceneName: PRES_CAM_SCENE }] };
    if (type === 'SetSceneItemTransform') {
      assert.equal(args.sceneItemId, nested.sceneItemId);
      Object.assign(nested.sceneItemTransform, args.sceneItemTransform);
      return {};
    }
    if (type === 'GetStreamServiceSettings' || type === 'GetRecordDirectory') return {};
    assert.fail(type);
  } };
  const state = { installed: true, program: 'starting', down: [], cameraConfigured: [], cameraFrames: {}, audio: [] };
  const store = { show: {}, station: { devices: { cameras: [camera], screens: [], mics: [] } } };
  const live = Object.assign(Object.create(Live.prototype), { store, state, obs, events: { scene: 0 }, hub: { changed() {} }, installer: new Installer(obs) });
  const cameraCheck = (await live.preflight()).find((check) => check.label === 'กล้อง A พร้อม');
  assert.equal(cameraCheck.status, 'warn');
  assert.match(cameraCheck.note, /ยังไม่ได้ตรวจภาพ/);

  state.program = 'presentation';
  await live.probeCameras();
  assert.deepEqual(state.cameraConfigured, ['camera']);
  assert.deepEqual(state.cameraFrames, { presentation: ['camera'] });
  assert.deepEqual(state.down, []);

  picture = png(16, 9, [0, 0, 0, 0]);
  await live.probeCameras();
  assert.deepEqual(state.down, ['camera']);
  assert.deepEqual(state.cameraFrames, {});

  picture = png(16, 9, [0, 0, 0, 255]);
  Object.assign(item.sceneItemTransform, { boundsType: 'OBS_BOUNDS_SCALE_OUTER', cropToBounds: true, cropLeft: 0, cropRight: 0 });
  await live.probeCameras();
  assert.deepEqual(state.down, []);
  assert.deepEqual(state.cameraFrames, {});

  nested.sceneItemTransform.cropRight = 1000;
  await live.probeCameras();
  assert.deepEqual(state.cameraFrames, { presentation: ['camera'] });
  nested.sceneItemTransform.positionX = 80;
  await live.installer.ensurePresCamScene([camera]);
  await live.probeCameras();
  assert.equal(nested.sceneItemTransform.cropRight, 0);
  assert.equal(nested.sceneItemTransform.positionX, 0);
  assert.deepEqual(state.cameraFrames, {});

  filters = [];
  await live.probeCameras();
  assert.deepEqual(state.cameraFrames, {});
  frameOffline = true;
  const frameCheck = (await live.preflight()).find((check) => check.label === 'กล้อง A พร้อม');
  assert.equal(frameCheck.status, 'warn');
  assert.match(frameCheck.note, /ยังไม่ยืนยันกรอบฉาก/);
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

test('remote OBS uses a browser matte + color key filter for Presentation full-screen circle mask', async () => {
  const calls = [];
  let filters = [{ filterName: CIRCLE_MASK, filterKind: 'mask_filter_v2', filterEnabled: false }];
  const presItems = [{ sourceName: PRES_CAM_SCENE, sceneItemId: 2, sceneItemEnabled: true }];
  const camItems = [{ sourceName: 'IX Camera a', sceneItemId: 1, sceneItemEnabled: true }];
  const inputs = new Map();
  const obs = {
    async call(type, args = {}) {
      calls.push([type, args]);
      if (type === 'GetSceneList') return { scenes: [{ sceneName: PRES_CAM_SCENE }] };
      if (type === 'GetSceneItemList') return { sceneItems: args.sceneName === PRES_CAM_SCENE ? camItems : presItems };
      if (type === 'GetSceneItemTransform') return { sceneItemTransform: { positionX: 0, positionY: 0, boundsWidth: 1920, boundsHeight: 1080, rotation: 0, alignment: 5, boundsAlignment: 0, boundsType: 'OBS_BOUNDS_SCALE_INNER', cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, sourceWidth: 1920, sourceHeight: 1080 } };
      if (type === 'GetSourceFilterList') return { filters };
      if (type === 'RemoveSourceFilter') { filters = filters.filter((f) => f.filterName !== args.filterName); return {}; }
      if (type === 'CreateSourceFilter') { filters.push({ filterName: args.filterName, filterKind: args.filterKind, filterEnabled: true }); return {}; }
      if (type === 'SetSourceFilterEnabled') { const f = filters.find((x) => x.filterName === args.filterName); if (f) f.filterEnabled = args.filterEnabled; return {}; }
      if (type === 'GetInputKindList') return { inputKinds: ['browser_source'] };
      if (type === 'GetInputList') return { inputs: [...inputs.entries()].map(([inputName, inputKind]) => ({ inputName, inputKind })) };
      if (type === 'CreateInput') {
        inputs.set(args.inputName, args.inputKind);
        camItems.push({ sourceName: args.inputName, sceneItemId: 9, sceneItemEnabled: true });
        return { sceneItemId: 9 };
      }
      if (type === 'SetSceneItemEnabled') {
        const list = args.sceneName === PRES_CAM_SCENE ? camItems : presItems;
        const it = list.find((x) => x.sceneItemId === args.sceneItemId);
        if (it) it.sceneItemEnabled = args.sceneItemEnabled;
        return {};
      }
      return {};
    }
  };
  const installer = new Installer(obs, () => false, {
    isRemote: () => true,
    maskUrl: () => 'http://192.168.1.10:7777/overlay/circle-mask.html?k=test'
  });
  await installer.ensurePresCamScene([{ obs: 'IX Camera a' }]);
  assert.equal(filters.length, 1);
  assert.equal(filters[0].filterKind, 'color_key_filter_v2');
  assert.equal(filters[0].filterEnabled, false);
  const matte = camItems.find((x) => x.sourceName === CIRCLE_MASK_MATTE);
  assert.ok(matte);
  assert.equal(matte.sceneItemEnabled, false);

  await installer.applyPresLayout({ pres: 'full', camera: { obs: 'IX Camera a' }, screen: null }, { cameras: [{ obs: 'IX Camera a' }], screens: [] });
  assert.equal(matte.sceneItemEnabled, true);
  assert.equal(filters[0].filterEnabled, true);

  await installer.applyPresLayout({ pres: 'split', camera: { obs: 'IX Camera a' }, screen: null }, { cameras: [{ obs: 'IX Camera a' }], screens: [] });
  assert.equal(filters[0].filterEnabled, false);
  assert.equal(matte.sceneItemEnabled, false);
});
