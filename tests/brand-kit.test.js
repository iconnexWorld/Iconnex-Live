import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.IX_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ix-brand-'));
const { PARTNER_DIR } = await import('../server/store.js');
const { Live } = await import('../server/live.js');

const liveWith = (brand) => Object.assign(Object.create(Live.prototype), {
  store: { show: { brand, partners: [] } }, state: {}, showSaved() {}, async reloadOverlays() { this.reloaded = true; }
});
const brand = () => ({ name: 'Iconnex World', blue: '#0047AF', tagline: '', socials: { facebook: '', line: '', website: '' },
  logos: { 'mark-white': '', 'wordmark-white': '', 'mark-blue': '', 'wordmark-blue': '' } });

test('brand name and color are validated before anything changes', async () => {
  const live = liveWith(brand());
  await assert.rejects(live.action({ type: 'brand', patch: { blue: 'red', name: 'X' } }), /สี/);
  await assert.rejects(live.action({ type: 'brand', patch: { name: '   ' } }), /ชื่อ/);
  assert.equal(live.store.show.brand.name, 'Iconnex World');
  await live.action({ type: 'brand', patch: { name: ' Acme ', blue: '#0b6e4f' } });
  assert.equal(live.store.show.brand.name, 'Acme');
  assert.equal(live.store.show.brand.blue, '#0B6E4F');
});

test('resetting a brand logo deletes the uploaded file and reloads the OBS graphics', async () => {
  fs.mkdirSync(PARTNER_DIR, { recursive: true });
  const file = 'brand-mark-white-1-abc.png';
  fs.writeFileSync(path.join(PARTNER_DIR, file), 'x');
  const b = brand();
  b.logos['mark-white'] = file;
  const live = liveWith(b);
  await live.action({ type: 'brand', patch: { resetLogo: 'mark-white' } });
  assert.equal(b.logos['mark-white'], '');
  assert.ok(live.reloaded);
  await new Promise((r) => setTimeout(r, 50)); // removePartnerLogo deletes in the background
  assert.equal(fs.existsSync(path.join(PARTNER_DIR, file)), false);
});
