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
