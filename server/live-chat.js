// Live chat poller for YouTube (Data API v3 or public InnerTube) and Facebook Graph API.
// Zero external dependencies: uses Node's built-in fetch.

const MAX_ITEMS = 60;
const MIN_POLL_MS = 2000;
const MAX_POLL_MS = 15000;
const FETCH_TIMEOUT_MS = 15000;
const YT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function redactSecrets(message) {
  return String(message || '').replace(/([?&](?:access_token|key)=)[^&\s]+/gi, '$1***');
}

function timedSignal(signal) {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function parseYouTubeId(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  if (/^[\w-]{11}$/.test(raw)) return raw;
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw);
    if (!/(^|\.)(youtube\.com|youtu\.be)$/i.test(u.hostname)) return null;
    if (u.hostname.endsWith('youtu.be')) {
      const id = u.pathname.split('/').filter(Boolean)[0];
      return id && /^[\w-]{11}$/.test(id) ? id : null;
    }
    const v = u.searchParams.get('v');
    if (v && /^[\w-]{11}$/.test(v)) return v;
    const m = /^\/(?:live|embed|shorts|video)\/([\w-]{11})(?:\/|$)/.exec(u.pathname);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export function parseFacebookVideoId(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  if (/^\d{5,30}$/.test(raw)) return raw;
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw);
    if (!/(^|\.)(facebook\.com|fb\.watch|fb\.com)$/i.test(u.hostname)) return null;
    const v = u.searchParams.get('v');
    if (v && /^\d{5,30}$/.test(v)) return v;
    const m = /\/(?:videos|live|reel|posts)(?:\/[^/]+)*\/(\d{5,30})(?:\/|$)/.exec(u.pathname);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

const cleanText = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);

export function extractYouTubeWatchData(html) {
  const text = String(html || '');
  const apiKey = /"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/.exec(text)?.[1] || '';
  const clientVersion = /"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/.exec(text)?.[1] || '2.20250101.00.00';
  const liveChat = /"liveChatRenderer"\s*:\s*\{[\s\S]{0,6000}?"continuation"\s*:\s*"([^"]+)"/.exec(text)?.[1]
    || /"reloadContinuationData"\s*:\s*\{\s*"continuation"\s*:\s*"([^"]+)"/.exec(text)?.[1]
    || '';
  if (!apiKey || !liveChat) return null;
  return { apiKey, clientVersion, continuation: liveChat };
}

export function parseYouTubeInnerTube(json) {
  const chat = json?.continuationContents?.liveChatContinuation;
  if (!chat) return { messages: [], continuation: '', pollMs: 4000, ended: true };
  let continuation = '';
  let pollMs = 4000;
  for (const c of chat.continuations || []) {
    const data = c.invalidationContinuationData || c.timedContinuationData || c.reloadContinuationData;
    if (data?.continuation) {
      continuation = data.continuation;
      if (Number.isFinite(data.timeoutMs)) pollMs = Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, data.timeoutMs));
      break;
    }
  }
  const messages = [];
  for (const act of chat.actions || []) {
    const r = act.addChatItemAction?.item?.liveChatTextMessageRenderer
      || act.addChatItemAction?.item?.liveChatPaidMessageRenderer;
    if (!r) continue;
    const text = cleanText((r.message?.runs || []).map((run) => run.text || run.emoji?.shortcuts?.[0] || '').join(''), 280);
    if (!text) continue;
    const name = cleanText(r.authorName?.simpleText || '', 60);
    const id = String(r.id || `${name}:${text}:${r.timestampUsec || Date.now()}`);
    const at = r.timestampUsec ? Math.round(Number(r.timestampUsec) / 1000) : Date.now();
    messages.push({ id, platform: 'youtube', name, text, at });
  }
  return { messages, continuation, pollMs, ended: !continuation };
}

export function parseYouTubeApi(json) {
  const messages = [];
  for (const item of json?.items || []) {
    const text = cleanText(item?.snippet?.displayMessage || item?.snippet?.textMessageDetails?.messageText || '', 280);
    if (!text) continue;
    const name = cleanText(item?.authorDetails?.displayName || '', 60);
    const id = String(item.id || `${name}:${text}`);
    const at = item?.snippet?.publishedAt ? Date.parse(item.snippet.publishedAt) || Date.now() : Date.now();
    messages.push({ id, platform: 'youtube', name, text, at });
  }
  const pollMs = Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, Number(json?.pollingIntervalMillis) || 3500));
  return { messages, nextPageToken: json?.nextPageToken || '', pollMs };
}

export function parseFacebookComments(json) {
  const messages = [];
  // Graph API returns newest first with order=reverse_chronological; reverse so push preserves chronological order.
  for (const item of [...(json?.data || [])].reverse()) {
    const text = cleanText(item?.message || '', 280);
    if (!text) continue;
    const name = cleanText(item?.from?.name || '', 60);
    const id = String(item.id || `${name}:${text}`);
    const at = item?.created_time ? Date.parse(item.created_time) || Date.now() : Date.now();
    messages.push({ id, platform: 'facebook', name, text, at });
  }
  return { messages };
}

export class LiveChat {
  constructor({ onChange = () => {}, fetch: fetchFn = globalThis.fetch } = {}) {
    this.onChange = onChange;
    this.fetch = fetchFn;
    this.state = { active: false, platform: null, source: '', status: 'idle', error: '', count: 0, items: [] };
    this.seen = new Set();
    this.timer = null;
    this.abort = null;
    this.runId = 0;
  }

  snapshot() {
    return { ...this.state, items: this.state.items.slice(0, MAX_ITEMS) };
  }

  emit(patch) {
    Object.assign(this.state, patch);
    this.onChange();
  }

  clear() {
    this.emit({ items: [], count: 0 });
  }

  stop() {
    this.runId++;
    clearTimeout(this.timer);
    this.timer = null;
    this.abort?.abort();
    this.abort = null;
    if (this.state.active || this.state.status !== 'idle') {
      this.emit({ active: false, status: 'idle', error: '' });
    }
  }

  pushMessages(messages) {
    let added = 0;
    for (const msg of messages) {
      if (this.seen.has(msg.id)) continue;
      this.seen.add(msg.id);
      if (this.seen.size > 2000) {
        const first = this.seen.values().next().value;
        this.seen.delete(first);
      }
      this.state.items.unshift(msg);
      added++;
    }
    if (this.state.items.length > MAX_ITEMS) this.state.items.length = MAX_ITEMS;
    if (added) this.state.count += added;
    return added;
  }

  async start({ platform, source, token = '' }) {
    if (platform !== 'youtube' && platform !== 'facebook') throw new Error('รองรับเฉพาะ YouTube หรือ Facebook');
    const id = platform === 'youtube' ? parseYouTubeId(source) : parseFacebookVideoId(source);
    if (!id) {
      throw new Error(platform === 'youtube'
        ? 'ลิงก์หรือ Video ID ของ YouTube ไม่ถูกต้อง'
        : 'ลิงก์หรือ Live Video ID ของ Facebook ไม่ถูกต้อง');
    }
    const cleanToken = String(token || '').trim();
    if (platform === 'facebook' && !cleanToken) {
      throw new Error('ใส่ Facebook Access Token ก่อนเชื่อมต่อแชต');
    }

    this.stop();
    const run = ++this.runId;
    this.seen.clear();
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.emit({ active: true, platform, source: id, status: 'connecting', error: '', count: 0, items: [] });

    try {
      const session = platform === 'youtube'
        ? await this.initYouTube(id, cleanToken, signal)
        : { kind: 'facebook', videoId: id, token: cleanToken };
      if (run !== this.runId) return false;
      this.emit({ status: 'connected', error: '' });
      this.schedule(run, session, 0);
      return true;
    } catch (error) {
      if (run !== this.runId || signal.aborted) return false;
      const msg = redactSecrets(error.message || 'เชื่อมต่อแชตไม่สำเร็จ');
      this.emit({ active: false, status: 'error', error: msg });
      throw new Error(msg);
    }
  }

  async fetchJson(url, opts = {}) {
    const res = await this.fetch(url, { ...opts, signal: timedSignal(opts.signal) });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const detail = redactSecrets(data?.error?.message || `HTTP ${res.status}`);
      throw new Error(detail);
    }
    return data;
  }

  async initYouTube(videoId, apiKey, signal) {
    if (apiKey) {
      const url = `https://www.googleapis.com/youtube/v3/videos?part=liveStreamingDetails&id=${encodeURIComponent(videoId)}&key=${encodeURIComponent(apiKey)}`;
      const data = await this.fetchJson(url, { signal });
      const chatId = data?.items?.[0]?.liveStreamingDetails?.activeLiveChatId;
      if (!chatId) throw new Error('ไม่พบแชตสดของวิดีโอ YouTube นี้ (อาจยังไม่เริ่มไลฟ์หรือปิดแชตไว้)');
      return { kind: 'yt-api', apiKey, chatId, nextPageToken: '' };
    }
    const res = await this.fetch(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`, {
      signal: timedSignal(signal),
      headers: { 'User-Agent': YT_USER_AGENT, 'Accept-Language': 'th,en;q=0.9' }
    });
    if (!res.ok) throw new Error(`เปิดหน้า YouTube ไม่ได้ (HTTP ${res.status})`);
    const html = await res.text();
    const watch = extractYouTubeWatchData(html);
    if (!watch) throw new Error('ไม่พบแชตสดของวิดีโอนี้ · ถ้าเป็นไลฟ์ส่วนตัวให้ใส่ YouTube API Key');
    return { kind: 'yt-web', ...watch };
  }

  schedule(run, session, delay) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.poll(run, session), delay);
  }

  async poll(run, session) {
    if (run !== this.runId || !this.state.active) return;
    const signal = this.abort?.signal;
    let nextMs = 3500;
    try {
      let messages = [];
      if (session.kind === 'yt-api') {
        const qs = new URLSearchParams({ liveChatId: session.chatId, part: 'snippet,authorDetails', key: session.apiKey });
        if (session.nextPageToken) qs.set('pageToken', session.nextPageToken);
        const data = await this.fetchJson(`https://www.googleapis.com/youtube/v3/liveChat/messages?${qs}`, { signal });
        const parsed = parseYouTubeApi(data);
        if (data?.offlineAt || !parsed.nextPageToken) {
          if (run === this.runId) {
            this.pushMessages(parsed.messages);
            this.emit({ active: false, status: 'idle', error: 'แชตสดจบลงแล้ว' });
          }
          return;
        }
        session.nextPageToken = parsed.nextPageToken;
        nextMs = parsed.pollMs;
        messages = parsed.messages;
      } else if (session.kind === 'yt-web') {
        const data = await this.fetchJson(`https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key=${encodeURIComponent(session.apiKey)}`, {
          method: 'POST',
          signal,
          headers: { 'Content-Type': 'application/json', 'User-Agent': YT_USER_AGENT },
          body: JSON.stringify({
            context: { client: { clientName: 'WEB', clientVersion: session.clientVersion } },
            continuation: session.continuation
          })
        });
        const parsed = parseYouTubeInnerTube(data);
        if (parsed.ended) {
          if (run === this.runId) this.emit({ active: false, status: 'idle', error: 'แชตสดจบลงแล้ว' });
          return;
        }
        session.continuation = parsed.continuation;
        nextMs = parsed.pollMs;
        messages = parsed.messages;
      } else if (session.kind === 'facebook') {
        const qs = new URLSearchParams({
          fields: 'id,from{name},message,created_time',
          order: 'reverse_chronological',
          live_filter: 'stream',
          limit: '25'
        });
        const data = await this.fetchJson(`https://graph.facebook.com/v21.0/${encodeURIComponent(session.videoId)}/comments?${qs}`, {
          signal,
          headers: { Authorization: `Bearer ${session.token}` }
        });
        messages = parseFacebookComments(data).messages;
        nextMs = 3000;
      }
      if (run !== this.runId) return;
      const added = this.pushMessages(messages);
      if (added || this.state.error || this.state.status !== 'connected') {
        this.emit({ status: 'connected', error: '' });
      }
      this.schedule(run, session, nextMs);
    } catch (error) {
      if (run !== this.runId || signal?.aborted) return;
      this.emit({ status: 'error', error: redactSecrets(error.message || 'ดึงแชตไม่สำเร็จ · กำลังลองใหม่') });
      this.schedule(run, session, 6000);
    }
  }
}
