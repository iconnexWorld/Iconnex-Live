import fs from 'node:fs';
import { mkdir, open, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { WAITING_DIR as DIR } from './store.js';

export const FILE = /^[\da-f-]{36}\.(mp4|webm)$/;
const TYPES = { mp4: 'video/mp4', webm: 'video/webm' };

function discard(file) {
  if (FILE.test(file)) return rm(path.join(DIR, file), { force: true }).catch(() => {});
}

function savePlaylist(store, clips, booth = store.show.booth) {
  const previous = store.show.waitingClips;
  const previousBooth = store.show.booth;
  store.show.waitingClips = clips;
  if (booth) store.show.booth = booth;
  try {
    store.saveShow();
  } catch (error) {
    store.show.waitingClips = previous;
    store.show.booth = previousBooth;
    throw error;
  }
}

export function removeWaitingClip(store, file) {
  const clips = store.show.waitingClips;
  if (!clips.some((clip) => clip.file === file)) return false;
  const booth = store.show.booth;
  const next = booth && { ...booth, loop: booth.loop.filter((name) => name !== file), inserts: booth.inserts.filter((name) => name !== file) };
  savePlaylist(store, clips.filter((clip) => clip.file !== file), next);
  discard(file);
  return true;
}

export async function uploadWaitingClip(req, store, waiting = true) {
  const filename = decodeURIComponent(req.headers['x-ix-filename'] || '');
  const ext = path.extname(filename).slice(1).toLowerCase();
  if (!Object.hasOwn(TYPES, ext)) throw new Error('รองรับคลิป MP4 หรือ WebM');

  await mkdir(DIR, { recursive: true });
  const file = `${randomUUID()}.${ext}`;
  const location = path.join(DIR, file);
  try {
    req.setTimeout(120000, () => req.destroy());
    await pipeline(req, fs.createWriteStream(location, { flags: 'wx' }));
    const handle = await open(location, 'r');
    const buffer = Buffer.alloc(8);
    try {
      await handle.read(buffer);
    } finally {
      await handle.close();
    }
    const valid = ext === 'mp4' ? buffer.toString('ascii', 4) === 'ftyp' : buffer.readUInt32BE(0) === 0x1a45dfa3;
    if (!valid) throw new Error('ไฟล์นี้ไม่ใช่คลิป MP4 หรือ WebM ที่รองรับ');
    const clip = { file, name: filename.slice(0, 240), ...(waiting ? {} : { waiting: false }) };
    savePlaylist(store, [...store.show.waitingClips, clip]);
  } catch (error) {
    await discard(file);
    if (error.code === 'ENOSPC') throw new Error('พื้นที่เก็บคลิปบนเครื่อง OBS ไม่พอ');
    throw error;
  }
}

export async function serveWaitingClip(req, res, clips, file) {
  const match = FILE.exec(file);
  if (!match || !clips.some((clip) => clip.file === file)) return false;
  const location = path.join(DIR, file);
  const info = await stat(location).catch(() => null);
  if (!info?.isFile()) return false;

  const { size } = info;
  const headers = { 'Content-Type': TYPES[match[1]], 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-cache', 'X-Content-Type-Options': 'nosniff' };
  let start = 0;
  let end = size - 1;
  const range = req.headers.range;
  if (range) {
    const bytes = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (bytes?.[1]) {
      start = Number(bytes[1]);
      if (bytes[2]) end = Math.min(end, Number(bytes[2]));
    } else if (bytes?.[2]) {
      start = Math.max(0, size - Number(bytes[2]));
    }
    if (!bytes || (!bytes[1] && !bytes[2]) || start > end) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` }).end();
      return true;
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD') res.end();
  else await pipeline(fs.createReadStream(location, { start, end }), res).catch(() => {});
  return true;
}
