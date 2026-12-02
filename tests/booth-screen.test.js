import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Live } from '../server/live.js';

const liveWith = (loop, on) => {
  const live = Object.create(Live.prototype);
  live.store = {
    show: { partners: [], waitingClips: [{ file: 'a.mp4', waiting: false }, { file: 'b.mp4' }], booth: { loop } },
    station: { devices: { cameras: [], screens: [], mics: [] } }
  };
  live.state = { program: 'main', down: [], audio: [], boothScreen: { on } };
  return live;
};

test('the booth screen gets only loop clips that are still in the library, even ones hidden from Waiting', () => {
  const { boothScreen } = liveWith(['a.mp4', 'gone.mp4', 'b.mp4'], true).snapshot('overlay').live;
  assert.deepEqual(boothScreen, { on: true, sound: false, clips: ['a.mp4', 'b.mp4'] });
});

test('booth screen sound stays muted unless boothMonitor is enabled and unmuted', () => {
  const live = liveWith(['a.mp4'], true);
  live.store.station.boothMonitor = true;
  assert.equal(live.snapshot('overlay').live.boothScreen.sound, true);
  live.state.boothScreen.muted = true;
  assert.equal(live.snapshot('overlay').live.boothScreen.sound, false);
});

test('stopping the booth screen reaches the overlay', () => {
  assert.equal(liveWith(['a.mp4'], false).snapshot('overlay').live.boothScreen.on, false);
});
