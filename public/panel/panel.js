// Iconnex Live Control Panel. Plain JS, no build step.
// State comes from the server over SSE; every button sends one action.
(() => {
  // ---------- token ----------
  const params = new URLSearchParams(location.search);
  if (params.get('t')) {
    localStorage.setItem('ix-token', params.get('t'));
    params.delete('t');
    history.replaceState(null, '', location.pathname + (params.toString() ? '?' + params : '') + location.hash);
  }
  let TOKEN = localStorage.getItem('ix-token') || '';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const body = document.body;

  // ---------- state ----------
  let S = null;
  let levels = {};
  let lastLevelFrame = 0;
  const mixerPeaks = new Map();
  const mixerFaders = new Map();
  const mixerOptions = new Set();
  const mixerColors = { '': 'อัตโนมัติ', blue: 'น้ำเงิน', teal: 'เขียวมิ้นต์', amber: 'อำพัน', violet: 'ม่วง', rose: 'ชมพู', slate: 'เทาฟ้า' };
  const monitoring = {
    OBS_MONITORING_TYPE_NONE: 'ปิดการฟังใน OBS',
    OBS_MONITORING_TYPE_MONITOR_ONLY: 'ฟังใน OBS เท่านั้น',
    OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT: 'ฟังใน OBS และส่งออก'
  };
  const gainText = (db) => db == null ? '−∞ dB' : `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
  const startView = location.hash.slice(1);
  const startTab = ['info', 'partner', 'settings'].includes(startView) ? startView : 'live';
  const ui = {
    tab: startTab, tool: 'lt', ptab: startView === 'mixer' ? 'audio' : startTab === 'live' ? 'scene' : 'more',
    editingSpeaker: null, openCompanies: new Set(), pairing: null, pairNet: 0, devices: null, preflight: null,
    holding: null, waitingClipProgress: '', packageProgress: '', shuttingDown: false, sceneOptions: false, qrDraft: null, qrSaving: false
  };

  // ---------- api ----------
  async function api(path, opts = {}) {
    let res;
    try {
      res = await fetch(path, { ...opts, headers: { 'x-ix-token': TOKEN, ...(opts.body && !(opts.body instanceof Blob) ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) } });
    } catch {
      throw new Error('ติดต่อโปรแกรม Iconnex Live ไม่ได้ · ตรวจว่าหน้าต่างดำบนเครื่อง OBS ยังเปิดอยู่ และต่อ Wi‑Fi วงเดียวกัน');
    }
    if (res.status === 401) { lock(); throw new Error('ต้องสแกน Pairing QR ใหม่'); }
    const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
    if (!res.ok) throw new Error(data?.error || `ผิดพลาด (${res.status})`);
    return data;
  }
  // Optimistic UI: every press changes the screen immediately; the server's state
  // confirms it a moment later. Until then the change is re-applied on each update.
  let ops = [];
  function optimistic(type, p) {
    const now = Date.now();
    switch (type) {
      case 'scene':
        if (S.live.studio) return { apply: (s) => { s.live.preview = p.id; }, done: (s) => s.live.preview === p.id };
        return { scene: p.id, apply() {}, done: (s) => s.live.program === p.id };
      case 'overlay': return { apply: (s) => { s.show.overlays[p.key] = p.on; }, done: (s) => s.show.overlays[p.key] === p.on };
      case 'mute': {
        const f = (s) => s.live.audio.find((a) => a.name === p.input);
        return { apply: (s) => { if (f(s)) f(s).muted = p.muted; }, done: (s) => !f(s) || f(s).muted === p.muted };
      }
      case 'volume': {
        const channel = (s) => s.live.audio.find((a) => a.name === p.input);
        return { key: `volume:${p.input}`, apply: (s) => { const a = channel(s); if (a) a.volumeDb = p.db; }, done: (s) => Math.abs((channel(s)?.volumeDb ?? -Infinity) - p.db) < 0.05 };
      }
      case 'audioMonitoring': {
        const channel = (s) => s.live.audio.find((a) => a.name === p.input);
        return { apply: (s) => { const a = channel(s); if (a) a.monitorType = p.monitorType; }, done: (s) => channel(s)?.monitorType === p.monitorType };
      }
      case 'lowerThird': {
        const until = p.speakerId ? now + Math.max(3, S.show.lowerThirdSeconds) * 1000 : 0;
        return { apply: (s) => { s.live.lowerThird = { speakerId: p.speakerId, until }; }, done: (s) => s.live.lowerThird.speakerId === p.speakerId };
      }
      case 'transition': return { apply: (s) => { s.show.transition = p.kind; }, done: (s) => s.show.transition === p.kind };
      case 'audioFade': return { apply: (s) => { s.show.audioFade = p.on; }, done: (s) => s.show.audioFade === p.on };
      case 'studio': return { apply: (s) => { s.live.studio = p.on; }, done: (s) => s.live.studio === p.on };
      case 'camera': return {
        apply: (s) => { s.show.activeCamera = p.id; const cam = s.station.devices.cameras.find((c) => c.id === p.id); if (cam && s.live.layout) s.live.layout.camera = { id: cam.id, obs: cam.obs }; },
        done: (s) => s.live.layout?.camera?.id === p.id
      };
      case 'talk': {
        if (p.count == null) return null;
        return {
          apply: (s) => {
            s.show.talk.count = p.count;
            const t = s.live.layout.talk;
            while (t.length < p.count) t.push({ kind: null, id: null, obs: null, name: '', speakerId: null });
            t.length = p.count;
          },
          done: (s) => s.live.layout.talk.length === p.count
        };
      }
      case 'partnerMode': return { apply: (s) => { s.show.partnerMode = p.mode; }, done: (s) => s.show.partnerMode === p.mode };
      case 'presLayout': return { apply: (s) => { s.show.presLayout = p.mode; }, done: (s) => s.show.presLayout === p.mode };
      case 'safe': {
        const back = S.live.safe.prevScene;
        return {
          scene: p.on ? 'brb' : back,
          apply: (s) => {
            s.live.safe.active = p.on;
            if (p.on) for (const a of s.live.audio) if (a.microphone || a.name.startsWith('IX Mic ')) a.muted = true;
          },
          done: (s) => s.live.safe.active === p.on && (!p.on || s.live.program === 'brb')
        };
      }
      case 'partnerUpdate': {
        if (p.on == null && p.tier == null) return null;
        const f = (s) => s.show.partners.find((x) => x.id === p.id) || {};
        return { apply: (s) => { if (p.on != null) f(s).on = p.on; if (p.tier) f(s).tier = p.tier; }, done: (s) => (p.on == null || f(s).on === p.on) && (!p.tier || f(s).tier === p.tier) };
      }
      case 'countdown': {
        const min = p.minutes != null ? Math.min(120, Math.max(1, Math.round(p.minutes))) : null;
        const ends = p.run === true ? now + (min ?? S.show.countdownMinutes) * 60000 : p.run === false ? null : undefined;
        return {
          apply: (s) => { if (min != null) s.show.countdownMinutes = min; if (ends !== undefined) s.live.countdown = { endsAt: ends }; },
          done: (s) => (min == null || s.show.countdownMinutes === min) && (ends === undefined || !!s.live.countdown.endsAt === !!ends)
        };
      }
    }
    return null;
  }
  function settle() {
    ops = ops.filter((o) => Date.now() - o.at < 4000 && !o.done(S));
    for (const o of ops) o.apply(S);
  }
  async function act(type, payload = {}) {
    const op = S ? optimistic(type, payload) : null;
    if (op) {
      op.at = Date.now();
      if (op.key) ops = ops.filter((other) => other.key !== op.key);
      ops.push(op);
      op.apply(S);
      render();
    }
    try {
      return await api('/api/action', { method: 'POST', body: JSON.stringify({ type, ...payload }) });
    } catch (e) {
      toast(e.message, true);
      if (op) {
        ops = ops.filter((o) => o !== op);
        try { S = await api('/api/state'); settle(); } catch {}
        render();
      }
    }
  }
  let toastTimer;
  function toast(msg, err = false) {
    const t = $('toast');
    t.textContent = msg;
    t.className = 'toast' + (err ? ' err' : '');
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 3200);
  }
  function lock() {
    es?.close();
    $('app').hidden = true;
    $('locked').hidden = false;
  }

  // ---------- helpers ----------
  const IC = {
    starting: 'M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20zM12 6v6l4 2',
    main: 'M23 7l-7 5 7 5V7zM1 5h15v14H1z',
    talk: 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M9 3a4 4 0 1 0 0 8 4 4 0 1 0 0-8zM23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
    presentation: 'M2 3h20v14H2zM8 21h8M12 17v4',
    brb: 'M18 8h1a4 4 0 0 1 0 8h-1M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8zM6 1v3M10 1v3M14 1v3',
    ending: 'M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1zM4 22v-7',
    edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
    shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z',
    check: 'M20 6L9 17l-5-5',
    up: 'M18 15l-6-6-6 6', down: 'M6 9l6 6 6-6', trash: 'M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6'
  };
  const icon = (d, size = 22, sw = 1.8) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
  // Tiny schematic of each scene's layout, so tiles read at a glance.
  const THUMB = {
    starting: '<rect width="64" height="36" fill="#0047AF"/><rect x="6" y="9" width="30" height="3" rx="1.5" fill="#fff"/><rect x="6" y="15" width="22" height="3" rx="1.5" fill="#fff" opacity=".7"/><rect x="6" y="22" width="14" height="5" rx="1" fill="#fff"/><rect x="42" y="9" width="16" height="4" rx="1" fill="#fff" opacity=".35"/><rect x="42" y="15" width="16" height="4" rx="1" fill="#fff" opacity=".35"/><rect y="31" width="64" height="5" fill="#fff"/>',
    main: '<rect width="64" height="36" fill="#3A3A40"/><rect x="3" y="3" width="13" height="5" rx="1" fill="#0047AF"/><rect x="52" y="3" width="9" height="4" rx="1" fill="#fff"/><rect x="3" y="24" width="22" height="4" rx="1" fill="#fff"/><rect y="31" width="64" height="5" fill="#fff"/><rect y="31" width="12" height="5" fill="#0047AF"/>',
    talk: '<rect width="64" height="36" fill="#E6ECF5"/><rect x="4" y="3" width="12" height="4" rx="1" fill="#0047AF"/><rect x="4" y="11" width="27" height="16" rx="1.5" fill="#3A3A40" stroke="#fff"/><rect x="33" y="11" width="27" height="16" rx="1.5" fill="#3A3A40" stroke="#fff"/><rect y="31" width="64" height="5" fill="#fff"/>',
    presentation: '<rect width="64" height="36" fill="#E6ECF5"/><rect x="2" y="2" width="44" height="25" rx="1.5" fill="#fff" stroke="#C9D3E3"/><rect x="48" y="2" width="14" height="3" rx="1" fill="#0047AF"/><rect x="48" y="7" width="14" height="16" rx="1.5" fill="#3A3A40"/><rect y="31" width="64" height="5" fill="#fff"/>',
    brb: '<rect width="64" height="36" fill="#fff"/><rect x="6" y="9" width="12" height="2" rx="1" fill="#0047AF"/><rect x="6" y="14" width="24" height="5" rx="1" fill="#0A1F44"/><rect x="6" y="23" width="12" height="5" rx="1" fill="#0047AF"/><rect x="38" y="9" width="20" height="18" rx="2" fill="#fff" stroke="#C9D3E3"/><rect x="38" y="9" width="20" height="4" rx="1" fill="#0047AF"/>',
    ending: '<rect width="64" height="36" fill="#0047AF"/><circle cx="10" cy="10" r="4" fill="none" stroke="#fff" stroke-width="1.5"/><rect x="6" y="18" width="20" height="4" rx="1" fill="#fff"/><rect x="6" y="25" width="14" height="2" rx="1" fill="#fff" opacity=".6"/><rect x="34" y="5" width="26" height="26" rx="2" fill="#fff"/><rect x="38" y="10" width="8" height="6" rx="1" fill="#E6ECF5"/><rect x="48" y="10" width="8" height="6" rx="1" fill="#E6ECF5"/><rect x="38" y="19" width="8" height="6" rx="1" fill="#E6ECF5"/>',
    waiting: '<rect width="64" height="36" fill="#0047AF"/><circle cx="6" cy="6" r="2" fill="#fff"/><rect x="10" y="5" width="13" height="2" rx="1" fill="#fff"/><rect x="4" y="15" width="17" height="4" rx="1" fill="#fff"/><rect x="4" y="22" width="15" height="2" rx="1" fill="#fff" opacity=".65"/><rect x="25" y="8" width="35" height="24" rx="1.5" fill="#fff"/><path d="M29 13h10M29 19h25M29 23h19M29 28h16" stroke="#0047AF" stroke-width="1.5" stroke-linecap="round"/>'
  };
  const thumb = (id) => `<svg class="thumb" viewBox="0 0 64 36" aria-hidden="true">${THUMB[id] || ''}</svg>`;
  const sw = (on) => `<span class="switch ${on ? 'on' : ''}"></span>`;
  const sceneName = (id) => S.scenes.find((s) => s.id === id)?.th || S.live.programName || '—';
  const connected = () => !offline && S?.live.obs.connected;
  const ready = () => connected() && S.live.installed;

  /** Replace a container's HTML unless the user is typing inside it. */
  function paint(id, html) {
    const el = $(id);
    if (!el) return;
    const a = document.activeElement;
    if (a && el.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return;
    if (el._html === html) return;
    el._html = html;
    el.innerHTML = html;
  }

  // ---------- render ----------
  function render() {
    if (!S) return;
    body.dataset.tab = ui.tab;
    body.dataset.tool = ui.tool;
    body.dataset.ptab = ui.ptab;
    const L = S.live;

    const activeView = ui.tab === 'live' && ui.ptab === 'audio' ? 'mixer' : ui.tab;
    paint('nav', [['live', 'ควบคุมสด'], ['mixer', 'Mixer'], ['info', 'ข้อมูลไลฟ์'], ['partner', 'Partner'], ['settings', 'ตั้งค่า']]
      .map(([id, t]) => `<button class="${activeView === id ? 'on' : ''}" data-act="tab" data-v="${id}" ${activeView === id ? 'aria-current="page"' : ''}>${t}</button>`).join(''));
    paint('moreNav', [['info', 'ข้อมูลไลฟ์'], ['partner', 'Partner'], ['settings', 'ตั้งค่า']]
      .map(([id, t]) => `<button class="${ui.tab === id ? 'on' : ''}" data-act="tab" data-v="${id}">${t}</button>`).join(''));
    paint('phoneNav', [['scene', 'Scene'], ['audio', 'Mixer'], ['overlay', 'Overlay'], ['more', 'เพิ่มเติม']]
      .map(([id, t]) => `<button class="${ui.ptab === id ? 'on' : ''}" data-act="ptab" data-v="${id}">${t}</button>`).join(''));

    const ok = connected();
    paint('statusPill', ok
      ? `<i></i><span>OBS พร้อม</span><span class="sep opt">|</span><span class="opt">${L.stats.fps} fps${L.stats.drop ? ` · drop ${L.stats.drop}%` : ''}</span><span class="sep">|</span><span>${S.clients} เครื่อง</span>`
      : `<i class="bad"></i><span>OBS ไม่ได้เชื่อมต่อ</span>`);
    paint('phStatus', ok ? `<i></i>OBS เชื่อมต่อแล้ว` : `<i class="bad"></i>OBS ไม่ได้เชื่อมต่อ`);
    $('phTitle').textContent = ui.ptab === 'audio' ? 'Audio Mixer' : ui.ptab === 'more' ? { info: 'ข้อมูลไลฟ์', partner: 'Partner', settings: 'ตั้งค่า' }[ui.tab] || 'เพิ่มเติม' : 'ควบคุมสด';

    paint('recBtn', holdBtn('rec'));
    paint('liveBtn', holdBtn('live'));
    paint('liveBtnPhone', holdBtn('live', true));
    paint('phCard', `<span>สตรีม</span><b>${L.stream.active ? `On Air ${esc(L.stream.timecode)}` : 'Offline'}</b>${ui.ptab === 'scene' ? '' : `<span>Program · ${esc(sceneName(L.program))}</span>`}`);

    let banner = '';
    const go =(label) => (ui.tab === 'settings' ? '' : `<button class="btn" data-act="goto" data-v="settings">${label}</button>`);
    if (stopped) banner = '<div class="banner"><span class="t">ปิด Iconnex Live แล้ว เปิดโปรแกรมใหม่บนเครื่อง OBS เพื่อเชื่อมต่ออีกครั้ง</span></div>';
    else if (offline) banner = '<div class="banner"><span class="t">ขาดการเชื่อมต่อกับโปรแกรม Iconnex Live · กำลังเชื่อมต่อใหม่…</span></div>';
    else if (!ok) banner = `<div class="banner"><span class="t">ยังไม่ได้เชื่อมต่อ OBS ${L.obs.error ? '· ' + esc(L.obs.error) : ''}</span>${go('ไปที่ตั้งค่า')}</div>`;
    else if (!L.installed) banner = `<div class="banner"><span class="t">ยังไม่ได้ติดตั้ง Scene ของ Iconnex Live ใน OBS เครื่องนี้</span>${go('ติดตั้ง')}</div>`;
    else if (L.down?.length) {
      const lost = S.station.devices.cameras.filter((c) => L.down.includes(c.id)).map((c) => c.name).join(', ');
      banner = `<div class="banner bad" role="alert"><span class="t"><b>${esc(lost)} หลุด</b> · คนดูเห็นโลโก้แทนภาพ ตรวจสายกล้องหรือเปลี่ยนกล้อง</span>${go('ดูอุปกรณ์')}</div>`;
    }
    paint('banner', banner);

    renderScenes();
    renderQuickAudio();
    renderAudio();
    renderMonitor();
    const safeHtml = `<button class="safe ${L.safe.active ? 'on' : ''}" data-act="safe" ${ready() ? '' : 'disabled'}>${icon(IC.shield, 20, 2)}${L.safe.active ? 'ออกจาก Safe · กลับ Scene เดิม' : 'Safe · ตัดไปพัก และปิดไมค์ทั้งหมด'}</button>`;
    paint('secSafe', safeHtml);
    paint('phoneSafe', ui.ptab === 'more' ? '' : safeHtml);
    renderTools();
    renderInfo();
    updatePromoQr();
    renderPartners();
    renderSettings();
    applyLevels();
    // remaining-time bar: sync once per lower third, re-sync only if it drifts > 0.4s
    const until = S.live.lowerThird.until;
    for (const b of document.querySelectorAll('.ltbar')) {
      if (b._until && Math.abs(b._until - until) < 400) continue;
      b._until = until;
      const total = S.show.lowerThirdSeconds * 1000;
      b.style.animationDelay = `${-Math.max(0, total - Math.max(0, until - Date.now()))}ms`;
    }
  }

  function holdBtn(kind, phone = false) {
    const L = S.live;
    const holding = ui.holding === kind;
    if (kind === 'live') {
      const on = L.stream.active;
      const title = holding ? 'ค้างไว้…' : on ? (phone ? 'จบไลฟ์' : `ON AIR ${esc(L.stream.timecode)}`) : 'เริ่มไลฟ์';
      const hint = holding ? 'ปล่อยเพื่อยกเลิก' : on ? 'กดค้างเพื่อจบไลฟ์' : 'กดค้าง 1.5 วินาที';
      return `<button class="hold live ${on ? 'on' : ''} ${holding ? 'holding' : ''}" data-hold="live" ${connected() ? '' : 'disabled'}><span class="fill"></span>${on && !phone ? '<span class="pulse"></span>' : ''}<span class="txt"><b>${title}</b><small>${hint}</small></span></button>`;
    }
    const on = L.record.active;
    const title = on ? `REC ${esc(L.record.timecode)}` : 'อัดวิดีโอ';
    const hint = holding ? 'ปล่อยเพื่อยกเลิก' : on ? 'กดค้างเพื่อหยุด' : 'กดค้างเพื่อเริ่ม';
    return `<button class="hold rec ${on ? 'on' : ''} ${holding ? 'holding' : ''}" data-hold="rec" ${connected() ? '' : 'disabled'}><span class="fill"></span><span class="ic ${on ? 'sq' : ''}"></span><span class="txt"><b>${title}</b><small>${hint}</small></span></button>`;
  }

  function renderScenes() {
    const L = S.live;
    const dis = ready() ? '' : 'disabled';
    const trans = [['wipe', 'Logo Wipe'], ['fade', 'Fade'], ['cut', 'Cut']]
      .map(([id, t]) => `<button class="${S.show.transition === id ? 'on' : ''}" data-act="transition" data-v="${id}">${t}</button>`).join('');
    const audioFade = S.show.transition === 'fade'
      ? '<span class="small muted">เฟดเสียงตาม OBS</span>'
      : `<button class="toggle-btn" data-act="audioFade" aria-pressed="${S.show.audioFade}" ${dis}>เฟดเสียง ${sw(S.show.audioFade)}</button>`;
    const cdRun = L.countdown.endsAt && L.countdown.endsAt > Date.now();
    const meta = (id) => id === 'talk' ? `${L.layout?.talk.length || 1} กรอบ` : (id === 'starting' || id === 'brb') ? (cdRun ? 'กำลังนับ' : '') : '';
    const tiles = S.scenes.map((s, i) => {
      const isP = L.program === s.id;
      const isV = L.studio && L.preview === s.id && !isP;
      const pending = ops.some((o) => o.scene === s.id);
      const badge = pending && !isP ? 'กำลังสลับ' : isP ? 'PROGRAM' : isV ? 'PREVIEW' : '';
      const needsInstall = s.id === 'waiting' && !L.waitingInstalled;
      const m = needsInstall && ready() ? 'ติดตั้งในตั้งค่า' : meta(s.id);
      return `<button class="scene ${isP ? 'program' : ''} ${isV ? 'preview' : ''} ${pending ? 'pending' : ''}" data-act="scene" data-v="${s.id}" ${needsInstall ? 'disabled' : dis}>
        <span class="top">${thumb(s.id)}${badge ? `<span class="badge">${badge}</span>` : `<kbd class="opt">${i + 1}</kbd>`}</span>
        <span class="name"><b>${esc(s.th)}</b><span>${esc(s.en)}${m ? ` · ${m}` : ''}</span></span></button>`;
    }).join('');
    const take = L.studio ? `<div class="take-row"><span>เตรียมไว้: <b>${esc(L.preview ? sceneName(L.preview) : '—')}</b> · กด TAKE เพื่อขึ้นจอ</span><button data-act="take" ${dis}>TAKE</button></div>` : '';
    const sh = S.show;
    const left = cdRun ? Math.max(0, Math.round((L.countdown.endsAt - Date.now()) / 1000)) : sh.countdownMinutes * 60;
    const cdText = `${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`;
    const cdStrip = `<div class="cd-strip ${cdRun ? 'run' : ''}"><div class="t"><b>นับถอยหลัง</b><span>${cdRun ? 'กำลังนับบนจอ' : 'ขึ้นจอใน เริ่มเร็วๆ นี้ และ พักสักครู่'}</span></div>
      <div class="cd"><button class="step" data-act="cd" data-v="-1" aria-label="ลด 1 นาที" ${cdRun ? 'disabled' : ''}>−</button><span class="val" data-cd>${cdText}</span><button class="step" data-act="cd" data-v="1" aria-label="เพิ่ม 1 นาที" ${cdRun ? 'disabled' : ''}>+</button></div>
      <button class="btn ${cdRun ? 'ghost' : ''}" data-act="cdRun">${cdRun ? 'หยุดนับ' : 'เริ่มนับ'}</button></div>`;
    const { cameras, screens } = S.station.devices;
    const down = L.down || [];
    const pickRow = (title, sub, list, active, act) => `<div class="cam-row"><div class="t"><b>${title}</b><span>${sub}</span></div><div class="cam-btns">${list.map((d) => {
      const lost = act === 'camera' && down.includes(d.id);
      return `<button class="cam ${d.id === active ? 'on' : ''} ${lost ? 'down' : ''}" data-act="${act}" data-v="${d.id}" ${dis}><b>${esc(d.name)}</b>${lost ? '<small>ไม่มีภาพ</small>' : d.id === active ? '<small>ออกจออยู่</small>' : ''}</button>`;
    }).join('')}</div></div>`;
    const camStrip = cameras.length > 1 || screens.length > 1 ? `<div class="cam-strip">
      ${cameras.length > 1 ? pickRow('กล้อง', 'ตัดภาพทันที · หน้าหลักและนำเสนอ', cameras, L.layout?.camera?.id, 'camera') : ''}
      ${screens.length > 1 ? pickRow('จอแชร์', 'หน้านำเสนอ', screens, L.layout?.screen?.id, 'screen') : ''}</div>` : '';
    paint('sceneProgram', `<div class="scene-program" data-on-air="${L.stream.active}"><span>${L.stream.active ? 'กำลังออกอากาศ' : 'Program ใน OBS'}</span><b>${connected() ? esc(sceneName(L.program)) : 'ออฟไลน์'}</b></div>`);
    paint('sceneControls', `
      <div class="card-title"><div class="t"><b>Scene</b><span>${L.studio ? 'แตะเพื่อเตรียม แล้วกด TAKE' : 'แตะเพื่อขึ้นจอทันที'}<span class="opt"> · คีย์ลัด 1–${S.scenes.length}</span></span></div></div>
      <div class="scene-grid">${tiles}</div>${take}${camStrip}${cdStrip}
      <details class="scene-options" id="sceneOptions" ${ui.sceneOptions ? 'open' : ''}><summary>ตั้งค่าการสลับฉาก · ${esc({ wipe: 'Logo Wipe', fade: 'Fade', cut: 'Cut' }[sh.transition])}</summary>
        <div><div class="seg sm scene-transitions" role="group" aria-label="Transition">${trans}</div>${audioFade}
        <button class="toggle-btn" data-act="studio" ${dis}>Preview ก่อน ${sw(L.studio)}</button></div></details>`);
  }

  const mixerRow = (name) => $('secAudio').querySelector(`[data-channel="${CSS.escape(name)}"]`);
  const quickRow = (name) => $('quickAudio').querySelector(`[data-quick-channel="${CSS.escape(name)}"]`);

  function renderQuickAudio() {
    const microphones = S.live.audio.filter((channel) => channel.microphone && !channel.hidden);
    const rows = microphones.map(({ name, alias, label }) => `<div class="quick-track" data-quick-channel="${esc(name)}">
      <div class="quick-track-signal"><div><b>${esc(alias || label)}</b><span data-quick-reading>−∞ dBFS</span></div><div class="quick-meter" aria-hidden="true"><i></i></div></div>
      <button class="btn ghost" data-act="mute" data-v="${esc(name)}"></button></div>`).join('');
    paint('quickAudio', `<div class="quick-audio-heading"><b>ไมค์</b><button class="btn ghost" data-act="tab" data-v="mixer">เปิด Mixer</button></div>${rows || '<span class="small muted">ยังไม่พบช่องไมค์ใน OBS</span>'}`);
    for (const { name, alias, label, muted } of microphones) {
      const button = quickRow(name).querySelector('button');
      const action = muted ? 'เปิดเสียง' : 'ปิดเสียง';
      button.disabled = !connected();
      button.dataset.muted = muted ? '0' : '1';
      button.textContent = action;
      button.setAttribute('aria-label', `${action} ${alias || label}`);
    }
  }

  function showMixerGain(row, db) {
    const slider = row.querySelector('[data-volume]');
    const field = row.querySelector('[data-volume-number]');
    slider.value = db ?? -100;
    slider.setAttribute('aria-valuetext', gainText(db));
    if (field !== document.activeElement) field.value = db == null ? '' : db.toFixed(1);
    row.style.setProperty('--fader-fill', `${(Number(slider.value) + 100) / 126 * 100}%`);
  }

  function renderAudio() {
    const hiddenCount = S.live.audio.filter((a) => a.hidden).length;
    const list = S.live.audio.filter((a) => ui.showHidden || !a.hidden);
    const dis = connected() ? '' : 'disabled';
    const rows = list.map(({ name, monitorType, fx }) => `<article class="ch" data-channel="${esc(name)}">
      <header class="mixer-channel-head">
        <div class="mixer-track-name"><h3 data-track-title></h3><span data-track-source hidden></span></div>
        <span class="mixer-state" data-mixer-state></span>
      </header>
      <div class="mixer-signal">
        <div class="mixer-signal-head"><span>สัญญาณ L/R</span><span class="mixer-reading" data-reading>−∞ dBFS</span></div>
        <div class="mixer-meters" aria-hidden="true">
          ${['L', 'R'].map((side) => `<div class="mixer-meter-row"><span>${side}</span><div class="mixer-meter"><i></i><em></em></div></div>`).join('')}
          <div class="mixer-scale"><span>−60</span><span>−40</span><span>−20</span><span>0 dBFS</span></div>
        </div>
      </div>
      <div class="mixer-fader">
        <div class="mixer-fader-head"><span>ระดับเสียง</span><label class="mixer-value"><input type="number" min="-100" max="26" step="0.1" inputmode="decimal" placeholder="−∞" data-volume-number="${esc(name)}" ${dis}><span>dB</span></label></div>
        <div class="mixer-fader-row">
          <button type="button" data-act="volumeStep" data-v="${esc(name)}" data-step="-1" aria-label="ลด 1 เดซิเบล" title="ลด 1 dB" ${dis}>−</button>
          <input type="range" min="-100" max="26" step="0.1" data-volume="${esc(name)}" ${dis}>
          <button type="button" data-act="volumeStep" data-v="${esc(name)}" data-step="1" aria-label="เพิ่ม 1 เดซิเบล" title="เพิ่ม 1 dB" ${dis}>+</button>
        </div>
      </div>
      <div class="mixer-buttons"><button class="btn ghost mixer-mute" data-act="mute" data-v="${esc(name)}" ${dis}></button>
        ${monitorType ? `<button class="btn ghost mixer-monitor-btn" data-act="monitor" data-v="${esc(name)}" ${dis}>ฟังในหูฟัง</button>` : ''}
        <button class="btn ghost mixer-reset" data-act="volumeReset" data-v="${esc(name)}" title="คืนระดับเสียงเป็น 0 dB" ${dis}>0 dB</button></div>
      <details class="mixer-options" data-mixer-options="${esc(name)}">
        <summary>ตั้งค่าช่อง</summary>
        <form data-mixer-settings="${esc(name)}">
          <label class="field"><span>ชื่อแสดงใน Panel</span><input type="text" name="alias" maxlength="60" ${dis}></label>
          <fieldset><legend>สีประจำช่อง</legend><div class="mixer-colors">${Object.entries(mixerColors).map(([color, t]) => `<label title="${t}"><input type="radio" name="color" value="${color}" aria-label="${t}" ${dis}><span data-swatch="${color}">${color ? '' : 'Auto'}</span></label>`).join('')}</div></fieldset>
          <button class="btn sm" type="submit" ${dis}>บันทึกชื่อและสี</button>
        </form>
        ${fx ? `<div class="mixer-fx">
          <label class="field"><span>Gain · ขยายเสียงไมค์ <output data-fx-gain-out></output></span><input type="range" min="-30" max="30" step="1" data-fx-gain="${esc(name)}" ${dis}></label>
          <button type="button" class="toggle-btn" data-act="fxNoise" data-v="${esc(name)}" ${dis}>ตัดเสียงรบกวน <span class="switch"></span></button>
          <div class="field"><span>Compressor · เกลี่ยเสียงดังเบา</span><div class="seg sm fx-comp">${[['off', 'ปิด'], ['speech', 'พูด'], ['strong', 'ดัง']].map(([mode, t]) => `<button type="button" data-act="fxComp" data-v="${esc(name)}" data-mode="${mode}" ${dis}>${t}</button>`).join('')}</div></div>
          <label class="field"><span>ชดเชยเสียงช้ากว่าภาพ (ms)</span><input type="number" min="0" max="2000" step="10" inputmode="numeric" data-fx-sync="${esc(name)}" ${dis}></label>
        </div>` : ''}
        <button type="button" class="btn sm ghost" data-act="mixHide" data-v="${esc(name)}" ${dis}></button>
      </details>
    </article>`).join('');
    const empty = connected() ? 'ยังไม่พบแชนเนลเสียงใน OBS' : 'เชื่อมต่อ OBS เพื่อควบคุมเสียง';
    const hiddenBtn = hiddenCount ? `<button class="btn sm ghost" data-act="showHidden">${ui.showHidden ? 'ซ่อนช่องที่ซ่อนไว้' : `แสดงช่องที่ซ่อน (${hiddenCount})`}</button>` : '';
    paint('secAudio', `<div class="card-title mixer-title"><div class="t"><h2>Audio Mixer</h2><span>${connected() ? `${list.length} ช่องเสียงจาก OBS` : 'การเชื่อมต่อ OBS หยุดอยู่'}</span></div>${hiddenBtn}</div>${rows ? `<div class="audio-grid">${rows}</div>` : `<div class="empty">${empty}</div>`}`);
    for (const channel of list) {
      const row = mixerRow(channel.name);
      if (!row) continue;
      const title = channel.alias || channel.label;
      const activeColor = channel.color || channel.defaultColor || 'slate';
      row.dataset.color = activeColor;
      row.setAttribute('aria-label', title);
      row.querySelector('[data-track-title]').textContent = title;
      const source = row.querySelector('[data-track-source]');
      source.textContent = channel.name;
      source.hidden = title === channel.name;
      row.querySelector('[data-volume]').setAttribute('aria-label', `ระดับเสียง ${title}`);
      row.querySelector('[data-volume-number]').setAttribute('aria-label', `กรอกระดับเสียง ${title} เป็นเดซิเบล`);
      showMixerGain(row, mixerFaders.get(channel.name)?.db ?? channel.volumeDb);
      const details = row.querySelector('[data-mixer-options]');
      if (!details.dataset.initialized) {
        details.dataset.initialized = '1';
        details.open = mixerOptions.has(channel.name);
      }
      const form = row.querySelector('[data-mixer-settings]');
      if (!form.dataset.dirty) {
        form.elements.alias.placeholder = channel.label;
        form.elements.alias.value = channel.alias || '';
        form.elements.color.value = channel.color || '';
      }
      const monitor = row.querySelector('.mixer-monitor-btn');
      if (monitor) {
        const on = channel.monitorType && channel.monitorType !== 'OBS_MONITORING_TYPE_NONE';
        monitor.classList.toggle('on', !!on);
        monitor.setAttribute('aria-pressed', String(!!on));
        monitor.textContent = on ? 'ฟังในหูฟัง · เปิด' : 'ฟังในหูฟัง';
      }
      const fxBox = row.querySelector('.mixer-fx');
      if (fxBox && channel.fx) {
        const { gain, noise, comp, sync } = channel.fx;
        const g = fxBox.querySelector('[data-fx-gain]');
        if (g !== document.activeElement) g.value = gain ?? 0;
        fxBox.querySelector('[data-fx-gain-out]').textContent = `${g.value > 0 ? '+' : ''}${g.value} dB`;
        fxBox.querySelector('[data-act=fxNoise] .switch').classList.toggle('on', !!noise);
        fxBox.querySelectorAll('[data-act=fxComp]').forEach((b) => b.classList.toggle('on', b.dataset.mode === comp));
        const sy = fxBox.querySelector('[data-fx-sync]');
        if (sy !== document.activeElement) sy.value = sync ?? 0;
      }
      row.querySelector('[data-act=mixHide]').textContent = channel.hidden ? 'แสดงช่องนี้ใน Mixer' : 'ซ่อนช่องนี้จาก Mixer';
      const mute = row.querySelector('.mixer-mute');
      mute.dataset.muted = channel.muted ? 0 : 1;
      const muteAction = channel.muted ? 'เปิดเสียง' : 'ปิดเสียง';
      mute.setAttribute('aria-label', `${muteAction} ${title}`);
      mute.textContent = muteAction;
    }
  }

  function queueMixerGain(name, db, immediate = false) {
    if (!connected() || !Number.isFinite(db)) return;
    const volume = Math.round(Math.max(-100, Math.min(26, db)) * 10) / 10;
    if (!mixerFaders.has(name) && Math.abs((S.live.audio.find((channel) => channel.name === name)?.volumeDb ?? -Infinity) - volume) < 0.05) return;
    const draft = mixerFaders.get(name) || { timer: null, sending: false };
    draft.db = volume;
    mixerFaders.set(name, draft);
    const row = mixerRow(name);
    if (row) showMixerGain(row, draft.db);
    if (draft.sending) return;
    if (immediate) {
      clearTimeout(draft.timer);
      void sendMixerGain(name, draft);
    } else if (!draft.timer) draft.timer = setTimeout(() => sendMixerGain(name, draft), 95);
  }

  async function sendMixerGain(name, draft) {
    draft.timer = null;
    const db = draft.db;
    draft.sending = true;
    if (connected()) await act('volume', { input: name, db });
    draft.sending = false;
    if (draft.db !== db && connected()) draft.timer = setTimeout(() => sendMixerGain(name, draft), 95);
    else {
      mixerFaders.delete(name);
      renderAudio();
    }
  }

  function applyLevels() {
    if (!S) return;
    const now = Date.now();
    const active = !offline && now - lastLevelFrame < 1200;
    const position = (db) => Math.max(0, Math.min(100, (db + 60) * (100 / 60)));
    for (const a of S.live.audio) {
      const liveLevels = active && !a.muted ? levels[a.name] || [] : [];
      const db = Math.max(-60, ...liveLevels);
      const quick = a.microphone && quickRow(a.name);
      if (quick) {
        quick.querySelector('.quick-meter').style.setProperty('--empty', `${100 - position(db)}%`);
        const reading = offline || !S.live.obs.connected ? 'ออฟไลน์' : a.muted ? 'ปิดเสียง' : db >= 0 ? 'CLIP' : db <= -60 ? '−∞ dBFS' : `${db} dBFS`;
        const label = quick.querySelector('[data-quick-reading]');
        if (label.textContent !== reading) label.textContent = reading;
      }
      const devMeter = document.querySelector(`[data-dev-meter="${CSS.escape(a.name)}"]`);
      if (devMeter) devMeter.style.setProperty('--empty', `${100 - position(db)}%`);
      const row = mixerRow(a.name);
      if (!row) continue;
      const held = mixerPeaks.get(a.name) || [];
      row.querySelectorAll('.mixer-meter').forEach((meter, i) => {
        const value = liveLevels[i] ?? liveLevels[0] ?? -60;
        if (a.muted || !active || !held[i] || value > held[i].db || now >= held[i].until) held[i] = { db: value, until: now + 1500 };
        meter.style.setProperty('--empty', `${100 - position(value)}%`);
        meter.style.setProperty('--peak', `${position(held[i].db)}%`);
        meter.lastElementChild.hidden = held[i].db <= -60;
      });
      mixerPeaks.set(a.name, held);
      const clipped = held.some((p) => p.db >= 0);
      row.dataset.signal = !active && offline ? 'offline' : a.muted ? 'muted' : clipped ? 'clip' : db > -60 ? 'live' : 'quiet';
      row.querySelector('[data-mixer-state]').textContent = { offline: 'ออฟไลน์', muted: 'ปิดเสียง', clip: 'CLIP', live: 'มีสัญญาณ', quiet: 'เปิดเสียง' }[row.dataset.signal];
      const reading = row.querySelector('[data-reading]');
      reading.textContent = db <= -60 ? '−∞ dBFS' : `${db} dBFS`;
    }
  }

  function renderMonitor() {
    const mon = $('secMonitor');
    mon.classList.toggle('on-air', !!S.live.stream.active);
    $('monName').textContent = S.live.programName ? sceneName(S.live.program) : '';
    $('monName').hidden = !S.live.programName;
  }

  function renderTools() {
    const sh = S.show;
    const ltActive = S.live.lowerThird.speakerId && S.live.lowerThird.until > Date.now() ? S.live.lowerThird.speakerId : null;
    const speakers = sh.speakers.length ? sh.speakers.map((p) => {
      const on = ltActive === p.id;
      // no timestamps in the markup: the button must not be rebuilt when the server's
      // copy of `until` differs by a few ms from the instant local one
      const bar = on ? `<i class="ltbar" style="--dur:${sh.lowerThirdSeconds}s"></i>` : '';
      return `<button class="speaker ${on ? 'on' : ''}" data-act="lt" data-v="${p.id}" ${ready() ? '' : 'disabled'}><span class="who"><b>${esc(p.name)}</b><span>${esc(p.role)}</span></span><span class="st">${on ? 'บนจอ · แตะเพื่อซ่อน' : 'ขึ้นป้าย'}</span>${bar}</button>`;
    }).join('') : `<div class="empty">ยังไม่มีผู้พูด</div><button class="btn ghost" data-act="goto" data-v="info">เพิ่มผู้พูดในแท็บข้อมูลไลฟ์</button>`;
    const ov = sh.overlays;
    const ovRow = (key, label, sub = '') => `<button class="ov-row" data-act="overlay" data-v="${key}" data-on="${ov[key] ? 0 : 1}"><span>${label}${sub ? `<small>${sub}</small>` : ''}</span>${sw(ov[key])}</button>`;
    const partnerSub = sh.partners.filter((p) => p.on).length ? (sh.partnerMode === 'bar' ? 'แบบ Bar ด้านล่าง' : 'แบบ Card มุมจอ') : 'ยังไม่มี Partner';
    const tickerSub = sh.info.ticker ? '' : 'ยังไม่ได้ใส่ข้อความ';
    const qrSub = sh.info.promoUrl ? '' : 'ยังไม่ได้ใส่ลิงก์';
    const lay = S.live.layout || { talk: [], names: true };
    const sources = [...S.station.devices.cameras.map((c) => [`camera:${c.id}`, c.name]), ...(sh.guests || []).map((g) => [`guest:${g.id}`, g.name])];
    const counts = [1, 2, 3, 4].map((n) => `<button class="${lay.talk.length === n ? 'on' : ''}" data-act="talkCount" data-v="${n}" ${n > Math.max(1, sources.length) ? 'disabled' : ''}>${n}</button>`).join('');
    const boxes = lay.talk.map((b, i) => {
      const cur = b.kind ? `${b.kind}:${b.id}` : '';
      return `<div class="talk-box"><span class="no">${i + 1}</span>
        <select data-talk-src="${i}" aria-label="กรอบ ${i + 1} แสดง">${cur ? '' : '<option value="" selected>— ว่าง —</option>'}${sources.map(([v, t]) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>
        <select data-talk-sp="${i}" aria-label="ป้ายชื่อกรอบ ${i + 1}" ${lay.names ? '' : 'disabled'}><option value="">ไม่มีป้ายชื่อ</option>${sh.speakers.map((sp) => `<option value="${esc(sp.id)}" ${sp.id === b.speakerId ? 'selected' : ''}>${esc(sp.name)}</option>`).join('')}</select></div>`;
    }).join('');
    paint('secTools', `
      <div class="seg">${[['lt', 'ป้ายชื่อ'], ['talk', 'จัดจอ'], ['ov', 'Overlay'], ['text', 'ข้อความ']].map(([id, t]) => `<button class="${ui.tool === id ? 'on' : ''}" data-act="tool" data-v="${id}">${t}</button>`).join('')}</div>
      <div class="pane pane-lt"><span class="small muted">แตะชื่อเพื่อขึ้นป้าย · ซ่อนเองใน ${sh.lowerThirdSeconds} วินาที</span>${speakers}</div>
      <div class="pane pane-ov">
        <div>${ovRow('logo', 'โลโก้ช่อง')}${ovRow('badge', 'ป้าย LIVE + นาฬิกา')}${ovRow('partner', 'Partner', partnerSub)}${ovRow('ticker', 'Ticker', tickerSub)}${ovRow('qr', 'Promo QR', qrSub)}</div>
      </div>
      <div class="pane pane-talk">
        <div class="field"><span>หน้านำเสนอ</span><div class="seg sm two">${[['split', 'แบ่งจอ'], ['full', 'สไลด์เต็มจอ']].map(([m, t]) => `<button class="${(sh.presLayout || 'split') === m ? 'on' : ''}" data-act="presLayout" data-v="${m}">${t}</button>`).join('')}</div></div>
        <span class="small muted">สไลด์เต็มจอ: กล้องเป็นวงกลมมุมขวาล่าง · เปลี่ยนตอนที่หน้านำเสนอยังไม่ออกจอจะเนียนที่สุด</span>
        <div class="field"><span>จำนวนกรอบในหน้าสนทนา</span><div class="seg sm talk-count">${counts}</div></div>
        <span class="small muted">แต่ละกรอบ: เลือกกล้องหรือแขก แล้วเลือกชื่อที่ขึ้นใต้กรอบ</span>
        <div class="talk-boxes">${boxes}</div>
        <button class="ov-row" data-act="talkNames"><span>ป้ายชื่อใต้กรอบ</span>${sw(lay.names)}</button>
        <button class="btn sm ghost" data-act="goto" data-v="settings">เพิ่มกล้องหรือแขกในหน้าตั้งค่า</button>
      </div>
      <div class="pane pane-text">
        <label class="field"><span>หัวข้อย่อย (Presentation)</span><input type="text" data-info="subtopic" value="${esc(sh.info.subtopic)}" placeholder="ชื่อสไลด์หรือหัวข้อที่กำลังพูด"></label>
        <label class="field"><span>ข้อความ Ticker · คั่นหลายข้อความด้วย |</span><input type="text" data-info="ticker" value="${esc(sh.info.ticker)}" placeholder="เช่น ลงทะเบียนสัมมนาฟรีได้ที่ LINE OA"></label>
      </div>`);
  }

  function renderInfo() {
    const i = S.show.info;
    const promo = ui.qrDraft || { url: i.promoUrl, caption: i.promoCaption };
    const clips = S.show.waitingClips || [];
    const clipRows = clips.map((clip, index) => `<li class="row waiting-clip-row"><span class="small muted">${index + 1}</span><span class="waiting-clip-name">${esc(clip.name)}</span>
      <button class="btn sm ghost" data-act="deleteWaitingClip" data-v="${esc(clip.file)}" aria-label="เอา ${esc(clip.name)} ออก" ${ui.waitingClipProgress || offline ? 'disabled' : ''}>เอาออก</button></li>`).join('');
    const f = (key, label, where, ph, val = i[key]) => `<label class="field"><span class="lbl"><b>${label}</b>${where.map((w) => `<span class="chip">${w}</span>`).join('')}</span><input type="text" data-info="${key}" value="${esc(val)}" placeholder="${esc(ph)}"></label>`;
    const people = S.show.speakers.map((p, idx) => {
      const editing = ui.editingSpeaker === p.id;
      const at = (S.live.layout?.talk || []).findIndex((b) => b.speakerId === p.id);
      const slot = at >= 0 ? `Talk กรอบ ${at + 1}` : 'ป้ายชื่อ';
      return `<div class="item ${editing ? 'editing' : ''}"><div class="head"><span class="who"><b>${esc(p.name)}</b><span>${esc(p.role)}</span></span><span class="chip gray">${slot}</span>
          <button class="btn icon" data-act="spEdit" data-v="${p.id}" aria-label="แก้ไข ${esc(p.name)}">${icon(IC.edit, 18)}</button></div>
        ${editing ? `<div class="edit"><input type="text" data-sp="name" value="${esc(p.name)}" aria-label="ชื่อ" placeholder="ชื่อ"><input type="text" data-sp="role" value="${esc(p.role)}" aria-label="ตำแหน่งและบริษัท" placeholder="ตำแหน่ง · บริษัท">
          <div class="row"><button class="btn" style="flex:1" data-act="spSave" data-v="${p.id}">บันทึก</button>
          <button class="btn icon" data-act="spMove" data-v="${p.id}" data-dir="up" aria-label="เลื่อนขึ้น">${icon(IC.up, 18, 2)}</button><button class="btn icon" data-act="spMove" data-v="${p.id}" data-dir="down" aria-label="เลื่อนลง">${icon(IC.down, 18, 2)}</button>
          <button class="btn danger" data-act="spDel" data-v="${p.id}">ลบ</button></div></div>` : ''}</div>`;
    }).join('');
    const L = S.live;
    const canLoadTemplate = !L.stream.active && !L.record.active && !L.install.running;
    paint('viewInfo', `
      <div class="card"><div class="card-title"><div class="t"><b>ข้อความบนจอ</b><span>พิมพ์แล้วขึ้นจอทันที · ป้ายสีฟ้าบอกว่าข้อความไปขึ้นที่ Scene ไหน</span></div></div>
        <div class="group"><h3>เทมเพลตรายการตัวอย่าง</h3>
        <div class="row template-actions"><button class="btn" data-act="loadDemoShow" ${canLoadTemplate ? '' : 'disabled'}>ใช้เทมเพลต</button>
        <a class="btn ghost" href="/templates/show.json" download="iconnex-show-template.json">ดาวน์โหลดข้อมูล JSON</a></div></div>
        <div class="group"><h3>ย้ายข้อมูลไลฟ์ (Show Package)</h3>
        <div class="row template-actions"><a class="btn" href="/api/show-package?t=${encodeURIComponent(TOKEN)}" download>ส่งออกเป็นไฟล์</a>
        <button class="btn ghost" data-act="pickShowPackage" ${canLoadTemplate && !ui.packageProgress && !offline ? '' : 'disabled'}>${ui.packageProgress || 'นำเข้าไฟล์'}</button>
        <input id="showPackageFile" type="file" accept=".zip,application/zip" hidden></div>
        <span class="small muted">ไฟล์ .iconnex.zip รวมข้อมูลไลฟ์ ผู้พูด Partner โลโก้ และคลิปหน้ารอ · ไม่รวมรหัส OBS กล้องและไมค์ของเครื่องนี้</span></div>
        <div class="group"><h3>หัวข้อ</h3>
        ${f('topic', 'หัวข้อไลฟ์วันนี้', ['Starting Soon', 'Waiting', 'Talk', 'Presentation'], 'เช่น กลยุทธ์บุกตลาดต่างประเทศ 2027')}
        ${f('subtopic', 'หัวข้อย่อย / สไลด์ที่กำลังพูด', ['Waiting', 'Presentation'], 'เปลี่ยนได้ระหว่างไลฟ์')}</div>
        <div class="group"><h3>สไลด์หน้ารอ</h3>
        <label class="field"><span class="lbl"><b>สไลด์เพิ่มเติม</b><span class="chip">Waiting</span></span>
        <textarea data-info="waitingSlides" rows="4" maxlength="2400" placeholder="ช่วงถาม–ตอบ | ส่งคำถามไว้ในคอมเมนต์">${esc(i.waitingSlides)}</textarea>
        <span class="small muted">หนึ่งสไลด์ต่อบรรทัด ใช้ | คั่นหัวข้อกับรายละเอียด</span></label>
        <div class="field"><span class="lbl"><b>เพลย์ลิสต์คลิปเล่นวน</b><span class="chip">Waiting</span></span>
        <div class="row waiting-clip-actions"><button class="btn" data-act="pickWaitingClip" ${ui.waitingClipProgress || offline ? 'disabled' : ''}>${ui.waitingClipProgress || 'เพิ่มคลิป'}</button>
        <input id="waitingClipFile" type="file" accept="video/mp4,video/webm,.mp4,.webm" multiple hidden></div>
        <span>เลือก MP4 หรือ WebM ได้หลายไฟล์ คลิปเล่นตามลำดับแล้ววนซ้ำ</span>
        <div class="row"><button class="btn sm ghost" data-act="goto" data-v="mixer">ปรับเสียงใน Mixer</button></div>
        ${clipRows ? `<ol class="list waiting-clip-list">${clipRows}</ol>` : ''}</div></div>
        <div class="group"><h3>ระหว่างไลฟ์</h3>
        ${f('ticker', 'ข้อความอัปเดต (Ticker)', ['ทุก Scene ที่เปิด Ticker'], 'หลายข้อความคั่นด้วย | จะขึ้นทีละข้อความ')}
        ${f('brbMessage', 'ข้อความระหว่างพัก', ['BRB'], 'เช่น พักดื่มน้ำ 5 นาที แล้วกลับมาช่วงถาม-ตอบ')}</div>
        <form class="group" id="promoForm"><h3>Promo QR</h3>
          <label class="field"><span>ลิงก์สำหรับสแกน</span><input type="url" name="url" maxlength="400" value="${esc(promo.url)}" placeholder="https://…" aria-describedby="promoStatus"></label>
          <label class="field"><span>ข้อความชวนสแกน</span><input type="text" name="caption" maxlength="400" value="${esc(promo.caption)}" placeholder="เช่น สแกนเพื่อสมัครเข้าร่วม"></label>
          <div class="promo-preview">
            <div class="promo-picture"><img alt="ตัวอย่าง Promo QR" hidden><span>QR</span></div>
            <div><p id="promoStatus" class="small" role="status"></p><a class="btn ghost" target="_blank" rel="noopener noreferrer" hidden>เปิดลิงก์ทดสอบ</a></div>
          </div>
          <button class="btn" type="submit" disabled>อัปเดตบนจอ</button>
        </form>
      </div>
      <div class="card"><div class="card-title"><div class="t"><b>ผู้พูด</b><span>ใช้กับป้ายชื่อ และป้ายใต้กรอบสนทนา (เลือกในแผงควบคุมสด › สนทนา)</span></div><button class="btn sm" data-act="spAdd">+ เพิ่ม</button></div>
        <div class="list">${people || '<div class="empty">ยังไม่มีผู้พูด</div>'}</div></div>`);
  }

  let qrPreview = {};
  function isPromoUrl(url) {
    if (!/^https?:\/\//i.test(url)) return false;
    try { return !!new URL(url).hostname; } catch { return false; }
  }
  function updatePromoQr() {
    const form = $('promoForm');
    if (!form || ui.tab !== 'info') return;
    const url = form.elements.url.value.trim();
    const caption = form.elements.caption.value.trim();
    const published = S.show.info;
    const changed = url !== (published.promoUrl || '') || caption !== (published.promoCaption || '');
    const valid = isPromoUrl(url);
    const previewUrl = valid && !offline ? url : '';
    if (qrPreview.url !== previewUrl) {
      qrPreview.controller?.abort();
      if (qrPreview.image) URL.revokeObjectURL(qrPreview.image);
      const preview = qrPreview = { url: previewUrl };
      if (previewUrl) {
        preview.controller = new AbortController();
        setTimeout(async () => {
          if (preview !== qrPreview) return;
          try {
            const headers = { 'x-ix-token': TOKEN };
            const res = await fetch(`/qr.svg?text=${encodeURIComponent(previewUrl)}`, { headers, signal: preview.controller.signal });
            if (!res.ok) throw new Error('QR preview failed');
            const blob = await res.blob();
            if (preview !== qrPreview) return;
            preview.image = URL.createObjectURL(blob);
          } catch {
            if (preview !== qrPreview) return;
            preview.error = true;
          }
          updatePromoQr();
        }, 220);
      }
    }
    const image = form.querySelector('img');
    image.hidden = !qrPreview.image;
    image.nextElementSibling.hidden = !image.hidden;
    if (qrPreview.image && image.getAttribute('src') !== qrPreview.image) image.src = qrPreview.image;
    if (!qrPreview.image) image.removeAttribute('src');
    const link = form.querySelector('a');
    link.hidden = !valid;
    if (valid) link.href = url;
    else link.removeAttribute('href');
    const status = $('promoStatus');
    const message = offline ? 'ออฟไลน์ · รอเชื่อมต่อใหม่'
      : url && !valid ? 'ใส่ลิงก์ที่ขึ้นต้นด้วย https:// หรือ http://'
      : qrPreview.error ? 'สร้างภาพ QR ไม่สำเร็จ'
      : valid && !qrPreview.image ? 'กำลังสร้างตัวอย่าง QR…'
      : changed ? (url ? 'ฉบับร่าง · จะขึ้นจอเมื่อกดอัปเดต' : 'กดอัปเดตเพื่อนำ QR ออกจากจอ')
      : url ? 'ตรงกับ QR ที่บันทึกไว้' : 'วางลิงก์เพื่อดูตัวอย่าง QR';
    if (status.textContent !== message) status.textContent = message;
    form.elements.url.setAttribute('aria-invalid', String(!!url && !valid));
    form.querySelector('[type="submit"]').disabled = offline || ui.qrSaving || !changed || (!!url && (!valid || !qrPreview.image));
  }

  function renderPartners() {
    const sh = S.show;
    const companyField = (p, key, label, type = 'text') => {
      const attr = `data-company="${esc(p.id)}" data-company-field="${key}"`;
      const value = esc(p.company?.[key]);
      const field = key === 'description'
        ? `<textarea ${attr} rows="3">${value}</textarea>`
        : `<input type="${type}" ${attr} value="${value}">`;
      return `<label class="field"><span>${label}</span>${field}</label>`;
    };
    const rows = sh.partners.map((p, i) => `<div class="partner-entry"><div class="prow ${p.on ? '' : 'off'}">
        <div class="order"><button data-act="pMove" data-v="${p.id}" data-dir="up" aria-label="เลื่อนขึ้น" ${i === 0 ? 'disabled' : ''}>${icon(IC.up, 16, 2)}</button><button data-act="pMove" data-v="${p.id}" data-dir="down" aria-label="เลื่อนลง" ${i === sh.partners.length - 1 ? 'disabled' : ''}>${icon(IC.down, 16, 2)}</button></div>
        <label class="logo" title="แตะเพื่ออัปโหลดโลโก้">${p.logo ? `<img src="/media/partners/${esc(p.logo)}" alt="">` : '<span>+ โลโก้</span>'}<input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" data-upload="${p.id}" aria-label="อัปโหลดโลโก้ ${esc(p.name)}"></label>
        <div class="nm"><input type="text" data-pname="${p.id}" value="${esc(p.name)}" aria-label="ชื่อ Partner"></div>
        <button class="tier ${p.tier === 'main' ? 'main' : ''}" data-act="pTier" data-v="${p.id}">${p.tier === 'main' ? 'Main Partner' : 'Partner'}</button>
        <button class="sw" style="width:56px;height:52px;display:flex;align-items:center;justify-content:center" data-act="pOn" data-v="${p.id}" aria-label="${p.on ? 'ซ่อน' : 'แสดง'} ${esc(p.name)}">${sw(p.on)}</button>
        <button class="btn icon" data-act="pDel" data-v="${p.id}" aria-label="ลบ ${esc(p.name)}">${icon(IC.trash, 18)}</button>
      </div>
      <details class="partner-company" data-partner-details="${esc(p.id)}" ${ui.openCompanies.has(p.id) ? 'open' : ''}>
        <summary>ข้อมูลบริษัท${p.company?.industry ? ` · ${esc(p.company.industry)}` : ''}</summary>
        <div class="group">
          ${companyField(p, 'industry', 'ประเภทธุรกิจ')}
          ${companyField(p, 'description', 'รายละเอียดบริษัท')}
          <div class="grid2">
            ${companyField(p, 'website', 'เว็บไซต์', 'url')}
            ${companyField(p, 'email', 'อีเมลติดต่อ', 'email')}
          </div>
        </div>
      </details></div>`).join('');
    paint('viewPartner', `<div class="card" style="width:100%">
      <div class="card-title"><div class="t"><b>Partner</b><span>แตะกรอบโลโก้เพื่ออัปโหลด · แตะป้ายระดับเพื่อสลับ Main Partner กับ Partner</span></div>
        <div class="seg sm">${[['bar', 'Bar ด้านล่าง'], ['card', 'Card มุมจอ']].map(([id, t]) => `<button class="${sh.partnerMode === id ? 'on' : ''}" data-act="pMode" data-v="${id}">${t}</button>`).join('')}</div>
        <button class="btn sm" data-act="pAdd">+ เพิ่ม Partner</button></div>
      <div class="list">${rows || '<div class="empty">ยังไม่มี Partner · กด “+ เพิ่ม Partner”</div>'}</div></div>`);
  }

  function devicesCard(stepNo) {
    const st = S.station, L = S.live, d = ui.devices, lim = S.limits || {};
    const onAir = L.stream.active || L.record.active;
    const can = L.installed && connected();
    const opts = (list, value, extra = []) => {
      const all = [...extra, ...(list || []).filter((x) => !extra.some((e) => e.id === x.id))];
      const missing = value && !all.some((x) => x.id === value);
      return (value ? '' : `<option value="" selected>${all.length ? '— เลือกอุปกรณ์ —' : 'ไม่พบอุปกรณ์ · ต่อแล้วกด “โหลดรายชื่ออุปกรณ์ใหม่”'}</option>`)
        + (missing ? `<option value="${esc(value)}" selected>อุปกรณ์เดิม (ตอนนี้ไม่พบ)</option>` : '')
        + all.map((x) => `<option value="${esc(x.id)}" ${x.id === value ? 'selected' : ''}>${esc(x.name)}</option>`).join('');
    };
    const name = (kind, dev) => `<input type="text" class="dev-name" data-dev-name="${kind}:${dev.id}" value="${esc(dev.name)}" maxlength="40" aria-label="ชื่อที่แสดงของ ${esc(dev.name)}" ${can ? '' : 'disabled'}>`;
    const del = (kind, dev) => `<button class="btn icon ghost" data-act="devDel" data-kind="${kind}" data-v="${dev.id}" aria-label="ลบ ${esc(dev.name)}" title="${onAir ? 'ลบระหว่างไลฟ์หรืออัดไม่ได้' : 'ลบ'}" ${can && !onAir ? '' : 'disabled'}>${icon(IC.trash, 18)}</button>`;
    const preview = (dev) => `<div class="dev-preview"><img data-preview="${esc(dev.obs)}" alt=""><span>${L.down?.includes(dev.id) ? 'ไม่มีภาพ' : 'ภาพตัวอย่าง'}</span></div>`;
    const select = (kind, dev, list, extra) => `<select data-dev-device="${kind}:${dev.id}" aria-label="อุปกรณ์ของ ${esc(dev.name)}" ${can ? '' : 'disabled'}>${opts(list, dev.device, extra)}</select>`;
    const sec = (kind, title, unit, list, rows, hint = '') => `<section class="dev-sec">
      <div class="dev-head"><b>${title}</b><span class="muted">${list.length}/${lim[kind] ?? '-'}</span>
        <button class="btn sm" data-act="devAdd" data-v="${kind}" ${can && list.length < (lim[kind] ?? 0) ? '' : 'disabled'}>+ เพิ่ม${unit}</button></div>
      ${hint ? `<span class="small muted">${hint}</span>` : ''}
      ${rows || `<div class="empty">ยังไม่มี${unit}</div>`}</section>`;
    const cams = st.devices.cameras.map((c) => `<div class="dev-row has-preview">${preview(c)}<div class="dev-fields">${name('camera', c)}${select('camera', c, d?.camera)}
      <details class="dev-adv"><summary>ขั้นสูง</summary><label class="field"><span>ความละเอียด</span><select data-dev-res="${c.id}" ${can ? '' : 'disabled'}>${[['1080', '1080p · 30fps'], ['720', '720p · 30fps (เครื่องช้า)'], ['auto', 'ตามค่าของกล้อง']].map(([v, t]) => `<option value="${v}" ${c.res === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label></details></div>${del('camera', c)}</div>`).join('');
    const mics = st.devices.mics.map((m) => `<div class="dev-row"><div class="dev-fields">${name('mic', m)}${select('mic', m, d?.mic, [{ id: 'default', name: 'ไมค์หลักของระบบ' }])}
      <div class="dev-meter" data-dev-meter="${esc(m.obs)}" aria-hidden="true"><i></i></div></div>${del('mic', m)}</div>`).join('');
    const scrs = st.devices.screens.map((c) => `<div class="dev-row has-preview">${preview(c)}<div class="dev-fields">${name('screen', c)}${select('screen', c, d?.screen)}</div>${del('screen', c)}</div>`).join('');
    const guests = (S.show.guests || []).map((g) => `<div class="dev-row"><div class="dev-fields">${name('guest', g)}
      <input type="url" data-dev-url="${g.id}" value="${esc(g.url)}" placeholder="https://vdo.ninja/?view=…" aria-label="ลิงก์ของ ${esc(g.name)}" ${can ? '' : 'disabled'}></div>${del('guest', g)}</div>`).join('');
    return `<div class="card devices-card"><div class="card-title">${stepNo(3, st.devices.cameras.length > 0 && st.devices.mics.length > 0)}<div class="t"><b>อุปกรณ์ของเครื่องนี้</b><span>เพิ่ม ลบ หรือเปลี่ยน แล้วมีผลใน OBS ทันที · ลบได้เมื่อไม่ได้ไลฟ์หรืออัด</span></div>
        <button class="btn sm ghost" data-act="loadDevices" ${can ? '' : 'disabled'}>โหลดรายชื่ออุปกรณ์ใหม่</button></div>
      ${!L.installed ? '<div class="empty">ติดตั้ง Scene ก่อน แล้วระบบจะดึงรายชื่ออุปกรณ์จาก OBS มาให้เลือก</div>' : `
      <div class="dev-phone-note empty">เพิ่มหรือลบอุปกรณ์ได้บนคอมพิวเตอร์หรือ iPad · บนมือถือคุมเสียงได้ที่ Mixer</div>
      <div class="dev-body">
        ${sec('camera', 'กล้อง', 'กล้อง', st.devices.cameras, cams)}
        ${sec('mic', 'ไมค์', 'ไมค์', st.devices.mics, mics, 'พูดใส่ไมค์ แถบต้องขยับ ถ้าไม่ขยับแปลว่าเลือกผิดตัว')}
        ${sec('screen', 'จอแชร์ (หน้านำเสนอ)', 'จอ', st.devices.screens, scrs)}
        ${sec('guest', 'แขกทางไกล (เช่น VDO.Ninja)', 'แขก', S.show.guests || [], guests, 'วางลิงก์ view ของแขก แล้วเลือกกรอบในแผงควบคุมสด › สนทนา')}
      </div>`}</div>`;
  }

  function renderSettings() {
    const st = S.station, L = S.live;
    const nets = ui.pairing || [];
    const net = nets[ui.pairNet] || nets[0];
    const pairing = `<div class="card"><div class="card-title"><div class="t"><b>Pairing QR</b><span>สแกนด้วยมือถือหรือ iPad ที่ต่อ Wi‑Fi วงเดียวกับเครื่อง OBS</span></div></div>
      ${nets.length ? `<div class="list">${nets.map((n, i) => `<button class="net ${i === ui.pairNet ? 'on' : ''}" data-act="pairNet" data-v="${i}"><span>${esc(n.name)}</span><span class="muted">${esc(n.ip)}</span></button>`).join('')}</div>
        <div class="row" style="align-items:flex-start;gap:16px"><div class="qr-box">${net.svg}</div><span class="small muted" style="word-break:break-all">${esc(net.url.replace(/t=[^&]+/, 't=••••••'))}</span></div>` : `<div class="empty">${ui.pairing ? 'ไม่พบวงเครือข่าย LAN' : 'กำลังโหลด…'}</div>`}
      <button class="btn ghost" data-act="resetToken">รีเซ็ต token · เตะทุกเครื่องออก</button></div>`;

    const status = L.obs.connected ? `<span style="color:#4ADE80">เชื่อมต่อแล้ว</span>` : L.obs.connecting ? 'กำลังเชื่อมต่อ…' : `<span style="color:var(--red-soft)">${esc(L.obs.error || 'ยังไม่ได้เชื่อมต่อ')}</span>`;
    const stepNo = (n, done) => `<span class="step-no ${done ? 'done' : ''}">${done ? icon(IC.check, 16, 2.4) : n}</span>`;
    const obsCard = `<div class="card"><div class="card-title">${stepNo(1, L.obs.connected)}<div class="t"><b>เชื่อมต่อ OBS</b><span>${status}</span></div></div>
      ${L.obs.connected ? `<div class="grid2"><div class="kv"><span>ที่อยู่</span><b>${esc(st.obs.host)}:${st.obs.port}</b></div><div class="kv"><span>เวอร์ชัน</span><b>OBS ${esc(L.obs.version?.obs || '-')}</b></div>
        <div class="kv"><span>Scene collection</span><b>${esc(L.collection || '-')}</b></div><div class="kv"><span>เพลงรอ</span><b>${esc(st.music || 'ไม่มี (ใส่ไฟล์ใน data/music)')}</b></div></div>` : `
        <ol class="steps"><li>เปิด OBS</li><li>เมนู Tools → WebSocket Server Settings</li><li>ติ๊ก Enable WebSocket server แล้วกด Show Connect Info</li><li>คัดลอก Server Password มาใส่ด้านล่าง</li></ol>`}
      <div class="grid2"><label class="field"><span>ที่อยู่ OBS</span><input type="text" id="obsHost" value="${esc(st.obs.host)}"></label><label class="field"><span>Port</span><input type="number" id="obsPort" value="${st.obs.port}"></label></div>
      <label class="field"><span>รหัสผ่าน WebSocket ${st.obs.hasPassword ? '(ตั้งไว้แล้ว · เว้นว่างถ้าไม่เปลี่ยน)' : ''}</span><input type="password" id="obsPass" autocomplete="off" placeholder="${st.obs.hasPassword ? '••••••••' : 'Server Password'}"></label>
      <button class="btn" data-act="obsSave">บันทึกและเชื่อมต่อ</button></div>`;

    const install = `<div class="card"><div class="card-title">${stepNo(2, L.installed)}<div class="t"><b>ติดตั้ง Scene</b><span>สร้าง Scene collection “Iconnex Live” ใน OBS · ไม่แตะ collection อื่น · กดซ้ำเพื่อซ่อมได้</span></div></div>
      ${L.installed && !L.waitingInstalled ? '<span class="small muted">กดติดตั้งใหม่ / ซ่อม Scene เพื่อเพิ่ม Waiting</span>' : ''}
      <button class="btn" data-act="install" ${L.obs.connected && !L.install.running ? '' : 'disabled'}>${L.install.running ? 'กำลังติดตั้ง…' : L.installed ? 'ติดตั้งใหม่ / ซ่อม Scene' : 'ติดตั้ง Scene'}</button>
      <button class="btn ghost" data-act="reloadOverlays" ${L.installed ? '' : 'disabled'}>รีเฟรชกราฟิกใน OBS (ถ้าภาพค้างหรือไม่อัปเดต)</button>
      ${L.install.log.length ? `<div class="log">${L.install.log.map(esc).join('<br>')}</div>` : ''}</div>`;

    const devices = devicesCard(stepNo);

    const pf = ui.preflight;
    const pre = `<div class="card"><div class="card-title">${stepNo(4, pf && pf.every((c) => c.status === 'ok'))}<div class="t"><b>เช็กก่อนไลฟ์</b><span>ข้อที่ไม่ผ่านจะเตือน แต่ยังไลฟ์ได้</span></div><button class="btn sm ghost" data-act="preflight">ตรวจอีกครั้ง</button></div>
      ${pf ? pf.map((c) => `<div class="check"><i class="${c.status}"></i><span>${esc(c.label)}</span><span class="n ${c.status}">${esc(c.note)}</span></div>`).join('') : '<div class="empty">กำลังตรวจ…</div>'}</div>`;

    const s = S.show.brand.socials;
    const brand = `<div class="card"><div class="card-title"><div class="t"><b>Brand Kit</b><span>แสดงบนหน้า Ending · ไม่ต้องเปลี่ยนทุกไลฟ์</span></div></div>
      <label class="field"><span>Facebook</span><input type="text" data-brand="facebook" value="${esc(s.facebook)}"></label>
      <label class="field"><span>LINE OA</span><input type="text" data-brand="line" value="${esc(s.line)}" placeholder="@lineid"></label>
      <label class="field"><span>เว็บไซต์</span><input type="text" data-brand="website" value="${esc(s.website)}"></label>
      <label class="field"><span>ป้ายชื่อซ่อนเองหลัง (วินาที)</span><input type="number" min="3" max="30" data-lts value="${S.show.lowerThirdSeconds}"></label></div>`;

    const program = `<div class="card"><div class="card-title"><div class="t"><b>โปรแกรม Iconnex Live</b><span>เมื่อปิดแล้ว Overlay จะหยุดอัปเดต ส่วน OBS จะยังทำงานต่อ</span></div></div>
      <button class="btn danger" data-act="shutdown" ${offline || ui.shuttingDown || L.install.running ? 'disabled' : ''}>${stopped ? 'ปิดโปรแกรมแล้ว' : ui.shuttingDown ? 'กำลังปิดโปรแกรม…' : 'ปิดโปรแกรม Iconnex Live'}</button></div>`;

    paint('viewSettings', `<div class="settings-col">${pairing}${brand}</div><div class="settings-col grow">${obsCard}${install}${devices}${pre}${program}</div>`);
  }

  // ---------- events ----------
  async function uploadWaitingClips(files) {
    if (ui.waitingClipProgress || offline) return;
    let added = 0;
    const errors = [];
    for (const [index, file] of files.entries()) {
      ui.waitingClipProgress = `กำลังเพิ่ม ${index + 1} / ${files.length}…`;
      render();
      try {
        await api('/api/waiting-clip', { method: 'PUT', body: file, headers: { 'x-ix-filename': encodeURIComponent(file.name) } });
        added++;
      } catch (error) {
        errors.push(error.message);
        if (offline) break;
      }
    }
    ui.waitingClipProgress = '';
    if (errors.length) toast(`เพิ่มได้ ${added} จาก ${files.length} คลิป · ${errors[0]}`, true);
    else toast(`เพิ่มคลิปหน้ารอ ${added} ไฟล์แล้ว`);
    render();
  }

  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled) return;
    const v = b.dataset.v;
    switch (b.dataset.act) {
      case 'shutdown':
        if (offline || ui.shuttingDown || !confirm('ปิดโปรแกรม Iconnex Live บนเครื่อง OBS ตอนนี้หรือไม่? Overlay จะหยุดอัปเดต และ OBS จะยังทำงานต่อ')) break;
        ui.shuttingDown = true;
        render();
        try {
          await api('/api/shutdown', { method: 'POST' });
          markStopped();
        } catch (error) {
          if (!stopped) toast(error.message, true);
        } finally {
          ui.shuttingDown = false;
        }
        break;
      case 'volumeReset': queueMixerGain(v, 0, true); break;
      case 'volumeStep': {
        const current = mixerFaders.get(v)?.db ?? S.live.audio.find((channel) => channel.name === v)?.volumeDb ?? -100;
        queueMixerGain(v, current + Number(b.dataset.step), true);
        break;
      }
      case 'pickWaitingClip': $('waitingClipFile').click(); break;
      case 'pickShowPackage': $('showPackageFile').click(); break;
      case 'deleteWaitingClip':
        try { await api(`/api/waiting-clip/${encodeURIComponent(v)}`, { method: 'DELETE' }); }
        catch (error) { toast(error.message, true); }
        break;
      case 'tab':
      case 'goto':
        ui.tab = v === 'mixer' ? 'live' : v;
        ui.ptab = v === 'mixer' ? 'audio' : v === 'live' ? 'scene' : 'more';
        onTab();
        break;
      case 'ptab': ui.ptab = v; if (v === 'more' && ui.tab === 'live') ui.tab = 'info'; if (v !== 'more') ui.tab = 'live'; onTab(); break;
      case 'tool': ui.tool = v; break;
      case 'scene': act('scene', { id: v }); break;
      case 'take': act('take'); break;
      case 'studio': act('studio', { on: !S.live.studio }); break;
      case 'transition': act('transition', { kind: v }); break;
      case 'audioFade': act('audioFade', { on: !S.show.audioFade }); break;
      case 'mute': if (connected()) act('mute', { input: v, muted: b.dataset.muted === '1' }); break;
      case 'safe': act('safe', { on: !S.live.safe.active }); break;
      case 'overlay': act('overlay', { key: v, on: b.dataset.on === '1' }); break;
      case 'talkCount': act('talk', { count: Number(v) }); break;
      case 'presLayout': act('presLayout', { mode: v }); break;
      case 'talkNames': act('talk', { names: !(S.live.layout?.names ?? true) }); break;
      case 'camera': act('camera', { id: v }); break;
      case 'screen': act('screen', { id: v }); break;
      case 'monitor': {
        const ch = S.live.audio.find((a) => a.name === v);
        const on = ch?.monitorType && ch.monitorType !== 'OBS_MONITORING_TYPE_NONE';
        if (ch) act('audioMonitoring', { input: v, monitorType: on ? 'OBS_MONITORING_TYPE_NONE' : 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT' });
        break;
      }
      case 'fxNoise': { const ch = S.live.audio.find((a) => a.name === v); if (ch?.fx) act('mixerFx', { input: v, noise: !ch.fx.noise }); break; }
      case 'fxComp': act('mixerFx', { input: v, comp: b.dataset.mode }); break;
      case 'mixHide': {
        const ch = S.live.audio.find((a) => a.name === v);
        if (ch && await act('mixerChannel', { input: v, alias: ch.alias || '', color: ch.color || '', hidden: !ch.hidden })) toast(ch.hidden ? 'แสดงช่องนี้แล้ว' : 'ซ่อนช่องนี้แล้ว · กดแสดงช่องที่ซ่อนได้ที่หัว Mixer');
        break;
      }
      case 'showHidden': ui.showHidden = !ui.showHidden; break;
      case 'devAdd': {
        const kind = v;
        const taken = new Set((kind === 'camera' ? S.station.devices.cameras : kind === 'screen' ? S.station.devices.screens : kind === 'mic' ? S.station.devices.mics : []).map((x) => x.device));
        const free = (ui.devices?.[kind] || []).find((x) => !taken.has(x.id));
        if (await act('deviceAdd', { kind, ...(free ? { device: free.id } : {}) })) toast('เพิ่มแล้ว · เปลี่ยนชื่อและเลือกอุปกรณ์ได้ทันที');
        break;
      }
      case 'devDel': {
        const list = b.dataset.kind === 'guest' ? S.show.guests : S.station.devices[{ camera: 'cameras', screen: 'screens', mic: 'mics' }[b.dataset.kind]];
        const dev = list?.find((x) => x.id === v);
        if (dev && confirm(`ลบ “${dev.name}”? จะหายจากทุก Scene ใน OBS`)) act('deviceRemove', { kind: b.dataset.kind, id: v });
        break;
      }
      case 'lt': {
        const active = S.live.lowerThird.speakerId === v && S.live.lowerThird.until > Date.now();
        act('lowerThird', { speakerId: active ? null : v });
        break;
      }
      case 'cd': act('countdown', { minutes: S.show.countdownMinutes + Number(v) }); break;
      case 'cdRun': act('countdown', { run: !(S.live.countdown.endsAt > Date.now()) }); break;
      case 'spAdd': {
        const result = await act('speakerAdd', { name: 'ผู้พูดใหม่', role: '' });
        if (result?.id) ui.editingSpeaker = result.id;
        break;
      }
      case 'spEdit': ui.editingSpeaker = ui.editingSpeaker === v ? null : v; break;
      case 'loadDemoShow':
        if (!confirm('ใช้ข้อมูลตัวอย่างแทนข้อมูลไลฟ์และ Partner ตอนนี้หรือไม่? ระบบจะสำรองข้อมูลเดิมไว้ในโฟลเดอร์ data')) break;
        try {
          await api('/api/action', { method: 'POST', body: JSON.stringify({ type: 'loadDemoShow' }) });
          ui.editingSpeaker = null;
          ui.openCompanies.clear();
          toast('โหลดเทมเพลตแล้ว · แก้ข้อมูลตัวอย่างได้เลย');
        } catch (err) { toast(err.message, true); }
        break;
      case 'spSave': {
        const box = b.closest('.item');
        if (await act('speakerUpdate', { id: v, name: box.querySelector('[data-sp=name]').value.trim() || 'ไม่มีชื่อ', role: box.querySelector('[data-sp=role]').value.trim() })) ui.editingSpeaker = null;
        break;
      }
      case 'spDel': if (confirm('ลบผู้พูดคนนี้?')) { act('speakerDelete', { id: v }); ui.editingSpeaker = null; } break;
      case 'spMove': act('speakerMove', { id: v, dir: b.dataset.dir }); break;
      case 'pAdd': act('partnerAdd', { name: 'Partner ใหม่' }); break;
      case 'pTier': { const p = S.show.partners.find((x) => x.id === v); act('partnerUpdate', { id: v, tier: p.tier === 'main' ? 'partner' : 'main' }); break; }
      case 'pOn': { const p = S.show.partners.find((x) => x.id === v); act('partnerUpdate', { id: v, on: !p.on }); break; }
      case 'pDel': if (confirm('ลบ Partner นี้?')) act('partnerDelete', { id: v }); break;
      case 'pMove': act('partnerMove', { id: v, dir: b.dataset.dir }); break;
      case 'pMode': act('partnerMode', { mode: v }); break;
      case 'pairNet': ui.pairNet = Number(v); break;
      case 'resetToken':
        if (!confirm('รีเซ็ต token? เครื่องอื่นที่เชื่อมต่ออยู่จะต้องสแกน QR ใหม่')) break;
        try {
          const r = await api('/api/token/reset', { method: 'POST' });
          TOKEN = r.token;
          localStorage.setItem('ix-token', TOKEN);
          ui.pairing = null;
          connect();
          loadPairing();
          toast('รีเซ็ตแล้ว · เครื่องอื่นต้องสแกน QR ใหม่');
        } catch (err) { toast(err.message, true); }
        break;
      case 'obsSave':
        try {
          await api('/api/obs', { method: 'POST', body: JSON.stringify({ host: $('obsHost').value, port: $('obsPort').value, password: $('obsPass').value }) });
          $('obsPass').value = '';
          toast('กำลังเชื่อมต่อ OBS…');
        } catch (err) { toast(err.message, true); }
        break;
      case 'install':
        try { await api('/api/install', { method: 'POST' }); } catch (err) { toast(err.message, true); }
        break;
      case 'loadDevices': loadDevices(); break;
      case 'reloadOverlays': if (await act('reloadOverlays')) toast('รีเฟรชกราฟิกใน OBS แล้ว'); break;
      case 'preflight': loadPreflight(); break;
    }
    render();
  });

  // text inputs: save while typing (debounced) and on change
  const timers = {};
  const fieldWrites = new Map();
  function onField(el, immediate) {
    const value = el.value;
    const run = (key, fn) => {
      clearTimeout(timers[key]);
      const enqueue = () => {
        const pending = (fieldWrites.get(key) || Promise.resolve()).catch(() => {}).then(fn);
        fieldWrites.set(key, pending);
        pending.catch(() => {}).finally(() => { if (fieldWrites.get(key) === pending) fieldWrites.delete(key); });
      };
      if (immediate) enqueue();
      else timers[key] = setTimeout(enqueue, 500);
    };
    if (el.dataset.info) run(`info:${el.dataset.info}`, () => act('info', { patch: { [el.dataset.info]: value } }));
    else if (el.dataset.brand) run(`brand:${el.dataset.brand}`, () => act('brand', { patch: { socials: { [el.dataset.brand]: value } } }));
    else if (el.dataset.pname) run(`partner:${el.dataset.pname}`, () => act('partnerUpdate', { id: el.dataset.pname, name: value }));
    else if (el.hasAttribute('data-lts') && immediate) act('lowerThirdSeconds', { seconds: Number(el.value) });
  }
  document.addEventListener('input', (e) => {
    const el = e.target;
    if (el.form?.id === 'promoForm') {
      const { url, caption } = el.form.elements;
      ui.qrDraft = { url: url.value, caption: caption.value };
      updatePromoQr();
      return;
    }
    if (el.dataset.volume) {
      queueMixerGain(el.dataset.volume, el.valueAsNumber);
      return;
    }
    if (el.dataset.fxGain) {
      el.closest('.mixer-fx').querySelector('[data-fx-gain-out]').textContent = `${el.valueAsNumber > 0 ? '+' : ''}${el.valueAsNumber} dB`;
      return;
    }
    if (el.form?.dataset.mixerSettings) el.form.dataset.dirty = '1';
    else onField(el, false);
  });
  document.addEventListener('submit', async (e) => {
    const form = e.target;
    if (form.id === 'promoForm') {
      e.preventDefault();
      if (form.querySelector('[type="submit"]').disabled) return;
      const draft = ui.qrDraft;
      const url = form.elements.url.value.trim();
      const caption = form.elements.caption.value.trim();
      ui.qrSaving = true;
      updatePromoQr();
      const result = await act('promoQr', { url, caption });
      if (result) {
        S.show.info.promoUrl = url;
        S.show.info.promoCaption = caption;
        if (draft === ui.qrDraft) ui.qrDraft = null;
        toast(url ? 'อัปเดต Promo QR แล้ว' : 'นำ QR ออกจากจอแล้ว');
      }
      ui.qrSaving = false;
      render();
      return;
    }
    const input = form.dataset.mixerSettings;
    if (!input) return;
    e.preventDefault();
    const button = form.querySelector('[type="submit"]');
    if (!connected() || button.disabled) return;
    const alias = form.elements.alias.value.trim();
    const color = form.elements.color.value;
    button.disabled = true;
    try {
      await api('/api/action', { method: 'POST', body: JSON.stringify({ type: 'mixerChannel', input, alias, color }) });
      const channel = S.live.audio.find((a) => a.name === input);
      if (channel) Object.assign(channel, { alias, color });
      delete form.dataset.dirty;
      renderAudio();
      toast('บันทึกชื่อและสีแล้ว');
    } catch (error) {
      toast(error.message, true);
    } finally {
      button.disabled = !connected();
    }
  });
  document.addEventListener('toggle', (e) => {
    if (e.target.id === 'sceneOptions' && e.target.isConnected) ui.sceneOptions = e.target.open;
    const { partnerDetails, mixerOptions: input } = e.target.dataset || {};
    if (input && e.target.isConnected) {
      if (e.target.open) mixerOptions.add(input);
      else {
        mixerOptions.delete(input);
        delete e.target.querySelector('form').dataset.dirty;
        renderAudio();
      }
      return;
    }
    if (!partnerDetails || !e.target.isConnected) return;
    if (e.target.open) ui.openCompanies.add(partnerDetails);
    else ui.openCompanies.delete(partnerDetails);
  }, true);
  document.addEventListener('change', async (e) => {
    const el = e.target;
    if (el.dataset.volume || el.dataset.volumeNumber) {
      queueMixerGain(el.dataset.volume || el.dataset.volumeNumber, el.valueAsNumber, true);
      return;
    }
    const devKey = el.dataset.devName || el.dataset.devDevice;
    if (devKey) {
      const [kind, id] = devKey.split(':');
      await act('deviceUpdate', { kind, id, ...(el.dataset.devName ? { name: el.value.trim() } : { device: el.value }) });
      return;
    }
    if (el.dataset.devRes) { await act('deviceUpdate', { kind: 'camera', id: el.dataset.devRes, res: el.value }); return; }
    if (el.dataset.devUrl) { await act('deviceUpdate', { kind: 'guest', id: el.dataset.devUrl, url: el.value.trim() }); return; }
    if (el.dataset.talkSrc) { await act('talk', { box: { index: Number(el.dataset.talkSrc), src: el.value || null } }); return; }
    if (el.dataset.talkSp) { await act('talk', { box: { index: Number(el.dataset.talkSp), speakerId: el.value || null } }); return; }
    if (el.dataset.fxGain) { await act('mixerFx', { input: el.dataset.fxGain, gain: el.valueAsNumber }); return; }
    if (el.dataset.fxSync) { await act('mixerFx', { input: el.dataset.fxSync, sync: el.valueAsNumber || 0 }); return; }
    if (el.id === 'showPackageFile') {
      const file = el.files[0];
      el.value = '';
      if (!file || !confirm(`นำเข้า ${file.name} แทนข้อมูลไลฟ์และ Partner ตอนนี้หรือไม่? ระบบจะสำรองข้อมูลเดิมไว้ในโฟลเดอร์ data`)) return;
      ui.packageProgress = 'กำลังนำเข้า…';
      render();
      try {
        const r = await api('/api/show-package', { method: 'PUT', body: file });
        ui.editingSpeaker = null;
        ui.openCompanies.clear();
        toast(`นำเข้าแล้ว · Partner ${r.partners} ราย · คลิปหน้ารอ ${r.clips} คลิป`);
      } catch (err) { toast(err.message, true); }
      ui.packageProgress = '';
      render();
      return;
    }
    if (el.id === 'waitingClipFile') {
      const files = [...el.files];
      el.value = '';
      if (files.length) await uploadWaitingClips(files);
      return;
    }
    if (el.dataset.company) {
      await act('partnerUpdate', { id: el.dataset.company, company: { [el.dataset.companyField]: el.value } });
      return;
    }
    if (el.dataset.upload) {
      const file = el.files[0];
      if (!file) return;
      try {
        await api(`/api/partners/${el.dataset.upload}/logo`, { method: 'POST', body: file, headers: { 'Content-Type': file.type } });
        toast('อัปโหลดโลโก้แล้ว');
      } catch (err) { toast(err.message, true); }
      return;
    }
    onField(el, true);
  });
  document.addEventListener('focusout', () => setTimeout(render, 0));

  // Number keys select scenes, T = TAKE (computer or iPad with keyboard).
  document.addEventListener('keydown', (e) => {
    if (!S || !ready() || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) return;
    if (ui.tab !== 'live') return;
    const scene = S.scenes[Number(e.key) - 1];
    if (scene && (scene.id !== 'waiting' || S.live.waitingInstalled)) { e.preventDefault(); act('scene', { id: scene.id }); }
    else if ((e.key === 't' || e.key === 'T') && S.live.studio) { e.preventDefault(); act('take'); }
  });

  // hold-to-confirm buttons
  let holdTimer = null;
  function startHold(kind) {
    ui.holding = kind;
    render();
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      ui.holding = null;
      if (navigator.vibrate) navigator.vibrate(40);
      if (kind === 'live') act('stream', { on: !S.live.stream.active });
      else act('record', { on: !S.live.record.active });
      render();
    }, 1500);
  }
  function cancelHold() {
    if (!ui.holding) return;
    clearTimeout(holdTimer);
    ui.holding = null;
    render();
  }
  document.addEventListener('pointerdown', (e) => {
    const b = e.target.closest('[data-hold]');
    if (b && !b.disabled) { e.preventDefault(); startHold(b.dataset.hold); }
  });
  document.addEventListener('pointerup', cancelHold);
  document.addEventListener('pointercancel', cancelHold);
  document.addEventListener('pointerout', (e) => { if (e.target.closest?.('[data-hold]') && !e.relatedTarget?.closest?.('[data-hold]')) cancelHold(); });
  document.addEventListener('contextmenu', (e) => { if (e.target.closest('[data-hold]')) e.preventDefault(); });

  // ---------- loaders ----------
  async function loadPairing() {
    try { ui.pairing = (await api('/api/pairing')).nets; } catch { ui.pairing = []; }
    render();
  }
  async function loadDevices() {
    try { ui.devices = await api('/api/devices'); } catch (err) { toast(err.message, true); }
    render();
  }
  async function loadPreflight() {
    ui.preflight = null;
    render();
    try { ui.preflight = (await api('/api/preflight')).checks; } catch (err) { toast(err.message, true); }
    render();
  }
  function onTab() {
    if (ui.tab === 'settings') {
      if (!ui.pairing) loadPairing();
      loadPreflight();
      if (S?.live.installed && !ui.devices) loadDevices();
    }
    const hash = ui.tab === 'live' ? (ui.ptab === 'audio' ? '#mixer' : '') : `#${ui.tab}`;
    if (location.hash !== hash) history.replaceState(null, '', location.pathname + location.search + hash);
    window.scrollTo({ top: 0 });
  }

  // Program monitor (iPad / desktop only).
  const monitorWipe = mountLogoWipe($('secMonitor'));
  const monitorVisible = () => document.visibilityState === 'visible' && ui.tab === 'live' && ui.ptab !== 'audio' && window.innerWidth > 760;
  let lastUrl = null, monitorRequest = null, monitorWipeId = 0, wipePlaying = false;

  async function updateProgramImage() {
    if (monitorRequest || !monitorVisible() || !ready()) return false;
    const controller = new AbortController();
    monitorRequest = controller;
    const timeout = setTimeout(() => controller.abort(), 1200);
    try {
      const res = await fetch('/api/program.jpg', { headers: { 'x-ix-token': TOKEN }, signal: controller.signal });
      if (res.status !== 200) return false;
      const url = URL.createObjectURL(await res.blob());
      const frame = new Image();
      frame.src = url;
      try {
        await frame.decode();
        if (controller.signal.aborted) return false;
        $('programImg').src = url;
        $('monEmpty').hidden = true;
        if (lastUrl) URL.revokeObjectURL(lastUrl);
        lastUrl = url;
        return true;
      } finally {
        if (lastUrl !== url) URL.revokeObjectURL(url);
      }
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
      if (monitorRequest === controller) monitorRequest = null;
    }
  }

  async function pollProgram() {
    if (!wipePlaying) await updateProgramImage();
    if (!ready()) {
      $('programImg').removeAttribute('src');
      $('monEmpty').hidden = false;
      if (lastUrl) URL.revokeObjectURL(lastUrl);
      lastUrl = null;
    }
    setTimeout(pollProgram, 1000);
  }

  async function playMonitorWipe(duration) {
    if (!monitorVisible() || !ready()) return;
    monitorRequest?.abort();
    monitorRequest = null;
    const id = ++monitorWipeId;
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const frameAt = performance.now() + duration;
    wipePlaying = true;
    try {
      await monitorWipe.play(S.show.brand.blue || '#0047AF', async () => {
        await wait(Math.max(0, frameAt - performance.now()));
        if (id !== monitorWipeId || await updateProgramImage()) return;
        await wait(150);
        if (id === monitorWipeId) await updateProgramImage();
      });
    } finally {
      if (id === monitorWipeId) wipePlaying = false;
    }
  }

  // Device previews: one small frame per camera/screen every 2s while Settings is open.
  const previewUrls = new Map();
  setInterval(async () => {
    if (!S || ui.tab !== 'settings' || document.hidden || !connected()) return;
    for (const img of document.querySelectorAll('img[data-preview]')) {
      const name = img.dataset.preview;
      try {
        const res = await fetch(`/api/source.jpg?name=${encodeURIComponent(name)}`, { headers: { 'x-ix-token': TOKEN } });
        if (res.status !== 200) { img.removeAttribute('src'); continue; }
        const url = URL.createObjectURL(await res.blob());
        if (previewUrls.has(name)) URL.revokeObjectURL(previewUrls.get(name));
        previewUrls.set(name, url);
        img.src = url;
      } catch {}
    }
  }, 2000);

  // countdown + lower-third labels tick locally
  setInterval(() => {
    if (!S) return;
    const run = S.live.countdown.endsAt;
    if (run) {
      const left = Math.max(0, Math.round((run - Date.now()) / 1000));
      document.querySelectorAll('[data-cd]').forEach((el) => (el.textContent = `${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`));
    }
    if (S.live.lowerThird.speakerId && S.live.lowerThird.until < Date.now()) render();
  }, 500);

  // ---------- live connection ----------
  let es = null;
  let fails = 0;
  let offline = false;
  let stopped = false;
  function markStopped() {
    offline = true;
    stopped = true;
    render();
  }
  function connect() {
    if (es) es.close();
    fails = 0;
    es = new EventSource(`/events?t=${encodeURIComponent(TOKEN)}`);
    es.addEventListener('open', () => { stopped = false; });
    es.addEventListener('state', (e) => {
      if (stopped) return;
      fails = 0;
      offline = false;
      const first = !S;
      S = JSON.parse(e.data);
      settle();
      $('locked').hidden = true;
      $('app').hidden = false;
      render();
      if (first) onTab();
    });
    es.addEventListener('shutdown', markStopped);
    es.addEventListener('wipe', (e) => playMonitorWipe(JSON.parse(e.data).duration ?? 1050));
    es.addEventListener('levels', (e) => {
      levels = JSON.parse(e.data);
      lastLevelFrame = Date.now();
      applyLevels();
    });
    es.onerror = async () => {
      fails++;
      if (!offline && S) { offline = true; render(); }
      if (!stopped && (fails === 3 || es.readyState === EventSource.CLOSED)) {
        try { await api('/api/state'); } catch {}
      }
    };
  }

  if (!TOKEN) lock();
  else {
    connect();
    pollProgram();
  }
})();
