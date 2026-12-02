import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canvasFor, fullFrameFor, normalizeFormat, presFullFor, presentationFor, talkFrames } from '../server/scenes.js';
import { Live } from '../server/live.js';

function overlaps(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

test('9:16 Talk and Presentation frames stay inside 1080×1920 and never overlap', () => {
  const canvas = canvasFor('9:16');
  assert.deepEqual(canvas, { w: 1080, h: 1920 });
  assert.deepEqual(fullFrameFor('9:16'), { x: 0, y: 0, w: 1080, h: 1920 });
  assert.equal(normalizeFormat('unknown'), '16:9');

  for (const n of [1, 2, 3, 4]) {
    const frames = talkFrames(n, '9:16');
    assert.equal(frames.length, n);
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      assert.ok(f.x >= 0 && f.y >= 0 && f.x + f.w <= canvas.w && f.y + f.h <= canvas.h, `9:16 Talk(${n}) frame ${i} outside canvas`);
      for (let j = i + 1; j < frames.length; j++) {
        assert.equal(overlaps(f, frames[j]), false, `9:16 Talk(${n}) frames ${i} and ${j} overlap`);
      }
    }
  }

  const pres = presentationFor('9:16');
  assert.equal(overlaps(pres.screen, pres.camera), false);
  for (const rect of [pres.screen, pres.camera, presFullFor('9:16').camera]) {
    assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.w <= canvas.w && rect.y + rect.h <= canvas.h);
  }
});

test('format action uses real installContext, rolls back OBS canvas on failure, and syncs on showReplaced', async () => {
  const calls = [];
  let saved = 0;
  let configured = 0;
  let failConfigure = false;
  let obsCanvas = { baseWidth: 1920, baseHeight: 1080 };
  const state = { installed: true, stream: { active: false }, record: { active: false }, install: { running: false } };
  const store = {
    show: { format: '16:9', guests: [], sceneMusic: {}, talk: { count: 1, boxes: [] } },
    station: { obs: { host: '127.0.0.1' }, devices: { cameras: [], screens: [], mics: [] }, manualScenes: [] },
    saveShow() { saved++; },
    musicFile() { return null; }
  };
  const live = Object.assign(Object.create(Live.prototype), {
    store,
    state,
    obs: {
      status: { connected: true },
      async call(type, args) {
        calls.push([type, args]);
        if (type === 'SetVideoSettings') obsCanvas = { baseWidth: args.baseWidth, baseHeight: args.baseHeight };
        if (type === 'GetVideoSettings') return obsCanvas;
        return {};
      }
    },
    urls: { overlay: (id) => `http://127.0.0.1:7777/overlay/?scene=${id}`, transition: () => 'http://127.0.0.1:7777/overlay/?scene=transition', music: (f) => `http://127.0.0.1:7777/media/${f}` },
    hub: { changed() {} },
    booth: { busy: false, current: null },
    replay: { busy: false, playing: null },
    rundown: { active: false, busy: false, run: null },
    installer: {
      async configureScenes(ctx) {
        assert.equal(typeof ctx.overlayUrl, 'function');
        assert.ok(ctx.sceneMusic && typeof ctx.sceneMusic === 'object');
        if (failConfigure) throw new Error('configure failed');
        configured++;
      }
    },
    syncSceneMusic: async () => {},
    applyDevices: async () => false
  });

  await live.action({ type: 'format', format: '9:16' });
  assert.equal(store.show.format, '9:16');
  assert.equal(saved, 1);
  assert.equal(configured, 1);
  assert.deepEqual(obsCanvas, { baseWidth: 1080, baseHeight: 1920 });

  // Rollback OBS canvas if configureScenes fails mid-switch.
  failConfigure = true;
  await assert.rejects(live.action({ type: 'format', format: '16:9' }), /configure failed/);
  assert.equal(store.show.format, '9:16');
  assert.deepEqual(obsCanvas, { baseWidth: 1080, baseHeight: 1920 });
  failConfigure = false;

  // showReplaced syncs OBS canvas when imported show has a different format.
  store.show.format = '16:9';
  await live.showReplaced();
  assert.deepEqual(obsCanvas, { baseWidth: 1920, baseHeight: 1080 });

  state.stream.active = true;
  await assert.rejects(live.action({ type: 'format', format: '9:16' }), /ไม่ได้ไลฟ์/);
  assert.equal(store.show.format, '16:9');
});
