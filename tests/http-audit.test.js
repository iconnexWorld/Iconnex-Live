import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

async function freePort() {
  const socket = net.createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return port;
}

function start(dataDir) {
  return spawn(process.execPath, ['server/index.js'], {
    env: { ...process.env, IX_DATA: dataDir, IX_NO_BROWSER: '1' }, stdio: 'ignore', windowsHide: true
  });
}

async function ready(base) {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await fetch(base + '/api/instance').then((r) => r.ok).catch(() => false)) return;
    await sleep(50);
  }
  assert.fail('The fixture server did not start');
}

test('HTTP limits, pairing reset, independent settings and disk persistence survive restart', { timeout: 10000 }, async (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ix-http-test-'));
  const [httpPort, obsPort] = await Promise.all([freePort(), freePort()]);
  const base = `http://127.0.0.1:${httpPort}`;
  let token = 'test-panel-token';
  const overlayKey = 'test-overlay-token';
  let child;
  t.after(async () => {
    if (child && child.exitCode == null) {
      child.kill();
      await once(child, 'exit').catch(() => {});
    }
    fs.rmSync(data, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(data, 'station.json'), JSON.stringify({ httpPort, obs: { port: obsPort }, token, overlayKey }));
  child = start(data);
  await ready(base);

  const api = (route, method = 'GET', value, headers) => fetch(base + route, {
    method, body: value === undefined ? undefined : JSON.stringify(value), headers: { 'x-ix-token': token, ...headers }
  });
  assert.equal((await fetch(base + '/api/state')).status, 401);
  assert.equal((await api('/api/action', 'POST', { type: 'info', patch: { topic: 'x'.repeat(256 * 1024) } })).status, 413);
  assert.equal((await api('/api/obs', 'POST', { host: 'localhost', port: 65536 })).status, 400);
  assert.equal((await api('/api/install', 'POST')).status, 409);
  assert.equal((await api('/api/action', 'POST', { type: 'countdown', minutes: 'n/a', run: true })).status, 400);
  assert.equal((await api('/api/action', 'POST', { type: 'deviceAdd', kind: 'mic', name: 'Third', device: 'third' })).status, 200);
  const [ga, gb] = await Promise.all([1, 2].map(() => api('/api/action', 'POST', { type: 'deviceAdd', kind: 'guest' }).then((r) => r.json())));
  const [{ id }] = await Promise.all([
    api('/api/action', 'POST', { type: 'speakerAdd', name: 'New speaker' }).then((r) => r.json()),
    api('/api/action', 'POST', { type: 'deviceUpdate', kind: 'guest', id: ga.id, url: 'https://example.com/a' }),
    api('/api/action', 'POST', { type: 'deviceUpdate', kind: 'guest', id: gb.id, url: 'https://example.com/b' })
  ]);
  assert.equal((await api('/api/action', 'POST', { type: 'deviceUpdate', kind: 'guest', id: ga.id, url: 'javascript:x' })).status, 400);
  assert.ok(id);

  const promo = { type: 'promoQr', url: 'https://example.com/promo', caption: 'Scan this' };
  assert.equal((await fetch(`${base}/qr.svg?text=${encodeURIComponent(promo.url)}`)).status, 401);
  const preview = await api(`/qr.svg?text=${encodeURIComponent(promo.url)}`);
  assert.match(await preview.text(), /<svg\b/);
  assert.equal((await (await api('/api/state')).json()).show.info.promoUrl, '');
  assert.equal((await api('/api/action', 'POST', promo)).status, 200);
  assert.equal((await api('/api/action', 'POST', { ...promo, url: 'javascript:alert(1)' })).status, 400);
  const onAirQr = await fetch(`${base}/qr.svg?k=${overlayKey}&text=${encodeURIComponent(promo.url)}`);
  assert.equal(onAirQr.status, 200);

  const stream = await api('/events');
  const reader = stream.body.getReader();
  assert.equal((await reader.read()).done, false);
  const previous = token;
  token = (await (await api('/api/token/reset', 'POST')).json()).token;
  assert.notEqual(token, previous);
  for (let part; !(part = await reader.read()).done;) assert.ok(part.value.length);
  assert.equal((await api('/api/state', 'GET', undefined, { 'x-ix-token': previous })).status, 401);

  const stopped = once(child, 'exit');
  assert.equal((await api('/api/shutdown', 'POST')).status, 200);
  assert.equal((await stopped)[0], 0);
  child = start(data);
  await ready(base);
  const state = await (await api('/api/state')).json();
  assert.deepEqual(state.station.devices.mics.map((m) => m.device), ['default', 'third']);
  assert.deepEqual(state.show.guests.map((g) => g.url), ['https://example.com/a', 'https://example.com/b']);
  assert.equal(state.show.speakers.find((speaker) => speaker.id === id).name, 'New speaker');
  assert.equal(state.show.info.promoUrl, promo.url);
  assert.equal(state.show.info.promoCaption, promo.caption);
  assert.equal((await api('/api/action', 'POST', { ...promo, url: '', caption: '' })).status, 200);
  assert.equal((await (await api('/api/state')).json()).show.info.promoUrl, '');
  assert.equal(state.show.countdownMinutes, 5);
});

test('startup preserves a damaged configuration for recovery', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ix-damaged-config-test-'));
  const file = path.join(data, 'show.json');
  const damaged = '{"brand":';
  try {
    fs.writeFileSync(file, damaged);
    const child = start(data);
    assert.equal((await once(child, 'exit'))[0], 1);
    assert.equal(fs.readFileSync(file, 'utf8'), damaged);
  } finally {
    fs.rmSync(data, { recursive: true, force: true });
  }
});
