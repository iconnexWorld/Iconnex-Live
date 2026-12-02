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
import { BRAND_SLOTS, DATA_DIR, PARTNER_DIR, WAITING_DIR, SCENE_MUSIC_DIR, newId } from './store.js';
import { TALK_MAX } from './devices.js';
import { FILE as CLIP_FILE } from './waiting-clip.js';
import { MAX_MUSIC_BYTES, musicTooLarge, sceneMusicTracks } from './scene-music.js';

const MANIFEST = 'iconnex.json';
const LOGO_FILE = /^[\w.-]+\.(png|jpg|webp|svg)$/i;
const MAX_ENTRIES = 2000;
const MAX_JSON = 2 * 1024 * 1024;
const MAX_LOGO_BYTES = 10 * 1024 * 1024;
const MAX_CD = 64 * 1024 * 1024;
const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;
const MAX_ZIP = 64 * 1024 ** 3; // 64 GB safety ceiling (ZIP64 supports >4 GB)
const SIG = { local: 0x04034b50, central: 0x02014b50, end: 0x06054b50, z64End: 0x06064b50, z64Loc: 0x07064b50 };
const Z64_EXTRA = 0x0001;
const UTF8 = 0x0800;

const notPackage = () => new Error('ไฟล์นี้ไม่ใช่ Show Package ของ Iconnex Live');
const tooLarge = () => Object.assign(new Error('Show Package ใหญ่เกิน 64 GB'), { statusCode: 413 });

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

function zip64Extra(e, central, forceZip64) {
  const needSize = forceZip64 || e.size >= U32_MAX;
  const needOffset = central && (forceZip64 || e.offset >= U32_MAX);
  if (!needSize && !needOffset) return { extra: Buffer.alloc(0), needSize: false, needOffset: false };
  const payload = (needSize ? 16 : 0) + (needOffset ? 8 : 0);
  const extra = Buffer.alloc(4 + payload);
  let o = 0;
  extra.writeUInt16LE(Z64_EXTRA, o); o += 2;
  extra.writeUInt16LE(payload, o); o += 2;
  if (needSize) {
    extra.writeBigUInt64LE(BigInt(e.size), o); o += 8;
    extra.writeBigUInt64LE(BigInt(e.size), o); o += 8;
  }
  if (needOffset) extra.writeBigUInt64LE(BigInt(e.offset), o);
  return { extra, needSize, needOffset };
}

function header(e, stamp, central, forceZip64 = false) {
  const { extra, needSize, needOffset } = zip64Extra(e, central, forceZip64);
  const b = Buffer.alloc(central ? 46 : 30);
  let o = 0;
  const u16 = (v) => { b.writeUInt16LE(v, o); o += 2; };
  const u32 = (v) => { b.writeUInt32LE(v >>> 0, o); o += 4; };
  const ver = needSize || needOffset ? 45 : 20;
  u32(central ? SIG.central : SIG.local);
  if (central) u16(ver);
  u16(ver); u16(UTF8); u16(0); u16(stamp.time); u16(stamp.date);
  u32(e.crc); u32(needSize ? U32_MAX : e.size); u32(needSize ? U32_MAX : e.size);
  u16(e.name.length); u16(extra.length);
  if (central) { u16(0); u16(0); u16(0); u32(0); u32(needOffset ? U32_MAX : e.offset); }
  return Buffer.concat([b, e.name, extra]);
}

function endRecords(count, cdSize, cdOffset, forceZip64 = false) {
  const needZ64 = forceZip64 || count >= U16_MAX || cdSize >= U32_MAX || cdOffset >= U32_MAX;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(SIG.end, 0);
  end.writeUInt16LE(needZ64 ? U16_MAX : count, 8);
  end.writeUInt16LE(needZ64 ? U16_MAX : count, 10);
  end.writeUInt32LE(needZ64 ? U32_MAX : cdSize, 12);
  end.writeUInt32LE(needZ64 ? U32_MAX : cdOffset, 16);
  if (!needZ64) return end;

  const z64End = Buffer.alloc(56);
  z64End.writeUInt32LE(SIG.z64End, 0);
  z64End.writeBigUInt64LE(44n, 4);
  z64End.writeUInt16LE(45, 12);
  z64End.writeUInt16LE(45, 14);
  z64End.writeBigUInt64LE(BigInt(count), 24);
  z64End.writeBigUInt64LE(BigInt(count), 32);
  z64End.writeBigUInt64LE(BigInt(cdSize), 40);
  z64End.writeBigUInt64LE(BigInt(cdOffset), 48);

  const z64Loc = Buffer.alloc(20);
  z64Loc.writeUInt32LE(SIG.z64Loc, 0);
  z64Loc.writeBigUInt64LE(BigInt(cdOffset + cdSize), 8);
  z64Loc.writeUInt32LE(1, 16);
  return Buffer.concat([z64End, z64Loc, end]);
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

/** Stream the current show as a zip download (uses ZIP64 automatically above 4 GB). */
export async function exportPackage(res, store, { forceZip64 = false } = {}) {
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
    e.local = header(e, stamp, false, forceZip64);
    offset += e.local.length + e.size;
  }
  const central = Buffer.concat(entries.map((e) => header(e, stamp, true, forceZip64)));
  const end = endRecords(entries.length, central.length, offset, forceZip64);
  const total = offset + central.length + end.length;
  if (total > MAX_ZIP) throw tooLarge();

  const day = now.toISOString().slice(0, 10);
  res.writeHead(200, {
    'Content-Type': 'application/zip', 'Content-Length': total, 'Cache-Control': 'no-store',
    'Content-Disposition': `attachment; filename="IconnexShow-${day}.iconnex.zip"`
  });
  try {
    for (const e of entries) {
      await send(res, e.local);
      if (e.data) await send(res, e.data);
      else for await (const chunk of fs.createReadStream(e.file)) await send(res, chunk);
    }
    res.end(Buffer.concat([central, end]));
  } catch (error) {
    if (!res.destroyed) res.destroy(error);
    throw error;
  }
}

function safeNum(v) {
  if (v < 0n || v > BigInt(Number.MAX_SAFE_INTEGER)) throw notPackage();
  return Number(v);
}

function readZip64Extra(buf, start, len, e) {
  let p = start;
  const end = start + len;
  while (p + 4 <= end) {
    const id = buf.readUInt16LE(p);
    const sz = buf.readUInt16LE(p + 2);
    p += 4;
    if (p + sz > end) throw notPackage();
    if (id === Z64_EXTRA) {
      let o = p;
      const take = () => {
        if (o + 8 > p + sz) throw notPackage();
        const v = safeNum(buf.readBigUInt64LE(o));
        o += 8;
        return v;
      };
      if (e.size === U32_MAX) e.size = take();
      if (e.csize === U32_MAX) e.csize = take();
      if (e.offset === U32_MAX) e.offset = take();
      return;
    }
    p += sz;
  }
  throw notPackage();
}

/** Central directory of a zip or zip64 file: [{ name, method, crc, csize, size, offset }]. */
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
    const eocdPos = size - tailLen + at;
    let count = tail.readUInt16LE(at + 10);
    let cdSize = tail.readUInt32LE(at + 12);
    let cdOffset = tail.readUInt32LE(at + 16);
    if (eocdPos >= 20) {
      const loc = Buffer.alloc(20);
      await fh.read(loc, 0, 20, eocdPos - 20);
      if (loc.readUInt32LE(0) === SIG.z64Loc) {
        const z64Pos = safeNum(loc.readBigUInt64LE(8));
        if (z64Pos + 56 > eocdPos - 20) throw notPackage();
        const z64 = Buffer.alloc(56);
        await fh.read(z64, 0, 56, z64Pos);
        if (z64.readUInt32LE(0) !== SIG.z64End) throw notPackage();
        count = safeNum(z64.readBigUInt64LE(32));
        cdSize = safeNum(z64.readBigUInt64LE(40));
        cdOffset = safeNum(z64.readBigUInt64LE(48));
      } else if (count === U16_MAX || cdSize === U32_MAX || cdOffset === U32_MAX) {
        throw notPackage();
      }
    }
    if (count > MAX_ENTRIES || cdSize > MAX_CD || cdOffset + cdSize > size) throw notPackage();
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    const entries = [];
    for (let p = 0, i = 0; i < count; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== SIG.central) throw notPackage();
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      if (p + 46 + nameLen + extraLen + commentLen > cd.length) throw notPackage();
      const flags = cd.readUInt16LE(p + 8);
      const e = {
        name: cd.toString(flags & UTF8 ? 'utf8' : 'latin1', p + 46, p + 46 + nameLen).replace(/\\/g, '/'),
        method: cd.readUInt16LE(p + 10), crc: cd.readUInt32LE(p + 16),
        csize: cd.readUInt32LE(p + 20), size: cd.readUInt32LE(p + 24), offset: cd.readUInt32LE(p + 42)
      };
      if (e.size === U32_MAX || e.csize === U32_MAX || e.offset === U32_MAX) {
        readZip64Extra(cd, p + 46 + nameLen, extraLen, e);
      }
      if (e.size > MAX_ZIP || e.offset + 30 > size) throw notPackage();
      const local = Buffer.alloc(30);
      await fh.read(local, 0, 30, e.offset);
      if (local.readUInt32LE(0) !== SIG.local) throw notPackage();
      e.start = e.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
      if (e.start + e.csize > size) throw notPackage();
      entries.push(e);
      p += 46 + nameLen + extraLen + commentLen;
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
    for (const key of ['partners', 'waitingClips', 'speakers', 'guests']) {
      if (show[key] != null && !Array.isArray(show[key])) throw notPackage();
      if (Array.isArray(show[key])) show[key] = show[key].filter((x) => x && typeof x === 'object' && !Array.isArray(x));
    }
    if (Array.isArray(show.speakers)) {
      show.speakers = show.speakers.map((s) => ({
        id: typeof s.id === 'string' && /^[\w-]{1,40}$/.test(s.id) ? s.id : newId(),
        name: String(s.name || '').slice(0, 80),
        role: String(s.role || '').slice(0, 120)
      })).filter((s) => s.name);
    }
    if (Array.isArray(show.partners)) {
      show.partners = show.partners.map((p) => ({
        ...p,
        id: typeof p.id === 'string' && /^[\w-]{1,40}$/.test(p.id) ? p.id : newId(),
        name: String(p.name || '').slice(0, 80),
        tier: p.tier === 'main' ? 'main' : 'partner',
        on: p.on !== false
      }));
    }
    if (Array.isArray(show.guests)) {
      show.guests = show.guests.slice(0, 4).map((g, i) => {
        const id = typeof g.id === 'string' && /^[\w-]{1,40}$/.test(g.id) ? g.id : newId();
        const obs = typeof g.obs === 'string' && /^IX Guest [\w-]{1,40}$/.test(g.obs) ? g.obs : `IX Guest ${id}`;
        const rawUrl = typeof g.url === 'string' ? g.url.trim().slice(0, 500) : '';
        const url = rawUrl && /^https?:\/\//i.test(rawUrl) && URL.canParse(rawUrl) ? rawUrl : '';
        return { id, name: String(g.name || `แขก ${i + 1}`).slice(0, 60), obs, url };
      });
    }
    if (show.talk && typeof show.talk === 'object' && !Array.isArray(show.talk)) {
      const boxes = Array.isArray(show.talk.boxes) ? show.talk.boxes : [];
      show.talk = {
        count: Math.min(TALK_MAX, Math.max(1, Number(show.talk.count) || 1)),
        names: show.talk.names !== false,
        boxes: Array.from({ length: TALK_MAX }, (_, i) => {
          const b = boxes[i] && typeof boxes[i] === 'object' ? boxes[i] : {};
          return {
            src: typeof b.src === 'string' ? b.src : null,
            speakerId: typeof b.speakerId === 'string' ? b.speakerId : null
          };
        })
      };
    }
    if (show.brand && typeof show.brand === 'object' && show.brand.blue != null && !/^#[\da-f]{6}$/i.test(String(show.brand.blue))) {
      show.brand.blue = '#0047AF';
    }
    if (show.lowerThirdSeconds != null) {
      const lts = Number(show.lowerThirdSeconds);
      show.lowerThirdSeconds = Number.isFinite(lts) ? Math.min(30, Math.max(3, Math.round(lts))) : 8;
    }

    const moves = [];
    const wanted = new Map();
    for (const p of logoOwners(show)) {
      if (typeof p.logo === 'string' && LOGO_FILE.test(p.logo)) wanted.set(`partners/${p.logo}`, path.join(PARTNER_DIR, p.logo));
    }
    for (const c of show.waitingClips || []) {
      if (typeof c.file === 'string' && CLIP_FILE.test(c.file)) wanted.set(`waiting-clips/${c.file}`, path.join(WAITING_DIR, c.file));
    }
    show.sceneMusic = sceneMusicTracks(show.sceneMusic);
    const music = new Set(Object.values(show.sceneMusic).filter(Boolean).map(({ file }) => file));
    for (const file of music) wanted.set('scene-music/' + file, path.join(SCENE_MUSIC_DIR, file));
    for (const [name, target] of wanted) {
      const e = byName.get(name);
      if (!e || fs.existsSync(target)) continue;
      if (name.startsWith('partners/') && e.size > MAX_LOGO_BYTES) throw Object.assign(new Error(`ไฟล์โลโก้ใหญ่เกิน 10 MB (${name})`), { statusCode: 413 });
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
