// Fan-out of live state to panels (SSE) and overlays (WebSocket).
// Each client is { role, write(event, data), ping(), end() }.
export class Hub {
  constructor() {
    this.clients = new Set();
    this.snapshot = () => ({});
    this.timer = null;
    this.lastOverlayFrame = null;
    setInterval(() => {
      for (const c of this.clients) c.ping();
    }, 15000);
  }

  #register(client) {
    this.clients.add(client);
    client.write('state', this.snapshot(client.role));
    this.changed();
  }

  #drop(client) {
    if (this.clients.delete(client)) this.changed();
  }

  /** Server-Sent Events (Control Panel in normal browsers). */
  addSse(req, res, role) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('retry: 1500\n\n');
    // A phone that stopped reading (locked, off Wi-Fi) must not pile up data in memory: drop it, it reconnects.
    const put = (text) => {
      if (res.destroyed || res.writableEnded) return;
      if (res.writableLength > 2 * 1024 * 1024) res.destroy();
      else res.write(text);
    };
    const client = {
      role,
      write: (event, data) => put(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
      ping: () => put(': ping\n\n'),
      end: () => res.end()
    };
    res.once('close', () => this.#drop(client));
    this.#register(client);
  }

  /** WebSocket (overlays inside OBS). `conn` comes from ws.js. */
  addWs(conn, role) {
    const client = {
      role,
      write: (event, data) => conn.send(JSON.stringify({ event, data })),
      writeFrame: (frame) => conn.send(frame),
      ping: () => conn.ping(),
      end: () => conn.close()
    };
    conn.onclose = () => this.#drop(client);
    this.#register(client);
  }

  count(role) {
    let n = 0;
    for (const c of this.clients) if (!role || c.role === role) n++;
    return n;
  }

  /** Something in state changed: push a fresh snapshot soon (coalesced). */
  changed() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const cache = {};
      let overlayFrame;
      for (const c of this.clients) {
        const data = (cache[c.role] ??= this.snapshot(c.role));
        if (c.role === 'overlay' && c.writeFrame) {
          overlayFrame ??= JSON.stringify({ event: 'state', data });
          if (overlayFrame !== this.lastOverlayFrame) c.writeFrame(overlayFrame);
        } else {
          c.write('state', data);
        }
      }
      if (overlayFrame !== undefined) this.lastOverlayFrame = overlayFrame;
    }, 40);
  }

  send(event, data, role) {
    for (const c of this.clients) if (!role || c.role === role) c.write(event, data);
  }

  /** Drop panel connections (after a token reset). */
  kickPanels() {
    for (const c of this.clients) if (c.role === 'panel') c.end();
  }
}
