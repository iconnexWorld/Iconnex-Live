import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ReplayController } from '../server/replay.js';
import { Live } from '../server/live.js';
import { REPLAY_SCENE, sceneById } from '../server/scenes.js';

function makeLive(obsCall) {
  const state = { installed: true, program: 'main', programName: sceneById('main').obs, safe: { active: false } };
  const live = {
    state,
    obs: { status: { connected: true }, call: obsCall },
    store: { show: { transition: 'wipe' } },
    urls: { overlay: (id) => `http://127.0.0.1:7777/overlay/?scene=${id}&k=test` },
    hub: { changed() {} },
    installer: {
      prepared: null,
      async prepareReplay(settings, url) { this.prepared = { settings, url }; }
    },
    sceneId: (name) => name === REPLAY_SCENE.obs ? REPLAY_SCENE.id : 'main',
    set(patch) { Object.assign(state, patch); },
    async changeProgram(fn) { return fn(); },
    async useTransition() { return true; },
    async startWipe() {}
  };
  return live;
}

test('ReplayController toggles buffer, saves clip, plays slow-mo replay and returns automatically on end', async () => {
  const calls = [];
  let mediaState = 'OBS_MEDIA_STATE_PLAYING';
  let cursor = 500;
  const live = makeLive(async (type, data = {}) => {
    calls.push([type, data]);
    if (type === 'StartReplayBuffer' || type === 'StopReplayBuffer') return {};
    if (type === 'SaveReplayBuffer') {
      queueMicrotask(() => replay.onEvent('ReplayBufferSaved', { savedReplayPath: 'C:/Videos/Replay 2026-12-02.mp4' }));
      return {};
    }
    if (type === 'GetMediaInputStatus') return { mediaState, mediaDuration: 10000, mediaCursor: cursor };
    return {};
  });
  const replay = new ReplayController(live);

  await replay.toggle(true);
  assert.equal(replay.active, true);

  await replay.save();
  assert.equal(replay.clips.length, 1);
  assert.equal(replay.clips[0].name, 'Replay 2026-12-02.mp4');

  await replay.play({ path: replay.clips[0].path, speed: 50, muteClip: true });
  assert.equal(live.installer.prepared.settings.speed_percent, 50);
  assert.equal(live.installer.prepared.settings.local_file, 'C:/Videos/Replay 2026-12-02.mp4');
  assert.equal(live.state.program, REPLAY_SCENE.id);
  assert.equal(replay.playing.speed, 50);
  assert.equal(replay.playing.duration, 20000); // 10s clip at 50% speed = 20s

  // End playback → automatically returns to Main.
  mediaState = 'OBS_MEDIA_STATE_ENDED';
  await replay.poll();
  assert.equal(replay.playing, null);
  assert.equal(live.state.program, 'main');
  assert.equal(live.state.programName, sceneById('main').obs);
});

test('ReplayController reports clear Thai error when OBS Replay Buffer is disabled in Output settings (code 604)', async () => {
  const live = makeLive(async (type) => {
    if (type === 'StartReplayBuffer') throw Object.assign(new Error('disabled'), { code: 604 });
    return {};
  });
  const replay = new ReplayController(live);
  await assert.rejects(replay.toggle(true), /Settings → Output → Replay Buffer/);
  assert.equal(replay.available, false);
});

test('ReplayController rejects unknown file paths not saved by OBS', async () => {
  const live = makeLive(async () => ({}));
  const replay = new ReplayController(live);
  await assert.rejects(replay.play({ path: 'C:/Windows/System32/cmd.exe' }), /ยังไม่มีคลิป Replay/);
});

test('Safe cancels an active Replay, remembers its return scene, and blocks show replacement while playing', async () => {
  const state = {
    installed: true,
    program: REPLAY_SCENE.id,
    programName: REPLAY_SCENE.obs,
    studio: false,
    stream: { active: false },
    record: { active: false },
    install: { running: false },
    audio: [],
    safe: { active: false, prevScene: null, prevMutes: {} }
  };
  let program = REPLAY_SCENE.obs;
  const obs = {
    status: { connected: true },
    async call(type, args = {}) {
      if (type === 'SetCurrentProgramScene') { program = args.sceneName; return {}; }
      if (type === 'GetCurrentProgramScene') return { currentProgramSceneName: program };
      if (type === 'GetMediaInputStatus') return { mediaState: 'OBS_MEDIA_STATE_ENDED' };
      return {};
    }
  };
  const live = Object.assign(Object.create(Live.prototype), {
    state,
    obs,
    store: { show: { transition: 'cut', audioFade: false }, station: { manualScenes: [] } },
    hub: { changed() {} },
    booth: { current: null, busy: false, cancelPending() {}, takeMutes: () => [] },
    rundown: { active: false, busy: false },
    sceneAudio: { async plan() { return null; } },
    useTransition: async () => true,
    syncSharedMusicPlayback: async () => {}
  });
  live.replay = new ReplayController(live);
  live.replay.playing = { path: 'C:/r.mp4', name: 'r.mp4', speed: 100, returnScene: sceneById('talk').obs, startedAt: 1, duration: 5000 };

  assert.throws(() => live.assertCanReplaceShow('นำเข้า Show Package'), /เล่นคลิป/);

  await live.enterSafe();
  assert.equal(live.replay.playing, null);
  assert.equal(state.safe.active, true);
  assert.equal(state.safe.prevScene, 'talk');
  assert.equal(state.safe.prevSceneName, sceneById('talk').obs);
  assert.equal(program, sceneById('brb').obs);

  // Subsequent poll must NOT cut out of BRB.
  await live.replay.poll();
  assert.equal(program, sceneById('brb').obs);
});

test('ReplayController.play() cancelled during Logo Wipe does not cut OBS to IX · Replay', async () => {
  let cutCalled = false;
  const live = makeLive(async (type) => {
    if (type === 'SetCurrentProgramScene') cutCalled = true;
    return {};
  });
  let triggerCancel;
  live.startWipe = async () => { triggerCancel(); };
  const replay = new ReplayController(live);
  replay.recordClip('C:/Videos/clip.mp4');
  triggerCancel = () => replay.cancel();

  await assert.rejects(replay.play({ path: 'C:/Videos/clip.mp4' }), /ยกเลิกการเล่น Replay/);
  assert.equal(cutCalled, false);
  assert.equal(replay.playing, null);
});
