// Iconnex Live server: serves overlays to OBS, the Control Panel to phones,
// and bridges both to obs-websocket (ADR 0001).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { isIP } from 'node:net';
import { timingSafeEqual, createHash } from 'node:crypto';
import { exec, spawn } from 'node:child_process';
import QRCode from 'qrcode';
import { Store, ROOT, DATA_DIR, BRAND_DIR, PARTNER_DIR, TEMPLATE_DIR, SCENE_MUSIC_DIR, BRAND_SLOTS, newId, removePartnerLogo } from './store.js';
import { ObsClient } from './obs.js';
import { Hub } from './hub.js';
import { Live } from './live.js';
import { lanAddresses, isLocalHost } from './net.js';
import { acceptWebSocket } from './ws.js';
import { IMPORT_DIR, importWaitingClips, removeWaitingClip, serveWaitingClip, uploadWaitingClip } from './waiting-clip.js';
import { exportPackage, importPackage } from './show-package.js';
import { MUSIC_SLOTS } from './scenes.js';
import { MUSIC_FILE, MUSIC_TYPES, sceneMusicTracks, uploadSceneMusic } from './scene-music.js';
import { serveMediaFile } from './media-file.js';

const PUBLIC = path.join(ROOT, 'public');
// Portable build ships fonts in public/fonts; dev reads them from node_modules.
const FONT_DIRS = [path.join(PUBLIC, 'fonts'), ...['@fontsource/inter/files', '@fontsource/ibm-plex-sans-thai/files'].map((d) => path.join(ROOT, 'node_modules', d))];
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.gif': 'image/gif'
};
const IMAGE_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/svg+xml': '.svg' };
// Uploaded logos (SVG included) must never run script on the panel's origin.
const LOGO_HEADERS = { 'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' };

const store = new Store();
const obs = new ObsClient();
const hub = new Hub();
let port = store.station.httpPort;
let shuttingDown = false;
let activeUploads = 0;
let importingShow = false;
const mjpegStreams = new Set();

// Overlays must be reachable from wherever OBS runs.
function overlayBase() {
  const host = isLocalHost(store.station.obs.host) ? '127.0.0.1' : (lanAddresses()[0]?.ip || '127.0.0.1');
  return `http://${host}:${port}`;
}
const urls = {
  music: (file) => overlayBase() + '/media/scene-music/' + encodeURIComponent(file) + '?k=' + store.station.overlayKey,
  overlay: (sceneId) => `${overlayBase()}/overlay/?scene=${sceneId}&k=${store.station.overlayKey}`,
  transition: () => `${overlayBase()}/overlay/?scene=transition&k=${store.station.overlayKey}`,
  circleMask: (c = { w: 1920, h: 1080 }, cam = { x: 1560, y: 596, w: 320 }) =>
    `${overlayBase()}/overlay/circle-mask.html?w=${c.w}&h=${c.h}&x=${cam.x}&y=${cam.y}&d=${cam.w}&k=${store.station.overlayKey}`,
  clip: (file) => `${overlayBase()}/media/waiting/${encodeURIComponent(file)}?k=${store.station.overlayKey}`
};

const live = new Live({ store, obs, hub, urls });
hub.snapshot = (role) => role === 'panel' ? { ...live.snapshot(role), clients: hub.count('panel') } : live.snapshot(role);

// ---------- helpers ----------

const safeEq = (a, b) => {
  if (typeof a !== 'string' || !a || typeof b !== 'string' || !b) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

function sendJson(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function sendFile(res, file, cache = 'no-cache', extra = {}) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return sendJson(res, 404, { error: 'not found' });
    if (res.destroyed) return;
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': cache, 'Content-Length': st.size, ...extra });
    if (res.req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(file);
    stream.on('error', () => res.destroy());
    res.once('close', () => stream.destroy());
    stream.pipe(res);
  });
}

/** Resolve `rel` inside `base`, refusing anything that escapes it. */
function inside(base, rel) {
  let decoded;
  try { decoded = decodeURIComponent(rel); } catch { return null; }
  const p = path.resolve(base, '.' + path.posix.normalize('/' + decoded));
  return p.startsWith(path.resolve(base) + path.sep) || p === path.resolve(base) ? p : null;
}

function readBody(req, limit) {
  const tooLarge = () => Object.assign(new Error('ไฟล์ใหญ่เกินไป'), { statusCode: 413 });
  if (Number(req.headers['content-length']) > limit) {
    req.resume();
    return Promise.reject(tooLarge());
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      if (size > limit) return;
      size += c.length;
      if (size > limit) {
        chunks.length = 0;
        reject(tooLarge());
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function validLogo(buf, ext) {
  if (ext === '.png') return buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (ext === '.jpg') return buf[0] === 255 && buf[1] === 216 && buf[2] === 255;
  if (ext === '.webp') return buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  return /<svg[\s>]/i.test(buf.toString('utf8'));
}

async function readJson(req) {
  const buf = await readBody(req, 256 * 1024);
  return buf.length ? JSON.parse(buf.toString('utf8')) : {};
}

async function pairing() {
  const nets = lanAddresses();
  const out = [];
  for (const n of nets) {
    const url = `http://${n.ip}:${port}/panel/?t=${store.station.token}`;
    out.push({ name: n.name, ip: n.ip, url, svg: await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }) });
  }
  return out;
}

const shots = { program: {}, preview: {} };
async function sceneShot(slot, expected) {
  const scene = () => {
    if (!obs.status.connected || !live.state.installed || live.programChange || Date.now() < live.wipeUntil) return null;
    if (slot === 'preview') return live.state.studio ? live.state.previewName : null;
    return live.state.programName;
  };
  const name = scene();
  if (!name || (slot === 'preview' && expected !== name)) return null;
  const cached = shots[slot];
  // Shared by every panel (stream ticks every 40ms): ~25 fps max from OBS however many devices watch.
  if (cached.name === name && Date.now() - cached.at < 30) return cached.buf;
  if (cached.pending) return cached.pendingName === name ? cached.pending : null;
  cached.pendingName = name;
  cached.pending = obs.call('GetSourceScreenshot', { sourceName: name, imageFormat: 'jpg', imageWidth: 640, imageCompressionQuality: 60 }, 1100)
    .then(({ imageData }) => {
      if (name !== scene()) return null;
      const buf = Buffer.from(imageData.split(',')[1], 'base64');
      Object.assign(cached, { name, at: Date.now(), buf });
      return buf;
    })
    .catch(() => null)
    .finally(() => { cached.pending = null; });
  return cached.pending;
}

// ---------- routes ----------

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const token = url.searchParams.get('t') || req.headers['x-ix-token'];
  const isPanel = safeEq(token, store.station.token);
  const isOverlay = safeEq(url.searchParams.get('k'), store.station.overlayKey);

  // Lets a second launch find this one (same data folder → same id). Reveals nothing secret.
  if (p === '/api/instance') return sendJson(res, 200, { app: 'iconnex-live', id: instanceId(), obs: obsEndpointId() });

  if (p === '/' || p === '/panel') {
    res.writeHead(302, { Location: '/panel/' + url.search });
    return res.end();
  }
  if (p.startsWith('/panel/')) return sendFile(res, inside(path.join(PUBLIC, 'panel'), p.slice(7) || 'index.html') || '', 'no-cache');
  if (p.startsWith('/overlay/')) return sendFile(res, inside(path.join(PUBLIC, 'overlay'), p.slice(9) || 'index.html') || '', 'no-cache');
  if (p === '/guide') {
    res.writeHead(302, { Location: '/guide/' });
    return res.end();
  }
  if (p.startsWith('/guide/')) return sendFile(res, inside(path.join(PUBLIC, 'guide'), p.slice(7) || 'index.html') || '', 'no-cache');
  if (p.startsWith('/shared/')) return sendFile(res, inside(path.join(PUBLIC, 'shared'), p.slice(8)) || '', 'no-cache');
  if (p.startsWith('/fonts/')) {
    const name = path.basename(p);
    const dir = FONT_DIRS.find((d) => fs.existsSync(path.join(d, name)));
    return dir ? sendFile(res, path.join(dir, name), 'public, max-age=31536000') : sendJson(res, 404, { error: 'font not found' });
  }
  if (p.startsWith('/brand/')) {
    // An uploaded Brand Kit logo replaces the built-in file at the same URL, so overlays need no change.
    const slot = /^([a-z-]+)\.png$/.exec(p.slice(7))?.[1];
    const uploaded = BRAND_SLOTS.includes(slot) && store.show.brand.logos?.[slot];
    const file = uploaded && inside(PARTNER_DIR, uploaded);
    if (file && fs.existsSync(file)) return sendFile(res, file, 'no-cache', LOGO_HEADERS);
    return sendFile(res, inside(BRAND_DIR, p.slice(7)) || '', 'no-cache');
  }
  if (p.startsWith('/templates/')) {
    return sendFile(res, inside(TEMPLATE_DIR, p.slice(11)) || '', 'no-cache');
  }
  if (p.startsWith('/media/partners/')) {
    const name = p.slice(16);
    const uploaded = inside(PARTNER_DIR, name);
    const templateLogo = /^demo-[a-z-]+\.svg$/.test(name) && path.join(TEMPLATE_DIR, 'partner-logos', name);
    const file = uploaded && fs.existsSync(uploaded) ? uploaded : templateLogo;
    return sendFile(res, file || '', 'no-cache', LOGO_HEADERS);
  }
  if (p.startsWith('/media/waiting/') && ['GET', 'HEAD'].includes(req.method)) {
    if (!isPanel && !isOverlay) return sendJson(res, 401, { error: 'unauthorized' });
    if (await serveWaitingClip(req, res, store.show.waitingClips, p.slice('/media/waiting/'.length))) return;
  }

  if (p.startsWith('/media/scene-music/') && ['GET', 'HEAD'].includes(req.method)) {
    if (!isPanel && !isOverlay) return sendJson(res, 401, { error: 'unauthorized' });
    const file = p.slice('/media/scene-music/'.length);
    const saved = MUSIC_FILE.test(file) && Object.values(sceneMusicTracks(store.show.sceneMusic)).some(track => track?.file === file);
    const location = saved ? path.join(SCENE_MUSIC_DIR, file) : file === 'legacy' && isPanel ? store.musicFile() : null;
    const mime = location && MUSIC_TYPES[path.extname(location).slice(1).toLowerCase()];
    if (mime && await serveMediaFile(req, res, location, mime)) return;
    return sendJson(res, 404, { error: 'ไม่พบไฟล์เพลง' });
  }

  if (p === '/qr.svg') {
    if (!isPanel && !isOverlay) return sendJson(res, 401, { error: 'unauthorized' });
    const text = (url.searchParams.get('text') || '').slice(0, 1000);
    if (!text) return sendJson(res, 400, { error: 'text required' });
    const svg = await QRCode.toString(text, { type: 'svg', margin: 4, errorCorrectionLevel: 'M', color: { dark: '#0A1F44', light: '#FFFFFF' } });
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'private, max-age=60' });
    return res.end(svg);
  }

  if (p === '/events') {
    if (isPanel) return hub.addSse(req, res, 'panel');
    if (isOverlay) return hub.addSse(req, res, 'overlay');
    return sendJson(res, 401, { error: 'unauthorized' });
  }

  if (p === '/api/presentation-covered' && req.method === 'POST') {
    if (!isOverlay) return sendJson(res, 401, { error: 'unauthorized' });
    live.presentationCovered(url.searchParams.get('id'));
    res.writeHead(204);
    return res.end();
  }

  if (!p.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' });
  if (!isPanel) return sendJson(res, 401, { error: 'ต้องสแกน Pairing QR ใหม่' });
  if (shuttingDown && req.method !== 'GET') return sendJson(res, 503, { error: 'กำลังปิดโปรแกรม Iconnex Live' });

  try {
    if (p === '/api/state' && req.method === 'GET') return sendJson(res, 200, hub.snapshot('panel'));
    if (p === '/api/shutdown' && req.method === 'POST') {
      if (live.state.install.running) return sendJson(res, 409, { error: 'รอให้ติดตั้ง Scene เสร็จก่อนปิดโปรแกรม' });
      if (live.programChange || live.safeChange) return sendJson(res, 409, { error: 'รอให้เปลี่ยน Scene เสร็จก่อนปิดโปรแกรม' });
      if (live.deviceChange) return sendJson(res, 409, { error: 'รอให้ตั้งค่าอุปกรณ์หรือฉากเสร็จก่อนปิดโปรแกรม' });
      if (live.booth.busy || live.booth.current) return sendJson(res, 409, { error: 'กลับจากคลิปบูธก่อนปิดโปรแกรม' });
      if (live.replay.busy || live.replay.playing) return sendJson(res, 409, { error: 'หยุดเล่น Replay ก่อนปิดโปรแกรม' });
      if (activeUploads) return sendJson(res, 409, { error: 'รอให้อัปโหลดคลิปเสร็จก่อนปิดโปรแกรม' });
      live.chat.stop();
      store.saveShow();
      shuttingDown = true;
      sendJson(res, 200, { ok: true });
      hub.send('shutdown', {}, 'panel');
      // Let the HTTP response and panel notification reach the socket before exiting.
      setTimeout(() => {
        obs.stop();
        process.exit(0);
      }, 150);
      return;
    }
    if (p === '/api/action' && req.method === 'POST') {
      const action = await readJson(req);
      if (typeof action?.type !== 'string') return sendJson(res, 400, { error: 'คำสั่งไม่ถูกต้อง' });
      if (importingShow && (['loadDemoShow', 'rehearsalAuto', 'rundownStart', 'rundownUpdateQueue', 'format'].includes(action.type) || (action.on && ['stream', 'record'].includes(action.type)))) {
        return sendJson(res, 409, { error: 'รอให้นำเข้า Show Package เสร็จก่อน' });
      }
      const result = await live.action(action);
      const data = { ok: true };
      if (result?.id) data.id = result.id;
      if (typeof result?.sourceHidden === 'boolean') data.sourceHidden = result.sourceHidden;
      return sendJson(res, 200, data);
    }
    if (p === '/api/waiting-clip/import' && req.method === 'POST') {
      if (importingShow) return sendJson(res, 409, { error: 'รอให้นำเข้า Show Package เสร็จก่อน' });
      activeUploads++;
      let result;
      try { result = await importWaitingClips(store, url.searchParams.get('use') !== 'booth'); }
      finally { activeUploads--; }
      hub.changed();
      return sendJson(res, 200, { ok: true, ...result, folder: IMPORT_DIR });
    }
    if (p === '/api/waiting-clip/import-folder' && req.method === 'POST') {
      fs.mkdirSync(IMPORT_DIR, { recursive: true });
      const opener = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
      spawn(opener, [IMPORT_DIR], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
      return sendJson(res, 200, { ok: true, folder: IMPORT_DIR });
    }
    if (p === '/api/waiting-clip' && req.method === 'PUT') {
      if (importingShow) { req.resume(); return sendJson(res, 409, { error: 'รอให้นำเข้า Show Package เสร็จก่อน' }); }
      activeUploads++;
      try { await uploadWaitingClip(req, store, url.searchParams.get('use') !== 'booth'); }
      finally { activeUploads--; }
      hub.changed();
      return sendJson(res, 200, { ok: true });
    }
    const musicSlot = /^\/api\/scene-music\/([a-z]+)$/.exec(p)?.[1];
    const assignAllMusic = musicSlot === 'all' && req.method === 'PUT';
    if (assignAllMusic || (musicSlot && Object.hasOwn(MUSIC_SLOTS, musicSlot) && ['PUT', 'DELETE'].includes(req.method))) {
      if (importingShow || live.state.install.running) {
        req.resume();
        return sendJson(res, 409, { error: 'รอให้นำเข้า Show Package หรือติดตั้ง Scene เสร็จก่อนเปลี่ยนเพลง' });
      }
      const targetShow = store.show;
      let track;
      activeUploads++;
      try {
        track = req.method === 'PUT' ? await uploadSceneMusic(req) : null;
        if (importingShow) throw Object.assign(new Error('กำลังนำเข้า Show Package'), { statusCode: 409 });
        const slots = assignAllMusic ? Object.keys(MUSIC_SLOTS) : [musicSlot];
        const warning = await live.setSceneMusic(slots, track, targetShow);
        return sendJson(res, 200, { ok: true, warning });
      } catch (error) {
        if (track) await fs.promises.rm(path.join(SCENE_MUSIC_DIR, track.file), { force: true }).catch(() => {});
        throw error;
      } finally {
        activeUploads--;
      }
    }
    if (p === '/api/show-package' && req.method === 'GET') return await exportPackage(res, store);
    if (p === '/api/show-package' && req.method === 'PUT') {
      const assertCanImport = () => live.assertCanReplaceShow('นำเข้า Show Package');
      try {
        if (importingShow) throw Object.assign(new Error('กำลังนำเข้า Show Package อยู่'), { statusCode: 409 });
        assertCanImport();
      }
      catch (error) { req.resume(); throw error; }
      importingShow = true;
      activeUploads++;
      let result;
      try {
        result = await importPackage(req, store, assertCanImport);
        await live.showReplaced();
      } finally {
        activeUploads--;
        importingShow = false;
      }
      hub.changed();
      return sendJson(res, 200, { ok: true, ...result });
    }
    const waitingClip = p.match(/^\/api\/waiting-clip\/([\w.-]+)$/);
    if (waitingClip && req.method === 'DELETE') {
      if (live.booth.busy || live.booth.current?.clip.file === waitingClip[1]) {
        return sendJson(res, 409, { error: 'รอให้คลิปหยุดเล่นก่อนลบ' });
      }
      if (live.rundown?.active && live.rundown.run?.steps?.some((step) => step.type === 'clip' && step.file === waitingClip[1])) {
        return sendJson(res, 409, { error: 'คลิปนี้อยู่ในลำดับรายการที่กำลังรัน · เอาออกจากคิวก่อนหรือรอให้จบก่อนลบ' });
      }
      if (!await removeWaitingClip(store, waitingClip[1])) return sendJson(res, 404, { error: 'ไม่พบคลิปนี้' });
      hub.changed();
      await live.clearMissingMedia();
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/pairing' && req.method === 'GET') return sendJson(res, 200, { nets: await pairing() });
    if (p === '/api/token/reset' && req.method === 'POST') {
      const t = store.resetToken();
      hub.kickPanels();
      for (const streamRes of mjpegStreams) { try { streamRes.end(); } catch {} }
      mjpegStreams.clear();
      return sendJson(res, 200, { token: t });
    }
    if (p === '/api/obs' && req.method === 'POST') {
      if (live.booth.busy || live.booth.current || live.replay.busy || live.replay.playing) return sendJson(res, 409, { error: 'กลับจากคลิปก่อนเปลี่ยนการเชื่อมต่อ OBS' });
      const b = await readJson(req);
      const previous = store.station.obs;
      const o = { ...previous };
      if (typeof b.host === 'string') {
        const host = b.host.trim().replace(/^\[([^\]]+)\]$/, '$1') || '127.0.0.1';
        if (!isIP(host) && !/^[\w-]+(?:\.[\w-]+)*\.?$/.test(host)) return sendJson(res, 400, { error: 'ใส่ชื่อเครื่องหรือ IP ของ OBS' });
        o.host = host;
      }
      if (b.port != null && b.port !== '') {
        const port = Number(b.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return sendJson(res, 400, { error: 'พอร์ต OBS ต้องเป็นเลขระหว่าง 1 ถึง 65535' });
        o.port = port;
      }
      if (typeof b.password === 'string' && b.password !== '') o.password = b.password;
      store.station.obs = o;
      try { store.saveStation(); }
      catch (error) { store.station.obs = previous; throw error; }
      obs.connect(o);
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/install' && req.method === 'POST') {
      if (!obs.status.connected) return sendJson(res, 409, { error: 'เชื่อมต่อ OBS ก่อนติดตั้ง Scene' });
      if (importingShow) return sendJson(res, 409, { error: 'รอให้นำเข้า Show Package เสร็จก่อน' });
      if (live.state.install.running || live.programChange || live.safeChange || live.deviceChange || live.sceneEditing || live.booth.busy || live.booth.current || live.replay.busy || live.replay.playing) return sendJson(res, 409, { error: 'รอให้ OBS ทำงานปัจจุบันเสร็จก่อนติดตั้ง Scene' });
      if (live.state.stream.active || live.state.record.active) return sendJson(res, 409, { error: 'หยุดไลฟ์หรือบันทึกก่อนติดตั้ง Scene' });
      live.install().catch((e) => console.warn('[install]', e.message));
      return sendJson(res, 202, { ok: true });
    }
    if (p === '/api/devices' && req.method === 'GET') return sendJson(res, 200, await live.installer.listDevices());
    if (p === '/api/booth-displays' && req.method === 'GET') {
      const { monitors } = await obs.call('GetMonitorList');
      return sendJson(res, 200, { monitors });
    }
    // Small preview of one IX camera or screen for the Devices page.
    if (p === '/api/source.jpg' && req.method === 'GET') {
      const name = url.searchParams.get('name') || '';
      const { cameras, screens } = store.station.devices;
      if (!obs.status.connected || ![...cameras, ...screens].some((d) => d.obs === name)) return res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
      try {
        const { imageData } = await obs.call('GetSourceScreenshot', { sourceName: name, imageFormat: 'jpg', imageWidth: 320, imageCompressionQuality: 60 });
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
        return res.end(Buffer.from(imageData.split(',')[1], 'base64'));
      } catch {
        return res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
      }
    }
    if (p === '/api/preflight' && req.method === 'GET') return sendJson(res, 200, { checks: await live.preflight() });
    if (p === '/api/program.mjpg' && req.method === 'GET') {
      // One long response; each part is a frame. Paused frames (no shot) just aren't sent.
      res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=ixframe', 'Cache-Control': 'no-store' });
      mjpegStreams.add(res);
      let open = true;
      res.on('close', () => { open = false; mjpegStreams.delete(res); });
      let last = null;
      try {
        while (open && !res.destroyed && !res.writableEnded) {
          const buf = await sceneShot('program');
          // Slow device: drop frames instead of queueing them up.
          if (open && !res.destroyed && !res.writableEnded && buf && buf !== last && !res.writableNeedDrain) {
            last = buf;
            res.write(`--ixframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`);
            res.write(buf);
            res.write('\r\n');
          }
          await new Promise((r) => setTimeout(r, 40));
        }
      } finally {
        mjpegStreams.delete(res);
      }
      return;
    }
    if (p === '/api/preview.jpg' && req.method === 'GET') {
      const buf = await sceneShot('preview', url.searchParams.get('scene'));
      if (!buf) return res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      return res.end(buf);
    }
    // Partner, event and client logos all live in PARTNER_DIR and are served from /media/partners/.
    const logo = p.match(/^\/api\/(?:partners\/([\w-]+)|(event|client)|brand\/([a-z-]+))\/logo$/);
    if (logo && req.method === 'POST') {
      if (importingShow) { req.resume(); return sendJson(res, 409, { error: 'รอให้นำเข้า Show Package เสร็จก่อน' }); }
      const targetShow = store.show;
      const brandSlot = logo[3];
      // Brand logos live in show.brand.logos[slot]; a getter/setter pair lets them share the upload path below.
      const brandOwner = (logos) => logos && { get logo() { return logos[brandSlot]; }, set logo(file) { logos[brandSlot] = file || ''; } };
      const owner = () => brandSlot ? (BRAND_SLOTS.includes(brandSlot) ? brandOwner(store.show.brand.logos) : null)
        : logo[2] ? store.show[logo[2]] : store.show.partners.find((x) => x.id === logo[1]);
      if (!owner()) return sendJson(res, 404, { error: 'ไม่พบ Partner' });
      const ext = IMAGE_EXT[(req.headers['content-type'] || '').split(';')[0]];
      if (!ext) return sendJson(res, 415, { error: 'รองรับ PNG, JPG, WEBP, SVG' });
      const buf = await readBody(req, 5 * 1024 * 1024);
      if (importingShow || store.show !== targetShow) return sendJson(res, 409, { error: 'ข้อมูลรายการเปลี่ยนระหว่างอัปโหลดโลโก้' });
      const partner = owner();
      if (!partner) return sendJson(res, 404, { error: 'ไม่พบ Partner' });
      if (!validLogo(buf, ext)) return sendJson(res, 400, { error: 'ไฟล์โลโก้ไม่ตรงกับชนิดรูปภาพ' });
      const previous = partner.logo;
      const file = `${brandSlot ? 'brand-' + brandSlot : logo[2] || partner.id}-${Date.now()}-${newId()}${ext}`;
      fs.writeFileSync(path.join(PARTNER_DIR, file), buf);
      partner.logo = file;
      try { store.saveShow(); }
      catch (error) {
        partner.logo = previous;
        removePartnerLogo(store.show, file);
        throw error;
      }
      removePartnerLogo(store.show, previous);
      hub.changed();
      // Same URL, new picture: reload the OBS pages so they drop the cached logo.
      if (brandSlot) await live.reloadOverlays().catch(() => {});
      return sendJson(res, 200, { ok: true, logo: file });
    }
    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    if (!res.destroyed && !res.headersSent) return sendJson(res, e.statusCode || 400, { error: e.message });
  }
}

// Clip uploads are streamed to disk. They can take longer than the default request timeout.
const server = http.createServer({ requestTimeout: 0, headersTimeout: 60000 }, (req, res) => {
  if (process.env.IX_DEBUG) res.on('finish', () => console.log(`[http] ${res.statusCode} ${req.method} ${req.url.replace(/([?&](t|k)=)[^&]+/g, '$1***')} ${req.headers['user-agent']?.slice(0, 60) || ''}`));
  handle(req, res).catch((e) => {
    if (!res.destroyed && !res.headersSent) sendJson(res, 500, { error: e.message });
    else if (!res.destroyed) res.destroy();
  });
});

// Overlays connect over WebSocket (see ws.js for why).
server.on('upgrade', (req, socket, head) => {
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { return socket.destroy(); }
  if (url.pathname !== '/ws') return socket.destroy();
  const role = safeEq(url.searchParams.get('k'), store.station.overlayKey) ? 'overlay' : safeEq(url.searchParams.get('t'), store.station.token) ? 'panel' : null;
  if (!role) {
    socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return;
  }
  const conn = acceptWebSocket(req, socket, head);
  if (conn?.open) hub.addWs(conn, role);
});

const instanceId = () => createHash('sha256').update('ix-instance:' + store.station.token).digest('hex').slice(0, 16);

const obsEndpointId = () => {
  const host = isLocalHost(store.station.obs.host) ? 'localhost' : store.station.obs.host.trim().toLowerCase();
  return createHash('sha256').update(JSON.stringify([host, Number(store.station.obs.port) || 4455])).digest('hex');
};

async function instanceOn(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/instance`, { signal: AbortSignal.timeout(1500) });
    const instance = await response.json();
    return instance.app === 'iconnex-live' ? instance : null;
  } catch {
    return null;
  }
}

function listen(tries = 0) {
  server.once('error', async (e) => {
    if (e.code === 'EADDRINUSE') {
      const existing = await instanceOn(port);
      if (existing?.id === instanceId()) {
        console.log('\n  Iconnex Live เปิดอยู่แล้ว · กำลังเปิด Control Panel ให้\n');
        if (!process.env.IX_NO_BROWSER) openBrowser(`http://localhost:${port}/panel/?t=${store.station.token}`);
        setTimeout(() => process.exit(0), 2500);
        return;
      }
      if (existing && (!existing.obs || existing.obs === obsEndpointId())) {
        console.error(`\n  Iconnex Live อีกตัวกำลังคุม OBS เครื่องเดียวกันผ่านพอร์ต ${port}\n  ปิดตัวเดิมก่อนเปิดจากโฟลเดอร์นี้\n`);
        setTimeout(() => process.exit(1), 7000);
        return;
      }
      if (tries < 10 && port < 65535) {
        port += 1;
        listen(tries + 1);
        return;
      }
    }
    console.error('เปิดเซิร์ฟเวอร์ไม่ได้:', e.message);
    process.exit(1);
  });
  server.listen(port, '0.0.0.0');
}

const RUNTIME_FILE = path.join(DATA_DIR, '.runtime.json');
function writeRuntime() {
  try { fs.writeFileSync(RUNTIME_FILE, JSON.stringify({ pid: process.pid, port })); } catch {}
}
function clearRuntime() {
  try {
    const cur = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'));
    if (cur.pid === process.pid) fs.unlinkSync(RUNTIME_FILE);
  } catch {}
}
process.once('exit', clearRuntime);

async function onReady() {
  store.saveShow();
  store.saveStation();
  writeRuntime();
  const local = `http://localhost:${port}/panel/?t=${store.station.token}`;
  const nets = lanAddresses();
  console.log('\n  Iconnex Live พร้อมใช้งาน');
  console.log(`  Control Panel บนเครื่องนี้:  ${local}`);
  if (nets[0]) {
    const lanUrl = `http://${nets[0].ip}:${port}/panel/?t=${store.station.token}`;
    console.log(`  สแกนจากมือถือ/iPad (${nets[0].name}):\n`);
    console.log(await QRCode.toString(lanUrl, { type: 'terminal', small: true }));
  } else {
    console.log('  ไม่พบวงเครือข่าย LAN — ต่อ Wi-Fi หรือสาย LAN ก่อน แล้วเปิดใหม่');
  }
  console.log('  ปิดหน้าต่างนี้ = ปิดระบบ\n');
  console.log(`  คู่มือ: http://localhost:${port}/guide/\n`);
  obs.connect(store.station.obs);
  // First run on a machine (no OBS password yet) → open straight on the Settings tab.
  if (!process.env.IX_NO_BROWSER) openBrowser(local + (store.station.obs.password ? '' : '#settings'));
}

function openBrowser(u) {
  const cmd = process.platform === 'win32' ? `start "" "${u}"` : process.platform === 'darwin' ? `open "${u}"` : `xdg-open "${u}"`;
  exec(cmd, () => {});
}

server.once('listening', () => onReady().catch((error) => {
  console.error('เริ่ม Iconnex Live ไม่ได้:', error.message);
  process.exit(1);
}));
listen();
