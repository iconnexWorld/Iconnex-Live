// Tiny PNG check for the camera probe: does the image hold any non-transparent pixel?
// A fully transparent image filters to all-zero bytes under every PNG filter, so the
// rows never need unfiltering: any non-zero data byte means there is a picture.
import zlib from 'node:zlib';

export function pngHasPicture(buf) {
  if (!buf || buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) return false;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const colorType = buf[25];
  if (!width || !height) return false;
  const parts = [];
  for (let at = 8; at + 8 <= buf.length;) {
    const len = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    if (type === 'IDAT') parts.push(buf.subarray(at + 8, at + 8 + len));
    if (type === 'IEND') break;
    at += 12 + len;
  }
  let data;
  try { data = zlib.inflateSync(Buffer.concat(parts)); } catch { return false; }
  // Without alpha (RGB) only an all-black frame reads as empty.
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!bpp) return true;
  const stride = 1 + width * bpp;
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * stride + 1, (y + 1) * stride);
    for (let i = 0; i < row.length; i++) if (row[i]) return true;
  }
  return false;
}

/** RGBA PNG, transparent except an anti-aliased white disc: the alpha mask for the circle camera. */
export function circleMaskPng(width, height, { x, y, w }) {
  const r = w / 2, cx = x + r, cy = y + r;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let py = Math.floor(y); py < Math.min(height, Math.ceil(y + w)); py++) {
    for (let px = Math.floor(x); px < Math.min(width, Math.ceil(x + w)); px++) {
      const a = Math.max(0, Math.min(1, r - Math.hypot(px + 0.5 - cx, py + 0.5 - cy) + 0.5));
      if (a) raw.writeUInt32BE((0xffffff00 | Math.round(a * 255)) >>> 0, py * stride + 1 + px * 4);
    }
  }
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
