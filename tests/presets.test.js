import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ix-presets-'));
process.env.IX_DATA = dir;
const { Store, PARTNER_DIR, presetMedia, removePartnerLogo } = await import('../server/store.js');

test('a show saved in a preset slot comes back on load, and the current show is backed up first', () => {
  const store = new Store();
  store.show.info.topic = 'FD Expo 2026';
  store.show.event.name = 'FD Expo';
  store.savePreset(1);
  assert.deepEqual(store.listPresets().map((p) => p.name || ''), ['FD Expo', '', '', '', '']);

  store.show.info.topic = 'สัมมนาส่งออก';
  store.savePreset(2, '  Export seminar ');
  assert.equal(store.listPresets()[1].name, 'Export seminar');

  store.loadPreset(1);
  assert.equal(store.show.info.topic, 'FD Expo 2026');
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('show-before-preset1-')));
  assert.throws(() => store.loadPreset(3), /ว่าง/);
  assert.throws(() => store.savePreset(6), /1–5/);

  store.deletePreset(2);
  assert.equal(store.listPresets()[1].name, undefined);
});

test('a logo a preset still uses survives removal from the live show; a missing one is cleared on load', async () => {
  const store = new Store();
  fs.mkdirSync(PARTNER_DIR, { recursive: true });
  const kept = 'event-1-kept.png';
  fs.writeFileSync(path.join(PARTNER_DIR, kept), 'x');
  store.show.event.logo = kept;
  store.show.partners = [{ id: 'p', name: 'Gone Co', tier: 'partner', on: true, logo: 'p-gone.png' }];
  store.savePreset(4);
  assert.ok(presetMedia().has(kept));

  store.show.event.logo = '';
  removePartnerLogo(store.show, kept);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(fs.existsSync(path.join(PARTNER_DIR, kept)), 'preset 4 still needs it');

  store.loadPreset(4);
  assert.equal(store.show.event.logo, kept);
  assert.equal(store.show.partners[0].logo, null);
});
