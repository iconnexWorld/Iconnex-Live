// Device lists (cameras, screens, mics live in station.json; guests in show.json)
// and the pure layout rules shared by the installer, the controller and the overlays.
import { randomUUID } from 'node:crypto';

const newId = () => randomUUID().slice(0, 8);

export const DEVICE_KINDS = {
  camera: { list: 'cameras', prefix: 'IX Camera', label: 'กล้อง', max: 4, home: 'station' },
  screen: { list: 'screens', prefix: 'IX Screen', label: 'จอ', max: 2, home: 'station' },
  mic: { list: 'mics', prefix: 'IX Mic', label: 'ไมค์', max: 8, home: 'station' },
  guest: { list: 'guests', prefix: 'IX Guest', label: 'แขก', max: 4, home: 'show' }
};
// Inputs the app owns. Anything else in OBS is the user's and is never changed or removed.
export const MANAGED_INPUT = /^IX (Camera|Screen|Mic|Guest)( |$)/;
export const CAMERA_RES = ['1080', '720', 'auto'];
export const TALK_MAX = 4;

/** A new device. The OBS input name is fixed at creation; `name` is only what people see. */
export function newDevice(kind, taken, fields = {}) {
  const k = DEVICE_KINDS[kind];
  const id = newId();
  let n = taken.length + 1;
  const names = new Set(taken.map((d) => d.name));
  while (names.has(`${k.label} ${n}`)) n++;
  const base = { id, name: `${k.label} ${n}`, obs: `${k.prefix} ${id}` };
  if (kind === 'guest') return { ...base, url: '', ...fields };
  if (kind === 'camera') return { ...base, device: '', res: '1080', ...fields };
  return { ...base, device: '', ...fields };
}

export const defaultDevices = () => {
  const cameras = [newDevice('camera', [])];
  const screens = [newDevice('screen', [])];
  const mics = [newDevice('mic', [], { device: 'default' })];
  return { cameras, screens, mics };
};

/** v1 → v2: fixed slots become lists. OBS input names stay the same so nothing in OBS moves. */
export function migrateStation(station) {
  const d = station.devices || {};
  if (Array.isArray(d.cameras) && Array.isArray(d.screens) && Array.isArray(d.mics) && d.mics.every((m) => m && typeof m === 'object')) return false;
  const oldMics = Array.isArray(d.mics) ? d.mics : ['default'];
  station.devices = {
    cameras: [{ id: newId(), name: 'กล้อง 1', obs: 'IX Camera', device: typeof d.camera === 'string' ? d.camera : '', res: 'auto' }],
    screens: [{ id: newId(), name: 'จอ 1', obs: 'IX Screen', device: typeof d.screen === 'string' ? d.screen : '' }],
    mics: oldMics.slice(0, 3).map((device, i) => (typeof device === 'string' && device
      ? { id: newId(), name: `ไมค์ ${i + 1}`, obs: `IX Mic ${i + 1}`, device } : null)).filter(Boolean)
  };
  return true;
}

/** v1 show: guestUrls + talkSlots become guests + talk boxes. */
export function migrateShow(show, station) {
  let changed = false;
  if (!Array.isArray(show.guests)) {
    const urls = Array.isArray(show.info?.guestUrls) ? show.info.guestUrls : null;
    // Old installs always had two guest inputs; a brand-new show starts with none.
    show.guests = urls ? [0, 1].map((i) => ({ id: newId(), name: `แขก ${i + 1}`, obs: `IX Guest ${i + 2}`, url: String(urls[i] || '') })) : [];
    changed = true;
  }
  if (!show.talk || !Array.isArray(show.talk.boxes)) {
    const count = Math.min(3, Math.max(1, Math.round(Number(show.talkSlots) || 2)));
    const cam = station.devices.cameras[0];
    const srcs = [cam && `camera:${cam.id}`, ...show.guests.map((g) => `guest:${g.id}`)];
    show.talk = {
      count,
      names: true,
      boxes: Array.from({ length: TALK_MAX }, (_, i) => ({ src: srcs[i] || null, speakerId: show.speakers?.[i]?.id || null }))
    };
    changed = true;
  }
  if ('talkSlots' in show) { delete show.talkSlots; changed = true; }
  if (show.info && 'guestUrls' in show.info) { delete show.info.guestUrls; changed = true; }
  return changed;
}

const pick = (list, id) => list.find((d) => d.id === id) || list[0] || null;

/**
 * What goes where, from the saved choices. Invalid or missing references fall back
 * (a show opened on another machine still has a camera on screen).
 * talk: [{ kind: 'camera'|'guest'|null, id, obs, speakerId, waiting }]
 */
export function resolveLayout(show, station) {
  const { cameras, screens } = station.devices;
  const guests = show.guests || [];
  const camera = pick(cameras, show.activeCamera);
  const screen = pick(screens, show.activeScreen);
  const talk = show.talk || { count: 1, boxes: [] };
  const sources = [...cameras.map((d) => ['camera', d]), ...guests.map((d) => ['guest', d])];
  const find = (src) => {
    const [kind, id] = String(src || '').split(':');
    return sources.find(([k, d]) => k === kind && d.id === id) || null;
  };
  const used = new Set();
  const boxes = [];
  const count = Math.min(TALK_MAX, Math.max(1, talk.count || 1));
  for (let i = 0; i < count; i++) {
    const box = talk.boxes?.[i] || {};
    let hit = find(box.src);
    if (!hit || used.has(hit[1].obs)) hit = sources.find(([, d]) => !used.has(d.obs)) || null;
    if (hit) used.add(hit[1].obs);
    boxes.push(hit
      ? { kind: hit[0], id: hit[1].id, obs: hit[1].obs, name: hit[1].name, speakerId: box.speakerId || null, waiting: hit[0] === 'guest' && !hit[1].url }
      : { kind: null, id: null, obs: null, name: '', speakerId: box.speakerId || null, waiting: false });
  }
  return {
    pres: show.presLayout === 'full' ? 'full' : 'split',
    camera: camera ? { id: camera.id, obs: camera.obs } : null,
    screen: screen ? { id: screen.id, obs: screen.obs } : null,
    talk: boxes,
    names: talk.names !== false
  };
}

// Mic → speaker: a linked speaker counts as speaking while their unmuted mic peaks above
// SPEAK_DB, and for SPEAK_HOLD ms after, so short pauses between words don't flicker the name.
export const SPEAK_DB = -35;
export const SPEAK_HOLD = 2000;
/** `heard` (speakerId → last loud ms) is updated in place. Returns speaking ids, mic order. */
export function speakingNow(mics, levels, mutedInputs, heard, now) {
  const out = [];
  for (const m of mics) {
    if (!m.speakerId) continue;
    if (!mutedInputs.has(m.obs) && Math.max(-100, ...(levels[m.obs] || [])) > SPEAK_DB) heard[m.speakerId] = now;
    if (now - (heard[m.speakerId] ?? -Infinity) < SPEAK_HOLD && !out.includes(m.speakerId)) out.push(m.speakerId);
  }
  return out;
}
