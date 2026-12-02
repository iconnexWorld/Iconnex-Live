// Tiny server-side WebSocket (RFC 6455), text frames only, no dependency.
// Used for overlays: OBS's embedded browser allows only 6 HTTP connections
// per host, so 7 overlays on SSE starve each other. WebSockets don't share that limit.
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

/** Complete the handshake and return a small connection object, or null. */
export function acceptWebSocket(req, socket, first = Buffer.alloc(0)) {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') {
    socket.destroy();
    return null;
  }
  const accept = createHash('sha1').update(key + GUID).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 15000);

  const conn = {
    open: true,
    onclose: null,
    send(text) {
      if (socket.writableLength > 2 * 1024 * 1024) return this.close();
      if (this.open) socket.write(frame(0x1, Buffer.from(text)));
    },
    ping() {
      if (this.open) socket.write(frame(0x9, Buffer.alloc(0)));
    },
    close() {
      if (!this.open) return;
      this.open = false;
      try { socket.end(frame(0x8, Buffer.alloc(0))); } catch {}
    }
  };

  // Read client frames just enough to answer ping/close (clients always mask).
  let buf = Buffer.alloc(0);
  const read = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (conn.open && buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const len = buf[1] & 0x7f;
      // This socket only receives control frames. Their payload fits in one short frame.
      if ((buf[0] & 0xf0) !== 0x80 || ![0x8, 0x9, 0xA].includes(opcode) || !(buf[1] & 0x80) || len > 125) {
        conn.close();
        return;
      }
      const total = 6 + len;
      if (buf.length < total) return;
      const mask = buf.subarray(2, 6);
      const payload = buf.subarray(6, total).map((b, i) => b ^ mask[i % 4]);
      buf = buf.subarray(total);
      if (opcode === 0x8) { conn.close(); return; }
      if (opcode === 0x9) socket.write(frame(0xA, payload));
    }
  };
  socket.on('data', read);
  let notified = false;
  const done = () => {
    conn.open = false;
    buf = Buffer.alloc(0);
    if (notified) return;
    notified = true;
    conn.onclose?.();
  };
  socket.on('close', done);
  socket.on('error', done);
  if (first.length) read(first);
  return conn;
}
