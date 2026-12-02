import fs from 'node:fs';
import { mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { MUSIC_SLOTS } from './scenes.js';
import { SCENE_MUSIC_DIR } from './store.js';

export const MUSIC_TYPES = {
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac',
  wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac'
};
export const MUSIC_FILE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(mp3|m4a|aac|wav|ogg|flac)$/;
export const MAX_MUSIC_BYTES = 3 * 1024 * 1024 * 1024;
export const musicTooLarge = () => Object.assign(new Error('ไฟล์เพลงต้องมีขนาดไม่เกิน 3 GB'), { statusCode: 413 });

export function sceneMusicTracks(music) {
  if (!music || typeof music !== 'object') return {};
  return Object.fromEntries(Object.keys(MUSIC_SLOTS).filter(slot => Object.hasOwn(music, slot)).map(slot => {
    const item = music[slot];
    return [slot, typeof item?.file === 'string' && MUSIC_FILE.test(item.file)
      ? { file: item.file, name: typeof item.name === 'string' ? item.name.slice(0, 240) : item.file }
      : null];
  }));
}

export function sharedMusicTrack(tracks) {
  const track = tracks?.waiting;
  return track?.file && Object.keys(MUSIC_SLOTS).every((slot) => tracks[slot]?.file === track.file) ? track : null;
}

function matchesAudio(ext, bytes) {
  const start = bytes.toString('ascii', 0, 4);
  const frame = bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
  switch (ext) {
    case 'mp3': return start.startsWith('ID3') || frame;
    case 'aac': return start.startsWith('ID3') || frame;
    case 'm4a': return bytes.toString('ascii', 4, 8) === 'ftyp';
    case 'wav': return /^(RIFF|RF64)$/.test(start) && bytes.toString('ascii', 8, 12) === 'WAVE';
    case 'ogg': return start === 'OggS';
    case 'flac': return start === 'fLaC';
  }
}

export async function uploadSceneMusic(req) {
  let rawName = '';
  try { rawName = decodeURIComponent(req.headers['x-ix-filename'] || ''); } catch { throw new Error('ชื่อไฟล์เพลงไม่ถูกต้อง'); }
  const name = rawName.split(/[\\/]/).pop();
  const ext = path.extname(name).slice(1).toLowerCase();
  if (!Object.hasOwn(MUSIC_TYPES, ext)) throw new Error('เลือกไฟล์ MP3, M4A, AAC, WAV, OGG หรือ FLAC');
  if (Number(req.headers['content-length']) > MAX_MUSIC_BYTES) {
    req.resume();
    throw musicTooLarge();
  }
  await mkdir(SCENE_MUSIC_DIR, { recursive: true });
  const file = randomUUID() + '.' + ext;
  const location = path.join(SCENE_MUSIC_DIR, file);
  try {
    req.setTimeout(120000, () => req.destroy());
    await pipeline(req, async function* (chunks) {
      let size = 0;
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > MAX_MUSIC_BYTES) throw musicTooLarge();
        yield chunk;
      }
    }, fs.createWriteStream(location, { flags: 'wx' }));
    const handle = await open(location, 'r');
    const header = Buffer.alloc(12);
    try { await handle.read(header); } finally { await handle.close(); }
    if (!matchesAudio(ext, header)) throw new Error('ไฟล์เพลงเปิดไม่ได้หรือชนิดไฟล์ไม่ตรง');
    return { file, name: name.slice(0, 240) };
  } catch (error) {
    await rm(location, { force: true }).catch(() => {});
    if (error.code === 'ENOSPC') throw new Error('พื้นที่เก็บเพลงไม่พอ');
    throw error;
  }
}
