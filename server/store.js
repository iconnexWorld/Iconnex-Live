// Persisted data in data/: show.json (moves with a Show Package) and
// station.json (this machine only: OBS address, devices, tokens).
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isSea } from 'node:sea';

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
export const BRAND_DIR = path.join(DATA_DIR, 'brand');
export const TEMPLATE_DIR = path.join(ROOT, 'public', 'templates');

const newToken = () => randomBytes(18).toString('base64url');
export const newId = () => randomUUID().slice(0, 8);

const DEFAULT_SHOW = () => ({
  brand: {
    name: 'Iconnex World',
    blue: '#0047AF',
    tagline: 'Global Strategy · “Navigating Global Success”',
    socials: { facebook: 'Iconnex World', line: '', website: '' }
  },
  info: {
    topic: '',
    subtopic: '',
    brbMessage: '',
    waitingSlides: '',
    ticker: '',
    promoUrl: '',
    promoCaption: '',
    guestUrls: ['', '']
  },
  speakers: [
    { id: newId(), name: 'พิธีกร', role: 'Iconnex World' }
  ],
  partners: [],
  waitingClips: [],
  partnerMode: 'bar',
  partnerSpeed: 30,
  lowerThirdSeconds: 8,
  overlays: { logo: true, badge: true, partner: true, ticker: false, qr: false },
  talkSlots: 2,
  transition: 'wipe',
  audioFade: true,
  countdownMinutes: 5
});

const DEFAULT_STATION = () => ({
  httpPort: 7777,
  obs: { host: '127.0.0.1', port: 4455, password: '' },
  token: newToken(),
  overlayKey: newToken(),
  devices: { camera: '', screen: '', mics: ['default'] },
  mixerChannels: [],
  preferredNet: ''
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

export function removePartnerLogo(show, file) {
  if (!file || path.basename(file) !== file || show.partners.some((partner) => partner.logo === file)) return;
  fs.rm(path.join(PARTNER_DIR, file), { force: true }, () => {});
}

export class Store {
  constructor() {
    for (const d of [DATA_DIR, PARTNER_DIR, MUSIC_DIR, BRAND_DIR]) fs.mkdirSync(d, { recursive: true });
    this.showFile = path.join(DATA_DIR, 'show.json');
    this.stationFile = path.join(DATA_DIR, 'station.json');
    // First run starts empty; the demo template only loads via the explicit loadDemoShow action.
    const defaults = DEFAULT_SHOW();
    this.show = withDefaults(readJson(this.showFile, null), defaults);
    const minutes = Number(this.show.countdownMinutes);
    this.show.countdownMinutes = Number.isFinite(minutes) && minutes > 0 ? Math.min(120, Math.max(1, Math.round(minutes))) : defaults.countdownMinutes;
    const legacyClip = this.show.waitingClip;
    if (legacyClip?.file && !this.show.waitingClips.some((clip) => clip.file === legacyClip.file)) {
      this.show.waitingClips.unshift(legacyClip);
    }
    delete this.show.waitingClip;
    this.station = withDefaults(readJson(this.stationFile, null), DEFAULT_STATION());
    for (const key of ['token', 'overlayKey']) {
      if (typeof this.station[key] !== 'string' || !this.station[key].trim()) this.station[key] = newToken();
    }
    const port = Number(this.station.httpPort);
    this.station.httpPort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 7777;
  }

  loadDemoShow() {
    const demo = readJson(path.join(TEMPLATE_DIR, 'show.json'));
    const backup = path.join(DATA_DIR, 'show-before-template-' + newId() + '.json');
    const previous = this.show;
    writeAtomic(backup, previous);
    this.show = withDefaults(demo, DEFAULT_SHOW());
    try { this.saveShow(); }
    catch (error) { this.show = previous; throw error; }
  }

  saveShow() {
    writeAtomic(this.showFile, this.show);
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
