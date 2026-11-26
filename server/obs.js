// Minimal obs-websocket v5 client on Node's built-in WebSocket (Node 22+).
// One instance per Station. Reconnects on its own; callers just `call()`.
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

const OP = { Hello: 0, Identify: 1, Identified: 2, Reidentify: 3, Event: 5, Request: 6, RequestResponse: 7 };
// All normal events + InputVolumeMeters (high-volume, opt-in).
const EVENT_SUBS = 2047 | (1 << 16);

const sha256b64 = (s) => createHash('sha256').update(s).digest('base64');

export class ObsClient extends EventEmitter {
  constructor() {
    super();
    this.ws = null;
    this.status = { connected: false, connecting: false, error: null, version: null };
    this.pending = new Map();
    this.config = null;
    this.retryTimer = null;
    this.connectTimer = null;
    this.retryDelay = 1000;
  }

  /** Connect (or reconnect) with new settings. Keeps retrying until stop(). */
  connect(config) {
    this.config = { host: config.host || '127.0.0.1', port: Number(config.port) || 4455, password: config.password || '' };
    this.retryDelay = 1000;
    this.#open();
  }

  stop() {
    this.config = null;
    clearTimeout(this.retryTimer);
    const wasConnected = this.status.connected;
    this.#detach();
    this.#setStatus({ connected: false, connecting: false, error: null, version: null });
    if (wasConnected) this.emit('disconnected');
  }

  #setStatus(patch) {
    this.status = { ...this.status, ...patch };
    this.emit('status', this.status);
  }

  #open() {
    clearTimeout(this.retryTimer);
    if (!this.config) return;
    const wasConnected = this.status.connected;
    this.#detach();
    const { host, port } = this.config;
    this.#setStatus({ connected: false, connecting: true, error: null, version: null });
    if (wasConnected) this.emit('disconnected');
    const authority = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    let ws;
    try {
      ws = new WebSocket(`ws://${authority}:${port}`, 'obswebsocket.json');
    } catch (e) {
      this.#fail(e.message);
      return;
    }
    this.ws = ws;
    this.connectTimer = setTimeout(() => {
      if (this.ws !== ws || this.status.connected) return;
      this.#detach();
      this.#fail(`OBS ที่ ${host}:${port} ไม่ตอบกลับตอนเชื่อมต่อ`);
    }, 8000);
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString()); }
      catch { return; }
      if (msg?.d) this.#onMessage(msg, ws);
    };
    ws.onerror = () => {};
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      const wasConnected = this.status.connected;
      this.#detach(false);
      let error = this.status.error;
      if (ev.code === 4009) error = 'รหัสผ่าน OBS WebSocket ไม่ถูกต้อง';
      else if (!wasConnected && !error) error = `ต่อ OBS ที่ ${host}:${port} ไม่ได้ (เปิด OBS และเปิด WebSocket Server แล้วหรือยัง)`;
      this.#setStatus({ connected: false, connecting: false, error, version: null });
      if (wasConnected) this.emit('disconnected');
      this.#scheduleRetry(ev.code === 4009 ? 10000 : undefined);
    };
  }

  #detach(close = true) {
    clearTimeout(this.connectTimer);
    const socket = this.ws;
    this.ws = null;
    for (const { reject } of this.pending.values()) reject(new Error('OBS disconnected'));
    this.pending.clear();
    if (close && socket) try { socket.close(); } catch {}
  }

  #fail(msg) {
    this.#setStatus({ connected: false, connecting: false, error: msg });
    this.#scheduleRetry();
  }

  #scheduleRetry(delay) {
    if (!this.config) return;
    clearTimeout(this.retryTimer);
    const d = delay ?? this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, 8000);
    this.retryTimer = setTimeout(() => this.#open(), d);
  }

  #send(op, d) {
    this.ws?.send(JSON.stringify({ op, d }));
  }

  #onMessage(msg, ws) {
    const { op, d } = msg;
    if (op === OP.Hello) {
      const identify = { rpcVersion: 1, eventSubscriptions: EVENT_SUBS };
      if (d.authentication) {
        const { challenge, salt } = d.authentication;
        identify.authentication = sha256b64(sha256b64(this.config.password + salt) + challenge);
      }
      this.#send(OP.Identify, identify);
    } else if (op === OP.Identified) {
      clearTimeout(this.connectTimer);
      this.retryDelay = 1000;
      this.#setStatus({ connected: true, connecting: false, error: null });
      this.call('GetVersion').then((v) => {
        if (this.ws !== ws) return;
        this.#setStatus({ version: { obs: v.obsVersion, ws: v.obsWebSocketVersion, platform: v.platform } });
        this.emit('connected', v);
      }).catch(() => { if (this.ws === ws) this.emit('connected', null); });
    } else if (op === OP.Event) {
      this.emit('event', d.eventType, d.eventData || {});
    } else if (op === OP.RequestResponse) {
      const p = this.pending.get(d.requestId);
      if (!p) return;
      this.pending.delete(d.requestId);
      if (d.requestStatus.result) p.resolve(d.responseData || {});
      else {
        const err = new Error(`${d.requestType}: ${d.requestStatus.comment || 'code ' + d.requestStatus.code}`);
        err.code = d.requestStatus.code;
        p.reject(err);
      }
    }
  }

  /** Send one request; resolves with responseData. */
  call(requestType, requestData, timeoutMs = 15000) {
    if (!this.status.connected || !this.ws) return Promise.reject(new Error('ยังไม่ได้เชื่อมต่อ OBS'));
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`${requestType}: OBS ไม่ตอบกลับ`));
      }, timeoutMs);
      this.pending.set(requestId, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      try {
        this.#send(OP.Request, { requestType, requestId, requestData });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(error);
      }
    });
  }
}
