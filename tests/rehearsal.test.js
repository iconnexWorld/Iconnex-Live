import assert from 'node:assert/strict';
import test from 'node:test';
import { Live } from '../server/live.js';
import { sceneById } from '../server/scenes.js';

const main = sceneById('main').obs;
const ending = sceneById('ending').obs;

function fixture() {
  const obs = { program: main, preview: ending, studio: false, muted: false, recording: false, streaming: false, stopping: 0, calls: [] };
  const live = Object.assign(Object.create(Live.prototype), {
    state: { installed: true, waitingInstalled: true, program: 'main', programName: main, safe: { active: false },
      audio: [], install: { running: false }, countdown: { endsAt: null },
      stream: { active: false }, record: { active: false }, rehearsal: null },
    events: { stream: 0, record: 0, scene: 0 },
    store: { show: { title: 'งานจริง', transition: 'cut' } },
    hub: { changed() {} },
    obs: { status: { connected: true }, async call(type, data) {
      obs.calls.push(type);
      switch (type) {
        case 'GetStreamStatus': return { outputActive: obs.streaming };
        case 'GetRecordStatus':
          if (obs.stopping && --obs.stopping === 0) {
            obs.recording = false;
            live.onObsEvent('RecordStateChanged', { outputActive: false });
          }
          return { outputActive: obs.recording };
        case 'GetCurrentProgramScene': return { currentProgramSceneName: obs.program };
        case 'StartRecord':
          obs.recording = true;
          live.onObsEvent('RecordStateChanged', { outputActive: true });
          return {};
        case 'StopRecord':
          obs.stopping = 2;
          return { outputPath: 'rehearsal.mkv' };
        case 'GetSceneTransitionList':
          return { transitions: [{ transitionKind: 'cut_transition', transitionName: 'Cut' }] };
        case 'SetCurrentSceneTransition':
          return {};
        case 'GetStudioModeEnabled':
          return { studioModeEnabled: obs.studio };
        case 'SetStudioModeEnabled':
          obs.studio = data.studioModeEnabled;
          live.set({ studio: obs.studio });
          return {};
        case 'GetCurrentPreviewScene':
          return { currentPreviewSceneName: obs.preview };
        case 'SetCurrentPreviewScene': {
          const apply = () => {
            obs.preview = data.sceneName;
            live.onObsEvent('CurrentPreviewSceneChanged', data);
          };
          if (live.autoRehearsal) setTimeout(apply, 60);
          else apply();
          return {};
        }
        case 'GetInputMute':
          return { inputMuted: obs.muted };
        case 'SetInputMute':
          obs.muted = data.inputMuted;
          live.onObsEvent('InputMuteStateChanged', data);
          return {};
        case 'TriggerStudioModeTransition':
        case 'SetCurrentProgramScene':
          if (!live.autoRehearsal) assert.equal(obs.recording, false);
          obs.program = type === 'TriggerStudioModeTransition' ? obs.preview : data.sceneName;
          live.onObsEvent('CurrentProgramSceneChanged', { sceneName: obs.program });
          return {};
        default: assert.fail(type);
      }
    } }
  });
  return { live, obs };
}

test('rehearsal checks actual OBS outputs and blocks Control Panel stream starts', async () => {
  const { live, obs } = fixture();
  obs.streaming = true;
  await assert.rejects(live.action({ type: 'rehearsalStart' }), /หยุดสตรีม/);
  obs.streaming = false;
  obs.recording = true;
  await assert.rejects(live.action({ type: 'rehearsalStart' }), /หยุดอัด/);
  obs.recording = false;
  live.onObsEvent('StreamStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING' });
  await assert.rejects(live.action({ type: 'rehearsalStart' }), /หยุดสตรีม/);
  live.onObsEvent('StreamStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED' });
  await live.action({ type: 'rehearsalStart' });
  assert.equal(live.state.rehearsal.programName, main);
  await assert.rejects(live.action({ type: 'stream', on: true }), /จบซ้อม/);
  assert.ok(!obs.calls.includes('StartStream'));
});

test('ending rehearsal requires recording consent, restores Program, and preserves edits', async () => {
  const { live, obs } = fixture();
  await live.action({ type: 'rehearsalStart' });
  await live.action({ type: 'record', on: true });
  obs.program = ending;
  live.store.show.title = 'แก้ชื่อในรอบซ้อม';
  await assert.rejects(live.action({ type: 'rehearsalEnd' }), /ยืนยันหยุดอัด/);
  assert.equal(obs.program, ending);
  assert.equal(obs.recording, true);
  assert.ok(live.state.rehearsal);
  await live.action({ type: 'rehearsalEnd', stopRecording: true });
  assert.equal(obs.recording, false);
  assert.equal(obs.program, main);
  assert.equal(live.state.rehearsal, null);
  assert.equal(live.store.show.title, 'แก้ชื่อในรอบซ้อม');
  assert.ok(obs.calls.indexOf('StopRecord') < obs.calls.indexOf('SetCurrentProgramScene'));
});

test('external streaming cancels a queued rehearsal exit without touching Program or recording', async () => {
  const { live, obs } = fixture();
  await live.action({ type: 'rehearsalStart' });
  await live.action({ type: 'record', on: true });
  obs.program = ending;
  const programChange = Promise.withResolvers();
  live.programChange = programChange.promise;
  const exit = live.action({ type: 'rehearsalEnd', stopRecording: true });
  obs.streaming = true;
  live.onObsEvent('StreamStateChanged', { outputActive: true });
  assert.equal(live.state.rehearsal, null);
  assert.equal(live.state.stream.active, true);
  programChange.resolve();
  await exit;
  assert.equal(obs.program, ending);
  assert.equal(obs.recording, true);
  assert.ok(!obs.calls.includes('StopRecord'));
});

test('auto rehearsal performs real controller actions, produces a report, and restores the operator setup', async () => {
  const { live, obs } = fixture();
  const countdown = { endsAt: Date.now() + 60000 };
  live.set({ countdown, studio: true, audio: [{ name: 'IX Mic 1', microphone: true, muted: false }] });
  obs.studio = true;
  await live.action({ type: 'rehearsalStart' });
  await live.action({ type: 'rehearsalAuto' });
  const { done } = live.autoRehearsal;
  await assert.rejects(live.action({ type: 'rehearsalAuto' }), /กำลังซ้อม/);
  await assert.rejects(live.action({ type: 'record', on: false }), /หยุดทดสอบ/);
  await assert.rejects(live.action({ type: 'stream', on: true }), /จบซ้อม/);
  await done;
  assert.equal(live.state.rehearsalRun.status, 'passed');
  assert.equal(live.state.rehearsalRun.steps.find((step) => step.id === 'mic').status, 'warn');
  assert.equal(live.state.rehearsalRun.file, 'rehearsal.mkv');
  assert.ok(live.state.rehearsal);
  assert.equal(live.state.countdown, countdown);
  assert.equal(obs.studio, true);
  assert.equal(obs.preview, ending);
  assert.equal(obs.program, main);
  assert.equal(obs.muted, false);
  assert.equal(obs.recording, false);
  assert.ok(obs.calls.includes('TriggerStudioModeTransition'));
  assert.ok(!obs.calls.includes('StartStream'));
});

test('auto rehearsal releases control immediately when an external stream takes over', async () => {
  const { live, obs } = fixture();
  await live.action({ type: 'rehearsalStart' });
  await live.action({ type: 'rehearsalAuto' });
  const run = live.autoRehearsal;
  obs.streaming = true;
  live.onObsEvent('StreamStateChanged', { outputActive: true });
  await run.done;
  assert.equal(live.state.rehearsalRun.status, 'failed');
  assert.equal(live.state.rehearsal, null);
  assert.equal(obs.program, main);
  assert.ok(!obs.calls.includes('StopRecord'));
  assert.ok(!obs.calls.includes('SetCurrentProgramScene'));
});

test('stopping a run closes its recording and leaves manual rehearsal available', async () => {
  const { live, obs } = fixture();
  const started = Promise.withResolvers();
  live.hub.changed = () => { if (live.state.record.active) started.resolve(); };
  await live.action({ type: 'rehearsalStart' });
  await live.action({ type: 'rehearsalAuto' });
  const run = live.autoRehearsal;
  await started.promise;
  await live.action({ type: 'rehearsalAutoStop' });
  await run.done;
  assert.equal(live.state.rehearsalRun.status, 'cancelled');
  assert.equal(obs.recording, false);
  assert.equal(obs.program, main);
  assert.ok(live.state.rehearsal);
});
