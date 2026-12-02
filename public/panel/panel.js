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
  // In-page confirm: OBS docks and some embedded browsers silently block window.confirm().
  function ask(message) {
    const dlg = document.getElementById('askDialog');
    dlg.querySelector('p').textContent = message;
    dlg.returnValue = '';
    dlg.showModal();
    return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true }));
  }
  // PC: the pre-show setup under the live controls starts folded so the live page stays short.
  body.classList.toggle('setup-open', localStorage.getItem('ix-setup-open') === '1');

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
  const startTab = ['info', 'partner', 'settings', 'rundown'].includes(startView) ? startView : 'live';
  // [id, label, short label for the one-row phone nav]
  const panelTabs = [['live', 'ควบคุมสด', 'สด'], ['rundown', 'ลำดับรายการ', 'ลำดับ'], ['mixer', 'Mixer', 'เสียง'],
    ['info', 'ข้อมูลไลฟ์', 'ข้อมูล'], ['partner', 'Partner', 'Partner'], ['settings', 'ตั้งค่า', 'ตั้งค่า']];
  const rehearsalSteps = [
    ['หน้ารอ', 'เลือกฉากรอเริ่มรายการ แล้วลองนับถอยหลัง'],
    ['เช็กไมค์', 'พูดใส่ไมค์ ดูมิเตอร์ใน Mixer แล้วลองปิดและเปิดไมค์'],
    ['Preview และ TAKE', 'กด Preview ก่อน เลือกฉากหลัก แล้วกด TAKE'],
    ['ลองปุ่ม Safe', 'กด Safe ตรวจว่าขึ้นฉากพักและไมค์เงียบ แล้วออกจาก Safe'],
    ['จบรายการ', 'เลือกฉากจบ แล้วกดจบซ้อมเพื่อคืนฉากก่อนซ้อม']
  ];
  const ui = {
    tab: startTab, tool: startView === 'overlay' ? 'ov' : 'lt',
    ptab: startView === 'mixer' ? 'audio' : startView === 'overlay' ? 'overlay' : startTab === 'live' ? 'scene' : 'more',
    editingSpeaker: null, openCompanies: new Set(), pairing: null, pairNet: 0, devices: null, preflight: null,
    holding: null, waitingClipProgress: '', packageProgress: '', shuttingDown: false, sceneOptions: false, qrDraft: null, qrSaving: false,
    customSceneOpen: false, customSceneName: '', customSceneId: '', customSceneSource: '', customSceneSaving: false,
    booth: localStorage.getItem('ix-booth') === '1', boothScreenMode: localStorage.getItem('ix-booth-screen') || 'same', boothScreenOwn: '', clipUploadUse: 'waiting', boothDisplays: null,
    rehearsalSession: null, rehearsalStep: 0, rehearsalBusy: false, rundownDraft: null, rundownLiveDraft: null, rundownBusy: false,
    musicBusy: null, musicPreviewSlot: null, commentDraft: { name: '', text: '' },
    chatDraft: { platform: 'youtube', source: '', token: '' }, chatBusy: false, chatOpen: false,
    replaySpeed: 100, replayMute: true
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
        if (S.live.studio) return { scene: p.id, preparing: true, key: 'preview', apply() {}, done: (s) => s.live.preview === p.id };
        return { scene: p.id, apply() {}, done: (s) => s.live.program === p.id };
      case 'take': return { take: true, apply() {}, done: (s) => s.live.programName === p.preview };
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
      case 'safe': {
        const back = S.live.safe.prevScene;
        return {
          safe: true,
          scene: p.on ? 'brb' : back,
          apply: () => {},
          done: (s) => s.live.safe.active === p.on && !s.live.safe.pending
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
  let reconnectTimer = null;
  function lock() {
    clearTimeout(reconnectTimer);
    es?.close();
    es = null;
    S = null;
    offline = true;
    previewScene = null;
    const img = $('programImg');
    if (img) {
      delete img.dataset.live;
      img.src = '';
      img.removeAttribute('src');
    }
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
  const sceneName = (id) => S.scenes.find((s) => s.id === id)?.th
    || (id?.startsWith('booth-') && S.live.booth?.name) || S.live.programName || '—';
  const connected = () => !offline && S?.live.obs.connected;
  const ready = () => connected() && S.live.installed;

  /** Replace a container's HTML unless the user is typing inside it. */
  function paint(id, html, keepInput = true) {
    const el = $(id);
    if (!el) return;
    const a = document.activeElement;
    if (keepInput && a && el.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return;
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
    const fmt = S.show.format === '9:16' ? '9:16' : '16:9';
    body.dataset.format = fmt;
    document.documentElement.dataset.format = fmt;
    const L = S.live;

    const activeView = ui.tab === 'live' && ui.ptab === 'audio' ? 'mixer' : ui.tab;
    const menu = (short) => panelTabs.map(([id, t, s]) =>
      `<button class="${activeView === id ? 'on' : ''}" data-act="tab" data-v="${id}" ${activeView === id ? 'aria-current="page"' : ''}${short ? ` aria-label="${t}"` : ''}>${short ? s : t}</button>`).join('');
    paint('nav', menu(false));
    paint('phoneNav', menu(true));
    paint('phoneModes', [['scene', 'ฉาก'], ['setup', 'ตั้งค่ารายการ'], ['overlay', 'Overlay']].map(([id, t]) =>
      `<button class="${ui.ptab === id ? 'on' : ''}" data-act="ptab" data-v="${id}" aria-pressed="${ui.ptab === id}">${t}</button>`).join(''));

    const ok = connected();
    paint('statusPill', ok
      ? `<i></i><span>OBS พร้อม</span><span class="sep opt">|</span><span class="opt">${L.stats.fps} fps${L.stats.drop ? ` · drop ${L.stats.drop}%` : ''}</span><span class="sep">|</span><span>${S.clients} เครื่อง</span>`
      : `<i class="bad"></i><span>OBS ไม่ได้เชื่อมต่อ</span>`);
    paint('phStatus', ok ? `<i></i>OBS เชื่อมต่อแล้ว` : `<i class="bad"></i>OBS ไม่ได้เชื่อมต่อ`);
    $('phTitle').textContent = panelTabs.find(([id]) => id === activeView)?.[1] || '';

    if (!ui.holding) {
      paint('recBtn', holdBtn('rec'));
      paint('liveBtn', holdBtn('live'));
      paint('recBtnPhone', holdBtn('rec', true));
      paint('liveBtnPhone', holdBtn('live', true));
    }
    paint('phCard', `<span>สตรีม</span><b>${L.stream.active ? `On Air ${esc(L.stream.timecode)}` : L.rehearsal ? 'กำลังซ้อม' : 'Offline'}</b>${ui.ptab === 'scene' ? '' : `<span>Program · ${esc(sceneName(L.program))}</span>`}`);

    let banner = '';
    const go =(label) => (ui.tab === 'settings' ? '' : `<button class="btn" data-act="goto" data-v="settings">${label}</button>`);
    const safeMics = (names) => names.map((name) => {
      const channel = L.audio.find((a) => a.name === name);
      return channel?.alias || channel?.label || name;
    }).join(', ');
    const safeProblems = L.safe.restoreFailed?.length ? [`คืนเสียงไมค์ไม่สำเร็จ: ${safeMics(L.safe.restoreFailed)}`] : [
      L.safe.sceneFailed && 'OBS ยังไม่ยืนยันฉากพัก',
      L.safe.unmuted?.length && `ไมค์ยังเปิดอยู่: ${safeMics(L.safe.unmuted)}`,
      L.safe.unverified?.length && `ยืนยันการปิดไมค์ไม่ได้: ${safeMics(L.safe.unverified)}`
    ].filter(Boolean);
    if (stopped) banner = '<div class="banner"><span class="t">ปิด Iconnex Live แล้ว เปิดโปรแกรมใหม่บนเครื่อง OBS เพื่อเชื่อมต่ออีกครั้ง</span></div>';
    else if (offline) banner = '<div class="banner"><span class="t">ขาดการเชื่อมต่อกับโปรแกรม Iconnex Live · กำลังเชื่อมต่อใหม่…</span></div>';
    else if (!ok) banner = `<div class="banner"><span class="t">ยังไม่ได้เชื่อมต่อ OBS ${L.obs.error ? '· ' + esc(L.obs.error) : ''}</span>${go('ไปที่ตั้งค่า')}</div>`;
    else if (!L.installed) banner = `<div class="banner"><span class="t">ยังไม่ได้ติดตั้ง Scene ของ Iconnex Live ใน OBS เครื่องนี้</span>${go('ติดตั้ง')}</div>`;
    else if (safeProblems.length) {
      banner = `<div class="banner bad" role="alert"><span class="t"><b>Safe ยังไม่สมบูรณ์</b> · ${esc(safeProblems.join(' · '))}</span></div>`;
    } else if (L.down?.length || Object.keys(L.cameraFrames || {}).length || L.videoRecovering) {
      const names = (ids) => S.station.devices.cameras.filter((c) => ids.includes(c.id)).map((c) => c.name).join(', ');
      const signal = L.down?.length ? `<b>กล้องไม่มีสัญญาณ</b> · ${esc(names(L.down))}` : '';
      const frames = Object.entries(L.cameraFrames || {}).map(([id, ids]) => `${S.scenes.find((s) => s.id === id)?.th || id} (${names(ids)})`);
      const frame = frames.length ? `<b>ภาพในกรอบฉากผิด</b> · ${esc(frames.join(', '))}` : '';
      const recovery = L.videoRecovering ? 'กำลังรอ OBS ยืนยันการคืนภาพหรือรูปแบบฉาก' : '';
      banner = `<div class="banner bad" role="alert"><span class="t">${[signal, frame, recovery].filter(Boolean).join('<br>')}</span>${go('ดูอุปกรณ์')}</div>`;
    }
    paint('banner', banner);
    const mockPartners = S.show.partners.some(({ mock, on }) => mock && on);
    paint('testDataNotice', S.show.rundown?.test || mockPartners ? '<div class="banner"><b>ข้อมูลทดสอบ</b>' + (mockPartners ? '<span>รายชื่อ Partner ที่กำกับว่าสมมติเป็นข้อมูลตัวอย่าง</span>' : '') + '</div>' : '');
    renderRehearsal();
    if (ui.tab === 'rundown') renderRundown();

    renderScenes();
    renderPreview();
    renderSceneSetup();
    renderQuickAudio();
    renderAudio();
    renderMonitor();
    const safeBusy = L.safe.pending || ops.some((op) => op.safe);
    const safeLabel = safeBusy ? 'กำลังเปลี่ยน Safe…' : L.safe.restoreFailed?.length ? 'ลองคืนเสียงไมค์อีกครั้ง'
      : L.safe.active ? 'ออกจาก Safe · กลับ Scene เดิม' : 'Safe · ตัดไปพัก และปิดไมค์ทั้งหมด';
    const safeHtml = `<button class="safe ${L.safe.active ? 'on' : ''}" data-act="safe" ${ready() && !safeBusy && !(L.rehearsal && L.rehearsalRun?.status === 'running') ? '' : 'disabled'}>${icon(IC.shield, 20, 2)}${safeLabel}</button>`;
    paint('secSafe', safeHtml);
    paint('phoneSafe', ui.ptab === 'more' ? '' : safeHtml);
    renderTools();
    renderInfo();
    renderSetup();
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

  const rundownActive = (run) => ['running', 'paused', 'failed'].includes(run?.status);
  const rundownPlan = () => S.show.rundown || { test: false, steps: [] };
  const rundownDraft = () => ui.rundownDraft ??= structuredClone(rundownPlan());
  const sameRundownStep = (a, b) => {
    if (!a || !b || a.type !== b.type) return false;
    return a.type === 'clip'
      ? a.file === b.file && (a.startMs || 0) === (b.startMs || 0) && (a.endMs ?? null) === (b.endMs ?? null)
      : a.scene === b.scene && a.seconds === b.seconds;
  };
  function syncRundownLiveDraft(run) {
    if (!rundownActive(run)) {
      ui.rundownLiveDraft = null;
      return;
    }
    ui.rundownDraft = null;
    const draft = ui.rundownLiveDraft;
    if (!draft) return;
    if (run.index < draft.baseIndex) {
      ui.rundownLiveDraft = null;
      return;
    }
    if (run.index > draft.baseIndex) {
      const liveSteps = rundownPlan().steps;
      for (let k = draft.baseIndex + 1; k <= run.index; k++) {
        const match = draft.steps.findIndex((step) => sameRundownStep(step, liveSteps[k]));
        if (match >= 0) draft.steps.splice(match, 1);
      }
      draft.baseIndex = run.index;
      draft.rebased = true;
    }
  }
  const rundownLiveDraft = () => {
    const run = S.live.rundown;
    if (!rundownActive(run)) return null;
    syncRundownLiveDraft(run);
    return ui.rundownLiveDraft ??= {
      baseIndex: run.index,
      steps: structuredClone(rundownPlan().steps.slice(run.index + 1)),
      rebased: false
    };
  };
  const rundownTime = (ms) => {
    const seconds = Math.max(0, Math.ceil(ms / 1000));
    return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
  };

  function renderRundown() {
    renderSceneMusic();
    const run = S.live.rundown;
    const active = rundownActive(run);
    syncRundownLiveDraft(run);
    const livePlan = rundownPlan();
    const plan = active
      ? { test: livePlan.test, steps: [...livePlan.steps.slice(0, run.index + 1), ...(ui.rundownLiveDraft ? ui.rundownLiveDraft.steps : livePlan.steps.slice(run.index + 1))] }
      : ui.rundownDraft || livePlan;
    const clips = S.show.waitingClips || [];
    const scenes = S.scenes.filter(({ custom }) => !custom);
    const stepName = (step) => step?.type === 'clip'
      ? clips.find(({ file }) => file === step.file)?.name || 'คลิปที่ถูกลบ'
      : scenes.find(({ id }) => id === step?.scene)?.th || '—';
    const locked = active || ui.rundownBusy;
    const disable = locked ? 'disabled' : '';
    const noStart = !ready() || locked || !plan.steps.length || !!ui.rundownDraft;
    const status = { running: 'กำลังรัน', paused: 'พักอยู่', failed: 'รอการแก้ไข', stopped: 'คืนการควบคุมแล้ว', complete: 'รันครบแล้ว' };
    const control = (command, label, disabled = false) => '<button class="btn ghost" data-act="rundownControl" data-v="' + command + '" ' + (disabled || ui.rundownBusy ? 'disabled' : '') + '>' + label + '</button>';
    const options = (items, selected, label) => (items.some(([value]) => value === selected) ? '' : '<option selected value="">' + label + '</option>') +
      items.map(([value, name]) => '<option value="' + esc(value) + '" ' + (value === selected ? 'selected' : '') + '>' + esc(name) + '</option>').join('');
    const rows = plan.steps.map((step, i) => {
      const name = stepName(step);
      const past = active && i < run.index;
      const current = active && i === run.index;
      const rowLocked = ui.rundownBusy || (active && i <= run.index);
      const rowDisable = rowLocked ? 'disabled' : '';
      const canUp = !rowLocked && !!plan.steps[i - 1] && (!active || i - 1 > run.index);
      const canDown = !rowLocked && !!plan.steps[i + 1];
      const isClip = step.type === 'clip';
      const range = step.startMs || step.endMs != null
        ? clipTime(step.startMs || 0) + ' – ' + (step.endMs != null ? clipTime(step.endMs) : 'จบคลิป') : 'เล่นทั้งคลิป';
      const stateAttr = active ? ' data-state="' + (past ? 'done' : current ? 'current' : 'upcoming') + '"' : '';
      return '<li class="rundown-row"' + (current ? ' aria-current="step"' : '') + stateAttr + '>'
        + '<span class="rundown-order">' + (i + 1) + '</span>'
        + '<label><span>' + (isClip ? 'คลิป' : 'ฉาก') + '</span><select data-rundown-field="' + (isClip ? 'file' : 'scene') + '" data-index="' + i + '" ' + rowDisable + '>'
        + (isClip ? options(clips.map(({ file, name }) => [file, name]), step.file, 'เลือกคลิป') : options(scenes.map(({ id, th }) => [id, th]), step.scene, 'เลือกฉาก')) + '</select></label>'
        + (isClip ? '<div class="rundown-length"><button class="btn ghost rundown-trim" data-act="rundownTrim" data-v="' + i + '" ' + rowDisable + '>เลือกช่วง</button><small>' + range + '</small></div>' : '<label class="rundown-length"><span>วินาที</span><input type="number" min="' + (i === plan.steps.length - 1 ? 0 : 1) + '" max="3600" data-rundown-field="seconds" data-index="' + i + '" value="' + esc(step.seconds) + '" ' + rowDisable + '></label>')
        + '<div class="rundown-row-actions">'
        + [-1, 1].map((offset) => '<button class="btn icon" data-act="rundownMove" data-v="' + i + '" data-dir="' + offset + '" aria-label="เลื่อน ' + esc(name) + (offset < 0 ? ' ขึ้น' : ' ลง') + '" ' + ((offset < 0 ? !canUp : !canDown) ? 'disabled' : '') + '>' + (offset < 0 ? '↑' : '↓') + '</button>').join('')
        + '<button class="btn ghost" data-act="rundownRemove" data-v="' + i + '" aria-label="ลบ ' + esc(name) + '" ' + rowDisable + '>ลบ</button></div></li>';
    }).join('');
    const summary = run ? '<div class="rundown-status"><div class="rundown-now" aria-live="polite"><span>' + status[run.status] + ' · ' + (run.mode === 'live' ? 'ออกอากาศ' : 'ซ้อม') + '</span>'
      + '<strong>' + esc(stepName(livePlan.steps[run.index])) + '</strong></div>'
      + (active ? '<div class="rundown-next"><span>ถัดไป</span><strong>' + esc(stepName(livePlan.steps[run.index + 1])) + '</strong></div><output aria-live="off" aria-label="เวลาที่เหลือ" data-rundown-clock>—</output>' : '')
      + (run.error ? '<p role="alert">' + esc(run.error) + '</p>' : '')
      + (active ? '<div class="rundown-controls">'
        + (run.status === 'failed' ? control('retry', 'ลองอีกครั้ง', run.busy) + control('skip', 'ข้ามขั้นนี้', run.busy)
          : (run.status === 'paused' ? control('resume', 'เล่นต่อ', run.busy) : control('pause', 'พัก', !run.entered || run.busy))
            + control('skip', 'ข้ามไปขั้นถัดไป', (run.status === 'running' && !run.entered) || run.busy))
        + control('stop', 'หยุดสคริปต์') + '</div>' : '') + '</div>' : '';
    const canEditLive = active && !ui.rundownBusy && plan.steps.length < 40;
    const liveApplyBar = ui.rundownLiveDraft ? '<div class="rundown-live-apply">'
      + '<span class="small ' + (ui.rundownLiveDraft.rebased ? 'warn' : '') + '">'
      + (ui.rundownLiveDraft.rebased ? 'ขั้นที่ ' + (run.index + 1) + ' เริ่มเล่นแล้ว · ตรวจคิวถัดไปก่อนกดอัปเดต' : 'มีการแก้ไขคิวที่ยังไม่บันทึก · กด “อัปเดตคิว” เพื่อให้มีผล')
      + '</span><div class="rundown-controls">'
      + '<button class="btn sm" data-act="rundownUpdateQueue" ' + (ui.rundownBusy || run.busy ? 'disabled' : '') + '>อัปเดตคิว</button>'
      + '<button class="btn sm ghost" data-act="rundownDiscard" ' + (ui.rundownBusy ? 'disabled' : '') + '>ยกเลิกการแก้ไข</button>'
      + '</div></div>' : '';
    const liveEditBar = active ? '<div class="rundown-live-edit' + (ui.rundownLiveDraft ? ' dirty' : '') + '">'
      + '<div class="rundown-live-head"><strong>แทรก / แก้คิวที่ยังไม่ถึง</strong>'
      + '<span class="small muted">เพิ่มหรือสลับขั้นถัดไปได้ระหว่างไลฟ์ โดยไม่ตัดภาพที่กำลังออกอากาศ</span></div>'
      + '<div class="rundown-controls">'
      + '<button class="btn sm ghost" data-act="rundownInsert" data-v="scene" data-pos="next" ' + (canEditLive ? '' : 'disabled') + '>+ แทรกฉากถัดไป</button>'
      + '<button class="btn sm ghost" data-act="rundownInsert" data-v="clip" data-pos="next" ' + (canEditLive && clips.length ? '' : 'disabled') + '>+ แทรกคลิปถัดไป</button>'
      + '<button class="btn sm ghost" data-act="rundownInsert" data-v="scene" data-pos="end" ' + (canEditLive ? '' : 'disabled') + '>+ เพิ่มฉากท้ายคิว</button>'
      + '<button class="btn sm ghost" data-act="rundownInsert" data-v="clip" data-pos="end" ' + (canEditLive && clips.length ? '' : 'disabled') + '>+ เพิ่มคลิปท้ายคิว</button>'
      + '<button class="btn sm ghost" data-act="pickWaitingClip" data-v="booth" ' + (ui.waitingClipProgress || offline ? 'disabled' : '') + '>' + esc(ui.waitingClipProgress || '+ อัปโหลดคลิปใหม่') + '</button>'
      + '</div>' + liveApplyBar + '</div>' : '';
    paint('rundownEditor', '<div class="card rundown-card"><header class="rundown-head"><h1>ลำดับรายการ</h1>'
      + '<label class="rundown-test"><input type="checkbox" data-rundown-test ' + (plan.test ? 'checked' : '') + ' ' + disable + '>แสดงป้ายข้อมูลทดสอบ</label></header>'
      + summary + liveEditBar + '<ol class="rundown-list">' + rows + '</ol>'
      + (active && ui.rundownLiveDraft && plan.steps.length > 5 ? liveApplyBar : '')
      + (!plan.steps.length ? '<p class="muted">เพิ่มฉากหรือคลิปเพื่อวางลำดับรายการ</p>' : '')
      + (!active ? '<div class="rundown-controls"><button class="btn ghost" data-act="rundownAdd" data-v="scene" ' + disable + '>เพิ่มฉาก</button>'
        + '<button class="btn ghost" data-act="rundownAdd" data-v="clip" ' + (locked || !clips.length ? 'disabled' : '') + '>เพิ่มคลิป</button>'
        + '<button class="btn ghost" data-act="pickWaitingClip" data-v="booth" ' + (ui.waitingClipProgress || offline ? 'disabled' : '') + '>' + esc(ui.waitingClipProgress || '+ อัปโหลดคลิปใหม่') + '</button>'
        + (ui.rundownDraft ? '<button class="btn" data-act="rundownSave" ' + disable + '>บันทึกลำดับ</button><button class="btn ghost" data-act="rundownDiscard" ' + disable + '>ยกเลิกการแก้ไข</button>' : '')
        + '</div><div class="rundown-controls rundown-start"><button class="btn ghost" data-act="rundownStart" data-v="rehearsal" ' + (noStart || S.live.stream.active ? 'disabled' : '') + '>ซ้อมลำดับนี้</button>'
        + '<button class="btn" data-act="rundownStart" data-v="live" ' + (noStart || !S.live.stream.active ? 'disabled' : '') + '>รันรายการ</button>'
        + (!S.live.stream.active ? '<span class="muted">กดเริ่มสตรีมก่อนรันรายการจริง</span>' : '') + '</div>' : '')
      + '</div>', false);
    updateRundownClock();
  }

  function updateRundownClock() {
    const clock = $('viewRundown').querySelector('[data-rundown-clock]');
    const run = S.live.rundown;
    if (!clock || !run) return;
    const left = run.status === 'running' && run.deadline ? run.deadline - Date.now() : run.remainingMs;
    clock.textContent = Number.isFinite(left) ? rundownTime(left) : '—';
  }

  function clipTime(ms) {
    const seconds = Math.floor(ms / 1000);
    const fraction = ms % 1000;
    return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0')
      + (fraction ? '.' + String(fraction).padStart(3, '0').replace(/0+$/, '') : '');
  }

  function parseClipTime(value) {
    const text = value.trim();
    if (!/^(?:\d+)(?::[0-5]?\d){0,2}(?:\.\d{1,3})?$/.test(text)) return NaN;
    return Math.round(text.split(':').reduce((total, part) => total * 60 + Number(part), 0) * 1000);
  }

  function openClipRange(index) {
    const run = S.live.rundown;
    const active = rundownActive(run);
    if (active && index <= run.index) return;
    syncRundownLiveDraft(run);
    const step = active
      ? (ui.rundownLiveDraft ? ui.rundownLiveDraft.steps[index - (run.index + 1)] : rundownPlan().steps[index])
      : (ui.rundownDraft || rundownPlan()).steps[index];
    const clip = S.show.waitingClips.find(({ file }) => file === step?.file);
    if (!clip) return toast('เลือกคลิปจากคลังก่อน', true);
    const dialog = $('clipRangeDialog');
    const form = $('clipRangeForm');
    const preview = $('clipRangePreview');
    form.dataset.index = index;
    form.dataset.file = clip.file;
    form.elements.start.value = clipTime(step.startMs || 0);
    form.elements.end.value = step.endMs != null ? clipTime(step.endMs) : '';
    $('clipRangeName').textContent = clip.name;
    $('clipRangeError').hidden = true;
    preview.src = '/media/waiting/' + encodeURIComponent(clip.file) + '?t=' + encodeURIComponent(TOKEN);
    dialog.showModal();
  }

  function saveClipRange(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const index = Number(form.dataset.index);
    const run = S.live.rundown;
    const active = rundownActive(run);
    syncRundownLiveDraft(run);
    const current = active
      ? (index > run.index ? (ui.rundownLiveDraft ? ui.rundownLiveDraft.steps[index - (run.index + 1)] : rundownPlan().steps[index]) : null)
      : (ui.rundownDraft || rundownPlan()).steps[index];
    const start = form.elements.start.value.trim() ? parseClipTime(form.elements.start.value) : 0;
    const end = form.elements.end.value.trim() ? parseClipTime(form.elements.end.value) : null;
    const duration = $('clipRangePreview').duration * 1000;
    const error = $('clipRangeError');
    if (active && index <= run.index) {
      error.textContent = 'ขั้นนี้เริ่มเล่นไปแล้ว · ปิดและตรวจคิวอีกครั้ง';
    } else if (current?.file !== form.dataset.file) {
      error.textContent = 'ลำดับรายการเปลี่ยนแล้ว · ปิดและเปิดคลิปอีกครั้ง';
    } else if (!Number.isSafeInteger(start) || (end !== null && (!Number.isSafeInteger(end) || end <= start))) {
      error.textContent = 'กรอกเวลาให้ถูกต้องและให้เวลาจบอยู่หลังเวลาเริ่ม';
    } else if (Number.isFinite(duration) && (start >= duration || (end !== null && end > duration))) {
      error.textContent = 'เวลาที่เลือกอยู่เลยความยาวของคลิป';
    } else {
      const step = active
        ? rundownLiveDraft().steps[index - (run.index + 1)]
        : rundownDraft().steps[index];
      if (!step) {
        error.textContent = 'ลำดับรายการเปลี่ยนแล้ว · ปิดและเปิดคลิปอีกครั้ง';
        error.hidden = false;
        return;
      }
      if (start) step.startMs = start;
      else delete step.startMs;
      if (end !== null) step.endMs = end;
      else delete step.endMs;
      $('clipRangeDialog').close();
      renderRundown();
      return;
    }
    error.hidden = false;
  }

  $('clipRangeForm').addEventListener('submit', saveClipRange);
  $('clipRangeDialog').addEventListener('close', () => {
    const preview = $('clipRangePreview');
    preview.pause();
    preview.removeAttribute('src');
    preview.load();
  });

  const musicSlots = [
    ['waiting', 'Waiting / เริ่มเร็ว ๆ นี้', 'เล่นวน'],
    ['brb', 'พักสักครู่', 'เล่นวน'],
    ['ending', 'จบรายการ', 'เล่นครั้งเดียว']
  ];

  function songFor(slot) {
    const songs = S.show.sceneMusic || {};
    if (Object.hasOwn(songs, slot)) return songs[slot];
    if (slot !== 'ending' && S.station.music) return { file: 'legacy', name: S.station.music };
    return null;
  }

  function renderSceneMusic() {
    const disabled = offline || S.live.install.running || !!ui.musicBusy;
    const off = disabled ? 'disabled' : '';
    const shared = '<div class="scene-music-shared"><button class="btn ghost" data-act="sceneMusicPick" data-v="all" ' + off + '>ใช้เพลงเดียว เล่นต่อข้ามฉาก</button>'
      + '<input type="file" id="sceneMusic-all" accept=".mp3,.m4a,.aac,.wav,.ogg,.flac" data-scene-music="all" ' + off + ' hidden>'
      + (ui.musicBusy === 'all' ? '<span class="muted" role="status">กำลังอัปโหลดเพลง…</span>'
        : S.live.sharedMusic ? '<span class="muted">พักเพลงเมื่อไปฉากอื่น แล้วเล่นต่อจากเดิมเมื่อกลับมา</span>' : '') + '</div>';
    paint('sceneMusicSlots', shared + '<ul class="scene-music-list">' + musicSlots.map(([slot, label, mode]) => {
      const song = songFor(slot);
      const filename = ui.musicBusy === slot ? 'กำลังบันทึก…' : song?.name || 'ไม่มีเพลง';
      return '<li class="scene-music-row"><div><b>' + label + '</b> <span class="muted">' + (S.live.sharedMusic ? 'เล่นต่อจากเดิม' : mode)
        + '</span><span class="scene-music-name">' + esc(filename) + '</span></div><div class="scene-music-actions">'
        + '<button class="btn ghost" data-act="sceneMusicPick" data-v="' + slot + '" ' + (disabled ? 'disabled' : '') + '>เลือกไฟล์</button>'
        + '<button class="btn ghost" data-act="sceneMusicPreview" data-v="' + slot + '" ' + (disabled || !song ? 'disabled' : '') + '>ฟังตัวอย่าง</button>'
        + '<button class="btn ghost" data-act="sceneMusicRemove" data-v="' + slot + '" ' + (disabled || !song ? 'disabled' : '') + '>เอาเพลงออก</button>'
        + '<input type="file" id="sceneMusic-' + slot + '" accept=".mp3,.m4a,.aac,.wav,.ogg,.flac" data-scene-music="' + slot + '" ' + (disabled ? 'disabled' : '') + ' hidden></div></li>';
    }).join('') + '</ul>'
    + (S.live.musicWarning ? '<p class="scene-music-warning" role="status">บันทึกเพลงแล้ว · OBS แจ้งว่า ' + esc(S.live.musicWarning) + '</p>' : ''));
  }

  function clearMusicPreview() {
    if (!ui.musicPreviewSlot) return;
    const audio = $('sceneMusicPreview');
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    audio.hidden = true;
    ui.musicPreviewSlot = null;
  }

  async function saveSceneMusic(slot, file) {
    if (ui.musicBusy) return;
    ui.musicBusy = slot;
    if (ui.musicPreviewSlot === slot || slot === 'all') clearMusicPreview();
    renderSceneMusic();
    try {
      const opts = file ? { method: 'PUT', body: file, headers: { 'x-ix-filename': encodeURIComponent(file.name) } } : { method: 'DELETE' };
      const result = await api('/api/scene-music/' + slot, opts);
      const saved = slot === 'all' ? 'ใช้เพลงนี้ครบทั้ง 3 ช่องแล้ว' : file ? 'เลือกเพลงแล้ว' : 'เอาเพลงออกแล้ว';
      toast(result.warning ? 'บันทึกแล้ว · ' + result.warning : saved, !!result.warning);
    } catch (error) { toast(error.message, true); }
    finally {
      ui.musicBusy = null;
      renderSceneMusic();
    }
  }

  function renderRehearsal() {
    const L = S.live;
    const run = L.rehearsalRun;
    const running = run?.status === 'running';
    const labels = { queued: 'รอทดสอบ', running: 'กำลังทดสอบ', passed: 'ผ่าน', warn: 'ควรตรวจ', failed: 'ไม่ผ่าน', cancelled: 'หยุดแล้ว' };
    const results = run ? `<div class="rehearsal-results">
      <div class="rehearsal-summary" role="status"><b>${run.status === 'passed' && run.steps.some((item) => item.status === 'warn') ? 'จบการทดสอบ · มีข้อควรตรวจ' : labels[run.status]}</b>
        ${run.error ? `<span>${esc(run.error)}</span>` : ''}
        ${run.file ? `<span>ไฟล์อัดบนเครื่อง OBS: <small>${esc(run.file)}</small></span>` : ''}
      </div>
      <ul>${run.steps.map(({ label, status, note }) => `<li><span data-result="${status}">${labels[status]}</span><div><b>${label}</b>${note ? `<small>${esc(note)}</small>` : ''}</div></li>`).join('')}</ul>
    </div>` : '';
    if (!L.rehearsal) {
      ui.rehearsalSession = null;
      const sceneView = ui.tab === 'live' && ui.ptab === 'scene' && !ui.booth;
      // The start button lives in the Scene card's Program bar (renderScenes); only results show here.
      paint('rehearsal', sceneView && (running || run?.status === 'failed') ? results : '', false);
      return;
    }
    if (ui.rehearsalSession !== L.rehearsal.startedAt) {
      ui.rehearsalSession = L.rehearsal.startedAt;
      ui.rehearsalStep = 0;
    }
    const instruction = rehearsalSteps[ui.rehearsalStep][1];
    paint('rehearsal', `<section class="rehearsal-card" aria-label="โหมดซ้อมออกงาน">
      <div class="rehearsal-head">
        <div><b>กำลังซ้อมออกงาน</b><span>ปิดการเริ่มสตรีมจากแผงควบคุม</span></div>
        ${running
          ? `<button class="btn ghost" data-act="rehearsalAutoStop" ${connected() ? '' : 'disabled'}>หยุดทดสอบ</button>`
          : `<button class="btn" data-act="rehearsalAuto" ${ready() && L.waitingInstalled && !L.install.running && !L.record.active && !L.safe.active && !ui.rehearsalBusy ? '' : 'disabled'}>ซ้อมอัตโนมัติ</button>
            <button class="btn ghost" data-act="rehearsalEnd" ${ready() && !L.install.running && !ui.rehearsalBusy ? '' : 'disabled'}>จบซ้อม</button>`}
      </div>
      ${running ? '' : `<div class="rehearsal-guide">
        <label><span>ขั้นตอนซ้อม</span><select data-rehearsal-step>${rehearsalSteps.map(([label], i) =>
          `<option value="${i}" ${i === ui.rehearsalStep ? 'selected' : ''}>${i + 1}. ${label}</option>`).join('')}</select></label>
        <p aria-live="polite">${instruction}</p>
      </div>`}
      ${results}
    </section>`, false);
  }

  function holdBtn(kind, phone = false) {
    const L = S.live;
    const holding = ui.holding === kind;
    const disabled = ready() && !L.install.running && !(L.rehearsal && L.rehearsalRun?.status === 'running') ? '' : 'disabled';
    if (kind === 'live') {
      if (L.rehearsal) return '<button class="hold live" disabled><span class="txt"><b>กำลังซ้อม</b><small>จบซ้อมก่อนเริ่มไลฟ์</small></span></button>';
      const on = L.stream.active;
      const title = holding ? 'ค้างไว้…' : on ? (phone ? 'จบไลฟ์' : `ON AIR ${esc(L.stream.timecode)}`) : 'เริ่มไลฟ์';
      const hint = holding ? 'ปล่อยเพื่อยกเลิก' : on ? 'กดค้างเพื่อจบไลฟ์' : 'กดค้าง 1.5 วินาที';
      return `<button class="hold live ${on ? 'on' : ''} ${holding ? 'holding' : ''}" data-hold="live" ${disabled}><span class="fill"></span>${on && !phone ? '<span class="pulse"></span>' : ''}<span class="txt"><b>${title}</b><small>${hint}</small></span></button>`;
    }
    const on = L.record.active;
    // Phone: short title, timecode below, so it fits the narrow button.
    const title = on ? (phone ? 'หยุดอัด' : `REC ${esc(L.record.timecode)}`) : 'อัดวิดีโอ';
    const hint = holding ? 'ปล่อยเพื่อยกเลิก' : on ? (phone ? esc(L.record.timecode.split('.')[0]) : 'กดค้างเพื่อหยุด') : 'กดค้างเพื่อเริ่ม';
    return `<button class="hold rec ${on ? 'on' : ''} ${holding ? 'holding' : ''}" data-hold="rec" ${disabled}><span class="fill"></span><span class="ic ${on ? 'sq' : ''}"></span><span class="txt"><b>${title}</b><small>${hint}</small></span></button>`;
  }

  function renderScenes() {
    const L = S.live;
    const dis = ready() && !L.install.running && !(L.rehearsal && L.rehearsalRun?.status === 'running') ? '' : 'disabled';
    const trans = [['wipe', 'Logo Wipe'], ['fade', 'Fade'], ['cut', 'Cut']]
      .map(([id, t]) => `<button class="${S.show.transition === id ? 'on' : ''}" data-act="transition" data-v="${id}">${t}</button>`).join('');
    const audioFade = S.show.transition === 'fade'
      ? '<span class="small muted">เฟดเสียงตาม OBS</span>'
      : `<button class="toggle-btn" data-act="audioFade" aria-pressed="${S.show.audioFade}" ${dis}>เฟดเสียง ${sw(S.show.audioFade)}</button>`;
    const cdRun = L.countdown.endsAt && L.countdown.endsAt > Date.now();
    const meta = (id) => id === 'talk' ? `${L.layout?.talk.length || 1} กรอบ` : (id === 'starting' || id === 'brb') ? (cdRun ? 'กำลังนับ' : '') : '';
    const presets = S.scenes.filter((s) => !s.custom);
    const custom = S.scenes.filter((s) => s.custom);
    const tile = (s, i) => {
      const isP = L.program === s.id;
      const isV = L.studio && L.preview === s.id && !isP;
      const pending = ops.some((o) => o.scene === s.id);
      const badge = pending && !isP ? L.studio ? 'กำลังเตรียม' : 'กำลังสลับ' : isP ? 'PROGRAM' : isV ? 'PREVIEW' : '';
      const needsInstall = s.id === 'waiting' && !L.waitingInstalled;
      const m = needsInstall && ready() ? 'ติดตั้งในตั้งค่า' : s.manual ? 'จัดเองใน OBS' : meta(s.id);
      const state = badge ? `<span class="badge">${badge}</span>` : '';
      const content = s.custom
        ? `<span class="name"><b>${esc(s.th)}</b></span>${state}`
        : `<span class="top">${thumb(s.id)}${state || `<kbd class="opt">${i + 1}</kbd>`}</span>
           <span class="name"><b>${esc(s.th)}</b><span>${esc(s.en)}${m ? ` · ${m}` : ''}</span></span>`;
      return `<button class="scene ${s.custom ? 'custom' : ''} ${isP ? 'program' : ''} ${isV ? 'preview' : ''} ${pending ? 'pending' : ''}" data-act="scene" data-v="${esc(s.id)}" ${needsInstall ? 'disabled' : dis}>${content}</button>`;
    };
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
      return `<button class="cam ${d.id === active ? 'on' : ''} ${lost ? 'down' : ''}" data-act="${act}" data-v="${esc(d.id)}" ${dis}><b>${esc(d.name)}</b>${lost ? '<small>ไม่มีภาพ</small>' : d.id === active ? '<small>ออกจออยู่</small>' : ''}</button>`;
    }).join('')}</div></div>`;
    const cameraScenes = presets.filter((s) => ['main', 'presentation'].includes(s.id) && !s.manual);
    const pickCamera = cameras.length > 1 && cameraScenes.length;
    const pickScreen = screens.length > 1 && cameraScenes.some((s) => s.id === 'presentation');
    const camStrip = pickCamera || pickScreen ? `<div class="cam-strip">
      ${pickCamera ? pickRow('กล้อง', cameraScenes.map((s) => s.th).join(' และ '), cameras, L.layout?.camera?.id, 'camera') : ''}
      ${pickScreen ? pickRow('จอแชร์', 'หน้านำเสนอ', screens, L.layout?.screen?.id, 'screen') : ''}</div>` : '';
    // Clip scene: any library clip full screen, mics paused, back to the previous scene when it ends.
    const bo = L.booth || {};
    const playing = bo.mode === 'clip' ? bo.file : '';
    const clipStrip = `<section class="custom-scenes clip-scene" aria-labelledby="clipSceneTitle">
      <div class="booth-section-head"><h3 id="clipSceneTitle">เปิดคลิป</h3><span>เต็มจอ · ไมค์พัก · จบแล้วกลับฉากเดิมเอง</span></div>
      ${(sh.waitingClips || []).length ? `<div class="booth-clips">${sh.waitingClips.map((c) => {
        const on = playing === c.file;
        return `<button class="booth-clip ${on ? 'on' : ''}" data-act="playClip" data-v="${esc(c.file)}" ${dis || (bo.busy || on ? 'disabled' : '')}>
          <span class="play" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M7 4l13 8-13 8V4z"/></svg></span>
          <span class="t"><b>${esc(clipTitle(c))}</b><span>${on ? `กำลังเล่นบนจอ${bo.duration ? ` · <span data-booth-left>${boothLeft()}</span>` : ''}` : 'แตะเพื่อเล่นเต็มจอ'}</span></span></button>`;
      }).join('')}</div>` : '<p class="empty">ยังไม่มีคลิป <button class="btn sm ghost" data-act="goto" data-v="info">เพิ่มคลิปในคลัง</button></p>'}
      ${bo.busy ? '<p class="booth-busy" role="status"><i></i>OBS กำลังเตรียมคลิป…</p>' : ''}
      ${playing ? `<button class="btn booth-back" data-act="boothReturn" ${dis}>หยุดคลิป · กลับฉากเดิม</button>` : ''}
      ${bo.error && !ui.booth ? `<p class="small booth-error" role="alert">${esc(bo.error)}</p>` : ''}</section>`;
    paint('monScenes', ui.booth ? '' : S.scenes.map((s) => {
      const isP = L.program === s.id, isV = L.studio && L.preview === s.id && !isP;
      return `<button class="${isP ? 'program' : ''} ${isV ? 'preview' : ''}" data-act="scene" data-v="${esc(s.id)}" ${s.id === 'waiting' && !L.waitingInstalled ? 'disabled' : dis}>${esc(s.th)}</button>`;
    }).join('') + (L.studio ? `<button class="take" data-act="take" ${dis}>TAKE</button>` : ''));
    const rehearsalStart = !L.rehearsal && !ui.booth && ready() && !L.stream.active
      ? `<button class="btn ghost sm rehearsal-start" data-act="rehearsalStart" title="ทดลองก่อนออกอากาศจริง" ${L.record.active || L.safe.active || L.install.running || ui.rehearsalBusy ? 'disabled' : ''}>เริ่มซ้อมออกงาน</button>` : '';
    const monOpen = ready() && !ui.booth ? '<button class="btn ghost sm mon-open" data-act="monBig">ดูจอไลฟ์</button>' : '';
    const progActions = rehearsalStart || monOpen ? `<div class="scene-program-actions">${monOpen}${rehearsalStart}</div>` : '';
    paint('sceneProgram', `<div class="scene-program" data-on-air="${L.stream.active}"><div class="scene-program-info"><span>${L.stream.active ? 'กำลังออกอากาศ' : 'Program ใน OBS'}</span><b>${connected() ? esc(sceneName(L.program)) : 'ออฟไลน์'}</b></div>${progActions}</div>`);
    paint('sceneControls', `
      <div class="card-title"><div class="t"><b>${ui.booth ? 'ควบคุมบูธ' : 'Scene'}</b><span>${L.studio && !ui.booth ? 'แตะเพื่อเตรียม แล้วกด TAKE' : 'แตะเพื่อขึ้นจอทันที'}${ui.booth ? '' : `<span class="opt"> · คีย์ลัด 1–${presets.length}</span>`}</span></div>
        <div class="seg sm scene-mode" role="group" aria-label="โหมดสลับฉาก">${[['now', 'ขึ้นจอทันที'], ['preview', 'Preview ก่อน'], ['booth', 'บูธ']].map(([id, t]) => {
          const on = id === (ui.booth ? 'booth' : L.studio ? 'preview' : 'now');
          return `<button class="${on ? 'on' : ''}" data-act="sceneMode" data-v="${id}" aria-pressed="${on}" ${id === 'booth' || on ? '' : dis}>${t}</button>`;
        }).join('')}</div></div>
      ${ui.booth ? boothControls(dis) + (ui.boothSetup ? '' : boothScreenRow()) : `
      <div class="scene-grid">${presets.map(tile).join('')}</div>
      ${custom.length ? `<section class="custom-scenes" aria-labelledby="customScenesTitle"><h3 id="customScenesTitle">ฉากกำหนดเอง</h3><div class="scene-grid">${custom.map(tile).join('')}</div></section>` : ''}
      ${clipStrip}${boothScreenRow()}${camStrip}${cdStrip}
      <details class="scene-options" id="sceneOptions" ${ui.sceneOptions ? 'open' : ''}><summary>ตั้งค่าการสลับฉาก · ${esc({ wipe: 'Logo Wipe', fade: 'Fade', cut: 'Cut' }[sh.transition])}</summary>
        <div><div class="seg sm scene-transitions" role="group" aria-label="Transition">${trans}</div>${audioFade}
        ${(custom.length || presets.some((s) => s.manual)) && sh.transition === 'wipe' ? '<span class="small muted">ฉากที่จัดเองใน OBS ใช้ Fade เมื่อเลือก Logo Wipe</span>' : ''}</div></details>`}`);
  }

  // Booth view: a live page (what is on air, what happens next) and a step-by-step setup page.
  const clipTitle = (clip) => String(clip?.name || '').replace(/\.(mp4|webm)$/i, '');
  const boothLeft = () => {
    const b = S.live.booth;
    if (!b?.duration) return '';
    const t = Math.max(0, Math.ceil((b.duration - (Date.now() - b.startedAt)) / 1000));
    return `เหลือ ${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
  };
  function boothState() {
    const sb = S.show.booth || { loop: [], inserts: [], sponsorId: '' };
    const catalog = new Map((S.show.waitingClips || []).map((clip) => [clip.file, clip]));
    const loop = sb.loop.map((file) => catalog.get(file)).filter(Boolean);
    const inserts = sb.inserts.map((file) => catalog.get(file)).filter(Boolean);
    const sponsor = S.show.partners.find((p) => p.id === sb.sponsorId && p.on && p.logo);
    const steps = [loop.length + inserts.length > 0, !!sponsor, !!String(sb.location || '').trim()];
    return { sb, catalog, loop, inserts, sponsor, steps, left: steps.filter((done) => !done).length };
  }
  const boothReady = (left) => `<span class="booth-chip ${left ? 'warn' : 'ok'}">${left ? `เหลือ ${left} ขั้น` : 'พร้อมแล้ว'}</span>`;

  function boothControls(disabled) {
    return ui.boothSetup ? boothSetup(disabled) : boothLive(disabled);
  }

  function boothLive(disabled) {
    const L = S.live;
    const booth = L.booth || {};
    const { loop, inserts, left } = boothState();
    const safe = L.safe.active;
    const mode = safe ? 'safe' : booth.mode || (L.program === 'main' ? 'interview' : 'other');
    const clip = booth.file ? clipTitle({ name: booth.name }) : '';
    const at = loop.findIndex((c) => c.file === booth.file) + 1;
    const modes = {
      interview: ['สัมภาษณ์', 'กล้องเต็มจอ · โลโก้คู่ Partner · ป้ายชื่อ', 'กดคลิปแทรกได้ทุกเมื่อ ระบบพักไมค์ให้เอง'],
      insert: ['คลิปแทรก', clip, 'จบคลิปแล้วกลับสัมภาษณ์เอง ไมค์กลับมาเอง'],
      clip: ['เปิดคลิป', clip, 'จบคลิปแล้วกลับฉากเดิมเอง ไมค์กลับมาเอง'],
      script: ['ลำดับรายการ', clip, 'กำลังเล่นคลิปตามลำดับรายการ · จบแล้วไปขั้นถัดไปเอง'],
      loop: ['วนคลิป', at ? `${at} / ${loop.length} · ${clip}` : clip, 'วนไปเรื่อยๆ จนกว่าจะกด สัมภาษณ์'],
      safe: ['Safe', 'ภาพพัก · ไมค์ปิดทั้งหมด', 'กด ออกจาก Safe เพื่อกลับฉากเดิม'],
      other: [connected() ? sceneName(L.program) : 'ออฟไลน์', 'ฉากปกติ ไม่ใช่ฉากบูธ', 'กด สัมภาษณ์ เพื่อขึ้นกล้องเต็มจอ']
    };
    const [title, sub, next] = modes[mode] || modes.other;
    const mics = (L.audio || []).filter(({ microphone, name }) => microphone || name.startsWith('IX Mic '));
    const mic = safe ? ['ไมค์ปิดทั้งหมด', 'warn'] : booth.mode ? ['ไมค์พักระหว่างคลิป', 'warn']
      : !mics.length ? null : mics.some((m) => !m.muted) ? ['ไมค์เปิด', 'ok'] : ['ไมค์ปิดอยู่', 'warn'];
    const blocked = disabled || (booth.busy || safe ? 'disabled' : '');
    const tile = (act, label, hint, on, dis) => `<button class="scene ${on ? 'program' : ''}" data-act="${act}" ${on ? 'aria-current="true"' : ''} ${dis}>
      ${on ? '<span class="top"><span class="badge">ON AIR</span></span>' : ''}
      <span class="name"><b>${label}</b><span>${hint}</span></span></button>`;
    return `
      <div class="booth-controls">
        <section class="booth-now ${booth.mode ? 'in-clip' : ''}" aria-label="บนจอตอนนี้">
          <div class="booth-now-head"><span class="booth-onair"><i></i>บนจอตอนนี้</span>${mic ? `<span class="booth-chip ${mic[1]}">${mic[0]}</span>` : ''}</div>
          <div class="booth-now-main">
            <div class="booth-thumb" data-mode="${mode}" aria-hidden="true"><i class="brand"></i><i class="live"></i><i class="lt"></i><i class="bar"></i><i class="cap"></i><i class="corner"></i></div>
            <div class="booth-now-text"><b>${esc(title)}</b><span>${esc(sub)}</span></div>
          </div>
          ${mode === 'insert' && booth.duration ? `<div class="booth-progress"><div><i style="animation-duration:${booth.duration}ms;animation-delay:${booth.startedAt - Date.now()}ms"></i></div><span data-booth-left>${boothLeft()}</span></div>` : ''}
          <p class="booth-next">${esc(next)}</p>
          ${booth.mode || booth.busy ? `<button class="btn booth-back" data-act="boothReturn" ${disabled}>กลับสัมภาษณ์ทันที</button>` : ''}
        </section>
        ${booth.busy ? '<p class="booth-busy" role="status"><i></i>OBS กำลังเตรียมคลิป…</p>' : ''}
        ${booth.error ? `<p class="small booth-error" role="alert">${esc(booth.error)}</p>` : ''}
        <section class="booth-section" aria-labelledby="boothModes"><h3 id="boothModes">โหมด</h3>
          <div class="scene-grid booth-modes">
            ${tile('boothTalk', 'สัมภาษณ์', 'กล้องเต็มจอ · ไมค์เปิด', mode === 'interview', disabled || (safe || mode === 'interview' ? 'disabled' : ''))}
            ${tile('boothLoop', 'วนคลิป', loop.length ? `จอใหญ่ · ${loop.length} คลิป · ไมค์พัก` : 'ยังไม่มีคลิปในคิว', mode === 'loop', blocked || (!loop.length || mode === 'loop' ? 'disabled' : ''))}
          </div></section>
        <section class="booth-section" aria-labelledby="boothInserts"><div class="booth-section-head"><h3 id="boothInserts">คลิปแทรก</h3><span>เล่น 1 รอบ แล้วกลับสัมภาษณ์เอง</span></div>
          ${inserts.length ? `<div class="booth-clips">${inserts.map((c) => {
            const on = booth.mode === 'insert' && booth.file === c.file;
            return `<button class="booth-clip ${on ? 'on' : ''}" data-act="boothInsert" data-v="${esc(c.file)}" ${blocked || (on ? 'disabled' : '')}>
              <span class="play" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M7 4l13 8-13 8V4z"/></svg></span>
              <span class="t"><b>${esc(clipTitle(c))}</b><span>${on ? 'กำลังเล่นบนจอ' : 'แตะเพื่อเล่น'}</span></span></button>`;
          }).join('')}</div>` : '<p class="empty">ยังไม่มีคลิปแทรก · เลือกได้ในตั้งค่าบูธ</p>'}</section>
        <button class="booth-setup-row" data-act="boothSetup"><span class="t"><b>ตั้งค่าบูธ</b><span>คลิป · โลโก้ Partner · ชื่องาน · จอใหญ่</span></span>${boothReady(left)}<span class="go" aria-hidden="true">›</span></button>
      </div>`;
  }

  // Venue screen apart from the stream: play / stop row, shown once it is open or playing.
  function boothScreenRow() {
    const bs = S.live.boothScreen || {};
    if (!bs.on && !ui.boothScreenOwn) return '';
    const n = (S.show.booth?.loop || []).length;
    const status = bs.on ? (n ? `กำลังวน ${n} คลิป` : 'ยังไม่มีคลิปวน · เลือก "วน" ในตั้งค่าบูธ') : 'หยุดอยู่ · ขึ้นโลโก้';
    const sound = !S.station.boothMonitor ? 'เสียงปิด · เปิดได้ในตั้งค่าบูธ' : bs.muted ? 'ปิดเสียงอยู่' : 'เสียงออกลำโพงบูธ';
    return `<div class="cam-row booth-screen-row"><div class="t"><b>จอบูธ · ไม่ขึ้นไลฟ์</b><span>${status} · ${sound}${ui.boothScreenOwn ? ` · ${esc(ui.boothScreenOwn)}` : ''}</span></div>
      <div class="cam-btns">${S.station.boothMonitor ? `<button class="btn ghost" data-act="boothScreenMute" data-on="${bs.muted ? 0 : 1}" aria-pressed="${!!bs.muted}" ${connected() ? '' : 'disabled'}>${bs.muted ? 'เปิดเสียง' : 'ปิดเสียง'}</button>` : ''}
      <button class="btn ${bs.on ? 'ghost' : ''}" data-act="boothScreenPlay" data-on="${bs.on ? 0 : 1}" ${connected() ? '' : 'disabled'}>${bs.on ? 'หยุดวน' : 'เล่นคลิปวน'}</button></div></div>`;
  }

  function boothSetup(disabled) {
    const { sb, catalog, loop, sponsor, steps, left } = boothState();
    const ownScreen = ui.boothScreenMode === 'own';
    const clips = [...catalog.values()];
    const head = (done, n, title, hint, optional) => `<div class="booth-step-head"><span class="booth-num ${done ? 'done' : ''}" aria-hidden="true">${done ? '✓' : n}</span>
      <span class="t"><b>${title}${optional ? ' <span class="chip gray">ถ้ามี</span>' : ''}</b><span>${hint}</span></span></div>`;
    const partners = S.show.partners.filter((p) => p.on && p.logo);
    const busy = S.live.booth?.busy || S.live.booth?.mode;
    const location = String(sb.location || '').trim();
    return `
      <div class="booth-controls booth-setup">
        <div class="booth-setup-top"><button class="btn ghost" data-act="boothSetup">‹ กลับหน้าคุมบูธ</button>${boothReady(left)}</div>
        <p class="small muted">ทำครั้งเดียวก่อนเริ่มงาน ครบ 3 ขั้นแรกแล้วกลับไปหน้าคุมบูธได้เลย</p>
        <section class="booth-step">
          ${head(steps[0], 1, 'คลิป', 'เลือกว่าแต่ละคลิปใช้ วนบนจอใหญ่ หรือ แทรกระหว่างสัมภาษณ์')}
          ${clips.length ? `<ul class="booth-clip-list">${clips.map((c) => `<li><span class="name">${esc(clipTitle(c))}</span>
            ${[['loop', 'วน'], ['inserts', 'แทรก']].map(([list, label]) => `<button type="button" class="btn ghost booth-pick" data-act="boothClip" data-v="${esc(c.file)}" data-list="${list}" aria-pressed="${sb[list].includes(c.file)}">${label}</button>`).join('')}</li>`).join('')}</ul>` : ''}
          <button class="btn ghost booth-add" data-act="pickWaitingClip" data-v="booth" ${ui.waitingClipProgress || offline ? 'disabled' : ''}>${ui.waitingClipProgress || '+ เพิ่มคลิป (MP4 / WebM)'}</button>
          ${loop.length > 1 ? `<div class="field"><span>ลำดับคิววน · ลากหรือกด ขึ้น / ลง</span><ol class="list booth-queue">${loop.map((clip, i) => `<li class="row" data-booth-order="${esc(clip.file)}" draggable="true">
            <span class="waiting-clip-name">${esc(clipTitle(clip))}</span>
            <button class="btn ghost" data-act="boothOrder" data-v="${esc(clip.file)}" data-dir="-1" aria-label="เลื่อน ${esc(clipTitle(clip))} ขึ้น" ${i === 0 ? 'disabled' : ''}>ขึ้น</button>
            <button class="btn ghost" data-act="boothOrder" data-v="${esc(clip.file)}" data-dir="1" aria-label="เลื่อน ${esc(clipTitle(clip))} ลง" ${i === loop.length - 1 ? 'disabled' : ''}>ลง</button>
          </li>`).join('')}</ol></div>` : ''}
        </section>
        <section class="booth-step">
          ${head(steps[1], 2, 'โลโก้ Partner คู่กับ Iconnex', 'ขึ้นมุมซ้ายบนทุกฉากบูธ และใน Logo Wipe')}
          ${partners.length ? `<div class="booth-picks" role="group" aria-label="โลโก้ Partner">${[{ id: '', name: 'ไม่ใส่' }, ...partners].map((p) => `<button type="button" class="btn ghost booth-pick" data-act="boothSponsorPick" data-v="${esc(p.id)}" aria-pressed="${p.id === (sponsor?.id || '')}">${esc(p.name)}</button>`).join('')}</div>`
            : '<p class="empty">ยังไม่มี Partner ที่มีโลโก้ · เพิ่มในแท็บ Partner</p>'}
          <div class="booth-preview"><span>ตัวอย่างบนจอ</span><div class="booth-preview-frame"><div class="booth-pill"><img src="/brand/mark-white.png" alt=""><img class="word" src="/brand/wordmark-white.png" alt="Iconnex World">${sponsor ? `<span class="sponsor"><img src="/media/partners/${esc(sponsor.logo)}" alt="${esc(sponsor.name)}"></span>` : ''}</div></div></div>
        </section>
        <section class="booth-step">
          ${head(steps[2], 3, 'ชื่องานและบูธ', 'ขึ้นข้างป้าย LIVE แทนนาฬิกา')}
          <label class="field"><span>ข้อความ</span><input type="text" id="boothLocation" maxlength="80" value="${esc(sb.location || '')}" placeholder="เช่น สดจากบูธ A12 · THAIFEX 2026"></label>
          <div class="booth-preview"><span>ตัวอย่างบนจอ</span><div class="booth-preview-frame right"><div class="booth-badge"><span class="live"><i></i>LIVE</span><span class="loc">${location ? esc(location) : 'นาฬิกา'}</span></div></div></div>
        </section>
        <section class="booth-step">
          ${head(!!(ui.boothScreen || ui.boothScreenOwn), 4, 'จอใหญ่หน้างาน', 'จอที่ต่อกับเครื่อง OBS', true)}
          <div class="seg sm" role="group" aria-label="จอใหญ่แสดงอะไร">${[['same', 'เหมือนภาพไลฟ์'], ['own', 'คลิปวนแยก · ไม่ขึ้นไลฟ์']].map(([id, t]) =>
            `<button type="button" class="${ownScreen === (id === 'own') ? 'on' : ''}" data-act="boothScreenMode" data-v="${id}" aria-pressed="${ownScreen === (id === 'own')}">${t}</button>`).join('')}</div>
          <p class="small muted">${ownScreen ? 'จอใหญ่วนคลิปที่เลือก "วน" ในขั้นที่ 1 · คนดูไลฟ์ไม่เห็น ไลฟ์และสลับฉากได้ตามปกติ' : 'จอใหญ่แสดงภาพเดียวกับที่ส่งไลฟ์'}</p>
          ${ui.boothDisplays ? ui.boothDisplays.length ? `<div class="booth-picks">${ui.boothDisplays.map((m) => {
            const label = `${m.monitorName} · ${m.monitorWidth}×${m.monitorHeight}`;
            const picked = ownScreen ? ui.boothScreenOwn === label : ui.boothScreen === label;
            return `<button type="button" class="btn ghost booth-pick" data-act="${ownScreen ? 'boothScreenOpen' : 'boothScreen'}" data-v="${esc(m.monitorIndex)}" data-label="${esc(label)}" aria-pressed="${picked}" ${disabled}>${esc(label)}</button>`;
          }).join('')}</div>${!ownScreen && ui.boothScreen ? `<p class="small muted">เปิดภาพ Program บน ${esc(ui.boothScreen)} แล้ว · ปิดได้จากหน้าต่างนั้นใน OBS</p>` : ''}${ownScreen ? boothScreenRow() : ''}`
            : '<p class="empty">OBS ไม่เห็นจอ · ต่อจอแล้วกด ค้นหาจออีกครั้ง</p>' : ''}
          <button class="btn ghost" data-act="boothDisplays" ${disabled}>${ui.boothDisplays ? 'ค้นหาจออีกครั้ง' : 'ค้นหาจอที่ต่อกับ OBS'}</button>
          <button class="ov-row" data-act="boothMonitor" aria-pressed="${!!S.station.boothMonitor}" ${busy ? 'disabled' : ''}><span>เสียงคลิปออกลำโพงบูธ<small>เลือก Monitoring Device ใน OBS ก่อนเปิด</small></span>${sw(S.station.boothMonitor)}</button>
        </section>
        <button class="btn booth-done" data-act="boothSetup">${left ? 'ไปหน้าคุมบูธ (ทำต่อทีหลังได้)' : 'เสร็จแล้ว · ไปหน้าคุมบูธ'}</button>
      </div>`;
  }

  function renderPreview() {
    const L = S.live;
    const visible = ready() && L.studio && !ui.booth;
    const preparing = ops.find((op) => op.preparing);
    const taking = ops.some((op) => op.take);
    $('scenePreview').hidden = !visible;
    const name = preparing ? `กำลังเตรียม ${sceneName(preparing.scene)}` : L.preview ? sceneName(L.preview) : L.previewName || 'เลือกฉาก';
    if ($('previewName').textContent !== name) {
      $('previewName').textContent = name;
      $('previewName').title = name;
    }
    const selected = visible && !preparing ? L.previewName : null;
    if (selected !== previewScene) {
      previewScene = selected;
      $('previewImg').removeAttribute('src');
      $('previewImg').hidden = true;
      $('previewEmpty').hidden = false;
      $('previewEmpty').textContent = selected ? 'รอภาพจาก OBS' : 'ยังไม่มีภาพ';
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = null;
    }
    const take = $('takePreview');
    const alreadyOnProgram = !!selected && selected === L.programName;
    take.disabled = !selected || alreadyOnProgram || taking || L.install.running || (L.rehearsal && L.rehearsalRun?.status === 'running');
    take.textContent = taking ? 'กำลังขึ้นจอ…' : alreadyOnProgram ? 'ขึ้นจออยู่' : 'TAKE';
  }

  function takePreview() {
    if (!$('takePreview').disabled) act('take', { preview: S.live.previewName });
  }

  function renderSceneSetup() {
    const presets = S.scenes.filter((s) => !s.custom && (s.id !== 'waiting' || S.live.waitingInstalled));
    const custom = S.scenes.filter((s) => s.custom);
    const sources = S.live.sceneSources || [];
    const disabled = !ready() || S.live.install.running || ui.customSceneSaving ? 'disabled' : '';
    const option = (value, label, selected) => `<option value="${esc(value)}" ${value === selected ? 'selected' : ''}>${esc(label)}</option>`;
    paint('sceneSetup', ready() && !ui.booth ? `
      <details class="scene-options custom-scene-setup" id="customSceneSetup" ${ui.customSceneOpen ? 'open' : ''}>
        <summary>แก้ฉาก / สร้างฉากใหม่</summary>
        <div>
          <form data-scene-edit="addSceneSource">
            <label class="field"><span>ฉากที่จะแก้</span><select name="sceneId" required ${disabled}>
              <option value="">เลือกฉาก</option>
              <optgroup label="ฉากสำเร็จรูป">${presets.map((s) => option(s.id, s.th, ui.customSceneId)).join('')}</optgroup>
              ${custom.length ? `<optgroup label="ฉากกำหนดเอง">${custom.map((s) => option(s.id, s.th, ui.customSceneId)).join('')}</optgroup>` : ''}
            </select></label>
            <div id="sceneLayoutMode"></div>
            ${sources.length ? `
            <label class="field"><span>Source ที่มีใน OBS</span><select name="source" required ${disabled}>
              <option value="">เลือก Source</option>
              ${sources.map((name) => option(name, name, ui.customSceneSource)).join('')}
            </select></label>
            <button class="btn ghost" type="submit" ${disabled}>เพิ่ม Source</button>` : '<p class="small muted">เพิ่ม Source ใน OBS แล้วเลือกใช้กับฉากได้ที่นี่</p>'}
          </form>
          <form class="new-scene-form" data-scene-edit="createCustomScene">
            <label class="field"><span>ชื่อฉากใหม่</span><input type="text" name="sceneName" value="${esc(ui.customSceneName)}" maxlength="100" required ${disabled}></label>
            <button class="btn" type="submit" ${disabled}>สร้างฉาก</button>
          </form>
        </div>
      </details>` : '');
    renderSceneLayoutMode();
  }

  function renderSceneLayoutMode() {
    const scene = S.scenes.find((s) => s.id === ui.customSceneId && (s.id !== 'waiting' || S.live.waitingInstalled));
    const disabled = !ready() || S.live.install.running || ui.customSceneSaving ? 'disabled' : '';
    const program = scene?.id === S.live.program;
    const output = S.live.stream.active || S.live.record.active;
    const mode = scene && !scene.custom ? `
      <button class="ov-row" type="button" data-act="manualScene" data-v="${esc(scene.id)}" ${disabled}>
        <span>${scene.manual ? 'คืนเลย์เอาต์ฉากนี้' : 'จัดเองใน OBS'}<small>${scene.manual ? 'กำลังจัดเองใน OBS · คืนเฉพาะ Source ของเลย์เอาต์สำเร็จรูป' : 'เปิดเพื่อเก็บตำแหน่งและลำดับ Source ที่จัดใน OBS'}</small></span>${sw(scene.manual)}
      </button>` : '';
    paint('sceneLayoutMode', scene ? `
      ${program ? '<p class="small muted">ฉากนี้อยู่บน Program</p>' : ''}
      ${output ? '<p class="small muted">Source ใหม่จะถูกซ่อนไว้ก่อน เปิดที่ไอคอนรูปตาใน OBS เมื่อจัดเสร็จ</p>' : ''}
      ${mode}` : '');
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
    const lts = Math.min(30, Math.max(3, Number(sh.lowerThirdSeconds) || 8));
    const speakers = sh.speakers.length ? sh.speakers.map((p) => {
      const on = ltActive === p.id;
      // no timestamps in the markup: the button must not be rebuilt when the server's
      // copy of `until` differs by a few ms from the instant local one
      const bar = on ? `<i class="ltbar" style="--dur:${lts}s"></i>` : '';
      return `<button class="speaker ${on ? 'on' : ''}" data-act="lt" data-v="${esc(p.id)}" ${ready() ? '' : 'disabled'}><span class="who"><b>${esc(p.name)}</b><span>${esc(p.role)}</span></span><span class="st">${on ? 'บนจอ · แตะเพื่อซ่อน' : 'ขึ้นป้าย'}</span>${bar}</button>`;
    }).join('') : '<div class="empty">ยังไม่มีผู้พูด</div>';
    // Edit names right here on the first page; each field saves while typing like the setup fields.
    const spRows = sh.speakers.map((p, i) => `<div class="sp-row"><span class="no">${i + 1}</span>
        <input type="text" data-spf="name" data-id="${esc(p.id)}" value="${esc(p.name)}" maxlength="80" placeholder="ชื่อ" aria-label="ชื่อผู้พูด ${i + 1}">
        <input type="text" data-spf="role" data-id="${esc(p.id)}" value="${esc(p.role)}" maxlength="120" placeholder="ตำแหน่ง · บริษัท" aria-label="ตำแหน่งผู้พูด ${i + 1}">
        <button class="btn icon ghost" data-act="spDel" data-v="${esc(p.id)}" aria-label="ลบ ${esc(p.name)}">${icon(IC.trash, 18)}</button></div>`).join('');
    const ltPane = ui.ltEdit
      ? `<div class="lt-head"><b>แก้ชื่อ · ตำแหน่ง</b><button class="btn sm" data-act="ltEdit">เสร็จ</button></div>
        <span class="small muted">พิมพ์แล้วบันทึกเอง ขึ้นป้ายชื่อ สไลด์รอ และกรอบสนทนาทันที</span>
        <div class="sp-rows">${spRows}</div><button class="btn sm ghost" data-act="spAddInline">+ เพิ่มผู้พูด</button>`
      : `<div class="lt-head"><span class="small muted">แตะชื่อเพื่อขึ้นป้าย · ซ่อนเองใน ${lts} วินาที</span><button class="btn sm ghost" data-act="ltEdit">${icon(IC.edit, 16)} แก้ชื่อ</button></div>${speakers}`;
    const ov = sh.overlays;
    const ovRow = (key, label, sub = '') => `<button class="ov-row" data-act="overlay" data-v="${key}" data-on="${ov[key] ? 0 : 1}"><span>${label}${sub ? `<small>${sub}</small>` : ''}</span>${sw(ov[key])}</button>`;
    const partnerSub = sh.partners.filter((p) => p.on).length ? (sh.partnerMode === 'bar' ? 'แบบ Bar ด้านล่าง' : 'แบบ Card มุมจอ') : 'ยังไม่มี Partner';
    const tickerSub = sh.info.ticker ? '' : 'ยังไม่ได้ใส่ข้อความ';
    const qrSub = sh.info.promoUrl ? '' : 'ยังไม่ได้ใส่ลิงก์';
    const lay = S.live.layout || { talk: [], names: true };
    const manualPresentation = S.scenes.some((s) => s.id === 'presentation' && s.manual);
    const manualTalk = S.scenes.some((s) => s.id === 'talk' && s.manual);
    const sources = [...S.station.devices.cameras.map((c) => [`camera:${c.id}`, c.name]), ...(sh.guests || []).map((g) => [`guest:${g.id}`, g.name])];
    const counts = [1, 2, 3, 4].map((n) => `<button class="${lay.talk.length === n ? 'on' : ''}" data-act="talkCount" data-v="${n}" aria-pressed="${lay.talk.length === n}">${n}</button>`).join('');
    const boxes = lay.talk.map((b, i) => {
      const cur = b.kind ? `${b.kind}:${b.id}` : '';
      return `<div class="talk-box"><span class="no">${i + 1}</span>
        <select data-talk-src="${i}" aria-label="กรอบ ${i + 1} แสดง">${cur ? '' : '<option value="" selected>— ว่าง —</option>'}${sources.map(([v, t]) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>
        <select data-talk-sp="${i}" aria-label="ป้ายชื่อกรอบ ${i + 1}" ${lay.names ? '' : 'disabled'}><option value="">ไม่มีป้ายชื่อ</option>${sh.speakers.map((sp) => `<option value="${esc(sp.id)}" ${sp.id === b.speakerId ? 'selected' : ''}>${esc(sp.name)}</option>`).join('')}</select></div>`;
    }).join('');
    paint('secTools', `
      <div class="seg">${[['lt', 'ป้ายชื่อ'], ['cmt', 'คอมเมนต์'], ['replay', 'Replay'], ['talk', 'จัดจอ'], ['ov', 'Overlay'], ['text', 'ข้อความ']].map(([id, t]) => `<button class="${ui.tool === id ? 'on' : ''}" data-act="tool" data-v="${id}">${t}</button>`).join('')}</div>
      <div class="pane pane-lt">${ltPane}</div>
      ${commentPane()}
      ${replayPane()}
      <div class="pane pane-ov">
        <div>${ovRow('logo', 'โลโก้ช่อง')}${ovRow('badge', 'ป้าย LIVE + นาฬิกา')}${ovRow('partner', 'Partner', partnerSub)}${ovRow('ticker', 'Ticker', tickerSub)}${ovRow('qr', 'Promo QR', qrSub)}</div>
      </div>
      <div class="pane pane-talk">
        ${manualPresentation ? '<span class="small muted">นำเสนอ · จัดเองใน OBS</span>' : `
        <div class="field"><span>หน้านำเสนอ</span><div class="seg sm two">${[['split', 'แบ่งจอ'], ['full', 'สไลด์เต็มจอ']].map(([m, t]) => `<button class="${(sh.presLayout || 'split') === m ? 'on' : ''}" data-act="presLayout" data-v="${m}" ${ready() && !S.live.install.running ? '' : 'disabled'}>${t}</button>`).join('')}</div></div>
        <span class="small muted">สไลด์เต็มจอ: กล้องเป็นวงกลมมุมขวาล่าง · เปลี่ยนตอนที่หน้านำเสนอยังไม่ออกจอจะเนียนที่สุด</span>`}
        ${manualTalk ? '<span class="small muted">สนทนา · จัดเองใน OBS</span>' : `
        <div class="field"><span>จำนวนกรอบในหน้าสนทนา</span><div class="seg sm talk-count">${counts}</div></div>
        <span class="small muted">กรอบที่ยังไม่มีกล้องหรือแขกจะว่างไว้ เลือกชื่อใต้กรอบได้แยกกัน</span>
        <div class="talk-boxes">${boxes}</div>
        <button class="ov-row" data-act="talkNames"><span>ป้ายชื่อใต้กรอบ</span>${sw(lay.names)}</button>`}
        <button class="btn sm ghost" data-act="goto" data-v="settings">เพิ่มกล้องหรือแขกในหน้าตั้งค่า</button>
      </div>
      <div class="pane pane-text">
        <label class="field"><span>หัวข้อย่อย (Presentation)</span><input type="text" data-info="subtopic" value="${esc(sh.info.subtopic)}" placeholder="ชื่อสไลด์หรือหัวข้อที่กำลังพูด"></label>
        <label class="field"><span>ข้อความ Ticker · คั่นหลายข้อความด้วย |</span><input type="text" data-info="ticker" value="${esc(sh.info.ticker)}" placeholder="เช่น ลงทะเบียนสัมมนาฟรีได้ที่ LINE OA"></label>
      </div>`);
    const added = ui.focusSpeaker && document.querySelector(`[data-spf="name"][data-id="${ui.focusSpeaker}"]`);
    if (added) { ui.focusSpeaker = null; added.focus(); added.select(); }
  }

  // Viewer comments: pull live chat from YouTube/Facebook or paste manually, tap to put on screen.
  function commentPane() {
    const on = S.live.comment;
    const recent = (S.live.recentComments || []).filter((c) => !on || c.text !== on.text || c.name !== on.name);
    const d = ui.commentDraft;
    const chat = S.live.chat || { active: false, status: 'idle', items: [], count: 0, error: '' };
    const cd = ui.chatDraft;
    const hasKey = cd.platform === 'youtube' ? S.station.chat?.hasYtKey : S.station.chat?.hasFbToken;
    const statusLabel = chat.status === 'connected' ? `เชื่อมต่อ ${chat.platform === 'youtube' ? 'YouTube' : 'Facebook'} แล้ว · ${chat.count} ข้อความ`
      : chat.status === 'connecting' ? 'กำลังเชื่อมต่อแชต...'
      : chat.error ? chat.error : 'ยังไม่เชื่อมต่อ';
    const feed = (chat.items || []).slice(0, 20).map((m) => {
      const showing = on && on.text === m.text && on.name === m.name;
      return `<button class="speaker chat-item ${showing ? 'on' : ''}" data-act="chatShow" data-v="${esc(m.id)}">
        <span class="who"><b><span class="chat-badge ${m.platform}">${m.platform === 'youtube' ? 'YT' : 'FB'}</span> ${esc(m.name || 'ผู้ชม')}</b><span>${esc(m.text)}</span></span>
        <span class="st">${showing ? 'บนจอ' : 'ขึ้นจอ'}</span></button>`;
    }).join('');
    return `<div class="pane pane-cmt">
      ${on ? `<div class="comment-live"><span class="small">บนจอตอนนี้${on.platform ? ` · ${on.platform === 'youtube' ? 'YouTube' : 'Facebook'}` : ''}</span><p>${on.name ? `<b>${esc(on.name)}</b> ` : ''}${esc(on.text)}</p>
        <button class="btn sm danger" data-act="commentHide">ซ่อนคอมเมนต์</button></div>` : ''}
      <div class="chat-box">
        <div class="chat-head">
          <span class="small ${chat.status === 'connected' ? 'ok' : chat.status === 'error' ? 'err' : 'muted'}">${esc(statusLabel)}</span>
          <div class="row">
            ${chat.active ? `<button class="btn sm danger" data-act="chatStop">หยุดดึง</button>` : `<button class="btn sm ghost" data-act="chatToggle">${ui.chatOpen ? 'ซ่อนตั้งค่า' : 'ดึงแชตสด'}</button>`}
            ${chat.items?.length ? `<button class="btn sm ghost" data-act="chatClear">ล้าง</button>` : ''}
          </div>
        </div>
        ${ui.chatOpen && !chat.active ? `<form class="chat-form" data-chat-form>
          <div class="seg sm two">${[['youtube', 'YouTube'], ['facebook', 'Facebook']].map(([p, label]) => `<button type="button" class="${cd.platform === p ? 'on' : ''}" data-act="chatPlatform" data-v="${p}">${label}</button>`).join('')}</div>
          <label class="field"><span>${cd.platform === 'youtube' ? 'ลิงก์ไลฟ์ YouTube หรือ Video ID' : 'ลิงก์ไลฟ์ Facebook หรือ Live Video ID'}</span>
            <input type="text" name="source" data-chat-field="source" value="${esc(cd.source)}" placeholder="${cd.platform === 'youtube' ? 'https://youtube.com/watch?v=...' : 'Live Video ID เช่น 123456789012345'}" autocomplete="off"></label>
          <label class="field"><span>${cd.platform === 'youtube' ? 'YouTube API Key (ไม่ใส่ก็ได้สำหรับไลฟ์สาธารณะ)' : 'Facebook Access Token'}</span>
            <input type="password" name="token" data-chat-field="token" value="${esc(cd.token)}" placeholder="${hasKey ? 'บันทึกไว้ในเครื่องแล้ว · ปล่อยว่างเพื่อใช้เดิม' : (cd.platform === 'youtube' ? 'AIza... (ไม่บังคับ)' : 'EAAG...')}" autocomplete="off"></label>
          <div class="row">
            <button class="btn primary sm" type="submit" ${ui.chatBusy ? 'disabled' : ''}>${ui.chatBusy ? 'กำลังเชื่อมต่อ...' : 'เชื่อมต่อแชต'}</button>
            ${hasKey ? `<button class="btn sm ghost" type="button" data-act="chatForgetToken">ล้างคีย์ที่จำไว้</button>` : ''}
          </div>
        </form>` : ''}
        ${feed ? `<div class="chat-feed">${feed}</div>` : ''}
      </div>
      <form class="comment-form" data-comment-form>
        <label class="field"><span>ชื่อคนคอมเมนต์ (ไม่ใส่ก็ได้)</span><input type="text" name="name" data-comment-field="name" value="${esc(d.name)}" maxlength="60" autocomplete="off"></label>
        <label class="field"><span>ข้อความ · พิมพ์หรือวางจากแชตไลฟ์</span><textarea name="text" data-comment-field="text" rows="2" maxlength="280" placeholder="เช่น ส่งออกไปญี่ปุ่นต้องเริ่มจากอะไรครับ">${esc(d.text)}</textarea></label>
        <button class="btn primary" type="submit" ${ready() ? '' : 'disabled'}>ขึ้นจอ</button>
      </form>
      ${recent.length ? `<span class="small muted">ขึ้นจออีกครั้ง</span>${recent.map((c, i) => `<button class="speaker" data-act="commentAgain" data-v="${i}"><span class="who"><b>${esc(c.name || 'ไม่ระบุชื่อ')}</b><span>${esc(c.text)}</span></span><span class="st">ขึ้นจอ</span></button>`).join('')}` : ''}
    </div>`;
  }

  function replayPane() {
    const r = S.live.replay || { available: true, active: false, saving: false, busy: false, playing: null, clips: [], error: '' };
    const status = r.playing ? `กำลังเล่น Replay · ${r.playing.name}`
      : !r.available ? 'ต้องเปิด Replay Buffer ใน OBS (Settings → Output)'
      : r.active ? 'Replay Buffer พร้อมบันทึก' : 'Replay Buffer ปิดอยู่';
    const time = (ms) => new Date(ms).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const list = (r.clips || []).map((c) => {
      const playing = r.playing?.path === c.path;
      return `<button class="speaker ${playing ? 'on' : ''}" data-act="replayPlay" data-v="${esc(c.path)}" ${ready() && !r.busy ? '' : 'disabled'}>
        <span class="who"><b>${esc(c.name)}</b><span>บันทึกเมื่อ ${esc(time(c.savedAt))}</span></span>
        <span class="st">${playing ? 'กำลังเล่น' : 'เล่น'}</span></button>`;
    }).join('');
    return `<div class="pane pane-replay">
      ${r.playing ? `<div class="comment-live"><span class="small">REPLAY บนจอตอนนี้ (${r.playing.speed === 50 ? '0.5×' : '1×'})</span><p>${esc(r.playing.name)}</p>
        <button class="btn sm danger" data-act="replayStop" ${r.busy ? 'disabled' : ''}>กลับฉากเดิมทันที</button></div>` : ''}
      <div class="chat-box">
        <div class="chat-head">
          <span class="small ${r.active ? 'ok' : !r.available || r.error ? 'err' : 'muted'}">${esc(r.error || status)}</span>
          <button class="btn sm ${r.active ? 'danger' : 'primary'}" data-act="replayToggle" data-on="${r.active ? 0 : 1}" ${ready() ? '' : 'disabled'}>${r.active ? 'ปิด Buffer' : 'เปิด Buffer'}</button>
        </div>
        <button class="btn primary" data-act="replaySave" ${ready() && r.active && !r.saving ? '' : 'disabled'}>${r.saving ? 'กำลังบันทึก Replay...' : 'บันทึก Replay ตอนนี้'}</button>
        <div class="row replay-opts">
          <div class="seg sm two">${[[100, 'ปกติ 1×'], [50, 'สโลว์ 0.5×']].map(([sp, t]) => `<button type="button" class="${ui.replaySpeed === sp ? 'on' : ''}" data-act="replaySpeed" data-v="${sp}">${t}</button>`).join('')}</div>
          <button type="button" class="btn sm ghost" data-act="replayMute" aria-pressed="${!ui.replayMute}">${ui.replayMute ? 'ปิดเสียงคลิป' : 'เปิดเสียงคลิป'}</button>
        </div>
      </div>
      ${list ? `<span class="small muted">คลิป Replay ที่บันทึกไว้</span>${list}` : '<span class="small muted">กด “บันทึก Replay ตอนนี้” เพื่อเก็บช่วงเวลาล่าสุดจาก OBS</span>'}
    </div>`;
  }

  function renderInfo() {
    const i = S.show.info;
    const promo = ui.qrDraft || { url: i.promoUrl, caption: i.promoCaption };
    const clips = S.show.waitingClips || [];
    const clipRows = clips.map((clip) => `<li class="clip-library-row">
      <span class="waiting-clip-name">${esc(clip.name)}</span>
      <div class="row booth-clip-actions">${[['waiting', 'หน้ารอ', clip.waiting !== false]]
        .map(([list, label, on]) => `<button type="button" class="btn ghost" data-act="boothClip" data-v="${esc(clip.file)}" data-list="${list}" aria-pressed="${on}">${label}</button>`).join('')}
        <button class="btn ghost" data-act="deleteWaitingClip" data-v="${esc(clip.file)}" aria-label="เอา ${esc(clip.name)} ออกจากคลัง" ${ui.waitingClipProgress || offline ? 'disabled' : ''}>เอาออก</button>
      </div>
    </li>`).join('');
    const f = (key, label, where, ph, val = i[key]) => `<label class="field"><span class="lbl"><b>${label}</b>${where.map((w) => `<span class="chip">${w}</span>`).join('')}</span><input type="text" data-info="${key}" value="${esc(val)}" placeholder="${esc(ph)}"></label>`;
    const people = S.show.speakers.map((p, idx) => {
      const editing = ui.editingSpeaker === p.id;
      const at = (S.live.layout?.talk || []).findIndex((b) => b.speakerId === p.id);
      const slot = at >= 0 ? `Talk กรอบ ${at + 1}` : 'ป้ายชื่อ';
      return `<div class="item ${editing ? 'editing' : ''}"><div class="head"><span class="who"><b>${esc(p.name)}</b><span>${esc(p.role)}</span></span><span class="chip gray">${slot}</span>
          <button class="btn icon" data-act="spEdit" data-v="${esc(p.id)}" aria-label="แก้ไข ${esc(p.name)}">${icon(IC.edit, 18)}</button></div>
        ${editing ? `<div class="edit"><input type="text" data-sp="name" value="${esc(p.name)}" aria-label="ชื่อ" placeholder="ชื่อ"><input type="text" data-sp="role" value="${esc(p.role)}" aria-label="ตำแหน่งและบริษัท" placeholder="ตำแหน่ง · บริษัท">
          <div class="row"><button class="btn" style="flex:1" data-act="spSave" data-v="${esc(p.id)}">บันทึก</button>
          <button class="btn icon" data-act="spMove" data-v="${esc(p.id)}" data-dir="up" aria-label="เลื่อนขึ้น">${icon(IC.up, 18, 2)}</button><button class="btn icon" data-act="spMove" data-v="${esc(p.id)}" data-dir="down" aria-label="เลื่อนลง">${icon(IC.down, 18, 2)}</button>
          <button class="btn danger" data-act="spDel" data-v="${esc(p.id)}">ลบ</button></div></div>` : ''}</div>`;
    }).join('');
    const L = S.live;
    const canLoadTemplate = !L.stream.active && !L.record.active && !L.install.running;
    const day = (ms) => new Date(ms).toLocaleString('th-TH', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const presets = (S.station.presets || []).map((p) => `<div class="preset-row">
        <span class="preset-no">${p.slot}</span>
        <span class="preset-name">${p.name ? `<b>${esc(p.name)}</b><small>เซฟเมื่อ ${esc(day(p.savedAt))}</small>` : '<span class="muted">ว่าง</span>'}</span>
        <span class="preset-actions">${p.name ? `<button class="btn sm" data-act="presetLoad" data-v="${p.slot}" ${canLoadTemplate ? '' : 'disabled'}>โหลด</button>` : ''}
          <button class="btn sm ghost" data-act="presetSave" data-v="${p.slot}">${p.name ? 'เซฟทับ' : 'เซฟ'}</button>
          ${p.name ? `<button class="btn icon" data-act="presetDelete" data-v="${p.slot}" aria-label="ลบ Preset ${p.slot}">${icon(IC.trash, 18)}</button>` : ''}</span></div>`).join('');
    paint('viewInfo', `
      <div class="card"><div class="card-title"><div class="t"><b>Preset รายการ 1–5</b><span>เซฟข้อมูลไลฟ์ทั้งชุด (หัวข้อ ผู้พูด Partner โลโก้งาน Ticker เพลง) แล้วสลับงานได้ในปุ่มเดียว</span></div></div>
        <div class="preset-list">${presets}</div>
        <span class="small muted">โหลด Preset ได้เมื่อไม่ได้ไลฟ์หรืออัดวิดีโอ · ระบบสำรองข้อมูลก่อนโหลดทุกครั้ง · กล้อง ไมค์ และลิงก์แขกของเครื่องนี้ไม่เปลี่ยน</span></div>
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
        </div><div class="group" id="boothSettings"><h3>คลังคลิป</h3>
        <div class="field">
        <div class="row waiting-clip-actions"><button class="btn ghost" data-act="pickWaitingClip" data-v="waiting" ${ui.waitingClipProgress || offline ? 'disabled' : ''}>เพิ่มคลิปหน้ารอ</button>
        <button class="btn" data-act="pickWaitingClip" data-v="booth" ${ui.waitingClipProgress || offline ? 'disabled' : ''}>${ui.waitingClipProgress || 'เพิ่มคลิปเข้าคลัง'}</button>
        <input id="waitingClipFile" type="file" accept="video/mp4,video/webm,.mp4,.webm" multiple hidden></div>
        <span>เลือก MP4 หรือ WebM หรือลากไฟล์มาวางตรงนี้ · ใช้กับหน้ารอ หรือเลือกใช้เป็นคลิปบูธ</span>
        <div class="row waiting-clip-actions"><button class="btn ghost" data-act="openClipFolder" ${offline ? 'disabled' : ''}>เปิดโฟลเดอร์นำเข้า</button>
        <button class="btn ghost" data-act="importClipFolder" ${ui.waitingClipProgress || offline ? 'disabled' : ''}>ดึงคลิปจากโฟลเดอร์</button></div>
        <span class="small muted">คลิปใหญ่: คัดลอกไฟล์ไปไว้ในโฟลเดอร์นำเข้าบนเครื่อง OBS แล้วกดดึงคลิป · ไฟล์จะถูกย้ายเข้าคลังทันทีโดยไม่ต้องอัปโหลด</span>
        ${clipRows ? `<ol class="list waiting-clip-list">${clipRows}</ol>` : ''}</div>
        <button class="btn ghost" data-act="boothSettings">ตั้งค่าโหมดบูธ · คลิปวน คลิปแทรก โลโก้ Partner ชื่องาน</button>
        </div>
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
      <div class="card"><div class="card-title"><div class="t"><b>ผู้พูด</b><span>ใช้กับป้ายชื่อ และป้ายใต้กรอบสนทนา (เลือกในแผงควบคุมสด › จัดจอ)</span></div><button class="btn sm" data-act="spAdd">+ เพิ่ม</button></div>
        <div class="list">${people || '<div class="empty">ยังไม่มีผู้พูด</div>'}</div></div>`);
  }

  // Home page: the settings people change every show, in one grid under the scenes.
  function renderSetup() {
    const sh = S.show, L = S.live, st = S.station;
    const ev = sh.event || {}, cl = sh.client || {};
    const can = L.installed && connected();
    const logo = (kind, file, label) => `<div class="setup-logo"><label class="logo" title="แตะเพื่ออัปโหลดโลโก้">${file ? `<img src="/media/partners/${esc(file)}" alt="">` : '<span>+ โลโก้</span>'}<input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" data-logo="${kind}" aria-label="อัปโหลด${label}"></label>
      ${file ? `<button class="btn sm ghost" data-act="logoClear" data-v="${kind}">เอาโลโก้ออก</button>` : ''}</div>`;
    const input = (attr, key, value, label, ph, max = 120) => `<label class="field"><span>${label}</span><input type="text" ${attr}="${key}" value="${esc(value)}" maxlength="${max}" placeholder="${esc(ph)}"></label>`;
    const ov = sh.overlays;
    const ovRow = (key, label, sub = '') => `<button class="ov-row" data-act="overlay" data-v="${key}" data-on="${ov[key] ? 0 : 1}" aria-pressed="${!!ov[key]}"><span>${label}${sub ? `<small>${sub}</small>` : ''}</span>${sw(ov[key])}</button>`;
    const linked = st.devices.mics.some((m) => m.speakerId);
    const onAir = L.stream.active || L.record.active;
    const del = (kind, dev) => `<button class="btn icon ghost" data-act="devDel" data-kind="${kind}" data-v="${esc(dev.id)}" aria-label="ลบ ${esc(dev.name)}" title="${onAir ? 'ลบระหว่างไลฟ์หรืออัดไม่ได้' : 'ลบ'}" ${can && !onAir ? '' : 'disabled'}>${icon(IC.trash, 18)}</button>`;
    const cams = st.devices.cameras.map((c) => `<li><b>${esc(c.name)}</b><span class="small muted">${L.down?.includes(c.id) ? 'ไม่มีภาพ' : 'หลัก · สนทนา · นำเสนอ'}</span>${del('camera', c)}</li>`).join('');
    const mics = st.devices.mics.map((m) => `<li><b>${esc(m.name)}</b><select data-mic-sp="${esc(m.id)}" aria-label="ผู้พูดของ ${esc(m.name)}">
        <option value="">ไม่ผูกผู้พูด</option>${sh.speakers.map((sp) => `<option value="${esc(sp.id)}" ${sp.id === m.speakerId ? 'selected' : ''}>${esc(sp.name)}</option>`).join('')}</select>${del('mic', m)}</li>`).join('');
    const clips = sh.waitingClips || [];
    const steps = sh.rundown?.steps || [];
    const run = L.rundown;
    const running = run && ['running', 'paused'].includes(run.status);
    const next = steps[running ? run.index : 0];
    const nextName = next ? (next.type === 'clip' ? clips.find((c) => c.file === next.file)?.name || 'คลิป' : S.scenes.find((x) => x.id === next.scene)?.th || '—') : '';
    paint('viewSetup', `
      <button class="setup-head" data-act="setupToggle" aria-expanded="${body.classList.contains('setup-open')}" aria-controls="setupGrid"><b>ตั้งค่ารายการ</b><span class="small muted">ข้อมูลงาน ลูกค้า Overlay กล้อง ผู้พูด · แก้แล้วขึ้นจอทันที</span><svg class="chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9l6 6 6-6"/></svg></button>
      <div class="setup-grid" id="setupGrid">
        <div class="card setup-card"><h3>หัวข้อ · งาน</h3>
          ${input('data-info', 'topic', sh.info.topic, 'หัวข้อไลฟ์วันนี้', 'เช่น กลยุทธ์บุกตลาดต่างประเทศ 2027', 400)}
          <div class="setup-two">${input('data-event', 'name', ev.name, 'ชื่องาน', 'เช่น Thailand Expo 2026')}${input('data-event', 'place', ev.place, 'สถานที่', 'เช่น ไบเทค บางนา')}</div>
          ${input('data-event', 'date', ev.date || '','วัน · เวลางาน', 'เช่น 3–6 ธ.ค. 2569 · 10.00–19.00 น.')}
          ${logo('event', ev.logo, 'โลโก้งาน')}
          <span class="small muted">ขึ้นข้างป้าย LIVE แทนนาฬิกา (หลัก · สนทนา)</span></div>
        <div class="card setup-card"><h3>ลูกค้า</h3>
          ${input('data-client', 'name', cl.name, 'บริษัท', 'ชื่อบริษัทหรือแบรนด์')}
          ${input('data-client', 'person', cl.person, 'ชื่อผู้ติดต่อ', 'เช่น คุณธนากร วงศ์สกุล')}
          <div class="setup-two">${input('data-client', 'phone', cl.phone, 'เบอร์โทร', '02-123-4567', 60)}${input('data-client', 'line', cl.line, 'LINE', '@brand', 60)}</div>
          ${input('data-client', 'website', cl.website, 'เว็บไซต์', 'brand.co.th')}
          ${cl.contact ? input('data-client', 'contact', cl.contact, 'ข้อความติดต่ออื่น (ลบได้)', '', 200) : ''}
          ${logo('client', cl.logo, 'โลโก้ลูกค้า')}
          ${ovRow('client', 'แสดงการ์ดลูกค้า', cl.name ? 'หลัก · สนทนา' : 'ใส่ชื่อลูกค้าก่อน')}</div>
        <div class="card setup-card"><h3>Overlay บนจอ</h3><div>
          ${ovRow('logo', 'โลโก้ช่อง')}${ovRow('badge', 'ป้าย LIVE + งาน')}${ovRow('autoName', 'ป้ายชื่อตามไมค์', linked ? 'ใครพูด ป้ายชื่อขึ้นเอง' : 'ผูกไมค์กับผู้พูดก่อน')}
          ${ovRow('partner', 'Partner', sh.partners.some((x) => x.on) ? '' : 'ยังไม่มี Partner')}${ovRow('ticker', 'Ticker', sh.info.ticker ? '' : 'ยังไม่ได้ใส่ข้อความ')}${ovRow('qr', 'Promo QR', sh.info.promoUrl ? '' : 'ยังไม่ได้ใส่ลิงก์')}</div></div>
        <div class="card setup-card"><h3>กล้อง · ไมค์</h3>
          <ul class="setup-list">${cams || '<li class="muted">ยังไม่มีกล้อง</li>'}</ul>
          <ul class="setup-list">${mics || '<li class="muted">ยังไม่มีไมค์</li>'}</ul>
          <span class="small muted">ผูกไมค์กับผู้พูด แล้วป้ายชื่อขึ้นเองตอนคนนั้นพูด</span>
          <div class="row wrap"><button class="btn sm" data-act="devAdd" data-v="camera" ${can ? '' : 'disabled'}>+ กล้อง</button><button class="btn sm" data-act="devAdd" data-v="mic" ${can ? '' : 'disabled'}>+ ไมค์</button>
          <button class="btn sm ghost" data-act="goto" data-v="settings">เลือกอุปกรณ์</button></div></div>
        <div class="card setup-card"><h3>ผู้พูด</h3>
          <span class="small">${sh.speakers.length ? `${sh.speakers.length} คน · รายชื่ออยู่ในแท็บป้ายชื่อ` : 'ยังไม่มีผู้พูด'}</span>
          <div class="row wrap"><button class="btn sm" data-act="spAddHere">+ เพิ่มผู้พูด</button><button class="btn sm ghost" data-act="ltEditOpen">แก้ชื่อและตำแหน่ง</button></div></div>
        <div class="card setup-card"><h3>คลิป · ลำดับรายการ</h3>
          <span class="small">${clips.length ? `คลัง ${clips.length} คลิป` : 'ยังไม่มีคลิป'}</span>
          <button class="btn sm ghost" data-act="goto" data-v="info">จัดการคลังคลิป</button>
          <span class="small">${steps.length ? `${steps.length} ช่วง · ${running ? 'ตอนนี้' : 'เริ่มที่'}: ${esc(nextName)}` : 'ยังไม่ได้วางลำดับรายการ'}</span>
          <button class="btn sm ghost" data-act="goto" data-v="rundown">เปิดลำดับรายการ</button></div>
      </div>`);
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
        <div class="order"><button data-act="pMove" data-v="${esc(p.id)}" data-dir="up" aria-label="เลื่อนขึ้น" ${i === 0 ? 'disabled' : ''}>${icon(IC.up, 16, 2)}</button><button data-act="pMove" data-v="${esc(p.id)}" data-dir="down" aria-label="เลื่อนลง" ${i === sh.partners.length - 1 ? 'disabled' : ''}>${icon(IC.down, 16, 2)}</button></div>
        <label class="logo" title="แตะเพื่ออัปโหลดโลโก้">${p.logo ? `<img src="/media/partners/${esc(p.logo)}" alt="">` : '<span>+ โลโก้</span>'}<input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" data-upload="${esc(p.id)}" aria-label="อัปโหลดโลโก้ ${esc(p.name)}"></label>
        <div class="nm"><input type="text" data-pname="${esc(p.id)}" value="${esc(p.name)}" aria-label="ชื่อ Partner"></div>
        <button class="tier ${p.tier === 'main' ? 'main' : ''}" data-act="pTier" data-v="${esc(p.id)}">${p.tier === 'main' ? 'Main Partner' : 'Partner'}</button>
        <button class="sw" style="width:56px;height:52px;display:flex;align-items:center;justify-content:center" data-act="pOn" data-v="${esc(p.id)}" aria-label="${p.on ? 'ซ่อน' : 'แสดง'} ${esc(p.name)}">${sw(p.on)}</button>
        <button class="btn icon" data-act="pDel" data-v="${esc(p.id)}" aria-label="ลบ ${esc(p.name)}">${icon(IC.trash, 18)}</button>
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
    const name = (kind, dev) => `<input type="text" class="dev-name" data-dev-name="${kind}:${esc(dev.id)}" value="${esc(dev.name)}" maxlength="40" aria-label="ชื่อที่แสดงของ ${esc(dev.name)}" ${can ? '' : 'disabled'}>`;
    const del = (kind, dev) => `<button class="btn icon ghost" data-act="devDel" data-kind="${kind}" data-v="${esc(dev.id)}" aria-label="ลบ ${esc(dev.name)}" title="${onAir ? 'ลบระหว่างไลฟ์หรืออัดไม่ได้' : 'ลบ'}" ${can && !onAir ? '' : 'disabled'}>${icon(IC.trash, 18)}</button>`;
    const preview = (dev) => `<div class="dev-preview"><img data-preview="${esc(dev.obs)}" alt=""><span>${L.down?.includes(dev.id) ? 'ไม่มีภาพ' : 'ภาพตัวอย่าง'}</span></div>`;
    const select = (kind, dev, list, extra) => `<select data-dev-device="${kind}:${esc(dev.id)}" aria-label="อุปกรณ์ของ ${esc(dev.name)}" ${can ? '' : 'disabled'}>${opts(list, dev.device, extra)}</select>`;
    const sec = (kind, title, unit, list, rows, hint = '') => `<section class="dev-sec">
      <div class="dev-head"><b>${title}</b><span class="muted">${list.length}/${lim[kind] ?? '-'}</span>
        <button class="btn sm" data-act="devAdd" data-v="${kind}" ${can && list.length < (lim[kind] ?? 0) ? '' : 'disabled'}>+ เพิ่ม${unit}</button></div>
      ${hint ? `<span class="small muted">${hint}</span>` : ''}
      ${rows || `<div class="empty">ยังไม่มี${unit}</div>`}</section>`;
    const cams = st.devices.cameras.map((c) => `<div class="dev-row has-preview">${preview(c)}<div class="dev-fields">${name('camera', c)}${select('camera', c, d?.camera)}
      <details class="dev-adv"><summary>ขั้นสูง</summary><label class="field"><span>ความละเอียด</span><select data-dev-res="${esc(c.id)}" ${can ? '' : 'disabled'}>${[['1080', '1080p · 30fps'], ['720', '720p · 30fps (เครื่องช้า)'], ['auto', 'ตามค่าของกล้อง']].map(([v, t]) => `<option value="${v}" ${c.res === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label></details></div>${del('camera', c)}</div>`).join('');
    const mics = st.devices.mics.map((m) => `<div class="dev-row"><div class="dev-fields">${name('mic', m)}${select('mic', m, d?.mic, [{ id: 'default', name: 'ไมค์หลักของระบบ' }])}
      <div class="dev-meter" data-dev-meter="${esc(m.obs)}" aria-hidden="true"><i></i></div></div>${del('mic', m)}</div>`).join('');
    const scrs = st.devices.screens.map((c) => `<div class="dev-row has-preview">${preview(c)}<div class="dev-fields">${name('screen', c)}${select('screen', c, d?.screen)}</div>${del('screen', c)}</div>`).join('');
    const guests = (S.show.guests || []).map((g) => `<div class="dev-row"><div class="dev-fields">${name('guest', g)}
      <input type="url" data-dev-url="${esc(g.id)}" value="${esc(g.url)}" placeholder="https://vdo.ninja/?view=…" aria-label="ลิงก์ของ ${esc(g.name)}" ${can ? '' : 'disabled'}></div>${del('guest', g)}</div>`).join('');
    return `<div class="card devices-card"><div class="card-title">${stepNo(3, st.devices.cameras.length > 0 && st.devices.mics.length > 0)}<div class="t"><b>อุปกรณ์ของเครื่องนี้</b><span>เพิ่ม ลบ หรือเปลี่ยน แล้วมีผลใน OBS ทันที · ลบได้เมื่อไม่ได้ไลฟ์หรืออัด</span></div>
        <button class="btn sm ghost" data-act="loadDevices" ${can ? '' : 'disabled'}>โหลดรายชื่ออุปกรณ์ใหม่</button></div>
      ${!L.installed ? '<div class="empty">ติดตั้ง Scene ก่อน แล้วระบบจะดึงรายชื่ออุปกรณ์จาก OBS มาให้เลือก</div>' : `
      <div class="dev-phone-note empty">เพิ่มหรือลบอุปกรณ์ได้บนคอมพิวเตอร์หรือ iPad · บนมือถือคุมเสียงได้ที่ Mixer</div>
      <div class="dev-body">
        ${sec('camera', 'กล้อง', 'กล้อง', st.devices.cameras, cams)}
        ${sec('mic', 'ไมค์', 'ไมค์', st.devices.mics, mics, 'พูดใส่ไมค์ แถบต้องขยับ ถ้าไม่ขยับแปลว่าเลือกผิดตัว')}
        ${sec('screen', 'จอแชร์ (หน้านำเสนอ)', 'จอ', st.devices.screens, scrs)}
        ${sec('guest', 'แขกทางไกล (เช่น VDO.Ninja)', 'แขก', S.show.guests || [], guests, 'วางลิงก์ view ของแขก แล้วเลือกกรอบในแผงควบคุมสด › จัดจอ')}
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
    const sceneTracks = Object.values(S.show.sceneMusic || {}).filter((t) => t?.name);
    const musicLabel = sceneTracks.length ? `${sceneTracks[0].name}${sceneTracks.length > 1 ? ` (+${sceneTracks.length - 1})` : ''}` : (st.music || 'ไม่มี (ตั้งค่าใน ลำดับรายการ)');
    const obsCard = `<div class="card"><div class="card-title">${stepNo(1, L.obs.connected)}<div class="t"><b>เชื่อมต่อ OBS</b><span>${status}</span></div></div>
      ${L.obs.connected ? `<div class="grid2"><div class="kv"><span>ที่อยู่</span><b>${esc(st.obs.host)}:${st.obs.port}</b></div><div class="kv"><span>เวอร์ชัน</span><b>OBS ${esc(L.obs.version?.obs || '-')}</b></div>
        <div class="kv"><span>Scene collection</span><b>${esc(L.collection || '-')}</b></div><div class="kv"><span>เพลงประจำฉาก</span><b>${esc(musicLabel)}</b></div></div>` : `
        <ol class="steps"><li>เปิด OBS</li><li>เมนู Tools → WebSocket Server Settings</li><li>ติ๊ก Enable WebSocket server แล้วกด Show Connect Info</li><li>คัดลอก Server Password มาใส่ด้านล่าง</li></ol>`}
      <div class="grid2"><label class="field"><span>ที่อยู่ OBS</span><input type="text" id="obsHost" value="${esc(st.obs.host)}"></label><label class="field"><span>Port</span><input type="number" id="obsPort" value="${st.obs.port}"></label></div>
      <label class="field"><span>รหัสผ่าน WebSocket ${st.obs.hasPassword ? '(ตั้งไว้แล้ว · เว้นว่างถ้าไม่เปลี่ยน)' : ''}</span><input type="password" id="obsPass" autocomplete="off" placeholder="${st.obs.hasPassword ? '••••••••' : 'Server Password'}"></label>
      <button class="btn" data-act="obsSave">บันทึกและเชื่อมต่อ</button></div>`;

    const fmt = S.show.format === '9:16' ? '9:16' : '16:9';
    const canFormat = !L.stream.active && !L.record.active && !L.install.running && !offline;
    const install = `<div class="card"><div class="card-title">${stepNo(2, L.installed)}<div class="t"><b>ติดตั้ง Scene · อัตราส่วนภาพ</b><span>สร้าง Scene collection “Iconnex Live” ใน OBS · ไม่แตะ collection อื่น · กดซ้ำเพื่อซ่อมได้</span></div></div>
      <div class="field"><span>อัตราส่วนภาพ (เปลี่ยนได้เมื่อไม่ได้ไลฟ์หรืออัด)</span>
        <div class="seg sm two">${[['16:9', 'แนวนอน 16:9 (FB / YT)'], ['9:16', 'แนวตั้ง 9:16 (TikTok / Reels)']].map(([f, label]) => `<button class="${fmt === f ? 'on' : ''}" data-act="format" data-v="${f}" ${canFormat ? '' : 'disabled'}>${label}</button>`).join('')}</div></div>
      ${L.installed && !L.waitingInstalled ? '<span class="small muted">กดติดตั้งใหม่ / ซ่อม Scene เพื่อเพิ่ม Waiting</span>' : ''}
      <button class="btn" data-act="install" ${L.obs.connected && !L.install.running ? '' : 'disabled'}>${L.install.running ? 'กำลังติดตั้ง…' : L.installed ? 'ติดตั้งใหม่ / ซ่อม Scene' : 'ติดตั้ง Scene'}</button>
      <button class="btn ghost" data-act="reloadOverlays" ${L.installed ? '' : 'disabled'}>รีเฟรชกราฟิกใน OBS (ถ้าภาพค้างหรือไม่อัปเดต)</button>
      ${L.install.log.length ? `<div class="log">${L.install.log.map(esc).join('<br>')}</div>` : ''}</div>`;

    const devices = devicesCard(stepNo);

    const pf = ui.preflight;
    const pre = `<div class="card"><div class="card-title">${stepNo(4, pf && pf.every((c) => c.status === 'ok'))}<div class="t"><b>เช็กก่อนไลฟ์</b><span>ข้อที่ไม่ผ่านจะเตือน แต่ยังไลฟ์ได้</span></div><button class="btn sm ghost" data-act="preflight">ตรวจอีกครั้ง</button></div>
      ${pf ? pf.map((c) => `<div class="check"><i class="${c.status}"></i><span>${esc(c.label)}</span><span class="n ${c.status}">${esc(c.note)}</span></div>`).join('') : '<div class="empty">กำลังตรวจ…</div>'}</div>`;

    const b = S.show.brand;
    const brandColor = /^#[\da-f]{6}$/i.test(String(b.blue || '')) ? b.blue : '#0047AF';
    const lts = Math.min(30, Math.max(3, Number(S.show.lowerThirdSeconds) || 8));
    const s = b.socials;
    const brandLogo = (slot, label, onBlue) => {
      const file = b.logos?.[slot];
      return `<div class="brand-logo"><label class="logo${onBlue ? ' on-blue' : ''}" title="แตะเพื่ออัปโหลด${label}"><img src="/brand/${slot}.png?v=${encodeURIComponent(file || 'default')}" alt="${label}"><input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" data-logo="brand/${slot}" aria-label="อัปโหลด${label}"></label>
        <span>${label}</span>${file ? `<button class="btn sm ghost" data-act="brandLogoReset" data-v="${slot}">ใช้โลโก้เดิม</button>` : ''}</div>`;
    };
    const brand = `<div class="card brand-kit" style="--brand:${brandColor}"><div class="card-title"><div class="t"><b>Brand Kit</b><span>ชื่อ สี และโลโก้บนทุกฉาก · ไม่ต้องเปลี่ยนทุกไลฟ์</span></div></div>
      <label class="field"><span>ชื่อแบรนด์</span><input type="text" data-brand-field="name" value="${esc(b.name)}" maxlength="60"></label>
      <label class="field"><span>Tagline</span><input type="text" data-brand-field="tagline" value="${esc(b.tagline)}" maxlength="160"></label>
      <label class="field"><span>สีหลัก</span><span class="brand-color"><input type="color" data-brand-field="blue" value="${brandColor}" aria-label="เลือกสีหลัก"><code>${brandColor}</code></span></label>
      <div class="field"><span>โลโก้ · PNG/SVG พื้นโปร่งใส แตะกรอบเพื่อเปลี่ยน</span><div class="brand-logos">
        ${brandLogo('mark-white', 'สัญลักษณ์ สีขาว', true)}${brandLogo('wordmark-white', 'ตัวอักษร สีขาว', true)}
        ${brandLogo('mark-blue', 'สัญลักษณ์ สีแบรนด์', false)}${brandLogo('wordmark-blue', 'ตัวอักษร สีแบรนด์', false)}</div></div>
      <label class="field"><span>Facebook</span><input type="text" data-brand="facebook" value="${esc(s.facebook)}"></label>
      <label class="field"><span>LINE OA</span><input type="text" data-brand="line" value="${esc(s.line)}" placeholder="@lineid"></label>
      <label class="field"><span>เว็บไซต์</span><input type="text" data-brand="website" value="${esc(s.website)}"></label>
      <label class="field"><span>ป้ายชื่อซ่อนเองหลัง (วินาที)</span><input type="number" min="3" max="30" data-lts value="${lts}"></label></div>`;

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
        await api(`/api/waiting-clip?use=${ui.clipUploadUse}`, { method: 'PUT', body: file, headers: { 'x-ix-filename': encodeURIComponent(file.name) } });
        added++;
      } catch (error) {
        errors.push(error.message);
        if (offline) break;
      }
    }
    ui.waitingClipProgress = '';
    if (errors.length) toast(`เพิ่มได้ ${added} จาก ${files.length} คลิป · ${errors[0]}`, true);
    else toast(`เพิ่มคลิป ${added} ไฟล์แล้ว`);
    render();
  }

  const clipDropZone = (e) => e.dataTransfer?.types.includes('Files') && e.target.closest?.('#boothSettings, #rundownEditor');
  document.addEventListener('dragover', (e) => {
    if (!clipDropZone(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = ui.waitingClipProgress || offline ? 'none' : 'copy';
  });
  document.addEventListener('drop', (e) => {
    if (!clipDropZone(e)) return;
    e.preventDefault();
    const files = [...e.dataTransfer.files].filter(({ name }) => /\.(mp4|webm)$/i.test(name));
    if (!files.length) return toast('วางได้เฉพาะไฟล์ MP4 หรือ WebM', true);
    ui.clipUploadUse = 'booth';
    void uploadWaitingClips(files);
  });

  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled) return;
    // iOS/iPadOS Safari keeps input focus when tapping a button; blur so paint() does not skip this click.
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) document.activeElement.blur();
    const v = b.dataset.v;
    switch (b.dataset.act) {
      case 'commentHide':
        act('comment', { text: '' });
        break;
      case 'commentAgain': {
        const on = S.live.comment;
        const c = (S.live.recentComments || []).filter((x) => !on || x.text !== on.text || x.name !== on.name)[Number(v)];
        if (c) act('comment', c);
        break;
      }
      case 'chatToggle':
        ui.chatOpen = !ui.chatOpen;
        render();
        break;
      case 'chatPlatform':
        ui.chatDraft.platform = v === 'facebook' ? 'facebook' : 'youtube';
        ui.chatDraft.token = '';
        render();
        break;
      case 'chatStop':
        act('chatStop');
        break;
      case 'chatClear':
        act('chatClear');
        break;
      case 'chatShow': {
        const item = (S.live.chat?.items || []).find((x) => x.id === v);
        if (item) act('comment', { name: item.name, text: item.text, platform: item.platform });
        break;
      }
      case 'chatForgetToken':
        act('chatForgetToken', { platform: ui.chatDraft.platform }).then((ok) => ok && toast('ล้างคีย์ที่จำไว้แล้ว'));
        break;
      case 'replayToggle':
        act('replayToggle', { on: b.dataset.on === '1' });
        break;
      case 'replaySave':
        act('replaySave').then((ok) => ok && toast('บันทึก Replay แล้ว'));
        break;
      case 'replayPlay': {
        const clip = (S.live.replay?.clips || []).find((x) => x.path === v);
        if (clip) act('replayPlay', { path: clip.path, speed: ui.replaySpeed, muteClip: ui.replayMute });
        break;
      }
      case 'replayStop':
        act('replayStop');
        break;
      case 'replaySpeed':
        ui.replaySpeed = Number(v) === 50 ? 50 : 100;
        render();
        break;
      case 'replayMute':
        ui.replayMute = !ui.replayMute;
        render();
        break;
      case 'format':
        act('format', { format: v }).then((ok) => ok && toast(v === '9:16' ? 'เปลี่ยนเป็นแนวตั้ง 9:16 แล้ว' : 'เปลี่ยนเป็นแนวนอน 16:9 แล้ว'));
        break;
      case 'brandLogoReset':
        act('brand', { patch: { resetLogo: v } }).then((ok) => ok && toast('กลับไปใช้โลโก้เดิมแล้ว'));
        break;
      case 'rundownTrim':
        openClipRange(Number(v));
        break;
      case 'rundownTrimClose':
        $('clipRangeDialog').close();
        break;
      case 'rundownTrimSet': {
        const preview = $('clipRangePreview');
        if (preview.readyState < 1) return toast('รอให้คลิปโหลดก่อน', true);
        preview.pause();
        $('clipRangeForm').elements[v].value = clipTime(Math.round(preview.currentTime * 1000));
        break;
      }
      case 'sceneMusicPick':
        $('sceneMusic-' + v).click();
        break;
      case 'sceneMusicPreview': {
        const song = songFor(v);
        if (!song) break;
        clearMusicPreview();
        const audio = $('sceneMusicPreview');
        ui.musicPreviewSlot = v;
        audio.src = '/media/scene-music/' + encodeURIComponent(song.file) + '?t=' + encodeURIComponent(TOKEN);
        audio.hidden = false;
        audio.play().catch(() => {
          if (ui.musicPreviewSlot === v) toast('เบราว์เซอร์นี้เปิดเสียงตัวอย่างไม่ได้', true);
        });
        break;
      }
      case 'sceneMusicRemove':
        await saveSceneMusic(v);
        break;
      case 'rundownAdd': {
        const steps = rundownDraft().steps;
        const index = steps.at(-1)?.seconds === 0 ? steps.length - 1 : steps.length;
        const step = v === 'clip' ? { type: 'clip', file: S.show.waitingClips[0].file }
          : { type: 'scene', scene: S.live.waitingInstalled ? 'waiting' : 'main', seconds: 60 };
        steps.splice(index, 0, step);
        break;
      }
      case 'rundownInsert': {
        const run = S.live.rundown;
        if (!rundownActive(run) || ui.rundownBusy) break;
        const draft = rundownLiveDraft();
        if (run.index + 1 + draft.steps.length >= 40) return toast('ลำดับรายการมีได้สูงสุด 40 ขั้น', true);
        const clips = S.show.waitingClips || [];
        if (v === 'clip' && !clips.length) return toast('อัปโหลดคลิปก่อนแทรก', true);
        const step = v === 'clip'
          ? { type: 'clip', file: clips.at(-1).file }
          : { type: 'scene', scene: 'main', seconds: 60 };
        const pos = b.dataset.pos === 'next' ? 0
          : (draft.steps.at(-1)?.seconds === 0 ? draft.steps.length - 1 : draft.steps.length);
        draft.steps.splice(pos, 0, step);
        break;
      }
      case 'rundownMove': {
        const run = S.live.rundown;
        if (rundownActive(run)) {
          const base = run.index + 1;
          const from = Number(v) - base;
          const to = from + Number(b.dataset.dir);
          const { steps } = rundownLiveDraft();
          if (from >= 0 && to >= 0 && steps[from] && steps[to]) [steps[from], steps[to]] = [steps[to], steps[from]];
        } else {
          const { steps } = rundownDraft();
          const from = Number(v);
          const to = from + Number(b.dataset.dir);
          if (steps[from] && steps[to]) [steps[from], steps[to]] = [steps[to], steps[from]];
        }
        break;
      }
      case 'rundownRemove': {
        const run = S.live.rundown;
        if (rundownActive(run)) {
          const idx = Number(v) - (run.index + 1);
          const { steps } = rundownLiveDraft();
          if (idx >= 0 && idx < steps.length) steps.splice(idx, 1);
        } else {
          rundownDraft().steps.splice(Number(v), 1);
        }
        break;
      }
      case 'rundownDiscard':
        ui.rundownDraft = null;
        ui.rundownLiveDraft = null;
        break;
      case 'rundownUpdateQueue': {
        const run = S.live.rundown;
        if (ui.rundownBusy || !rundownActive(run) || !ui.rundownLiveDraft) break;
        syncRundownLiveDraft(run);
        const draft = ui.rundownLiveDraft;
        if (!draft) break;
        ui.rundownBusy = true;
        renderRundown();
        try {
          if (await act('rundownUpdateQueue', { expectedIndex: draft.baseIndex, upcoming: draft.steps })) {
            ui.rundownLiveDraft = null;
            S = await api('/api/state');
            toast('อัปเดตคิวลำดับรายการแล้ว');
          }
        } catch (error) {
          toast(error.message, true);
        } finally {
          ui.rundownBusy = false;
        }
        break;
      }
      case 'rundownSave':
      case 'rundownStart':
      case 'rundownControl': {
        const type = b.dataset.act;
        if (ui.rundownBusy) break;
        if (type === 'rundownStart' && v === 'live' && !await ask('รันลำดับนี้บนสตรีมที่กำลังออกอากาศหรือไม่?')) break;
        if (type === 'rundownStart') clearMusicPreview();
        ui.rundownBusy = true;
        renderRundown();
        try {
          const payload = type === 'rundownSave' ? { rundown: ui.rundownDraft }
            : type === 'rundownStart' ? { mode: v } : { command: v };
          if (await act(type, payload) && type === 'rundownSave') {
            ui.rundownDraft = null;
            S = await api('/api/state');
          }
        } catch (error) {
          toast(error.message, true);
        } finally {
          ui.rundownBusy = false;
        }
        break;
      }
      case 'rehearsalAutoStop':
        await act('rehearsalAutoStop');
        break;
      case 'rehearsalAuto':
        if (ui.rehearsalBusy || !await ask('เริ่มซ้อมอัตโนมัติหรือไม่? OBS จะสลับฉากและอัดวิดีโอลงเครื่อง')) break;
        ui.rehearsalBusy = true;
        render();
        try { await act('rehearsalAuto'); }
        finally { ui.rehearsalBusy = false; }
        break;
      case 'rehearsalRecord': {
        if (!S.live.rehearsal || ui.rehearsalBusy) break;
        const on = !S.live.record.active;
        if (await ask(on ? 'เริ่มอัดวิดีโอการซ้อมหรือไม่?' : 'หยุดอัดวิดีโอหรือไม่?')) changeOutput('rec', on);
        break;
      }
      case 'rehearsalStart':
      case 'rehearsalEnd': {
        if (ui.rehearsalBusy) break;
        const ending = b.dataset.act === 'rehearsalEnd';
        const stopRecording = ending && S.live.record.active;
        if (stopRecording && !await ask('หยุดอัดวิดีโอและจบซ้อมหรือไม่?')) break;
        ui.rehearsalBusy = true;
        render();
        try {
          await act(b.dataset.act, { stopRecording });
        } finally {
          ui.rehearsalBusy = false;
        }
        break;
      }
      case 'shutdown':
        if (offline || ui.shuttingDown || !await ask('ปิดโปรแกรม Iconnex Live บนเครื่อง OBS ตอนนี้หรือไม่? Overlay จะหยุดอัปเดต และ OBS จะยังทำงานต่อ')) break;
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
      case 'openClipFolder':
        try { await api('/api/waiting-clip/import-folder', { method: 'POST' }); } catch (error) { toast(error.message, true); }
        break;
      case 'importClipFolder': {
        if (ui.waitingClipProgress) break;
        ui.waitingClipProgress = 'กำลังดึงคลิป…';
        render();
        try {
          const { added, skipped } = await api('/api/waiting-clip/import?use=booth', { method: 'POST' });
          if (skipped.length) toast(`เพิ่มได้ ${added} คลิป · ข้าม ${skipped.join(', ')} เพราะไม่ใช่ MP4 หรือ WebM ที่เปิดได้`, true);
          else toast(added ? `เพิ่มคลิป ${added} ไฟล์แล้ว` : 'ไม่พบคลิปในโฟลเดอร์นำเข้า · กดเปิดโฟลเดอร์นำเข้าแล้ววางไฟล์ก่อน', !added);
        } catch (error) { toast(error.message, true); }
        ui.waitingClipProgress = '';
        render();
        break;
      }
      case 'pickWaitingClip':
        ui.clipUploadUse = v === 'booth' ? 'booth' : 'waiting';
        $('waitingClipFile').click();
        break;
      case 'sceneMode':
        ui.booth = v === 'booth';
        localStorage.setItem('ix-booth', ui.booth ? '1' : '0');
        if (!ui.booth && S.live.studio !== (v === 'preview')) act('studio', { on: v === 'preview' });
        break;
      case 'boothSettings':
        ui.tab = 'live';
        ui.ptab = 'scene';
        ui.booth = true;
        ui.boothSetup = true;
        localStorage.setItem('ix-booth', '1');
        onTab();
        render();
        $('sceneControls')?.scrollIntoView({ block: 'start' });
        break;
      case 'boothSetup':
        ui.boothSetup = !ui.boothSetup;
        if (ui.boothSetup && !ui.boothDisplays && connected()) {
          api('/api/booth-displays').then((r) => { ui.boothDisplays = r.monitors; render(); }, () => {});
        }
        break;
      case 'boothSponsorPick':
        act('boothSponsor', { id: v });
        break;
      case 'boothScreen':
        if (await act('boothProjector', { monitorIndex: Number(v) })) {
          ui.boothScreen = b.dataset.label;
          toast('เปิดภาพ Program บนจอที่เลือกแล้ว');
        }
        break;
      case 'boothScreenMode':
        ui.boothScreenMode = v;
        localStorage.setItem('ix-booth-screen', v);
        break;
      case 'boothScreenOpen':
        if (await act('boothScreenOpen', { monitorIndex: Number(v) })) {
          ui.boothScreenOwn = b.dataset.label;
          toast('เปิดจอบูธแยกแล้ว · ภาพไลฟ์ไม่เปลี่ยน');
        }
        break;
      case 'boothScreenPlay':
      case 'boothScreenMute':
        act(b.dataset.act, { on: b.dataset.on === '1' });
        break;
      case 'boothLoop':
      case 'boothTalk':
      case 'boothReturn':
        act(b.dataset.act);
        break;
      case 'boothInsert':
      case 'playClip':
        act(b.dataset.act, { file: v });
        break;
      case 'boothDisplays':
        try { ui.boothDisplays = (await api('/api/booth-displays')).monitors; }
        catch (error) { toast(error.message, true); }
        break;
      case 'boothMonitor':
        act('boothMonitor', { on: !S.station.boothMonitor });
        break;
      case 'boothClip':
        act('boothClip', { file: v, list: b.dataset.list, on: b.getAttribute('aria-pressed') !== 'true' });
        break;
      case 'boothOrder':
        act('boothClip', { file: v, list: 'loop', dir: Number(b.dataset.dir) });
        break;
      case 'pickShowPackage': $('showPackageFile').click(); break;
      case 'deleteWaitingClip':
        if (!await ask('เอาคลิปออกจากคลังและทุกคิวที่ใช้คลิปนี้?')) break;
        try { await api(`/api/waiting-clip/${encodeURIComponent(v)}`, { method: 'DELETE' }); }
        catch (error) { toast(error.message, true); }
        break;
      case 'tab':
      case 'goto':
        ui.tab = v === 'mixer' ? 'live' : v;
        ui.ptab = v === 'mixer' ? 'audio' : v === 'live' ? 'scene' : 'more';
        onTab();
        break;
      case 'ptab':
        ui.tab = 'live';
        ui.ptab = v;
        ui.tool = v === 'overlay' ? 'ov' : 'lt';
        onTab();
        break;
      case 'tool': ui.tool = v; break;
      case 'manualScene': {
        if (ui.customSceneSaving) break;
        const on = !S.scenes.find((scene) => scene.id === v)?.manual;
        if (!on && !await ask('คืนเลย์เอาต์ฉากนี้? ตำแหน่งและสถานะการแสดงของ Source ที่โปรแกรมจัดให้จะกลับตามเลย์เอาต์สำเร็จรูป')) break;
        ui.customSceneSaving = true;
        b.disabled = true;
        const result = await act('manualScene', { id: v, on });
        ui.customSceneSaving = false;
        b.disabled = false;
        renderSceneLayoutMode();
        if (result) toast(on ? 'เปิดโหมดจัดเองใน OBS แล้ว' : 'คืนเลย์เอาต์ฉากนี้แล้ว');
        break;
      }
      case 'scene': act('scene', { id: v }); break;
      case 'monBig': {
        const big = body.classList.toggle('mon-big');
        // The corner button opens and closes ("ดูจอ" only opens): say which it does now.
        const corner = document.querySelector('.mon-big-btn');
        corner?.setAttribute('aria-label', big ? 'ย่อจอ' : 'ขยายจอ');
        if (corner) corner.title = big ? 'ย่อจอ (Esc)' : 'ขยายจอ';
        syncProgramStream();
        break;
      }
      case 'setupToggle': localStorage.setItem('ix-setup-open', body.classList.toggle('setup-open') ? '1' : '0'); break;
      case 'take': takePreview(); break;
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
        if (dev && await ask(`ลบ “${dev.name}” จากทุกฉากใน OBS รวมถึงฉากที่จัดเอง?`)) act('deviceRemove', { kind: b.dataset.kind, id: v, everywhere: true });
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
      case 'logoClear': act(v, { patch: { logo: '' } }); break;
      case 'ltEdit': ui.ltEdit = !ui.ltEdit; break;
      case 'ltEditOpen':
        Object.assign(ui, { tab: 'live', ptab: 'scene', tool: 'lt', ltEdit: true });
        onTab();
        render();
        $('secTools')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        break;
      case 'spAddInline': {
        const result = await act('speakerAdd', { name: 'ผู้พูดใหม่', role: '' });
        if (result?.id) ui.focusSpeaker = result.id; // focused by renderTools once the server state includes it
        break;
      }
      case 'spAddHere': {
        const result = await act('speakerAdd', { name: 'ผู้พูดใหม่', role: '' });
        if (!result?.id) break;
        ui.editingSpeaker = result.id;
        ui.tab = 'info';
        ui.ptab = 'more';
        onTab();
        break;
      }
      case 'presetSave': {
        const slot = Number(v);
        const old = (S.station.presets || []).find((p) => p.slot === slot);
        if (old?.name && !await ask(`เซฟข้อมูลไลฟ์ตอนนี้ทับ Preset ${slot} “${old.name}” หรือไม่?`)) break;
        if (await act('presetSave', { slot })) toast(`เซฟ Preset ${slot} แล้ว`);
        break;
      }
      case 'presetLoad': {
        const slot = Number(v);
        const p = (S.station.presets || []).find((x) => x.slot === slot);
        if (!p?.name || !await ask(`โหลด Preset ${slot} “${p.name}” แทนข้อมูลไลฟ์ตอนนี้หรือไม่? ระบบจะสำรองข้อมูลเดิมไว้ในโฟลเดอร์ data`)) break;
        if (await act('presetLoad', { slot })) {
          ui.editingSpeaker = null;
          ui.openCompanies.clear();
          toast(`โหลด Preset ${slot} แล้ว`);
        }
        break;
      }
      case 'presetDelete': {
        const slot = Number(v);
        const p = (S.station.presets || []).find((x) => x.slot === slot);
        if (!p?.name || !await ask(`ลบ Preset ${slot} “${p.name}” หรือไม่? ข้อมูลไลฟ์ตอนนี้ไม่เปลี่ยน`)) break;
        act('presetDelete', { slot });
        break;
      }
      case 'spEdit': ui.editingSpeaker = ui.editingSpeaker === v ? null : v; break;
      case 'loadDemoShow':
        if (!await ask('ใช้ข้อมูลตัวอย่างแทนข้อมูลไลฟ์และ Partner ตอนนี้หรือไม่? ระบบจะสำรองข้อมูลเดิมไว้ในโฟลเดอร์ data')) break;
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
      case 'spDel':
        if (await ask('ลบผู้พูดคนนี้?')) {
          // A name typed just before deleting must not save after the speaker is gone.
          for (const f of ['name', 'role']) clearTimeout(timers[`sp:${v}:${f}`]);
          act('speakerDelete', { id: v });
          ui.editingSpeaker = null;
        }
        break;
      case 'spMove': act('speakerMove', { id: v, dir: b.dataset.dir }); break;
      case 'pAdd': act('partnerAdd', { name: 'Partner ใหม่' }); break;
      case 'pTier': { const p = S.show.partners.find((x) => x.id === v); if (p) act('partnerUpdate', { id: v, tier: p.tier === 'main' ? 'partner' : 'main' }); break; }
      case 'pOn': { const p = S.show.partners.find((x) => x.id === v); if (p) act('partnerUpdate', { id: v, on: !p.on }); break; }
      case 'pDel': if (await ask('ลบ Partner นี้?')) act('partnerDelete', { id: v }); break;
      case 'pMove': act('partnerMove', { id: v, dir: b.dataset.dir }); break;
      case 'pMode': act('partnerMode', { mode: v }); break;
      case 'pairNet': ui.pairNet = Number(v); break;
      case 'resetToken':
        if (!await ask('รีเซ็ต token? เครื่องอื่นที่เชื่อมต่ออยู่จะต้องสแกน QR ใหม่')) break;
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
    else if (el.dataset.event) run(`event:${el.dataset.event}`, () => act('event', { patch: { [el.dataset.event]: value } }));
    else if (el.dataset.client) run(`client:${el.dataset.client}`, () => act('client', { patch: { [el.dataset.client]: value } }));
    else if (el.dataset.brand) run(`brand:${el.dataset.brand}`, () => act('brand', { patch: { socials: { [el.dataset.brand]: value } } }));
    else if (el.dataset.brandField && (value.trim() || el.dataset.brandField === 'tagline')) run(`brand-field:${el.dataset.brandField}`, () => act('brand', { patch: { [el.dataset.brandField]: value } }));
    // An emptied name is not saved, so a blank name tag never goes on screen.
    else if (el.dataset.spf && (el.dataset.spf === 'role' || value.trim())) run(`sp:${el.dataset.id}:${el.dataset.spf}`, () => act('speakerUpdate', { id: el.dataset.id, [el.dataset.spf]: value.trim() }));
    else if (el.dataset.pname) run(`partner:${el.dataset.pname}`, () => act('partnerUpdate', { id: el.dataset.pname, name: value }));
    else if (el.hasAttribute('data-lts') && immediate) act('lowerThirdSeconds', { seconds: Number(el.value) });
  }
  document.addEventListener('input', (e) => {
    const el = e.target;
    if (el.dataset.commentField) {
      ui.commentDraft[el.dataset.commentField] = el.value;
      return;
    }
    if (el.dataset.chatField) {
      ui.chatDraft[el.dataset.chatField] = el.value;
      return;
    }
    if (el.form?.dataset.sceneEdit === 'createCustomScene') {
      ui.customSceneName = el.value;
      return;
    }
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
    if (el.dataset.rundownField === 'seconds') {
      const idx = Number(el.dataset.index);
      const val = el.valueAsNumber;
      if (Number.isFinite(val)) {
        const run = S.live.rundown;
        if (rundownActive(run)) {
          if (idx > run.index && ui.rundownLiveDraft?.steps[idx - (run.index + 1)]) {
            ui.rundownLiveDraft.steps[idx - (run.index + 1)].seconds = val;
          }
        } else if (ui.rundownDraft?.steps[idx]) {
          ui.rundownDraft.steps[idx].seconds = val;
        }
      }
      return;
    }
    if (el.form?.dataset.mixerSettings) el.form.dataset.dirty = '1';
    else onField(el, false);
  });
  document.addEventListener('submit', async (e) => {
    const form = e.target;
    if (form.hasAttribute('data-chat-form')) {
      e.preventDefault();
      const source = form.elements.source.value.trim();
      const token = form.elements.token.value.trim();
      if (!source) return toast('ใส่ลิงก์หรือ Video ID ก่อน', true);
      ui.chatBusy = true;
      render();
      try {
        if (await act('chatStart', { platform: ui.chatDraft.platform, source, token })) {
          ui.chatDraft.token = '';
          ui.chatOpen = false;
          toast('เชื่อมต่อแชตสดแล้ว');
        }
      } finally {
        ui.chatBusy = false;
        render();
      }
      return;
    }
    if (form.hasAttribute('data-comment-form')) {
      e.preventDefault();
      const name = form.elements.name.value;
      const text = form.elements.text.value;
      if (!text.trim()) return toast('ใส่ข้อความคอมเมนต์ก่อน', true);
      if (await act('comment', { name, text })) {
        ui.commentDraft = { name: '', text: '' };
        document.activeElement?.blur();
        render();
      }
      return;
    }
    const sceneEdit = form.dataset.sceneEdit;
    if (sceneEdit) {
      e.preventDefault();
      if (!ready() || S.live.install.running || ui.customSceneSaving) return;
      const create = sceneEdit === 'createCustomScene';
      const fields = form.elements;
      if (!create && !fields.source) return;
      const data = create ? { name: fields.sceneName.value } : { id: fields.sceneId.value, source: fields.source.value };
      ui.customSceneSaving = true;
      const button = form.querySelector('[type="submit"]');
      button.disabled = true;
      const result = await act(sceneEdit, data);
      ui.customSceneSaving = false;
      button.disabled = false;
      if (result) {
        if (create) {
          ui.customSceneName = fields.sceneName.value = '';
          ui.customSceneId = result.id;
        } else {
          ui.customSceneSource = fields.source.value = '';
          ui.customSceneId = data.id;
        }
        toast(create ? 'สร้างฉากใน OBS แล้ว' : result.sourceHidden ? 'Source อยู่ในฉากแบบซ่อน · เปิดที่รูปตาใน OBS เมื่อพร้อม' : 'Source อยู่ในฉากแล้ว');
      }
      renderSceneSetup();
      return;
    }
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
    if (e.target.id === 'customSceneSetup' && e.target.isConnected) ui.customSceneOpen = e.target.open;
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
    if (el.matches('[data-scene-music]')) {
      const file = el.files[0];
      if (file) await saveSceneMusic(el.dataset.sceneMusic, file);
      el.value = '';
      return;
    }
    if (el.matches('[data-rundown-field], [data-rundown-test]')) {
      const run = S.live.rundown;
      const active = rundownActive(run);
      if (el.matches('[data-rundown-test]')) {
        if (active) return;
        rundownDraft().test = el.checked;
        renderRundown();
        return;
      }
      const idx = Number(el.dataset.index);
      let step;
      if (active) {
        if (idx <= run.index) return;
        step = rundownLiveDraft().steps[idx - (run.index + 1)];
      } else {
        step = rundownDraft().steps[idx];
      }
      if (step) {
        const field = el.dataset.rundownField;
        if (field === 'file' && step.file !== el.value) {
          delete step.startMs;
          delete step.endMs;
        }
        step[field] = field === 'seconds' ? el.valueAsNumber : el.value;
      }
      renderRundown();
      return;
    }
    if (el.matches('[data-rehearsal-step]') && S.live.rehearsal) {
      ui.rehearsalStep = el.selectedIndex;
      renderRehearsal();
      $('rehearsal').querySelector('[data-rehearsal-step]')?.focus();
      return;
    }
    if (el.id === 'boothLocation') { await act('boothLocation', { text: el.value }); return; }
    if (el.form?.dataset.sceneEdit === 'addSceneSource') {
      ui.customSceneId = el.form.elements.sceneId.value;
      ui.customSceneSource = el.form.elements.source?.value || '';
      renderSceneLayoutMode();
      return;
    }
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
      if (!file || !await ask(`นำเข้า ${file.name} แทนข้อมูลไลฟ์และ Partner ตอนนี้หรือไม่? ระบบจะสำรองข้อมูลเดิมไว้ในโฟลเดอร์ data`)) return;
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
    if (el.dataset.micSp) {
      await act('deviceUpdate', { kind: 'mic', id: el.dataset.micSp, speakerId: el.value || null });
      return;
    }
    if (el.dataset.logo) {
      const file = el.files[0];
      el.value = '';
      if (!file) return;
      try {
        await api(`/api/${el.dataset.logo}/logo`, { method: 'POST', body: file, headers: { 'Content-Type': file.type } });
        toast('อัปโหลดโลโก้แล้ว');
      } catch (err) { toast(err.message, true); }
      return;
    }
    if (el.dataset.upload) {
      const file = el.files[0];
      el.value = '';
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

  let draggedClip = '';
  document.addEventListener('dragstart', (e) => {
    const row = e.target.closest('[data-booth-order]');
    if (!row) return;
    draggedClip = row.dataset.boothOrder;
    e.dataTransfer.setData('text/plain', draggedClip);
    e.dataTransfer.effectAllowed = 'move';
  });
  document.addEventListener('dragover', (e) => {
    if (draggedClip && e.target.closest('[data-booth-order]')) e.preventDefault();
  });
  document.addEventListener('drop', (e) => {
    const before = e.target.closest('[data-booth-order]')?.dataset.boothOrder;
    if (!draggedClip || !before) return;
    e.preventDefault();
    if (draggedClip !== before) act('boothClip', { list: 'loop', file: draggedClip, before });
    draggedClip = '';
  });
  document.addEventListener('dragend', () => { draggedClip = ''; });

  // Number keys select scenes, T = TAKE (computer or iPad with keyboard).
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && body.classList.contains('mon-big')) { document.querySelector('.mon-big-btn')?.click(); return; }
    if (!S || !ready() || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) return;
    if (ui.tab !== 'live' || ui.ptab !== 'scene' || ui.booth) return;
    const scene = S.scenes.filter((s) => !s.custom)[Number(e.key) - 1];
    if (scene && (scene.id !== 'waiting' || S.live.waitingInstalled)) { e.preventDefault(); act('scene', { id: scene.id }); }
    else if ((e.key === 't' || e.key === 'T') && S.live.studio) { e.preventDefault(); takePreview(); }
  });

  // hold-to-confirm buttons
  let holdTimer = null;
  const outputActive = (kind) => kind === 'live' ? S.live.stream.active : S.live.record.active;
  function changeOutput(kind, on) {
    if (!ready() || on === outputActive(kind) || (kind === 'live' && on && S.live.rehearsal)) return;
    act(kind === 'live' ? 'stream' : 'record', { on });
  }
  let holdStarted = 0;
  function startHold(kind) {
    const on = !outputActive(kind);
    ui.holding = kind;
    holdStarted = Date.now();
    // Mark the pressed buttons in place: a re-render would swap the element under the finger
    // and restart the fill (render() skips hold buttons while one is held).
    for (const el of document.querySelectorAll(`[data-hold="${kind}"]`)) {
      el.classList.add('holding');
      const hint = el.querySelector('small');
      if (hint) hint.textContent = 'ปล่อยเพื่อยกเลิก';
    }
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      ui.holding = null;
      if (navigator.vibrate) navigator.vibrate(40);
      changeOutput(kind, on);
      render();
    }, 1500);
  }
  function cancelHold() {
    if (!ui.holding) return;
    clearTimeout(holdTimer);
    ui.holding = null;
    holdPointerId = null;
    holdButton = null;
    // A quick tap does nothing on its own: say how to use it.
    if (Date.now() - holdStarted < 400) toast('กดค้างไว้ 1.5 วินาที');
    render();
  }
  let holdPointerId = null, holdButton = null;
  document.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !e.isPrimary) return;
    const b = e.target.closest('[data-hold]');
    if (b && !b.disabled) {
      e.preventDefault();
      holdPointerId = e.pointerId;
      holdButton = b;
      startHold(b.dataset.hold);
    }
  });
  document.addEventListener('pointerup', (e) => { if (holdPointerId === e.pointerId) cancelHold(); });
  document.addEventListener('pointercancel', (e) => { if (holdPointerId === e.pointerId) cancelHold(); });
  document.addEventListener('pointerout', (e) => { if (holdButton && e.target === holdButton && !holdButton.contains(e.relatedTarget)) cancelHold(); });
  window.addEventListener('blur', () => { if (ui.holding) cancelHold(); });
  document.addEventListener('contextmenu', (e) => { if (e.target.closest('[data-hold]')) e.preventDefault(); });
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-hold]');
    if (!b || b.disabled || e.detail !== 0 || !ready()) return;
    const kind = b.dataset.hold;
    const on = !outputActive(kind);
    const label = kind === 'live' ? (on ? 'เริ่มไลฟ์' : 'จบไลฟ์') : (on ? 'เริ่มอัดวิดีโอ' : 'หยุดอัดวิดีโอ');
    if (await ask(`${label}?`)) changeOutput(kind, on);
  });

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
    if (ui.tab !== 'rundown') clearMusicPreview();
    if (ui.tab === 'settings') {
      if (!ui.pairing) loadPairing();
      loadPreflight();
      if (S?.live.installed && !ui.devices) loadDevices();
    }
    const hash = ui.tab === 'live' ? ({ audio: '#mixer', overlay: '#overlay' }[ui.ptab] || '') : `#${ui.tab}`;
    if (location.hash !== hash) history.replaceState(null, '', location.pathname + location.search + hash);
    window.scrollTo({ top: 0 });
  }

  // Program monitor (iPad / desktop only).
  const monitorWipe = mountLogoWipe($('secMonitor'));
  const monitorVisible = () => document.visibilityState === 'visible' && ui.tab === 'live' && ui.ptab !== 'audio' && (window.innerWidth > 760 || body.classList.contains('mon-big'));
  let monitorWipeId = 0;
  let previewScene = null, previewUrl = null;

  async function pollPreview() {
    const name = previewScene;
    if (name && document.visibilityState === 'visible' && ui.tab === 'live' && ui.ptab === 'scene') {
      try {
        const res = await fetch(`/api/preview.jpg?scene=${encodeURIComponent(name)}`, {
          headers: { 'x-ix-token': TOKEN }, signal: AbortSignal.timeout(1500)
        });
        if (res.ok && res.status !== 204 && name === previewScene) {
          const url = URL.createObjectURL(await res.blob());
          if (name === previewScene) {
            $('previewImg').src = url;
            $('previewImg').hidden = false;
            $('previewEmpty').hidden = true;
            if (previewUrl) URL.revokeObjectURL(previewUrl);
            previewUrl = url;
          } else URL.revokeObjectURL(url);
        }
      } catch {}
    }
    setTimeout(pollPreview, 250);
  }

  // Program monitor is an MJPEG stream: the server pushes frames, the browser draws them itself.
  const programImg = $('programImg');
  programImg.onload = () => { $('monEmpty').hidden = true; };
  programImg.onerror = () => { delete programImg.dataset.live; };
  function syncProgramStream() {
    const want = !!S && monitorVisible() && ready();
    if (want && !programImg.dataset.live) {
      programImg.dataset.live = '1';
      programImg.src = `/api/program.mjpg?t=${encodeURIComponent(TOKEN)}&s=${Date.now()}`;
    } else if (!want && programImg.dataset.live) {
      delete programImg.dataset.live;
      programImg.src = '';
      programImg.removeAttribute('src');
      $('monEmpty').hidden = false;
    }
  }

  async function playMonitorWipe(duration) {
    if (!monitorVisible() || !ready()) return;
    const id = ++monitorWipeId;
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const frameAt = performance.now() + duration;
    // The stream pauses during the wipe; reveal once the new scene's first frames have arrived.
    await monitorWipe.play(S.show.brand.blue || '#0047AF', () => (id === monitorWipeId ? wait(Math.max(0, frameAt - performance.now()) + 150) : null));
  }

  // Device previews: sequential polling every 2s while Settings is open (never stacks fetches).
  const previewUrls = new Map();
  async function pollDevicePreviews() {
    if (S && ui.tab === 'settings' && !document.hidden && connected()) {
      for (const img of document.querySelectorAll('img[data-preview]')) {
        if (!S || ui.tab !== 'settings' || document.hidden || !connected()) break;
        const name = img.dataset.preview;
        try {
          const res = await fetch(`/api/source.jpg?name=${encodeURIComponent(name)}`, {
            headers: { 'x-ix-token': TOKEN }, signal: AbortSignal.timeout(2000)
          });
          if (res.status !== 200) { img.removeAttribute('src'); continue; }
          const url = URL.createObjectURL(await res.blob());
          if (previewUrls.has(name)) URL.revokeObjectURL(previewUrls.get(name));
          previewUrls.set(name, url);
          img.src = url;
        } catch {}
      }
    } else if (previewUrls.size) {
      for (const url of previewUrls.values()) URL.revokeObjectURL(url);
      previewUrls.clear();
    }
    setTimeout(pollDevicePreviews, 2000);
  }

  // countdown + lower-third labels tick locally
  setInterval(() => {
    if (!S) return;
    if (ui.tab === 'rundown') updateRundownClock();
    const run = S.live.countdown.endsAt;
    if (run) {
      const left = Math.max(0, Math.round((run - Date.now()) / 1000));
      document.querySelectorAll('[data-cd]').forEach((el) => (el.textContent = `${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`));
    }
    if (S.live.lowerThird.speakerId && S.live.lowerThird.until < Date.now()) render();
    document.querySelectorAll('[data-booth-left]').forEach((el) => (el.textContent = boothLeft()));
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
  function scheduleReconnect() {
    if (!TOKEN || $('locked').hidden === false) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      if (!TOKEN || $('locked').hidden === false) return;
      if (!es || es.readyState === EventSource.CLOSED) connect();
    }, Math.min(8000, 1500 * Math.max(1, fails)));
  }
  function connect() {
    clearTimeout(reconnectTimer);
    if (es) es.close();
    const current = es = new EventSource(`/events?t=${encodeURIComponent(TOKEN)}`);
    current.addEventListener('open', () => { stopped = false; fails = 0; });
    current.addEventListener('state', (e) => {
      if (stopped || current !== es) return;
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
    current.addEventListener('shutdown', markStopped);
    current.addEventListener('wipe', (e) => playMonitorWipe(JSON.parse(e.data).duration ?? 1050));
    current.addEventListener('levels', (e) => {
      levels = JSON.parse(e.data);
      lastLevelFrame = Date.now();
      applyLevels();
    });
    current.onerror = async () => {
      if (current !== es) return;
      fails++;
      if (!offline && S) { offline = true; render(); }
      if (!stopped && (fails === 3 || current.readyState === EventSource.CLOSED)) {
        try { await api('/api/state'); } catch {}
      }
      if (current.readyState === EventSource.CLOSED) scheduleReconnect();
    };
  }

  const nudgeReconnect = () => {
    if (!TOKEN || $('locked').hidden === false || document.hidden) return;
    if (!es || es.readyState === EventSource.CLOSED || offline) connect();
  };
  document.addEventListener('visibilitychange', nudgeReconnect);
  window.addEventListener('online', nudgeReconnect);

  if (!TOKEN) lock();
  else {
    connect();
    syncProgramStream();
    setInterval(syncProgramStream, 500);
    pollPreview();
    pollDevicePreviews();
  }
})();
