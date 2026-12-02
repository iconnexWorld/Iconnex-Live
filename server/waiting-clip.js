import fs from 'node:fs';
import { copyFile, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { DATA_DIR, WAITING_DIR as DIR, presetMedia } from './store.js';
import { serveMediaFile } from './media-file.js';

export const FILE = /^[\da-f-]{36}\.(mp4|webm)$/;
const TYPES = { mp4: 'video/mp4', webm: 'video/webm' };
const MAX_CLIP_BYTES = 16 * 1024 ** 3;
export const IMPORT_DIR = path.join(DATA_DIR, 'import-clips');

async function validClip(location, ext) {
  const handle = await open(location, 'r');
  const buffer = Buffer.alloc(8);
  try {
    await handle.read(buffer);
  } finally {
    await handle.close();
  }
  return ext === 'mp4' ? buffer.toString('ascii', 4) === 'ftyp' : buffer.readUInt32BE(0) === 0x1a45dfa3;
}

function discard(file) {
  if (FILE.test(file)) return rm(path.join(DIR, file), { force: true }).catch(() => {});
}

function savePlaylist(store, clips, booth = store.show.booth, rundown = store.show.rundown) {
  const previous = store.show.waitingClips;
  const previousBooth = store.show.booth;
  const previousRundown = store.show.rundown;
  store.show.waitingClips = clips;
  if (booth) store.show.booth = booth;
  if (rundown) store.show.rundown = rundown;
  try {
    store.saveShow();
  } catch (error) {
    store.show.waitingClips = previous;
    store.show.booth = previousBooth;
    store.show.rundown = previousRundown;
    throw error;
  }
}

/** Resolves false if the clip is not in the library, true once its file is gone. */
export async function removeWaitingClip(store, file) {
  const clips = store.show.waitingClips;
  if (!clips.some((clip) => clip.file === file)) return false;
  const { booth, rundown } = store.show;
  const nextBooth = booth && { ...booth, loop: booth.loop.filter((name) => name !== file), inserts: booth.inserts.filter((name) => name !== file) };
  // A rundown step pointing at a deleted clip would block every later rundown start.
  const nextRundown = rundown && { ...rundown, steps: rundown.steps.filter((step) => step.type !== 'clip' || step.file !== file) };
  savePlaylist(store, clips.filter((clip) => clip.file !== file), nextBooth, nextRundown);
  // A saved preset still needs the file to bring the clip back.
  if (!presetMedia().has(file)) await discard(file);
  return true;
}

export async function uploadWaitingClip(req, store, waiting = true) {
  let rawName = '';
  try { rawName = decodeURIComponent(req.headers['x-ix-filename'] || ''); } catch { throw new Error('ชื่อไฟล์ไม่ถูกต้อง'); }
  const filename = rawName.split(/[\\/]/).pop();
  const ext = path.extname(filename).slice(1).toLowerCase();
  if (!Object.hasOwn(TYPES, ext)) throw new Error('รองรับคลิป MP4 หรือ WebM');
  if (Number(req.headers['content-length']) > MAX_CLIP_BYTES) {
    req.resume();
    throw Object.assign(new Error('ไฟล์คลิปใหญ่เกิน 16 GB'), { statusCode: 413 });
  }

  await mkdir(DIR, { recursive: true });
  const file = `${randomUUID()}.${ext}`;
  const location = path.join(DIR, file);
  try {
    req.setTimeout(120000, () => req.destroy());
    await pipeline(req, async function* (chunks) {
      let bytes = 0;
      for await (const chunk of chunks) {
        bytes += chunk.length;
        if (bytes > MAX_CLIP_BYTES) throw Object.assign(new Error('ไฟล์คลิปใหญ่เกิน 16 GB'), { statusCode: 413 });
        yield chunk;
      }
    }, fs.createWriteStream(location, { flags: 'wx' }));
    if (!await validClip(location, ext)) throw new Error('ไฟล์นี้ไม่ใช่คลิป MP4 หรือ WebM ที่รองรับ');
    const clip = { file, name: filename.slice(0, 240), ...(waiting ? {} : { waiting: false }) };
    savePlaylist(store, [...store.show.waitingClips, clip]);
  } catch (error) {
    await discard(file);
    if (error.code === 'ENOSPC') throw new Error('พื้นที่เก็บคลิปบนเครื่อง OBS ไม่พอ');
    throw error;
  }
}

/** Moves videos dropped in data/import-clips into the library: a rename on the same drive, so even huge files are instant. */
export async function importWaitingClips(store, waiting = true) {
  await mkdir(IMPORT_DIR, { recursive: true });
  await mkdir(DIR, { recursive: true });
  const added = [];
  const skipped = [];
  for (const entry of await readdir(IMPORT_DIR, { withFileTypes: true })) {
    const ext = path.extname(entry.name).slice(1).toLowerCase();
    if (!entry.isFile() || !Object.hasOwn(TYPES, ext)) continue;
    const source = path.join(IMPORT_DIR, entry.name);
    const file = `${randomUUID()}.${ext}`;
    try {
      if (!await validClip(source, ext)) throw new Error('not a clip');
      await rename(source, path.join(DIR, file)).catch(async (error) => {
        if (error.code !== 'EXDEV') throw error;
        await copyFile(source, path.join(DIR, file));
        await rm(source);
      });
      added.push({ file, name: entry.name.slice(0, 240), ...(waiting ? {} : { waiting: false }) });
    } catch {
      await discard(file);
      skipped.push(entry.name);
    }
  }
  if (added.length) {
    try {
      savePlaylist(store, [...store.show.waitingClips, ...added]);
    } catch (error) {
      // Put the files back so nothing is lost when show.json cannot be written.
      await Promise.all(added.map(({ file, name }) => rename(path.join(DIR, file), path.join(IMPORT_DIR, name)).catch(() => {})));
      throw error;
    }
  }
  return { added: added.length, skipped };
}

export async function serveWaitingClip(req, res, clips, file) {
  const match = FILE.exec(file);
  if (!match || !clips.some((clip) => clip.file === file)) return false;
  return serveMediaFile(req, res, path.join(DIR, file), TYPES[match[1]]);
}
