import assert from 'node:assert/strict';
import test from 'node:test';
import { Rundown, validateRundown } from '../server/rundown.js';
import { sceneById } from '../server/scenes.js';

const clip = (file) => ({ type: 'clip', file });
const scene = (id, seconds) => ({ type: 'scene', scene: id, seconds });

function fixture() {
  const operations = [];
  const store = {
    show: {
      waitingClips: [{ file: 'a' }, { file: 'b' }],
      rundown: { test: true, steps: [scene('waiting', 60), clip('a'), clip('b'), scene('ending', 0)] }
    }
  };
  const originalCountdown = { endsAt: null };
  const live = {
    store, hub: { changed() {} },
    state: { installed: true, waitingInstalled: true, install: {}, safe: {}, stream: { active: false }, countdown: originalCountdown },
    set(patch) { Object.assign(this.state, patch); },
    async switchProgram(id, guard) {
      guard();
      this.state.programName = sceneById(id).obs;
      this.booth.current = null;
      operations.push(id);
    },
    obs: { status: { connected: true }, async call(type, data) {
      if (type === 'GetStreamStatus') return { outputActive: live.state.stream.active };
      if (type === 'TriggerMediaInputAction') return operations.push(data.mediaAction.split('_').at(-1));
      assert.fail(type);
    } },
    async outputAction({ type }) {
      assert.equal(type, 'rehearsalStart');
      this.state.rehearsal = {};
    },
    booth: { current: null, mutes: new Map(), media: { mediaState: 'OBS_MEDIA_STATE_PLAYING', mediaCursor: 0, mediaDuration: 10000 }, cancelPending() {},
      async start(mode, file) {
        assert.equal(mode, 'script');
        if (file === this.bad) throw new Error('คลิปทดสอบเปิดไม่ได้');
        this.current = { clip: { file }, deck: { input: file } };
        operations.push(file);
      },
      async status() { return this.media; }
    }
  };
  const run = new Rundown(live);
  return { run, live, operations, originalCountdown };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('rundown validates clip references and only allows a zero-duration final scene', () => {
  const { live } = fixture();
  assert.throws(() => validateRundown({ steps: [clip('missing')] }, live.store.show), /ขั้นที่ 1/);
  assert.throws(() => validateRundown({ steps: [scene('ending', 0), clip('a')] }, live.store.show), /ขั้นที่ 1/);
  assert.throws(() => validateRundown({ steps: [{ ...clip('a'), startMs: 2000, endMs: 1000 }] }, live.store.show), /เวลาจบ/);
  assert.deepEqual(validateRundown(live.store.show.rundown, live.store.show), live.store.show.rundown);
});

test('rundown sends trim ranges, uses the prefetched clip near the out point and pauses at the final out point', async () => {
  const { run, live, operations } = fixture();
  const plan = [{ ...clip('a'), startMs: 1000, endMs: 2000 }, { ...clip('b'), startMs: 5000, endMs: 6500 }, scene('ending', 0)];
  live.store.show.rundown.steps = plan;
  const prepared = { sample: 'queued' };
  live.booth.prepareScript = async (step) => {
    assert.deepEqual(step, plan[1]);
    return prepared;
  };
  const start = live.booth.start.bind(live.booth);
  live.booth.start = async (mode, file, advance, guard, range) => {
    assert.equal(range.startMs, file === 'a' ? 1000 : 5000);
    assert.equal(range.prepared, file === 'a' ? undefined : prepared);
    await start(mode, file, advance, guard);
  };
  await run.start('rehearsal');
  await settle();
  assert.equal(run.snapshot().remainingMs, 1000);
  live.booth.media = { mediaState: 'OBS_MEDIA_STATE_PLAYING', mediaCursor: 1790, mediaDuration: 9000 };
  await run.tick();
  assert.deepEqual(operations, ['a', 'b']);
  assert.equal(run.snapshot().remainingMs, 1500);
  live.booth.media.mediaCursor = 6505;
  await run.tick();
  await run.tick();
  assert.deepEqual(operations, ['a', 'b', 'PAUSE', 'ending']);
  assert.equal(run.snapshot().status, 'complete');
});

test('offline rundown pauses timers and clip playback, follows the plan and holds the ending', async () => {
  const { run, live, operations, originalCountdown } = fixture();
  await assert.rejects(run.start('live'), /เริ่มสตรีม/);
  await run.start('rehearsal');
  await settle();
  assert.deepEqual(operations, ['waiting']);
  await run.control('pause');
  assert.equal(run.snapshot().status, 'paused');
  assert.ok(live.state.countdown.remainingMs > 59000);
  await run.control('resume');
  await settle();
  run.run.deadline = Date.now() - 1;
  await run.tick();
  await run.tick();
  assert.equal(live.state.countdown, originalCountdown);
  assert.equal(live.booth.current.clip.file, 'a');
  await run.control('pause');
  await run.control('resume');
  await settle();
  for (const file of ['a', 'b']) {
    assert.equal(live.booth.current.clip.file, file);
    live.booth.media = { mediaState: 'OBS_MEDIA_STATE_ENDED', mediaCursor: 9900, mediaDuration: 10000 };
    await run.tick();
    await run.tick();
  }
  assert.deepEqual(operations, ['waiting', 'a', 'PAUSE', 'PLAY', 'b', 'ending']);
  assert.equal(run.snapshot().status, 'complete');
  assert.equal(live.state.programName, sceneById('ending').obs);
});

test('a rundown that ends on a clip returns from it and gives the mics back', async () => {
  for (const finish of ['ended', 'skip']) {
    const { run, live, operations } = fixture();
    live.store.show.rundown.steps = [clip('a')];
    live.booth.returnFrom = async (active) => {
      assert.equal(active, live.booth.current);
      live.booth.current = null;
      operations.push('return');
    };
    await run.start('rehearsal');
    await settle();
    if (finish === 'skip') await run.control('skip');
    else {
      live.booth.media = { mediaState: 'OBS_MEDIA_STATE_ENDED', mediaCursor: 9900, mediaDuration: 10000 };
      await run.tick();
    }
    assert.equal(run.snapshot().status, 'complete');
    assert.deepEqual(operations, ['a', 'return'], finish);
  }
});

test('failed final clip cleanup can be retried without replaying the clip', async () => {
  const { run, live, operations } = fixture();
  live.store.show.rundown.steps = [clip('a')];
  let fail = true;
  live.booth.returnFrom = async () => {
    operations.push('return');
    if (fail) throw new Error('OBS still on the final clip');
    live.booth.current = null;
  };
  await run.start('rehearsal');
  await settle();
  live.booth.media = { mediaState: 'OBS_MEDIA_STATE_ENDED', mediaCursor: 10000, mediaDuration: 10000 };
  await run.tick();
  assert.equal(run.snapshot().status, 'failed');
  assert.match(run.snapshot().error, /still on the final clip/);
  fail = false;
  await run.control('retry');
  await settle();
  assert.equal(run.snapshot().status, 'complete');
  assert.deepEqual(operations, ['a', 'return', 'return']);
});

test('failed clips wait for a retry or skip and stopping keeps the current scene', async () => {
  const { run, live, operations } = fixture();
  live.store.show.rundown.steps = [clip('a'), clip('b'), scene('ending', 0)];
  live.booth.bad = 'a';
  await run.start('rehearsal');
  await settle();
  assert.equal(run.snapshot().status, 'failed');
  await run.control('retry');
  await settle();
  assert.equal(run.snapshot().status, 'failed');
  await run.control('skip');
  await settle();
  assert.equal(run.snapshot().status, 'running');
  assert.deepEqual(operations, ['b']);
  await run.control('stop');
  assert.equal(run.snapshot().status, 'stopped');
  assert.equal(live.booth.current.clip.file, 'b');
});

test('an OBS operator can take over even when the rundown timer is paused', async () => {
  const { run, live, originalCountdown } = fixture();
  await run.start('rehearsal');
  await settle();
  await run.control('pause');
  run.programChanged(sceneById('main').obs);
  assert.equal(run.snapshot().status, 'stopped');
  assert.equal(live.state.countdown, originalCountdown);
});

test('skip jumps to the next step while running or paused', async () => {
  const { run, live, operations } = fixture();
  await run.start('rehearsal');
  await settle();
  await run.control('skip');
  await settle();
  assert.equal(live.booth.current.clip.file, 'a');
  await run.control('pause');
  await run.control('skip');
  await settle();
  assert.equal(run.snapshot().status, 'running');
  assert.deepEqual(operations, ['waiting', 'a', 'PAUSE', 'b']);
});

test('live queue update inserts upcoming steps while on air without disturbing the active step', async () => {
  const { run, live, operations } = fixture();
  live.store.show.waitingClips.push({ file: 'c' });
  live.state.stream.active = true;
  let saves = 0;
  live.showSaved = () => { saves++; };
  await run.start('live');
  await settle();
  assert.equal(run.snapshot().index, 0);
  assert.deepEqual(operations, ['waiting']);

  // Insert clip 'c' and scene 'main' right after current 'waiting' step.
  await run.updateQueue([clip('c'), scene('main', 30), clip('a'), scene('ending', 0)], 0);
  assert.equal(saves, 1);
  assert.equal(live.store.show.rundown.steps.length, 5);
  assert.equal(live.store.show.rundown.steps[1].file, 'c');

  // Current waiting step finishes naturally and runs the newly inserted clip 'c', then 'main'.
  run.run.deadline = Date.now() - 1;
  await run.tick();
  await run.tick();
  assert.equal(live.booth.current.clip.file, 'c');
  live.booth.media = { mediaState: 'OBS_MEDIA_STATE_ENDED', mediaCursor: 9900, mediaDuration: 10000 };
  await run.tick();
  await run.tick();
  assert.deepEqual(operations, ['waiting', 'c', 'main']);
});

test('live queue update cancels stale prefetch, stops standby deck, and re-prefetches a newly inserted next clip', async () => {
  const { run, live, operations } = fixture();
  live.store.show.waitingClips.push({ file: 'c' });
  live.store.show.rundown.steps = [clip('a'), clip('b'), scene('ending', 0)];
  let cancels = 0;
  const stoppedDecks = [];
  const prefetched = [];
  live.booth.cancelPending = () => { cancels++; };
  live.booth.stopDeck = async (deck) => { stoppedDecks.push(deck.input); };
  live.booth.prepareScript = async (step) => {
    prefetched.push(step.file);
    return { file: step.file, deck: { input: 'standby-' + step.file } };
  };
  await run.start('rehearsal');
  await settle();
  await run.run.prefetch.done;
  assert.deepEqual(prefetched, ['b']);

  // Editing step 2 (not the immediate next step) keeps existing prefetch intact.
  await run.updateQueue([clip('b'), scene('brb', 45), scene('ending', 0)], 0);
  assert.equal(cancels, 0);
  assert.deepEqual(stoppedDecks, []);
  assert.deepEqual(prefetched, ['b']);

  // Inserting clip 'c' right after current clip 'a' invalidates old prefetch 'b' and prefetches 'c'.
  await run.updateQueue([clip('c'), clip('b'), scene('ending', 0)], 0);
  await run.run.prefetch.done;
  assert.equal(cancels, 1);
  assert.deepEqual(stoppedDecks, ['standby-b']);
  assert.deepEqual(prefetched, ['b', 'c']);
  assert.equal(run.run.prefetch.prepared.file, 'c');

  // Removing all upcoming steps cancels prefetch 'c' and lets clip 'a' finish as the last step.
  live.booth.returnFrom = async () => { live.booth.current = null; operations.push('return'); };
  await run.updateQueue([], 0);
  assert.equal(cancels, 2);
  assert.deepEqual(stoppedDecks, ['standby-b', 'standby-c']);
  assert.equal(run.run.prefetch, null);
  live.booth.media = { mediaState: 'OBS_MEDIA_STATE_ENDED', mediaCursor: 9900, mediaDuration: 10000 };
  await run.tick();
  assert.equal(run.snapshot().status, 'complete');
  assert.deepEqual(operations, ['a', 'return']);
});

test('live queue update rejects stale expectedIndex, missing waiting scene, and invalid steps without mutating state', async () => {
  const { run, live } = fixture();
  live.state.waitingInstalled = false;
  live.store.show.rundown.steps = [scene('main', 60), clip('a')];
  await run.start('rehearsal');
  await settle();

  await assert.rejects(run.updateQueue([clip('b')], 1), (err) => err.statusCode === 409 && /ขั้นปัจจุบันเปลี่ยนไปแล้ว/.test(err.message));
  await assert.rejects(run.updateQueue([scene('waiting', 30)], 0), /ติดตั้งฉาก Waiting/);
  await assert.rejects(run.updateQueue([clip('missing')], 0), /ขั้นที่ 2/);
  assert.deepEqual(run.run.steps, [scene('main', 60), clip('a')]);
  assert.deepEqual(live.store.show.rundown.steps, [scene('main', 60), clip('a')]);
});

test('live queue update can append steps after the current final step before it finishes', async () => {
  const { run, live, operations } = fixture();
  live.store.show.rundown.steps = [scene('main', 60)];
  await run.start('rehearsal');
  await settle();

  await run.updateQueue([clip('a'), scene('ending', 0)], 0);
  run.run.deadline = Date.now() - 1;
  await run.tick();
  await run.tick();
  assert.equal(live.booth.current.clip.file, 'a');
  live.booth.media = { mediaState: 'OBS_MEDIA_STATE_ENDED', mediaCursor: 9900, mediaDuration: 10000 };
  await run.tick();
  await run.tick();
  assert.equal(run.snapshot().status, 'complete');
  assert.deepEqual(operations, ['main', 'a', 'ending']);
});
