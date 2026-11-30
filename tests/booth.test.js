import assert from 'node:assert/strict';
import test from 'node:test';
import { BoothPlayback } from '../server/booth.js';
import { BOOTH_DECKS, sceneById } from '../server/scenes.js';

const TALK = sceneById('talk').obs;
const clips = ['เสีย', 'สาธิต', 'สัมภาษณ์'].map((name, i) => ({
  file: `00000000-0000-4000-a000-00000000000${i}.mp4`, name, waiting: false
}));
const [bad, first, next] = clips;

function fixture(loop = clips.map((clip) => clip.file), transition = 'cut') {
  const events = [];
  const files = new Map();
  const muted = new Map([['mic', false], ['quiet', true]]);
  let cursor = 0;
  const frozen = new Set();
  const booth = new BoothPlayback({
    state: {
      programName: TALK, installed: true, safe: { active: false },
      audio: [{ name: 'mic', microphone: true }, { name: 'quiet', microphone: true }]
    },
    store: { station: { obs: { host: '127.0.0.1' }, boothMonitor: true }, show: {
      transition, waitingClips: clips, booth: { loop, inserts: [first.file, bad.file] }
    } },
    installer: {
      async prepareBooth(deck, settings) {
        files.set(deck.input, settings.local_file);
        events.push(['cue', deck.input]);
      }
    },
    hub: { changed() {} },
    urls: { overlay: (id) => `http://overlay/?scene=${id}` },
    async startWipe() { events.push(['wipe']); },
    sceneId: (name) => name,
    async changeProgram(work) { return work(); },
    async useTransition() {},
    set(patch) { Object.assign(this.state, patch); },
    obs: { async call(type, data) {
      switch (type) {
        case 'GetCurrentProgramScene': return { currentProgramSceneName: this.name || TALK };
        case 'GetMediaInputStatus':
          return files.get(data.inputName)?.endsWith(bad.file)
            ? { mediaState: 'OBS_MEDIA_STATE_ERROR' }
            : { mediaState: files.get(data.inputName) === 'ended' ? 'OBS_MEDIA_STATE_ENDED' : 'OBS_MEDIA_STATE_PLAYING', mediaCursor: frozen.has(data.inputName) ? 100 : cursor += 50, mediaDuration: 30000 };
        case 'GetInputMute': return { inputMuted: muted.get(data.inputName) };
        case 'SetInputMute':
          muted.set(data.inputName, data.inputMuted);
          events.push(['mute', data.inputName, data.inputMuted]);
          break;
        case 'SetInputAudioMonitorType':
          events.push(['monitor', data.inputName, data.monitorType]);
          break;
        case 'TriggerMediaInputAction':
          if (data.mediaAction.endsWith('RESTART')) events.push(['restart', data.inputName]);
          break;
        case 'SetCurrentProgramScene':
          events.push(['program', data.sceneName]);
          this.name = data.sceneName;
          booth.programChanged(this.name);
          break;
        default: assert.fail(type);
      }
    } }
  });
  return { booth, muted, events, files, frozen };
}

test('Booth insert cues first, pauses microphones, and restores them after returning to Program', async () => {
  const { booth, muted, events, files } = fixture();
  await booth.start('insert', first.file);
  const deck = BOOTH_DECKS[0];
  assert.deepEqual(events, [
    ['cue', deck.input],
    ['monitor', deck.input, 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT'],
    ['restart', deck.input],
    ['mute', 'mic', true],
    ['program', deck.obs],
    ['mute', deck.input, false]
  ]);
  files.set(deck.input, 'ended');
  await booth.poll();
  assert.equal(booth.current, null);
  assert.equal(await booth.program(), TALK);
  assert.equal(muted.get('mic'), false);
  assert.equal(muted.get('quiet'), true);
  assert.ok(events.findIndex(([type, name], i) => i > 4 && type === 'program' && name === TALK)
    < events.findIndex(([type, name, value]) => type === 'mute' && name === 'mic' && value === false));
});

test('Clip scene plays any library clip once and returns to the scene it left', async () => {
  const { booth, files } = fixture();
  assert.throws(() => booth.start('insert', next.file), /เลือกคลิปแทรก/);
  await booth.start('clip', next.file);
  const deck = BOOTH_DECKS[0];
  assert.equal(await booth.program(), deck.obs);
  assert.equal(booth.onAir().mode, 'insert');
  files.set(deck.input, 'ended');
  await booth.poll();
  assert.equal(booth.current, null);
  assert.equal(await booth.program(), TALK);
});

test('Booth loop skips a broken clip and prepares the next clip on the other deck', async () => {
  const { booth, muted, events, files } = fixture();
  await booth.start('loop');
  assert.equal(booth.current.clip.file, first.file);
  assert.match(booth.error, /ข้ามคลิป/);
  files.set(BOOTH_DECKS[0].input, 'ended');
  await booth.poll();
  assert.equal(booth.current.clip.file, next.file);
  assert.equal(booth.current.deck, BOOTH_DECKS[1]);
  assert.equal(muted.get(BOOTH_DECKS[0].input), true);
  assert.equal(muted.get('mic'), true);
  assert.equal(events.filter(([type]) => type === 'program').length, 2);
  await booth.returnToInterview();
  assert.equal(await booth.program(), TALK);
  assert.equal(muted.get('mic'), false);
});

test('A broken insert leaves the interview and its microphones alone', async () => {
  const { booth, muted, events } = fixture();
  await assert.rejects(booth.start('insert', bad.file), /OBS เปิดคลิปไม่ได้/);
  assert.equal(await booth.program(), TALK);
  assert.equal(muted.get('mic'), false);
  assert.equal(events.some(([type]) => type === 'program'), false);
});

test('Logo Wipe covers interview to clip and back, but not one loop clip to the next', async () => {
  const { booth, events, files } = fixture(undefined, 'wipe');
  await booth.start('loop');
  assert.deepEqual(booth.onAir(), { mode: 'loop', name: first.name, startedAt: booth.current.startedAt, duration: 30000 });
  files.set(BOOTH_DECKS[0].input, 'ended');
  await booth.poll();
  await booth.returnToInterview();
  const cuts = events.filter(([type]) => type === 'wipe' || type === 'program').map(([type, name]) => name ?? type);
  assert.deepEqual(cuts, ['wipe', BOOTH_DECKS[0].obs, BOOTH_DECKS[1].obs, 'wipe', TALK]);
  assert.equal(booth.onAir(), null);
});

test('A clip frozen in OBS after the cut is restarted once, then skipped', async () => {
  const { booth, events, frozen } = fixture();
  const deck = BOOTH_DECKS[0];
  const restarts = () => events.filter(([type]) => type === 'restart').length;
  await booth.start('insert', first.file);
  frozen.add(deck.input);
  await booth.poll();
  booth.current.movedAt -= 1000;
  await booth.poll();
  assert.equal(restarts(), 2); // the cue, then the kick
  assert.ok(booth.current);
  booth.current.movedAt -= 3000;
  await booth.poll();
  assert.equal(booth.current, null);
  assert.match(booth.error, /คลิปค้าง/);
  assert.equal(await booth.program(), TALK);
});
