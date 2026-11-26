// Scene + source names and the pixel geometry shared with the overlays.
// If you move a frame here, move it in public/overlay/overlay.css too.

export const COLLECTION = 'Iconnex Live';

export const SCENES = [
  { id: 'starting', obs: 'IX · Starting Soon', th: 'เริ่มเร็วๆ นี้', en: 'Starting Soon' },
  { id: 'main', obs: 'IX · Main', th: 'หลัก', en: 'Main' },
  { id: 'talk', obs: 'IX · Talk', th: 'สนทนา', en: 'Talk' },
  { id: 'presentation', obs: 'IX · Presentation', th: 'นำเสนอ', en: 'Presentation' },
  { id: 'brb', obs: 'IX · BRB', th: 'พักสักครู่', en: 'BRB' },
  { id: 'ending', obs: 'IX · Ending', th: 'จบไลฟ์', en: 'Ending' },
  { id: 'waiting', obs: 'IX · Waiting', th: 'รอเริ่มรายการ', en: 'Waiting' }
];

export const sceneById = (id) => SCENES.find((s) => s.id === id);
export const sceneByObsName = (name) => SCENES.find((s) => s.obs === name);

export const SRC = {
  camera: 'IX Camera',
  screen: 'IX Screen',
  guest2: 'IX Guest 2',
  guest3: 'IX Guest 3',
  music: 'IX Music',
  transition: 'IX Transition',
  overlay: (id) => `IX Overlay · ${sceneById(id).en}`,
  mic: (i) => `IX Mic ${i + 1}`
};

export const CANVAS = { w: 1920, h: 1080 };

// Talk: frames live in a 1760×800 box at (80,136), centred, 16:9 each.
// Each frame has an 8px white border; video sits inside the border.
const TALK_BOX = { x: 80, y: 136, w: 1760, h: 800 };
const TALK = { 1: { w: 1240, gap: 0 }, 2: { w: 860, gap: 40 }, 3: { w: 565, gap: 24 } };
export const FRAME_BORDER = 8;

export function talkFrames(n) {
  const { w, gap } = TALK[n] || TALK[2];
  const h = (w * 9) / 16;
  const total = w * n + gap * (n - 1);
  const x0 = TALK_BOX.x + (TALK_BOX.w - total) / 2;
  const y = TALK_BOX.y + (TALK_BOX.h - h) / 2;
  return Array.from({ length: n }, (_, i) => ({ x: x0 + i * (w + gap), y, w, h }));
}

// Presentation (split): screen frame + 4:5 camera frame on the right.
export const PRESENTATION = {
  screen: { x: 40, y: 40, w: 1360, h: 765 },
  camera: { x: 1440, y: 120, w: 440, h: 550 }
};

export const inner = (f) => ({ x: f.x + FRAME_BORDER, y: f.y + FRAME_BORDER, w: f.w - FRAME_BORDER * 2, h: f.h - FRAME_BORDER * 2 });
