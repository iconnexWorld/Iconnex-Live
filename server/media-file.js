import fs from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

export async function serveMediaFile(req, res, location, type) {
  const info = await stat(location).catch(() => null);
  if (!info?.isFile() || !info.size) return false;

  const { size } = info;
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-cache', 'X-Content-Type-Options': 'nosniff' };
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
      res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + size }).end();
      return true;
    }
    headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
  }
  headers['Content-Length'] = end - start + 1;
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD') res.end();
  else await pipeline(fs.createReadStream(location, { start, end }), res).catch(() => {});
  return true;
}
