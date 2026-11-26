import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Live } from '../server/live.js';
import { SceneAudioFade } from '../server/scene-audio.js';

function fixture() {
  const calls = [];
  const sceneItems = {
    old: [{ sourceName: 'clip' }, { sourceName: 'shared' }, { sourceName: 'desktop' }],
    next: [{ sourceName: 'group', isGroup: true }, { sourceName: 'shared' }],
    group: [{ sourceName: 'music' }, { sourceName: 'disabled', sceneItemEnabled: false }]
  };
  const obs = { async call(type, params) {
    calls.push([type, params]);
    if (type === 'GetSceneItemList' || type === 'GetGroupSceneItemList') return { sceneItems: sceneItems[params.sceneName] };
    if (type === 'GetSourceFilterList') return { filters: [] };
    if (type === 'GetSceneTransitionList') return { transitions: [{ transitionKind: 'cut_transition', transitionName: 'Cut' }] };
  } };
  const live = Object.assign(Object.create(Live.prototype), {
    obs, sceneAudio: new SceneAudioFade(obs), globalAudio: new Set(['desktop']),
    store: { show: { transition: 'cut', audioFade: true } },
    state: { audio: ['clip', 'shared', 'desktop', 'music', 'disabled'].map((name) => ({ name })) }
  });
  const levels = (source) => calls.filter(([type, p]) => type === 'SetSourceFilterSettings' && p.sourceName === source);
  return { live, calls, levels };
}

test('Cut fades only enabled audio inputs unique to each scene and leaves mixer gains alone', async () => {
  const { live, calls, levels } = fixture();
  await live.withTransition(() => calls.push(['cut']), 'old', 'next');
  const cut = calls.findIndex(([type]) => type === 'cut');
  const incoming = levels('music');
  const outgoing = levels('clip');
  const db = ([, p]) => p.filterSettings.db;
  assert.equal(db(incoming[0]), -90);
  assert.ok(db(outgoing[0]) < 0 && db(outgoing[0]) > -60);
  assert.equal(db(outgoing.at(-2)), -60);
  assert.ok(outgoing.some((level) => db(level) < -30 && db(level) > -60));
  assert.ok(calls.indexOf(outgoing.at(-2)) < cut);
  assert.ok(calls.indexOf(incoming[1]) > cut);
  assert.equal(db(incoming.at(-1)), 0);
  assert.equal(db(outgoing.at(-1)), 0);
  assert.deepEqual(levels('shared'), []);
  assert.deepEqual(levels('desktop'), []);
  assert.deepEqual(levels('disabled'), []);
  assert.ok(calls.every(([type]) => type !== 'SetInputVolume' && type !== 'SetInputMute'));
});

test('fades reset both source gain filters after a failed scene change', async () => {
  const { live, levels } = fixture();
  await assert.rejects(live.withTransition(() => { throw Error('cut failed'); }, 'old', 'next'), /cut failed/);
  assert.equal(levels('clip').at(-1)[1].filterSettings.db, 0);
  assert.equal(levels('music').at(-1)[1].filterSettings.db, 0);
});
