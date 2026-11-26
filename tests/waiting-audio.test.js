import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Installer } from '../server/installer.js';
import { Live } from '../server/live.js';
import { sceneById, SRC } from '../server/scenes.js';

const inputName = SRC.overlay('waiting');
const url = 'http://localhost/overlay/?scene=waiting';

test('a fresh Waiting overlay is muted before OBS receives its audio', async () => {
  const calls = [];
  const obs = {
    async call(type, data) {
      calls.push([type, data]);
      if (type === 'CreateInput') return { sceneItemId: 1 };
      if (type === 'GetInputSettings') return { inputSettings: { url } };
      if (type === 'GetSceneItemList') return { sceneItems: [{ sceneItemId: 1 }] };
    }
  };
  await new Installer(obs).ensureOverlay(sceneById('waiting'), url, 'browser_source', new Map());
  const [create, , mute, route] = calls;
  assert.equal(create[1].inputSettings.reroute_audio, false);
  assert.deepEqual(mute, ['SetInputMute', { inputName, inputMuted: true }]);
  assert.equal(route[0], 'SetInputSettings');
  assert.equal(route[1].inputSettings.reroute_audio, true);
});

test('refreshing an already routed Waiting overlay preserves the OBS mute setting', async () => {
  const calls = [];
  const obs = {
    async call(type, data) {
      calls.push([type, data]);
      if (type === 'GetInputSettings') return { inputSettings: { url: 'about:blank', reroute_audio: true } };
    }
  };
  assert.equal(await new Installer(obs).refreshBrowserUrl(inputName, url), true);
  assert.deepEqual(calls.map(([type]) => type), ['GetInputSettings', 'SetInputSettings']);
  assert.equal(calls[1][1].inputSettings.reroute_audio, true);
});

test('the audio permission sent to Waiting follows its own OBS mixer channel', () => {
  const live = Object.create(Live.prototype);
  live.store = { show: { partners: [] }, station: { devices: { cameras: [], screens: [], mics: [] } } };
  live.state = { program: 'waiting', down: [], audio: [{ name: SRC.music, muted: false }] };
  assert.equal(live.snapshot('overlay').live.waitingClipAudio, false);
  live.state.audio.push({ name: inputName, muted: true });
  assert.equal(live.snapshot('overlay').live.waitingClipAudio, false);
  live.state.audio[1].muted = false;
  assert.equal(live.snapshot('overlay').live.waitingClipAudio, true);
});
