// Persisted data in data/: show.json (moves with a Show Package) and
// station.json (this machine only: OBS address, devices, tokens).
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isSea } from 'node:sea';
import { TALK_MAX, defaultDevices, migrateShow, migrateStation } from './devices.js';

// Inside the portable .exe, files (public/, data/) sit next to the executable.
export const IS_EXE = (() => { try { return isSea(); } catch { return false; } })();
export const ROOT = process.env.IX_ROOT
  ? path.resolve(process.env.IX_ROOT)
  : IS_EXE
    ? path.dirname(process.execPath)
    : path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const DATA_DIR = path.resolve(process.env.IX_DATA || path.join(ROOT, 'data'));
export const PARTNER_DIR = path.join(DATA_DIR, 'partners');
export const MUSIC_DIR = path.join(DATA_DIR, 'music');
export const SCENE_MUSIC_DIR = path.join(DATA_DIR, 'scene-music');
export const BRAND_DIR = path.join(DATA_DIR, 'brand');
export const WAITING_DIR = path.join(DATA_DIR, 'waiting-clips');
export const BRAND_SLOTS = ['mark-white', 'wordmark-white', 'mark-blue', 'wordmark-blue'];
export const TEMPLATE_DIR = path.join(ROOT, 'public', 'templates');

const newToken = () => randomBytes(18).toString('base64url');
export const newId = () => randomUUID().slice(0, 8);

const DEFAULT_SHOW = () => ({
  brand: {
    name: 'Iconnex World',
    blue: '#0047AF',
    tagline: 'Global Strategy · “Navigating Global Success”',
    socials: { facebook: 'Iconnex World', line: '', website: '' },
    // Uploaded replacements (files in PARTNER_DIR) for data/brand/<slot>.png; '' = the built-in logo.
    logos: Object.fromEntries(BRAND_SLOTS.map((slot) => [slot, '']))
  },
  info: {
    topic: '',
    subtopic: '',
    brbMessage: '',
    waitingSlides: '',
    ticker: '',
    promoUrl: '',
    promoCaption: ''
  },
  speakers: [
    { id: newId(), name: 'พิธีกร', role: 'Iconnex World' }
  ],
  partners: [],
  // Field shoots: event name + place (+ logo) sit in the LIVE badge; client card on Main and Talk.
  event: { name: '', place: '', date: '', logo: '' },
  // contact: free text from 0.4.0 builds, still shown when set.
  client: { name: '', person: '', phone: '', line: '', website: '', logo: '', contact: '' },
  waitingClips: [],
  booth: { loop: [], inserts: [], sponsorId: '' },
  rundown: { test: false, steps: [] },
  sceneMusic: {},
  partnerMode: 'bar',
  partnerSpeed: 30,
  lowerThirdSeconds: 8,
  overlays: { logo: true, badge: true, partner: true, ticker: false, qr: false, client: true, autoName: true },
  guests: [],
  talk: { count: 1, names: true, boxes: Array.from({ length: TALK_MAX }, () => ({ src: null, speakerId: null })) },
  activeCamera: null,
  activeScreen: null,
  presLayout: 'split',
  transition: 'wipe',
  audioFade: true,
  countdownMinutes: 5,
  format: '16:9'
});

const DEFAULT_STATION = () => ({
  httpPort: 7777,
  obs: { host: '127.0.0.1', port: 4455, password: '' },
  token: newToken(),
  overlayKey: newToken(),
  devices: defaultDevices(),
  mixerChannels: [],
  manualScenes: [],
  boothMonitor: false,
  preferredNet: '',
  chat: { ytApiKey: '', fbToken: '' }
});

function readJson(file, fallback) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('ข้อมูลต้องเป็น JSON object');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    const reason = error instanceof SyntaxError ? 'JSON ไม่สมบูรณ์' : error.message;
    throw new Error(`อ่าน ${file} ไม่ได้: ${reason}`, { cause: error });
  }
}

// Shallow-deep merge so new default keys appear in old files.
function withDefaults(value, defaults) {
  if (Array.isArray(defaults)) return Array.isArray(value) ? value : defaults;
  if (defaults && typeof defaults === 'object') {
    const out = value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
    for (const [key, defaultValue] of Object.entries(defaults)) out[key] = withDefaults(out[key], defaultValue);
    return out;
  }
  return value === undefined ? defaults : value;
}

function writeAtomic(file, data) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw error;
  }
}

function backup(file, name) {
  const target = path.join(path.dirname(file), name);
  if (!fs.existsSync(target)) fs.copyFileSync(file, target);
}

// Show presets: whole shows saved in slots 1–5 (data/presets/preset-N.json) to switch events in one press.
export const PRESET_DIR = path.join(DATA_DIR, 'presets');
export const PRESET_SLOTS = 5;
const presetFile = (slot) => path.join(PRESET_DIR, `preset-${slot}.json`);
const readPreset = (slot) => { try { return JSON.parse(fs.readFileSync(presetFile(slot), 'utf8')); } catch { return null; } };
export const validPresetSlot = (slot) => Number.isInteger(slot) && slot >= 1 && slot <= PRESET_SLOTS;

/** Media file names that saved presets point at: removing them from the live show must keep them on disk. */
export function presetMedia() {
  const files = new Set();
  for (let slot = 1; slot <= PRESET_SLOTS; slot++) {
    const show = readPreset(slot)?.show;
    if (!show || typeof show !== 'object') continue;
    for (const owner of [...(Array.isArray(show.partners) ? show.partners : []), show.event, show.client]) if (owner?.logo) files.add(owner.logo);
    for (const file of Object.values(show.brand?.logos || {})) if (file) files.add(file);
    for (const track of Object.values(show.sceneMusic || {})) if (track?.file) files.add(track.file);
    for (const clip of Array.isArray(show.waitingClips) ? show.waitingClips : []) if (clip?.file) files.add(clip.file);
  }
  return files;
}

export function removePartnerLogo(show, file) {
  if (!file || path.basename(file) !== file || show.partners.some((partner) => partner.logo === file)) return;
  if (show.event?.logo === file || show.client?.logo === file) return;
  if (Object.values(show.brand?.logos || {}).includes(file)) return;
  if (presetMedia().has(file)) return;
  fs.rm(path.join(PARTNER_DIR, file), { force: true }, () => {});
}

export class Store {
  constructor() {
    for (const d of [DATA_DIR, PARTNER_DIR, MUSIC_DIR, BRAND_DIR]) fs.mkdirSync(d, { recursive: true });
    this.showFile = path.join(DATA_DIR, 'show.json');
    this.stationFile = path.join(DATA_DIR, 'station.json');
    // First run starts empty; the demo template only loads via the explicit loadDemoShow action.
    const defaults = DEFAULT_SHOW();
    // Device lists (v2): migrate the raw files before defaults fill in, keeping a copy of the old ones.
    const rawStation = readJson(this.stationFile, null);
    const stationMigrated = !!rawStation && migrateStation(rawStation);
    if (stationMigrated) backup(this.stationFile, 'station-before-v2.json');
    this.station = withDefaults(rawStation, DEFAULT_STATION());
    const rawShow = readJson(this.showFile, null);
    const showMigrated = !!rawShow && migrateShow(rawShow, this.station);
    if (showMigrated) backup(this.showFile, 'show-before-v2.json');
    this.show = withDefaults(rawShow, defaults);
    const minutes = Number(this.show.countdownMinutes);
    this.show.countdownMinutes = Number.isFinite(minutes) && minutes > 0 ? Math.min(120, Math.max(1, Math.round(minutes))) : defaults.countdownMinutes;
    const legacyClip = this.show.waitingClip;
    if (legacyClip?.file && !this.show.waitingClips.some((clip) => clip.file === legacyClip.file)) {
      this.show.waitingClips.unshift(legacyClip);
    }
    delete this.show.waitingClip;
    for (const key of ['token', 'overlayKey']) {
      if (typeof this.station[key] !== 'string' || !this.station[key].trim()) this.station[key] = newToken();
    }
    const port = Number(this.station.httpPort);
    this.station.httpPort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 7777;
    // Saved at once so the new device ids stay the same on the next start.
    if (stationMigrated) this.saveStation();
    if (showMigrated) this.saveShow();
  }

  loadDemoShow() {
    const demo = readJson(path.join(TEMPLATE_DIR, 'show.json'));
    // Guests are this setup's remote callers, not show content: keep them unless the template brings its own.
    if (!Array.isArray(demo.guests)) demo.guests = this.show.guests;
    this.replaceShow(demo, 'template');
  }

  /** Swap in a whole show (template or Show Package), keeping a copy of the current one. */
  replaceShow(next, label) {
    if (!next || typeof next !== 'object' || Array.isArray(next)) throw new Error('ข้อมูลไลฟ์ต้องเป็น JSON object');
    migrateShow(next, this.station);
    const backup = path.join(DATA_DIR, `show-before-${label}-${newId()}.json`);
    const previous = this.show;
    writeAtomic(backup, previous);
    this.show = withDefaults(next, DEFAULT_SHOW());
    try { this.saveShow(); }
    catch (error) { this.show = previous; throw error; }
  }

  saveShow() {
    writeAtomic(this.showFile, this.show);
  }

  /** [{ slot, name, savedAt }] for slots 1–5; an empty slot has no name. */
  listPresets() {
    // Cached: the panel snapshot asks on every change.
    return this._presets ??= Array.from({ length: PRESET_SLOTS }, (_, i) => {
      const preset = readPreset(i + 1);
      return preset?.show ? { slot: i + 1, name: String(preset.name || ''), savedAt: Number(preset.savedAt) || 0 } : { slot: i + 1 };
    });
  }

  savePreset(slot, name) {
    if (!validPresetSlot(slot)) throw new Error('เลือกช่อง Preset 1–5');
    const label = String(name || '').trim().slice(0, 80)
      || String(this.show.event?.name || this.show.info?.topic || '').trim().slice(0, 80) || `Preset ${slot}`;
    fs.mkdirSync(PRESET_DIR, { recursive: true });
    writeAtomic(presetFile(slot), { name: label, savedAt: Date.now(), show: this.show });
    this._presets = null;
  }

  loadPreset(slot) {
    if (!validPresetSlot(slot)) throw new Error('เลือกช่อง Preset 1–5');
    const show = readPreset(slot)?.show;
    if (!show || typeof show !== 'object') throw new Error(`Preset ${slot} ยังว่างอยู่`);
    // Media deleted since the save is dropped, so nothing on screen points at a missing file.
    const has = (dir, file) => typeof file === 'string' && path.basename(file) === file && fs.existsSync(path.join(dir, file));
    for (const owner of [...(Array.isArray(show.partners) ? show.partners : []), show.event, show.client]) {
      if (owner?.logo && !/^demo-[a-z-]+\.svg$/.test(owner.logo) && !has(PARTNER_DIR, owner.logo)) owner.logo = owner === show.event || owner === show.client ? '' : null;
    }
    for (const [slotName, file] of Object.entries(show.brand?.logos || {})) if (file && !has(PARTNER_DIR, file)) show.brand.logos[slotName] = '';
    for (const [slotName, track] of Object.entries(show.sceneMusic || {})) if (track?.file && !has(SCENE_MUSIC_DIR, track.file)) show.sceneMusic[slotName] = null;
    if (Array.isArray(show.waitingClips)) show.waitingClips = show.waitingClips.filter((clip) => has(WAITING_DIR, clip?.file));
    // Guests are this setup's remote callers, not show content.
    show.guests = this.show.guests;
    this.replaceShow(show, `preset${slot}`);
  }

  deletePreset(slot) {
    if (!validPresetSlot(slot)) throw new Error('เลือกช่อง Preset 1–5');
    fs.rmSync(presetFile(slot), { force: true });
    this._presets = null;
  }

  saveStation() {
    writeAtomic(this.stationFile, this.station);
  }

  resetToken() {
    const previous = this.station.token;
    this.station.token = newToken();
    try { this.saveStation(); }
    catch (error) { this.station.token = previous; throw error; }
    return this.station.token;
  }

  musicFile() {
    try {
      const f = fs.readdirSync(MUSIC_DIR).find((n) => /\.(mp3|m4a|aac|wav|ogg|flac)$/i.test(n));
      return f ? path.join(MUSIC_DIR, f) : null;
    } catch {
      return null;
    }
  }
}
