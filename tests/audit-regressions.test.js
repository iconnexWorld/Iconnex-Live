import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Installer } from '../server/installer.js';
import { Live } from '../server/live.js';
import { ObsClient } from '../server/obs.js';
import { COLLECTION, SCENES } from '../server/scenes.js';

test('repair and starting an OBS output exclude each other, and reconnect sync waits for repair', async () => {
  let finishStart;
  let finishRepair;
  const entered = new Promise((resolve) => { finishRepair = resolve; });
  const live = Object.assign(Object.create(Live.prototype), {
    state: { installed: true, install: { running: false } }, hub: { changed() {} },
    obs: { status: { connected: true }, call() { return new Promise((resolve) => { finishStart = resolve; }); } },
    installer: { install() { return entered; }, syncDevices() { assert.fail('device sync overlapped scene repair'); } },
    installContext() { return {}; }, async refreshAll() {}
  });
  const start = live.outputAction({ type: 'stream', on: true });
  await assert.rejects(live.install(), /ทำงานปัจจุบัน/);
  finishStart();
  await start;

  const repair = live.install();
  await assert.rejects(live.outputAction({ type: 'record', on: true }), /ติดตั้ง Scene/);
  assert.equal(await live.applyDevices(), false);
  finishRepair();
  await repair;
});

test('an OBS endpoint change immediately rejects requests from the old connection', async (t) => {
  const sockets = [];
  t.mock.method(globalThis, 'WebSocket', function (url) {
    const socket = { url, sent: [], send(data) { this.sent.push(JSON.parse(data)); }, close() {} };
    sockets.push(socket);
    return socket;
  });
  const obs = new ObsClient();
  t.after(() => obs.stop());
  obs.connect({ host: 'localhost' });
  sockets[0].onmessage({ data: JSON.stringify({ op: 2, d: {} }) });
  const { requestId } = sockets[0].sent[0].d;
  sockets[0].onmessage({ data: JSON.stringify({ op: 7, d: { requestId, requestStatus: { result: true } } }) });
  await Promise.resolve();
  const old = assert.rejects(obs.call('GetSceneList', {}, 100), /disconnect/i);
  obs.connect({ host: '::1' });
  const blocked = assert.rejects(obs.call('GetSceneList', {}, 100), /ยังไม่ได้เชื่อมต่อ/);
  await Promise.all([old, blocked]);
  assert.equal(sockets[1].url, 'ws://[::1]:4455');
  assert.equal(sockets[1].sent.length, 0);
  assert.equal(obs.status.connected, false);
});

test('scene repair rejects an active output before changing anything in OBS', async () => {
  const requests = [];
  const installer = new Installer({ async call(type) {
    requests.push(type);
    return { outputActive: type === 'GetStreamStatus', currentSceneCollectionName: 'Other', sceneCollections: ['Other'] };
  } });
  await assert.rejects(installer.install({}), /ไลฟ์|ออกอากาศ/);
  assert.ok(requests.every((type) => type.startsWith('Get')));
});

test('repair leaves a custom Program scene in place and supports a disabled microphone list', async () => {
  const calls = [];
  const program = 'Custom empty scene';
  const obs = { async call(type) {
    calls.push(type);
    if (type === 'GetSceneCollectionList') return { currentSceneCollectionName: COLLECTION, sceneCollections: [COLLECTION] };
    if (type === 'GetSceneList') return { currentProgramSceneName: program, scenes: [...SCENES.map((s) => ({ sceneName: s.obs })), { sceneName: program }] };
    if (type === 'GetSceneItemList') return { sceneItems: [] };
    return { outputActive: false };
  } };
  const installer = new Installer(obs);
  installer.kind = async (type) => { assert.notEqual(type, 'audioIn'); return type; };
  installer.inputNames = async () => new Map();
  installer.ensureInput = async (_, __, ___, names) => Object.fromEntries(names.map((name) => [name, 1]));
  for (const method of ['place', 'fillCrop', 'applyLayout', 'ensureOverlay', 'ensureTransition', 'ensurePresCamScene']) installer[method] = async () => {};
  await installer.install({ devices: { cameras: [], screens: [], mics: [] }, guests: [], layout: { camera: null, screen: null, talk: [] }, overlayUrl: () => 'http://localhost/overlay/' });
  assert.ok(!calls.includes('RemoveScene'));
  assert.ok(!calls.includes('SetCurrentProgramScene'));
});

test('invalid countdown input keeps the saved duration and the live countdown intact', async () => {
  const live = Object.assign(Object.create(Live.prototype), {
    store: { show: { countdownMinutes: 5 } }, state: { countdown: { endsAt: null } },
    hub: { changed() {} }, showSaved() {}
  });
  await assert.rejects(live.action({ type: 'countdown', minutes: 'n/a', run: true }), /เวลา|นาที/);
  assert.equal(live.store.show.countdownMinutes, 5);
  assert.deepEqual(live.state.countdown, { endsAt: null });
});

test('changing the two guest links independently preserves both simultaneous updates', async () => {
  const guests = [{ id: 'a', obs: 'IX Guest 2', url: '' }, { id: 'b', obs: 'IX Guest 3', url: '' }];
  const live = Object.assign(Object.create(Live.prototype), {
    store: { show: { guests }, saveShow() {} }, state: {}, hub: { changed() {} }, async applyDevices() {}
  });
  await Promise.all([
    live.action({ type: 'deviceUpdate', kind: 'guest', id: 'a', url: 'https://example.com/guest-a' }),
    live.action({ type: 'deviceUpdate', kind: 'guest', id: 'b', url: 'https://example.com/guest-b' })
  ]);
  assert.deepEqual(guests.map((g) => g.url), ['https://example.com/guest-a', 'https://example.com/guest-b']);
});

test('scene action overlapping with enterSafe still restores mics after leaving BRB', async () => {
  const unmuted = [];
  const state = {
    installed: true,
    studio: false,
    program: 'main',
    programName: 'IX · Main',
    safe: { active: false, prevScene: null, prevMutes: {} },
    install: { running: false },
    waitingInstalled: true
  };
  let finishSafe;
  const safeChange = new Promise((r) => {
    finishSafe = () => {
      state.safe = { active: true, pending: false, prevScene: 'main', prevMutes: { 'IX Mic 1': false } };
      r();
    };
  });
  const live = Object.assign(Object.create(Live.prototype), {
    state,
    safeChange,
    store: { show: {}, station: { manualScenes: [] } },
    obs: { async call(type, args) { if (type === 'SetInputMute' && !args.inputMuted) unmuted.push(args.inputName); return {}; } },
    hub: { changed() {} },
    booth: { cancelPending() {} },
    replay: { cancel() {} },
    switchProgram: async () => { state.program = 'main'; state.programName = 'IX · Main'; }
  });
  const p = live.action({ type: 'scene', id: 'main' });
  finishSafe();
  await p;
  assert.deepEqual(unmuted, ['IX Mic 1']);
  assert.equal(state.safe.active, false);
});

test('talkChange rejects non-integer box index cleanly', async () => {
  const live = Object.assign(Object.create(Live.prototype), {
    state: { installed: false },
    store: { show: { talk: { count: 2, names: true, boxes: [{ src: null, speakerId: null }, { src: null, speakerId: null }, { src: null, speakerId: null }, { src: null, speakerId: null }] }, speakers: [], guests: [] }, station: { devices: { cameras: [] } }, saveShow() {} },
    hub: { changed() {} }
  });
  await assert.rejects(live.talkChange({ box: { index: 1.5, src: null } }), /ไม่พบกรอบนี้/);
});
