import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Installer } from '../server/installer.js';
import { Live } from '../server/live.js';
import { SCENES, SRC, sceneById } from '../server/scenes.js';

test('repair puts the shared Logo Wipe above a screen added to Main', async () => {
  const writes = [];
  const url = 'http://localhost/overlay/?scene=transition';
  const obs = {
    async call(type, params) {
      if (type === 'GetInputSettings') return { inputSettings: { url } };
      if (type === 'GetSceneItemList') {
        const main = params.sceneName === sceneById('main').obs;
        const screen = { sourceName: SRC.screen, sceneItemIndex: main ? 1 : 0 };
        const wipe = { sourceName: SRC.transition, sceneItemId: 2, sceneItemEnabled: !main, sceneItemIndex: main ? 0 : 1 };
        return { sceneItems: main ? [wipe, screen] : [screen, wipe] };
      }
      writes.push([type, params]);
    }
  };
  const installer = new Installer(obs);
  await installer.ensureTransition(url, new Map([[SRC.transition, 'browser_source']]));
  const sceneName = sceneById('main').obs;
  assert.deepEqual(writes, [
    ['SetSceneItemIndex', { sceneName, sceneItemId: 2, sceneItemIndex: 1 }],
    ['SetSceneItemEnabled', { sceneName, sceneItemId: 2, sceneItemEnabled: true }]
  ]);
});

test('rapid Program changes prepare Cut before the wipe and play each wipe in order', async () => {
  const events = [];
  const studioScene = sceneById('main').obs;
  const live = Object.assign(Object.create(Live.prototype), {
    store: { show: { transition: 'wipe' } },
    state: { programName: studioScene },
    wipeUntil: 0,
    hub: { send(event, data, role) { events.push({ event, at: data.at, role }); } },
    obs: {
      async call(type, params) {
        switch (type) {
          case 'GetCurrentProgramScene': return { currentProgramSceneName: live.state.programName };
          case 'GetSceneTransitionList': return { transitions: [{ transitionKind: 'cut_transition', transitionName: 'Cut' }] };
          case 'SetCurrentSceneTransition': events.push({ event: params.transitionName }); break;
          case 'SetCurrentProgramScene':
            live.state.programName = params.sceneName;
            events.push({ event: params.sceneName });
            break;
          default: assert.fail(type);
        }
      }
    }
  });
  await Promise.all([live.switchProgram('talk'), live.switchProgram('brb')]);
  assert.deepEqual(events.map(({ event }) => event), ['Cut', 'wipe', sceneById('talk').obs, 'wipe', sceneById('brb').obs]);
  assert.ok(events[3].at - events[1].at >= 1000);
  assert.equal(live.programChange, null);
});

test('Logo Wipe overlaps OBS audio and keeps Waiting playback alive through the switch', async () => {
  const from = sceneById('waiting').obs;
  const to = sceneById('ending').obs;
  const clip = SRC.overlay('waiting');
  const events = [];
  const live = Object.assign(Object.create(Live.prototype), {
    store: { show: { transition: 'wipe', audioFade: true, waitingClips: [{}] } },
    state: { programName: from, audio: [{ name: clip, monitorType: 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT' }] },
    globalAudio: new Set(),
    hub: { send(event) { events.push(event); }, changed() {} },
    sceneAudio: {
      async plan(_, __, targets) {
        assert.ok(targets.has(clip));
        return { outgoing: [clip], incoming: [] };
      },
      async ramp(sources, fadeIn, ms) {
        assert.deepEqual(sources, [clip]);
        assert.equal(fadeIn, false);
        assert.equal(ms, 220);
        assert.equal(live.state.waitingPlayback, 'handover');
        events.push('monitor fade');
      },
      async levels(sources, db) {
        assert.deepEqual(sources, [clip]);
        assert.equal(db, 0);
        assert.equal(live.state.waitingPlayback, null);
      }
    },
    obs: {
      async call(type, params) {
        if (type === 'GetSceneTransitionList') {
          return { transitions: [{ transitionKind: 'fade_transition', transitionName: 'Fade' }, { transitionKind: 'cut_transition', transitionName: 'Cut' }] };
        }
        if (type === 'GetCurrentProgramScene') return { currentProgramSceneName: live.state.programName };
        if (type === 'SetCurrentSceneTransition') events.push(params.transitionName);
        else if (type === 'SetCurrentSceneTransitionDuration') assert.equal(params.transitionDuration, 220);
        else if (type === 'SetCurrentProgramScene') {
          assert.equal(live.state.waitingPlayback, 'handover');
          events.push('switch');
          live.state.programName = params.sceneName;
        } else assert.fail(type);
      }
    }
  });
  await live.switchProgram('ending');
  assert.deepEqual(events, ['Fade', 'wipe', 'switch', 'monitor fade', 'Cut']);
  assert.equal(live.state.programName, to);
});
