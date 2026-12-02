// Scene + source names and the pixel geometry shared with the overlays.
// If you move a frame here, move it in public/overlay/overlay.css too.

export const COLLECTION = 'Iconnex Live';

// In show order: the panel grid, its 1–7 shortcuts and new OBS installs follow this list.
export const SCENES = [
  { id: 'waiting', obs: 'IX · Waiting', th: 'รอเริ่มรายการ', en: 'Waiting' },
  { id: 'starting', obs: 'IX · Starting Soon', th: 'เริ่มเร็วๆ นี้', en: 'Starting Soon' },
  { id: 'main', obs: 'IX · Main', th: 'หลัก', en: 'Main' },
  { id: 'talk', obs: 'IX · Talk', th: 'สนทนา', en: 'Talk' },
  { id: 'presentation', obs: 'IX · Presentation', th: 'นำเสนอ', en: 'Presentation' },
  { id: 'brb', obs: 'IX · BRB', th: 'พักสักครู่', en: 'BRB' },
  { id: 'ending', obs: 'IX · Ending', th: 'จบไลฟ์', en: 'Ending' }
];

export const sceneById = (id) => SCENES.find((s) => s.id === id);
export const sceneByObsName = (name) => SCENES.find((s) => s.obs === name);

export const BOOTH_DECKS = ['A', 'B'].map((deck) => ({
  id: `booth-${deck.toLowerCase()}`, obs: `IX · Booth ${deck}`, input: `IX Booth Clip ${deck}`
}));
// One Browser Source shared by both deck scenes, so its graphics stay put across a deck switch.
export const BOOTH_OVERLAY = 'IX Overlay · Booth';
// Venue screen: its own scene, never put on Program, shown on a monitor through an OBS projector.
export const BOOTH_SCREEN = { obs: 'IX · Booth Screen', input: 'IX Booth Screen' };
// Instant replay: dedicated scene prepared on demand when playing a saved OBS Replay Buffer clip.
export const REPLAY_SCENE = { id: 'replay', obs: 'IX · Replay', input: 'IX Replay Clip', overlay: 'IX Overlay · Replay' };

export const SRC = {
  music: 'IX Music',
  sharedMusic: 'IX Music · Shared',
  transition: 'IX Transition',
  overlay: (id) => `IX Overlay · ${sceneById(id).en}`
};

export const FORMATS = {
  '16:9': { w: 1920, h: 1080 },
  '9:16': { w: 1080, h: 1920 }
};
export const normalizeFormat = (format) => (format === '9:16' ? '9:16' : '16:9');
export const canvasFor = (format) => FORMATS[normalizeFormat(format)];
export const fullFrameFor = (format) => ({ x: 0, y: 0, ...canvasFor(format) });

export const CANVAS = FORMATS['16:9'];
export const FULL_FRAME = fullFrameFor('16:9');

export const MUSIC_SLOTS = {
  waiting: { label: 'Waiting / เริ่มเร็ว ๆ นี้', input: 'IX Music · Waiting', scenes: ['waiting', 'starting'], loop: true },
  brb: { label: 'พักสักครู่', input: 'IX Music · BRB', scenes: ['brb'], loop: true },
  ending: { label: 'จบรายการ', input: 'IX Music · Ending', scenes: ['ending'], loop: false }
};

export const MUSIC_SCENE_IDS = new Set(Object.values(MUSIC_SLOTS).flatMap(({ scenes }) => scenes));

// Talk: in 16:9 frames live in a 1760×800 box at (80,136); in 9:16 they stack vertically
// inside 1080×1920 leaving room for the top header and bottom dock/safe margin.
export const FRAME_BORDER = 8;
export function talkFrames(n, format = '16:9') {
  if (normalizeFormat(format) === '9:16') {
    if (n === 1) return [{ x: 60, y: 260, w: 960, h: 1180 }];
    if (n === 2) return [{ x: 60, y: 250, w: 960, h: 540 }, { x: 60, y: 840, w: 960, h: 540 }];
    if (n === 3) return [{ x: 60, y: 240, w: 960, h: 540 }, { x: 60, y: 830, w: 468, h: 520 }, { x: 552, y: 830, w: 468, h: 520 }];
    return [0, 1, 2, 3].map((i) => ({ x: 60 + (i % 2) * 492, y: 240 + Math.floor(i / 2) * 570, w: 468, h: 520 }));
  }
  if (n === 3) {
    const big = { x: 80, y: 255, w: 1000, h: 562 };
    return [big, { x: 1102, y: 255, w: 480, h: 270 }, { x: 1102, y: 547, w: 480, h: 270 }];
  }
  if (n === 4) {
    const w = 690, h = 388, gap = 24;
    return [0, 1, 2, 3].map((i) => ({ x: 80 + (i % 2) * (w + gap), y: 136 + Math.floor(i / 2) * (h + gap), w, h }));
  }
  const { w, gap } = n === 1 ? { w: 1240, gap: 0 } : { w: 860, gap: 40 };
  const count = n === 1 ? 1 : 2;
  const h = (w * 9) / 16;
  const total = w * count + gap * (count - 1);
  const x0 = 80 + (1760 - total) / 2;
  const y = 136 + (800 - h) / 2;
  return Array.from({ length: count }, (_, i) => ({ x: x0 + i * (w + gap), y, w, h }));
}

// Presentation (split): screen frame + camera frame (side-by-side in 16:9, stacked in 9:16).
export const PRESENTATION = {
  screen: { x: 40, y: 40, w: 1360, h: 765 },
  camera: { x: 1440, y: 120, w: 440, h: 550 }
};
export const PRESENTATION_PORTRAIT = {
  screen: { x: 40, y: 220, w: 1000, h: 562 },
  camera: { x: 140, y: 830, w: 800, h: 620 }
};
export const presentationFor = (format = '16:9') => (normalizeFormat(format) === '9:16' ? PRESENTATION_PORTRAIT : PRESENTATION);

// Presentation (full): the screen fills the canvas; the camera is a circle bottom-right,
// high enough to clear the tallest dock (Partner 76 + Ticker 52) with its name plate.
// OBS shows it through a nested scene with an alpha mask (server/png.js draws the mask).
export const PRES_FULL = { camera: { x: 1560, y: 596, w: 320, h: 320 } };
export const PRES_FULL_PORTRAIT = { camera: { x: 740, y: 1240, w: 280, h: 280 } };
export const presFullFor = (format = '16:9') => (normalizeFormat(format) === '9:16' ? PRES_FULL_PORTRAIT : PRES_FULL);
export const PRES_CAM_SCENE = 'IX · Presentation Camera';

export const inner = (f) => ({ x: f.x + FRAME_BORDER, y: f.y + FRAME_BORDER, w: f.w - FRAME_BORDER * 2, h: f.h - FRAME_BORDER * 2 });
