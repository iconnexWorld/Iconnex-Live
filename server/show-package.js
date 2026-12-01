// Show Package (.iconnex.zip): show.json plus the Partner logos and Waiting clips it uses.
// station.json never goes in (ADR 0006). Plain "stored" zip, so any unzip tool can open it.
import fs from 'node:fs';
import { once } from 'node:events';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { BRAND_SLOTS, DATA_DIR, PARTNER_DIR, WAITING_DIR, SCENE_MUSIC_DIR } from './store.js';
import { FILE as CLIP_FILE } from './waiting-clip.js';
import { MAX_MUSIC_BYTES, musicTooLarge, sceneMusicTracks } from './scene-music.js';

const MANIFEST = 'iconnex.json';
const LOGO_FILE = /^[\w.-]+\.(png|jpg|webp|svg)$/i;
const MAX_ENTRIES = 2000;
const MAX_JSON = 2 * 1024 * 1024;
// shortcut: no zip64, so a package is capped at 4 GB; add zip64 if clip playlists ever get that big.
const MAX_ZIP = 0xffffffff;
const SIG = { local: 0x04034b50, central: 0x02014b50, end: 0x06054b50 };
const UTF8 = 0x0800;

const notPackage = () => new Error('ไฟล์นี้ไม่ใช่ Show Package ของ Iconnex Live');
const tooLarge = () => Object.assign(new Error('Show Package ใหญ่เกิน 4 GB'), { statusCode: 413 });

function dosStamp(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  };
}

async function fileCrc(file) {
  let crc = 0;
  for await (const chunk of fs.createReadStream(file)) crc = zlib.crc32(chunk, crc);
  return crc;
}

// Everything that can carry an uploaded logo (all stored in PARTNER_DIR).
// Brand Kit logos are plain strings in show.brand.logos; getter/setter views let them go through the same code.
const brandLogos = (show) => {
  const logos = show.brand?.logos;
  if (!logos || typeof logos !== 'object' || Array.isArray(logos)) return [];
  return BRAND_SLOTS.filter((slot) => Object.hasOwn(logos, slot)).map((slot) => ({ get logo() { return logos[slot]; }, set logo(file) { logos[slot] = file || ''; } }));
};
const logoOwners = (show) => [...(show.partners || []), show.event, show.client].filter((o) => o && typeof o === 'object' && !Array.isArray(o)).concat(brandLogos(show));

/** Files on disk that the show points at: [zip name, absolute path]. Template demo logos are skipped (every install has them). */
function mediaOf(show) {
  const out = new Map();
  for (const p of logoOwners(show)) {
    if (typeof p.logo === 'string' && LOGO_FILE.test(p.logo)) out.set(`partners/${p.logo}`, path.join(PARTNER_DIR, p.logo));
  }
  for (const c of show.waitingClips || []) {
    if (typeof c.file === 'string' && CLIP_FILE.test(c.file)) out.set(`waiting-clips/${c.file}`, path.join(WAITING_DIR, c.file));
  }
  for (const item of Object.values(sceneMusicTracks(show.sceneMusic))) {
    if (item) out.set('scene-music/' + item.file, path.join(SCENE_MUSIC_DIR, item.file));
  }
  return [...out].filter(([, file]) => fs.existsSync(file));
}

function header(e, stamp, central) {
  const b = Buffer.alloc(central ? 46 : 30);
  let o = 0;
  const u16 = (v) => { b.writeUInt16LE(v, o); o += 2; };
  const u32 = (v) => { b.writeUInt32LE(v >>> 0, o); o += 4; };
  u32(central ? SIG.central : SIG.local);
  if (central) u16(20);
  u16(20); u16(UTF8); u16(0); u16(stamp.time); u16(stamp.date);
  u32(e.crc); u32(e.size); u32(e.size); u16(e.name.length); u16(0);
  if (central) { u16(0); u16(0); u16(0); u32(0); u32(e.offset); }
  return Buffer.concat([b, e.name]);
}

/** Write with backpressure; stops if the viewer cancels the download. */
async function send(res, chunk) {
  if (!res.write(chunk)) {
    const ac = new AbortController();
    const wait = (event) => once(res, event, { signal: ac.signal }).catch(() => {});
    await Promise.race([wait('drain'), wait('close')]);
    ac.abort(); // drops the listener that did not fire
  }
  if (res.destroyed) throw new Error('ยกเลิกการดาวน์โหลด');
}

/** Stream the current show as a zip download. */
export async function exportPackage(res, store) {
  const now = new Date();
  const stamp = dosStamp(now);
  const show = store.show;
  const entries = [
    { name: MANIFEST, data: Buffer.from(JSON.stringify({ app: 'iconnex-live', format: 1, exportedAt: now.toISOString() }, null, 2)) },
    { name: 'show.json', data: Buffer.from(JSON.stringify(show, null, 2)) },
    ...mediaOf(show).map(([name, file]) => ({ name, file }))
  ];
  let offset = 0;
  for (const e of entries) {
    e.name = Buffer.from(e.name);
    e.size = e.data ? e.data.length : (await stat(e.file)).size;
    e.crc = e.data ? zlib.crc32(e.data) : await fileCrc(e.file);
    e.offset = offset;
    offset += 30 + e.name.length + e.size;
  }
  const central = Buffer.concat(entries.map((e) => header(e, stamp, true)));
  const end = Buffer.alloc(22);
  end.writeUInt32LE(SIG.end, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  const total = offset + central.length + end.length;
  if (total > MAX_ZIP) throw tooLarge();

  const day = now.toISOString().slice(0, 10);
  res.writeHead(200, {
    'Content-Type': 'application/zip', 'Content-Length': total, 'Cache-Control': 'no-store',
    'Content-Disposition': `attachment; filename="IconnexShow-${day}.iconnex.zip"`
  });
  for (const e of entries) {
    await send(res, header(e, stamp, false));
    if (e.data) await send(res, e.data);
    else for await (const chunk of fs.createReadStream(e.file)) await send(res, chunk);
  }
  res.end(Buffer.concat([central, end]));
}

/** Central directory of a zip file: [{ name, method, crc, csize, size, offset }]. */
export async function readZip(file) {
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    const tailLen = Math.min(size, 22 + 0xffff);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    let at = tailLen - 22;
    while (at >= 0 && tail.readUInt32LE(at) !== SIG.end) at--;
    if (at < 0) throw notPackage();
    const count = tail.readUInt16LE(at + 10);
    const cdSize = tail.readUInt32LE(at + 12);
    const cdOffset = tail.readUInt32LE(at + 16);
    if (count > MAX_ENTRIES || cdOffset + cdSize > size) throw notPackage();
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    const entries = [];
    for (let p = 0, i = 0; i < count; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== SIG.central) throw notPackage();
      const nameLen = cd.readUInt16LE(p + 28);
      const flags = cd.readUInt16LE(p + 8);
      const e = {
        name: cd.toString(flags & UTF8 ? 'utf8' : 'latin1', p + 46, p + 46 + nameLen).replace(/\\/g, '/'),
        method: cd.readUInt16LE(p + 10), crc: cd.readUInt32LE(p + 16),
        csize: cd.readUInt32LE(p + 20), size: cd.readUInt32LE(p + 24), offset: cd.readUInt32LE(p + 42)
      };
      const local = Buffer.alloc(30);
      await fh.read(local, 0, 30, e.offset);
      if (local.readUInt32LE(0) !== SIG.local) throw notPackage();
      e.start = e.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
      if (e.start + e.csize > size) throw notPackage();
      entries.push(e);
      p += 46 + nameLen + cd.readUInt16LE(p + 30) + cd.readUInt16LE(p + 32);
    }
    return entries;
  } finally {
    await fh.close();
  }
}

/** Read one entry, inflating if needed and checking its size and CRC. */
function entryStream(file, e) {
  if (e.method !== 0 && e.method !== 8) throw new Error(`Show Package ใช้การบีบอัดแบบที่ไม่รองรับ (${e.name})`);
  const raw = e.csize ? fs.createReadStream(file, { start: e.start, end: e.start + e.csize - 1 }) : Readable.from([]);
  const steps = e.method === 8 ? [raw, zlib.createInflateRaw()] : [raw];
  return [...steps, async function* check(source) {
    let crc = 0;
    let n = 0;
    for await (const chunk of source) {
      n += chunk.length;
      if (n > e.size) break;
      crc = zlib.crc32(chunk, crc);
      yield chunk;
    }
    if (n !== e.size || (crc >>> 0) !== e.crc) throw new Error(`Show Package เสียหาย (${e.name}) · ลอง Export ใหม่`);
  }];
}

async function entryJson(file, e) {
  if (e.size > MAX_JSON) throw notPackage();
  const chunks = [];
  await pipeline(...entryStream(file, e), async (source) => { for await (const c of source) chunks.push(c); });
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^﻿/, '')); }
  catch { throw notPackage(); }
}

/**
 * Replace the show with an uploaded package. Media already on this machine (same file name)
 * is kept as is; the old show.json is backed up by store.replaceShow.
 */
export async function importPackage(req, store, beforeCommit = () => {}) {
  if (Number(req.headers['content-length']) > MAX_ZIP) { req.resume(); throw tooLarge(); }
  const id = randomUUID();
  const zip = path.join(DATA_DIR, `import-${id}.zip`);
  const staging = path.join(DATA_DIR, `import-${id}`);
  const installedFiles = [];
  let committed = false;
  try {
    req.setTimeout(120000, () => req.destroy());
    await pipeline(req, async function* (chunks) {
      let bytes = 0;
      for await (const chunk of chunks) {
        bytes += chunk.length;
        if (bytes > MAX_ZIP) throw tooLarge();
        yield chunk;
      }
    }, fs.createWriteStream(zip, { flags: 'wx' }));
    const entries = await readZip(zip);
    // Accept a package someone unzipped and zipped again inside a folder.
    const manifest = entries.find((e) => e.name === MANIFEST || e.name.endsWith('/' + MANIFEST));
    if (!manifest) throw notPackage();
    const root = manifest.name.slice(0, -MANIFEST.length);
    const byName = new Map(entries.filter((e) => e.name.startsWith(root)).map((e) => [e.name.slice(root.length), e]));
    const info = await entryJson(zip, manifest);
    if (info?.app !== 'iconnex-live') throw notPackage();
    const showEntry = byName.get('show.json');
    if (!showEntry) throw notPackage();
    const show = await entryJson(zip, showEntry);
    if (!show || typeof show !== 'object' || Array.isArray(show)) throw notPackage();

    await mkdir(staging);
    for (const key of ['partners', 'waitingClips']) {
      if (show[key] != null && !Array.isArray(show[key])) throw notPackage();
      if (Array.isArray(show[key])) show[key] = show[key].filter((x) => x && typeof x === 'object' && !Array.isArray(x));
    }
    const moves = [];
    const wanted = [
      ...logoOwners(show).map((p) => typeof p.logo === 'string' && LOGO_FILE.test(p.logo) && [`partners/${p.logo}`, path.join(PARTNER_DIR, p.logo)]),
      ...(show.waitingClips || []).map((c) => typeof c.file === 'string' && CLIP_FILE.test(c.file) && [`waiting-clips/${c.file}`, path.join(WAITING_DIR, c.file)])
    ].filter(Boolean);
    show.sceneMusic = sceneMusicTracks(show.sceneMusic);
    const music = new Set(Object.values(show.sceneMusic).filter(Boolean).map(({ file }) => file));
    for (const file of music) wanted.push(['scene-music/' + file, path.join(SCENE_MUSIC_DIR, file)]);
    for (const [name, target] of wanted) {
      const e = byName.get(name);
      if (!e || fs.existsSync(target)) continue;
      if (name.startsWith('scene-music/') && e.size > MAX_MUSIC_BYTES) throw musicTooLarge();
      const temp = path.join(staging, randomUUID());
      await pipeline(...entryStream(zip, e), fs.createWriteStream(temp, { flags: 'wx' }));
      moves.push([temp, target]);
    }
    beforeCommit();
    await mkdir(WAITING_DIR, { recursive: true });
    if (music.size) await mkdir(SCENE_MUSIC_DIR, { recursive: true });
    for (const [temp, target] of moves) {
      await rename(temp, target);
      installedFiles.push(target);
    }

    // Drop what neither came in the package nor was already here, so nothing on screen points at a missing file.
    if (show.waitingClips) show.waitingClips = show.waitingClips.filter((c) => typeof c.file === 'string' && CLIP_FILE.test(c.file) && fs.existsSync(path.join(WAITING_DIR, c.file)));
    for (const p of logoOwners(show)) {
      if (typeof p.logo === 'string' && !/^demo-[a-z-]+\.svg$/.test(p.logo) && !(LOGO_FILE.test(p.logo) && fs.existsSync(path.join(PARTNER_DIR, p.logo)))) p.logo = null;
    }
    for (const [slot, track] of Object.entries(show.sceneMusic)) {
      if (track && !fs.existsSync(path.join(SCENE_MUSIC_DIR, track.file))) show.sceneMusic[slot] = null;
    }
    beforeCommit();
    store.replaceShow(show, 'import');
    committed = true;
    return { partners: store.show.partners.length, clips: store.show.waitingClips.length, files: moves.length };
  } catch (error) {
    if (error.code === 'ENOSPC') throw new Error('พื้นที่บนเครื่องไม่พอสำหรับ Show Package');
    throw error;
  } finally {
    if (!committed) await Promise.all(installedFiles.map((file) => rm(file, { force: true }).catch(() => {})));
    await rm(zip, { force: true }).catch(() => {});
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}
