import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Installer } from '../server/installer.js';
import { Live } from '../server/live.js';
import { sharedMusicTrack } from '../server/scene-music.js';
import { MUSIC_SCENE_IDS, MUSIC_SLOTS, SCENES, SRC, sceneById } from '../server/scenes.js';

test('one file assigned to all music slots survives as one OBS input across scenes', async () => {
  const track = { file: 'same.wav', name: 'Song' };
  assert.equal(sharedMusicTrack({ waiting: track, brb: track, ending: track }), track);
  assert.equal(sharedMusicTrack({ waiting: track, brb: track, ending: null }), null);
  const inputs = new Map(Object.values(MUSIC_SLOTS).map(({ input }) => [input, { local_file: 'old.wav' }]));
  const scenes = new Map(SCENES.map(({ id, obs }) => [obs, (Object.values(MUSIC_SLOTS).filter(({ scenes }) => scenes.includes(id))
    .map(({ input }) => ({ id: 1, input, enabled: true })))]));
  const updates = [];
  const obs = { async call(type, args) {
    const items = scenes.get(args?.sceneName);
    const byInput = () => items.find(({ input }) => input === args.sourceName);
    switch (type) {
      case 'GetInputList': return { inputs: [...inputs.keys()].map(inputName => ({ inputName, inputKind: 'ffmpeg_source' })) };
      case 'GetInputKindList': return { inputKinds: ['ffmpeg_source'] };
      case 'GetInputSettings': return { inputSettings: inputs.get(args.inputName) };
      case 'SetInputSettings': updates.push(args.inputName); Object.assign(inputs.get(args.inputName), args.inputSettings); return {};
      case 'GetSceneItemId': {
        const item = byInput();
        if (!item) throw Error('No item');
        return { sceneItemId: item.id };
      }
      case 'CreateInput':
        inputs.set(args.inputName, args.inputSettings);
        items.push({ id: 2, input: args.inputName, enabled: true });
        return { sceneItemId: 2 };
      case 'CreateSceneItem':
        items.push({ id: 2, input: args.sourceName, enabled: true });
        return { sceneItemId: 2 };
      case 'GetSceneItemEnabled': return { sceneItemEnabled: items.find(({ id }) => id === args.sceneItemId).enabled };
      case 'SetSceneItemEnabled': items.find(({ id }) => id === args.sceneItemId).enabled = args.sceneItemEnabled; return {};
      default: assert.fail(type);
    }
  } };
  const installer = new Installer(obs);
  const context = { sharedMusicFile: 'same.wav' };
  await installer.syncSceneMusic(context, SCENES);
  assert.deepEqual(inputs.get(SRC.sharedMusic), { is_local_file: true, local_file: 'same.wav', input: '', looping: true, restart_on_activate: false, close_when_inactive: false });
  for (const { id, obs: name } of SCENES) {
    assert.deepEqual(scenes.get(name).filter(item => item.enabled).map(item => item.input), MUSIC_SCENE_IDS.has(id) ? [SRC.sharedMusic] : []);
  }
  await installer.syncSceneMusic(context, SCENES);
  assert.deepEqual(updates, [], 'repairing with the same file does not reload the input');

  await installer.syncSceneMusic({ sceneMusic: { waiting: 'wait.wav', brb: 'break.wav', ending: 'end.wav' } }, SCENES);
  assert.equal(inputs.get(SRC.sharedMusic).local_file, '');
  assert.ok([...scenes.values()].flat().every(item => item.input !== SRC.sharedMusic || !item.enabled));
  assert.equal(inputs.get(MUSIC_SLOTS.ending.input).looping, false);
});

test('Program pauses the song outside music scenes and resumes the same cursor on return', async () => {
  const actions = [];
  let mediaState = 'OBS_MEDIA_STATE_PLAYING';
  let cursor = 2100;
  const live = Object.assign(Object.create(Live.prototype), {
    sharedMusicReady: true, state: { installed: true, program: 'waiting' }, events: { scene: 0 }, hub: { changed() {} },
    obs: { status: { connected: true }, async call(type, args) {
      assert.equal(args.inputName, SRC.sharedMusic);
      if (type === 'GetMediaInputStatus') return { mediaState, mediaCursor: cursor };
      assert.equal(type, 'TriggerMediaInputAction');
      const action = args.mediaAction.split('_').at(-1);
      actions.push(action);
      if (action === 'RESTART') cursor = 0;
      mediaState = action === 'PAUSE' ? 'OBS_MEDIA_STATE_PAUSED' : 'OBS_MEDIA_STATE_PLAYING';
    } }
  });
  const change = async (id) => {
    live.onObsEvent('CurrentProgramSceneChanged', { sceneName: sceneById(id).obs });
    await live.sharedMusicWork;
  };
  live.onObsEvent('CurrentPreviewSceneChanged', { sceneName: sceneById('main').obs });
  assert.deepEqual(actions, []);
  await change('brb');
  assert.deepEqual(actions, []);
  await change('main');
  assert.equal(mediaState, 'OBS_MEDIA_STATE_PAUSED');
  await change('ending');
  assert.equal(mediaState, 'OBS_MEDIA_STATE_PLAYING');
  assert.equal(cursor, 2100);
  await change('starting');
  assert.deepEqual(actions, ['PAUSE', 'PLAY']);
});

test('leaving a music scene pauses the shared song only after the switch and its fade finish', async () => {
  const actions = [];
  let finishSwitch;
  const live = Object.assign(Object.create(Live.prototype), {
    sharedMusicReady: true, state: { installed: true, program: 'waiting' }, events: { scene: 0 }, hub: { changed() {} },
    programChange: new Promise((resolve) => { finishSwitch = resolve; }),
    obs: { status: { connected: true }, async call(type, args) {
      if (type === 'GetMediaInputStatus') return { mediaState: 'OBS_MEDIA_STATE_PLAYING' };
      actions.push(args.mediaAction.split('_').at(-1));
    } }
  });
  live.onObsEvent('CurrentProgramSceneChanged', { sceneName: sceneById('main').obs });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(actions, []);
  finishSwitch();
  await live.sharedMusicWork;
  assert.deepEqual(actions, ['PAUSE']);
});
