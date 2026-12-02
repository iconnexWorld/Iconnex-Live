import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Installer } from '../server/installer.js';
import { Live } from '../server/live.js';
import { BOOTH_SCREEN, COLLECTION, PRES_CAM_SCENE, SCENES, SRC, sceneById } from '../server/scenes.js';

test('custom OBS scenes sync by UUID, accept existing sources, and switch via Preview or Program', async () => {
  const main = sceneById('main').obs;
  const source = 'กล้องด้านข้าง';
  const name = 'สัมภาษณ์ & Q/A';
  const id = 'obs:custom-1';
  // The booth screen scene (venue projector only) must not show up as a scene button.
  const scenes = [...SCENES.map(({ obs }) => ({ sceneName: obs })), { sceneName: PRES_CAM_SCENE }, { sceneName: BOOTH_SCREEN.obs }];
  const items = [];
  const transitions = [];
  let collection = COLLECTION;
  let program = main;
  let preview = main;
  let studio = false;
  const live = Object.assign(Object.create(Live.prototype), {
    state: { install: { running: false }, safe: { active: false }, audio: [] },
    events: { scene: 0, stream: 0, record: 0 },
    sceneRefresh: 0,
    audioRefresh: 0,
    wipeUntil: 0,
    store: {
      show: { transition: 'wipe' },
      station: { obs: {}, mixerChannels: [], devices: { cameras: [], mics: [], screens: [] } },
      musicFile: () => null
    },
    hub: { changed() {}, send() { assert.fail('a custom scene must use a native transition'); } },
    obs: {
      async call(type, data) {
        switch (type) {
          case 'GetSceneCollectionList': return { currentSceneCollectionName: collection };
          case 'GetSceneList': return { scenes };
          case 'GetCurrentProgramScene': return { currentProgramSceneName: program };
          case 'GetCurrentPreviewScene': return { currentPreviewSceneName: preview };
          case 'GetStudioModeEnabled': return { studioModeEnabled: studio };
          case 'GetStreamStatus':
          case 'GetRecordStatus': return { outputActive: false };
          case 'GetInputList':
            return { inputs: [source, SRC.transition, SRC.overlay('main'), SRC.overlay('waiting')].map((inputName) => ({ inputName })) };
          case 'GetSpecialInputs': return {};
          case 'GetInputVolume': throw new Error('source has no audio');
          case 'CreateScene':
            assert.equal(data.sceneName, name);
            scenes.push({ ...data, sceneUuid: 'custom-1' });
            return { sceneUuid: 'custom-1' };
          case 'GetSceneItemList':
            assert.deepEqual(data, { sceneUuid: 'custom-1' });
            return { sceneItems: items };
          case 'CreateSceneItem':
            assert.equal(data.sceneUuid, 'custom-1');
            items.push(data);
            return {};
          case 'GetSceneTransitionList':
            return { transitions: [{ transitionKind: 'fade_transition', transitionName: 'Fade' }] };
          case 'SetCurrentSceneTransition': transitions.push(data.transitionName); return {};
          case 'SetCurrentSceneTransitionDuration': return {};
          case 'SetCurrentPreviewScene':
            preview = data.sceneName;
            live.onObsEvent('CurrentPreviewSceneChanged', { sceneName: preview });
            return {};
          case 'SetCurrentProgramScene':
          case 'TriggerStudioModeTransition':
            program = data?.sceneName || preview;
            live.onObsEvent('CurrentProgramSceneChanged', { sceneName: program });
            return {};
          default: assert.fail(type);
        }
      }
    }
  });

  await live.refreshAll();
  assert.equal(live.snapshot('panel').scenes.length, SCENES.length);
  assert.deepEqual(live.snapshot('panel').live.sceneSources, [source]);
  assert.deepEqual(await live.action({ type: 'createCustomScene', name: `  ${name}  ` }), { id });
  assert.equal(program, main);
  const add = { type: 'addSceneSource', id, source };
  await live.action(add);
  await live.action(add);
  await assert.rejects(live.action({ ...add, id: 'missing' }), /ไม่พบฉาก/);
  assert.equal(items.length, 1);
  assert.equal(items[0].sceneItemEnabled, true);

  await live.action({ type: 'scene', id });
  assert.equal(live.state.program, id);
  assert.equal(program, name);

  studio = true;
  const renamed = 'สัมภาษณ์ (แก้ไขชื่อ)';
  scenes.at(-1).sceneName = renamed;
  program = main;
  await live.refreshAll();
  assert.deepEqual(live.snapshot('panel').scenes.at(-1), { id, th: renamed, custom: true });
  await live.action({ type: 'scene', id });
  assert.equal(live.state.preview, id);
  assert.equal(program, main);
  await live.action({ type: 'take' });
  assert.equal(live.state.program, id);
  assert.equal(program, renamed);
  assert.deepEqual(transitions, ['Fade', 'Fade']);

  live.onObsEvent('CurrentSceneCollectionChanging', {});
  assert.equal(live.snapshot('panel').scenes.length, SCENES.length);
  await assert.rejects(live.action(add), /collection/);
  collection = 'Other';
  live.onObsEvent('CurrentSceneCollectionChanged', {});
  await live.refreshAll();
  assert.deepEqual(live.snapshot('panel').live.sceneSources, []);
  await assert.rejects(live.action({ type: 'scene', id }), /ไม่รู้จัก Scene/);
});

test('a preset source stays below Logo Wipe and a failed placement can be retried', async () => {
  const sceneName = sceneById('main').obs;
  const source = 'ภาพประกอบ';
  const wipe = { sourceName: SRC.transition, sceneItemId: 2, sceneItemIndex: 1, sceneItemEnabled: true };
  const sceneItems = [{ sourceName: SRC.overlay('main'), sceneItemId: 1, sceneItemIndex: 0 }, wipe];
  const writes = [];
  let rejectPlacement = true;
  const live = Object.assign(Object.create(Live.prototype), {
    state: { installed: true, install: { running: false }, sceneSources: [source] },
    store: { show: {} },
    obs: {
      async call(type, data) {
        assert.equal(data.sceneName, sceneName);
        if (type === 'GetSceneItemList') return { sceneItems };
        writes.push([type, data]);
        switch (type) {
          case 'CreateSceneItem':
            sceneItems.push({ ...data, sceneItemId: 3, sceneItemIndex: 2 });
            return { sceneItemId: 3 };
          case 'SetSceneItemIndex':
            if (rejectPlacement) throw new Error('placement failed');
            sceneItems[2].sceneItemIndex = data.sceneItemIndex;
            break;
          case 'SetSceneItemEnabled': sceneItems[2].sceneItemEnabled = data.sceneItemEnabled; break;
          case 'RemoveSceneItem': sceneItems.pop(); break;
          default: assert.fail(type);
        }
      }
    }
  });
  const add = { type: 'addSceneSource', id: 'main', source };
  await assert.rejects(live.action(add), /placement failed/);
  assert.equal(sceneItems.length, 2);
  assert.deepEqual(writes.map(([type]) => type), ['CreateSceneItem', 'SetSceneItemIndex', 'RemoveSceneItem']);

  rejectPlacement = false;
  writes.length = 0;
  await live.action(add);
  await live.action(add);
  assert.deepEqual(writes, [
    ['CreateSceneItem', { sceneName, sourceName: source, sceneItemEnabled: false }],
    ['SetSceneItemIndex', { sceneName, sceneItemId: 3, sceneItemIndex: wipe.sceneItemIndex }],
    ['SetSceneItemEnabled', { sceneName, sceneItemId: 3, sceneItemEnabled: true }]
  ]);
  await assert.rejects(live.action({ ...add, id: 'waiting' }), /ไม่พบฉาก/);

  writes.length = 0;
  sceneItems.pop();
  live.state.stream = { active: true };
  assert.deepEqual(await live.action(add), { sourceHidden: true });
  assert.deepEqual(writes.map(([type]) => type), ['CreateSceneItem', 'SetSceneItemIndex']);
  assert.equal(sceneItems.at(-1).sceneItemEnabled, false);
});

test('repair leaves manually arranged preset items and grouped sources alone', async () => {
  const main = sceneById('main').obs;
  const talk = sceneById('talk').obs;
  const presentation = sceneById('presentation').obs;
  const manual = new Set(['talk', 'presentation']);
  const guest = 'IX Guest 8';
  const custom = 'มุมกล้องที่จัดเอง';
  const camera = 'IX Camera 3';
  const group = 'Manual guest layout';
  const writes = [];
  const obs = {
    async call(type, data = {}) {
      switch (type) {
        case 'GetSceneCollectionList': return { currentSceneCollectionName: COLLECTION, sceneCollections: [COLLECTION] };
        case 'GetSceneList': return {
          currentProgramSceneName: main,
          scenes: [...SCENES.map(({ obs }) => ({ sceneName: obs })), { sceneName: PRES_CAM_SCENE }, { sceneName: custom }]
        };
        case 'GetInputList': return {
          inputs: [guest, camera, SRC.transition, ...SCENES.map(({ id }) => SRC.overlay(id))].map((inputName) => ({ inputName, inputKind: 'browser_source' }))
        };
        case 'GetInputKindList': return { inputKinds: ['browser_source'] };
        case 'GetSceneItemList':
          if (data.sceneName === talk) return { sceneItems: [{ sourceName: group, isGroup: true }] };
          if (data.sceneName === custom) return { sceneItems: [{ sourceName: camera, sceneItemId: 71 }] };
          return { sceneItems: data.sceneName === main ? [{ sourceName: guest, sceneItemId: 35 }] : [] };
        case 'GetGroupSceneItemList':
          assert.equal(data.sceneName, group);
          return { sceneItems: [{ sourceName: guest, sceneItemEnabled: false }] };
        case 'GetSceneItemId': return { sceneItemId: 9 };
        case 'GetInputSettings': return { inputSettings: { reroute_audio: true, url: 'http://localhost/' } };
        default:
          if (type.startsWith('Get')) return { outputActive: false };
          writes.push([type, data]);
          return { sceneItemId: 10 };
      }
    }
  };
  const installer = new Installer(obs, (id) => manual.has(id));
  const devices = { cameras: [], screens: [], mics: [] };
  const ctx = {
    devices, guests: [], layout: { camera: null, screen: null, talk: [] },
    overlayUrl: () => 'http://localhost/', transitionUrl: 'http://localhost/transition'
  };
  await installer.install(ctx);
  await installer.applyTalkLayout({ talk: [] }, [], []);
  await installer.applyPresLayout({ pres: 'full' }, devices);
  assert.ok(writes.some(([type, { sceneName }]) => type === 'SetSceneItemTransform' && sceneName === main));
  assert.ok(writes.some(([type, { sceneName, sceneItemId }]) => type === 'RemoveSceneItem' && sceneName === main && sceneItemId === 35));
  assert.ok(writes.every(([type, { sceneName, inputName }]) => (
    ![talk, presentation, PRES_CAM_SCENE, group, custom].includes(sceneName) &&
    !(type === 'RemoveInput' && [guest, camera].includes(inputName)) &&
    ![SRC.overlay('talk'), SRC.overlay('presentation')].includes(inputName)
  )));
  writes.length = 0;
  await installer.restoreScene(sceneById('talk'), ctx);
  assert.ok(writes.some(([type, { sceneName }]) => type === 'SetSceneItemTransform' && sceneName === talk));
  assert.ok(writes.every(([type, { sceneName }]) => type !== 'RemoveInput' && (!sceneName || sceneName === talk)));
});

test('manual layout saves per preset and rolls back the flag if saving fails', async () => {
  const station = { manualScenes: [] };
  let saveError = null;
  let restoreError = null;
  const live = Object.assign(Object.create(Live.prototype), {
    state: { installed: true, install: { running: false } },
    store: { station, saveStation() { if (saveError) throw saveError; } },
    hub: { changed() {} },
    installContext: () => ({}),
    installer: {
      async restoreScene(scene) {
        assert.equal(scene.id, 'talk');
        assert.equal(live.isManualScene('talk'), true);
        if (restoreError) throw restoreError;
      }
    }
  });
  const action = { type: 'manualScene', id: 'talk', on: true };
  await live.action(action);
  assert.equal(live.isManualScene('talk'), true);
  assert.equal(live.isManualScene('main'), false);
  await assert.rejects(live.action({ ...action, id: 'obs:custom' }), /ฉากสำเร็จรูป/);
  restoreError = new Error('OBS restore failed');
  await assert.rejects(live.action({ ...action, on: false }), restoreError);
  assert.deepEqual(station.manualScenes, ['talk']);
  restoreError = null;
  saveError = new Error('save failed');
  await assert.rejects(live.action({ ...action, on: false }), saveError);
  assert.deepEqual(station.manualScenes, ['talk']);
  saveError = null;
  await live.action({ ...action, on: false });
  assert.deepEqual(station.manualScenes, []);
});

test('Safe cuts to BRB and reports each microphone that OBS cannot confirm muted', async () => {
  const audio = ['muted', 'open', 'unknown'].map((name) => ({ name, muted: false, microphone: true }));
  const live = Object.assign(Object.create(Live.prototype), {
    state: { audio, program: 'main', safe: { active: false } },
    store: { show: {} },
    hub: { changed() {} },
    async switchProgram(id) { this.state.program = id; },
    obs: {
      async call(type, { inputName }) {
        if (type === 'SetInputMute' && inputName === 'muted') return {};
        if (type === 'GetInputMute' && inputName !== 'unknown') return { inputMuted: inputName === 'muted' };
        throw new Error('OBS rejected request');
      }
    }
  });
  await live.action({ type: 'safe', on: true });
  assert.equal(live.state.program, 'brb');
  assert.equal(live.state.safe.pending, false);
  assert.equal(live.state.safe.sceneFailed, false);
  assert.deepEqual(live.state.safe.unmuted, ['open']);
  assert.deepEqual(live.state.safe.unverified, ['unknown']);
  assert.deepEqual(live.state.audio.map(({ muted }) => muted), [true, false, false]);
  live.updateAudio('open', { muted: true });
  assert.deepEqual(live.state.safe.unmuted, []);
});

test('Preview keeps Safe muted, stale TAKE is refused, and only confirmed Program restores audio', async () => {
  const brb = sceneById('brb').obs;
  const talk = sceneById('talk').obs;
  const main = sceneById('main').obs;
  const writes = [];
  let preview = main;
  const live = Object.assign(Object.create(Live.prototype), {
    state: { studio: true, programName: brb, safe: { active: true, prevScene: 'main', prevMutes: { mic: false } } },
    store: { show: {} },
    hub: { changed() {} },
    async switchProgram() { throw new Error('switch failed'); },
    async withTransition(go) { return go(); },
    obs: {
      async call(type, data) {
        switch (type) {
          case 'GetCurrentProgramScene': return { currentProgramSceneName: live.state.programName };
          case 'GetCurrentPreviewScene': return { currentPreviewSceneName: preview };
          case 'SetCurrentPreviewScene': preview = data.sceneName; break;
          case 'TriggerStudioModeTransition':
            writes.push('take');
            live.state.programName = preview;
            break;
          case 'SetInputMute':
            assert.equal(live.state.programName, talk);
            assert.deepEqual(data, { inputName: 'mic', inputMuted: false });
            writes.push('restore');
            break;
          default: assert.fail(type);
        }
      }
    }
  });
  await assert.rejects(live.exitSafe(), /switch failed/);
  await live.action({ type: 'scene', id: 'talk' });
  assert.equal(preview, talk);
  await assert.rejects(live.action({ type: 'take', preview: main }), /Preview เปลี่ยนแล้ว/);
  assert.equal(live.state.safe.active, true);
  assert.deepEqual(writes, []);
  await live.action({ type: 'take', preview: talk });
  assert.deepEqual(writes, ['take', 'restore']);
  assert.equal(live.state.safe.active, false);
});

test('a scene already switching cannot reopen microphones muted by a newer Safe request', async () => {
  let program = sceneById('main').obs;
  let finishSwitch, firstCut, muted;
  const pending = new Promise((resolve) => { finishSwitch = resolve; });
  const entered = new Promise((resolve) => { firstCut = resolve; });
  const micMuted = new Promise((resolve) => { muted = resolve; });
  const writes = [];
  const live = Object.assign(Object.create(Live.prototype), {
    store: { show: {} }, state: { program: 'main', programName: program, audio: [{ name: 'mic', microphone: true, muted: false }], safe: { active: false } },
    hub: { changed() {} }, async withTransition(go) { return go(); }, obs: { async call(type, args) {
      if (type === 'GetCurrentProgramScene') return { currentProgramSceneName: program };
      if (type === 'GetInputMute') return { inputMuted: writes.at(-1) };
      if (type === 'SetInputMute') { writes.push(args.inputMuted); muted(); return {}; }
      assert.equal(type, 'SetCurrentProgramScene');
      if (args.sceneName === sceneById('talk').obs) { firstCut(); await pending; }
      program = args.sceneName;
      return {};
    } }
  });
  const switchScene = live.action({ type: 'scene', id: 'talk' });
  await entered;
  const safe = live.action({ type: 'safe', on: true });
  await micMuted;
  finishSwitch();
  await Promise.all([switchScene, safe]);
  assert.deepEqual(writes, [true]);
  assert.equal(program, sceneById('brb').obs);
  assert.equal(live.state.safe.active, true);
});

test('a mic deleted from OBS during Safe does not block leaving Safe', async () => {
  const live = Object.assign(Object.create(Live.prototype), {
    state: { safe: { active: true, prevScene: 'main', prevMutes: { gone: false, b: true } } },
    hub: { changed() {} }, obs: { async call(type, { inputName }) {
      if (inputName === 'gone') throw Object.assign(new Error('SetInputMute: No source was found'), { code: 600 });
    } }
  });
  await live.leaveSafeAudio();
  assert.equal(live.state.safe.active, false);
});

test('failed Safe exit keeps only the outstanding microphone changes and retries them in place', async () => {
  const calls = [];
  let fail = true;
  const live = Object.assign(Object.create(Live.prototype), {
    state: { safe: { active: true, prevScene: 'main', prevMutes: { a: false, b: true } } },
    hub: { changed() {} }, obs: { async call(type, { inputName, inputMuted }) {
      assert.equal(type, 'SetInputMute');
      calls.push([inputName, inputMuted]);
      if (inputName === 'a' && fail) throw new Error('disconnected');
    } }
  });
  await assert.rejects(live.leaveSafeAudio(), /คืนสถานะไมค์/);
  assert.deepEqual(live.state.safe.prevMutes, { a: false });
  assert.deepEqual(live.state.safe.restoreFailed, ['a']);
  fail = false;
  await live.exitSafe();
  assert.deepEqual(calls, [['a', false], ['b', true], ['a', false]]);
  assert.equal(live.state.safe.active, false);
});
