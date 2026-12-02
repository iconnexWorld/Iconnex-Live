// Overlay renderer for one scene (?scene=main|talk|presentation|starting|brb|ending|waiting|transition).
// Each region re-renders only when its own data changes, so marquees keep running.
// Motion: the whole scene plays an entrance when it goes on air; regions animate
// in when their data appears and out (≈450ms) when it disappears.
(() => {
  const qs = new URLSearchParams(location.search);
  const SCENE = qs.get('scene') || 'main';
  const KEY = qs.get('k') || '';
  const stage = document.getElementById('stage');
  document.body.dataset.scene = SCENE;

  // ---- geometry (keep in sync with server/scenes.js) ----
  const B = 8;
  const isPortrait = () => S?.show?.format === '9:16';
  const canvasSize = () => isPortrait() ? { w: 1080, h: 1920 } : { w: 1920, h: 1080 };
  function talkFrames(n) {
    if (isPortrait()) {
      if (n === 1) return [{ x: 60, y: 260, w: 960, h: 1180 }];
      if (n === 2) return [{ x: 60, y: 250, w: 960, h: 540 }, { x: 60, y: 840, w: 960, h: 540 }];
      if (n === 3) return [{ x: 60, y: 240, w: 960, h: 540 }, { x: 60, y: 830, w: 468, h: 520 }, { x: 552, y: 830, w: 468, h: 520 }];
      return [0, 1, 2, 3].map((i) => ({ x: 60 + (i % 2) * 492, y: 240 + Math.floor(i / 2) * 570, w: 468, h: 520 }));
    }
    if (n === 3) return [{ x: 80, y: 255, w: 1000, h: 562 }, { x: 1102, y: 255, w: 480, h: 270 }, { x: 1102, y: 547, w: 480, h: 270 }];
    if (n === 4) return [0, 1, 2, 3].map((i) => ({ x: 80 + (i % 2) * 714, y: 136 + Math.floor(i / 2) * 412, w: 690, h: 388 }));
    const one = n === 1;
    const w = one ? 1240 : 860, gap = one ? 0 : 40, count = one ? 1 : 2;
    const h = (w * 9) / 16;
    const x0 = 80 + (1760 - (w * count + gap * (count - 1))) / 2;
    return Array.from({ length: count }, (_, i) => ({ x: x0 + i * (w + gap), y: 136 + (800 - h) / 2, w, h }));
  }
  const presGeom = () => isPortrait()
    ? { screen: { x: 40, y: 220, w: 1000, h: 562 }, camera: { x: 140, y: 830, w: 800, h: 620 } }
    : { screen: { x: 40, y: 40, w: 1360, h: 765 }, camera: { x: 1440, y: 120, w: 440, h: 550 } };
  const presCircle = () => isPortrait()
    ? { x: 740, y: 1240, w: 280 }
    : { x: 1560, y: 596, w: 320 }; // full-screen Presentation camera (server PRES_FULL)
  const BAR_H = 76, TICK_H = 52;
  const SLIDE_MS = 6000;

  // ---- helpers ----
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const MARK_W = '/brand/mark-white.png', MARK_B = '/brand/mark-blue.png';
  const WORD_W = '/brand/wordmark-white.png', WORD_B = '/brand/wordmark-blue.png';
  const qrUrl = (text) => `/qr.svg?k=${encodeURIComponent(KEY)}&text=${encodeURIComponent(text)}`;
  const pad = (n) => String(n).padStart(2, '0');
  /** entrance attrs: class "in a-xxx" + stagger delay */
  const IN = (d = 0, a = '') => `in ${a ? 'a-' + a : ''}" style="--d:${d}ms`;

  let S = null; // latest state

  const partnersOn = () => (S.show.partners || []).filter((p) => p.on);
  const ordered = (list) => list.filter((p) => p.tier === 'main').concat(list.filter((p) => p.tier !== 'main'));
  const pmini = () => partnersOn().map((p) => ({ name: p.name, logo: p.logo, tier: p.tier }));
  const logoImg = (p) => p.logo ? `<img src="/media/partners/${esc(p.logo)}" alt="${esc(p.name)}">` : `<div class="text">${esc(p.name)}</div>`;
  const logoHtml = (p, cls = '', attrs = '') =>
    p.logo ? `<div class="plogo ${cls}"${attrs}><img src="/media/partners/${esc(p.logo)}" alt="${esc(p.name)}"></div>` : `<div class="plogo text ${cls}"${attrs}>${esc(p.name)}</div>`;
  const tickerItems = () => String(S.show.info.ticker || '').split('|').map((x) => x.trim()).filter(Boolean);
  const boothSponsor = () => S.show.partners.find((p) => p.id === S.show.booth?.sponsorId && p.on && p.logo);
  // Where we are: the event (name · place · logo) when set, else the booth location, else nothing.
  const boothLocation = () => {
    const e = S.show.event || {};
    const name = String(e.name || '').trim(), place = String(e.place || '').trim();
    if (name || place || e.logo) return { name, place, logo: S.show.overlays.logo ? '' : e.logo || '' };
    const loc = String(S.show.booth?.location || '').trim();
    return loc ? { name: loc, place: '', logo: '' } : null;
  };
  // LIVE, then the location when set (in place of the clock), else the clock.
  const locHtml = (l) => `<div class="loc">${l.logo ? `<img src="/media/partners/${esc(l.logo)}" alt="">` : ''}${l.name ? `<b>${esc(l.name)}</b>` : ''}${l.name && l.place ? '<i>·</i>' : ''}${l.place ? `<span>${esc(l.place)}</span>` : ''}</div>`;
  const badgeHtml = (cls, loc) => `<div class="abs badge ${cls}"><div class="live"><i class="dot"></i>LIVE</div><div class="sep"></div>${loc ? locHtml(loc) : `<div class="clock" data-clock>${clockText()}</div>`}</div>`;
  // Booth deck scenes: one overlay page for both decks (booth-a / booth-b).
  const onScene = (id) => id === SCENE || (SCENE === 'booth' && !!id?.startsWith('booth-'));
  const boothMode = () => S.live.booth?.mode || null;
  const mmss = (ms) => { const t = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(t / 60)}:${pad(t % 60)}`; };
  const boothLeft = () => {
    const b = S.live.booth;
    if (Number.isFinite(b?.remainingMs)) return mmss(b.remainingMs);
    return b?.duration ? mmss(b.duration - (Date.now() - b.startedAt)) : '';
  };
  const pairedLogo = (p) => p ? `<span class="booth-sponsor"><img src="/media/partners/${esc(p.logo)}" alt="${esc(p.name)}"></span>` : '';
  // The event's logo sits beside ours (× between) wherever our logo shows.
  const eventLogo = () => S.show.event?.logo || '';
  // "Live from" card (BRB, Ending) when there are no partners: logo, name, topic, then date and place rows.
  const eventCard = () => eventLogo() || S.show.event?.name ? { logo: eventLogo(), name: S.show.event.name || '', place: S.show.event.place || '', date: S.show.event.date || '', topic: S.show.info.topic || '' } : null;
  const eventCardHtml = (ev, cls) => `<div class="${cls}">${ev.logo ? `<img class="${IN(420, 'pop')}" src="/media/partners/${esc(ev.logo)}" alt="">` : ''}${ev.name ? `<b>${esc(ev.name)}</b>` : ''}${ev.topic ? `<p>${esc(ev.topic)}</p>` : ''}
    ${ev.date || ev.place ? `<dl class="ev-rows">${ev.date ? `<div><dt>วัน · เวลา</dt><dd>${esc(ev.date)}</dd></div>` : ''}${ev.place ? `<div><dt>สถานที่</dt><dd>${esc(ev.place)}</dd></div>` : ''}</dl>` : ''}</div>`;
  const coLogo = (cls = '') => eventLogo() ? `<span class="co-logo ${cls}"><i aria-hidden="true"></i><img src="/media/partners/${esc(eventLogo())}" alt="${esc(S.show.event?.name || '')}"></span>` : '';
  // Talk boxes and the active camera, resolved by the server (server/devices.js).
  const talkBoxes = () => S.live.layout?.talk || [];
  const manualLayout = () => S.live.manualScenes?.includes(SCENE);
  const talkCount = () => talkBoxes().length || 1;
  // Count 2 fills the width; 1, 3 and 4 leave a right column for the QR and Partner card (16:9 only).
  const talkColumn = () => !isPortrait() && !manualLayout() && talkCount() !== 2;
  const camDown = (id) => !!id && ((S.live.down || []).includes(id) || (S.live.cameraFrames?.[SCENE] || []).includes(id));
  const activeCamDown = () => {
    if (!S.live.cameraRecovering) return camDown(S.live.layout?.camera?.id);
    const id = S.live.cameraOnAir?.[SCENE];
    return id === null || camDown(id);
  };
  const presFull = () => !manualLayout() && SCENE === 'presentation' && S.live.layout?.pres === 'full';
  const downHtml = (big) => `<div class="cam-down ${big ? 'big' : ''}"><img src="${MARK_W}" alt=""></div>`;
  const platedSpeakers = () => (manualLayout() || S.live.layout?.names === false ? [] : talkBoxes().map((b) => b.speakerId).filter(Boolean));
  const speakerById = (id) => S.show.speakers.find((s) => s.id === id) || null;
  // Mic-linked speakers who are talking now (server/devices.js speakingNow).
  const speakingNow = () => (S.live.speaking || []).map(speakerById).filter(Boolean);
  // A lower third sent from the panel wins; otherwise, with auto names on, whoever is talking.
  const activeSpeaker = () => {
    const lt = S.live.lowerThird;
    if (lt.speakerId && lt.until >= Date.now()) return speakerById(lt.speakerId);
    return S.show.overlays.autoName ? speakingNow()[0] || null : null;
  };

  // ---- countdown ----
  function cdState() {
    if (Number.isFinite(S.live.countdown.remainingMs)) return 'run';
    const end = S.live.countdown.endsAt;
    if (!end) return 'idle';
    return end > Date.now() ? 'run' : 'done';
  }
  function cdLeft() {
    if (Number.isFinite(S.live.countdown.remainingMs)) return Math.ceil(S.live.countdown.remainingMs / 1000);
    const end = S.live.countdown.endsAt;
    return end ? Math.max(0, Math.round((end - Date.now()) / 1000)) : S.show.countdownMinutes * 60;
  }
  const cdText = (left) => `${pad(Math.floor(left / 60))}:${pad(left % 60)}`;
  const digits = (text) => [...text].map((c) => `<span class="dg"><i>${c}</i></span>`).join('');
  function waitMessage(kind, phase) {
    if (phase === 'done') return kind === 'starting' ? 'กำลังจะเริ่มรายการ' : 'กำลังกลับเข้าสู่รายการ';
    return kind === 'starting' ? 'เริ่มในอีกสักครู่' : 'กลับมาในอีกสักครู่';
  }
  function countBlock(kind) {
    const phase = cdState();
    const running = phase === 'run';
    const lbl = kind === 'starting' ? 'นาทีก่อน<br>เริ่มไลฟ์' : 'กลับมาใน';
    return `<div class="countdown-switch" data-count-state="${running ? 'run' : 'wait'}">
      <div class="countdown-running" aria-hidden="${!running}"><div class="count"><div class="num" data-countdown>${digits(cdText(cdLeft()))}</div><div class="lbl">${lbl}</div></div><div class="cbar"><i data-cbar></i></div></div>
      <div class="countdown-waiting" aria-hidden="${running}"><div class="count"><div class="wait"><span class="dots" aria-hidden="true"><i></i><i></i><i></i></span><span data-wait-message>${waitMessage(kind, phase)}</span></div></div></div>
    </div>`;
  }
  function syncCountdown() {
    const block = stage.querySelector('[data-count-state]');
    if (!block) return;
    const phase = cdState();
    if (phase !== 'idle') tickCountdown(phase === 'run');
    const waiting = block.querySelector('[data-wait-message]');
    const message = waitMessage(SCENE, phase);
    if (waiting.textContent !== message) waiting.textContent = message;
    const mode = phase === 'run' ? 'run' : 'wait';
    if (block.dataset.countState === mode) return;
    block.dataset.countState = mode;
    block.querySelector('.countdown-running').setAttribute('aria-hidden', mode !== 'run');
    block.querySelector('.countdown-waiting').setAttribute('aria-hidden', mode === 'run');
  }
  function tickCountdown(animate = true) {
    const left = cdLeft();
    const text = cdText(left);
    for (const el of document.querySelectorAll('[data-countdown]')) {
      const cells = el.querySelectorAll('.dg i');
      [...text].forEach((c, i) => {
        const cell = cells[i];
        if (cell && cell.textContent !== c) {
          cell.textContent = c;
          cell.classList.remove('roll');
          if (animate) {
            void cell.offsetWidth;
            cell.classList.add('roll');
          }
        }
      });
    }
    const total = Math.max(1, S.live.countdown.durationMs / 1000 || S.show.countdownMinutes * 60);
    for (const el of document.querySelectorAll('[data-cbar]')) el.style.transform = `scaleX(${Math.min(1, left / total)})`;
  }

  function clockText() {
    const d = new Date();
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  // An SVG that paints `fill` everywhere except rounded holes (where OBS video shows through).
  function maskSvg(holes, fill, watermark) {
    const { w, h } = canvasSize();
    const rects = holes.map((r) => `<rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" rx="10" fill="#000"/>`).join('');
    const wm = watermark ? (isPortrait()
      ? `<image href="${MARK_B}" x="240" y="1060" width="900" height="900" opacity=".06"/>`
      : `<image href="${MARK_B}" x="1180" y="380" width="1000" height="1000" opacity=".06"/>`) : '';
    return `<svg class="abs bg-mask" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">
      <defs><mask id="holes"><rect width="${w}" height="${h}" fill="#fff"/>${rects}</mask></defs>
      <g mask="url(#holes)"><rect width="${w}" height="${h}" fill="${fill}"/>${wm}</g></svg>`;
  }
  const innerOf = (f) => ({ x: f.x + B, y: f.y + B, w: f.w - 2 * B, h: f.h - 2 * B });

  // ---- regions ----
  // Each: [selector(state) -> any JSON-able, render(data) -> html]
  const R = {};

  R.logo = [() => ({ on: S.show.overlays.logo, sponsor: boothSponsor(), co: eventLogo() }), ({ on, sponsor }) => on || sponsor ? `<div class="abs logo-pill upd a-drop ${IN(0, 'drop')}"><img class="mark" src="${MARK_W}" alt=""><img class="word" src="${WORD_W}" alt="${esc(S.show.brand.name)}">${on ? coLogo() : ''}${pairedLogo(sponsor)}</div>` : ''];

  R.badge = [() => ({ on: S.show.overlays.badge, loc: boothLocation() }), ({ on, loc }) => on ? badgeHtml(`upd a-drop ${IN(80, 'drop')}`, loc) : ''];

  // Presentation's right column is full (camera, name, QR), so Partner always shows as the bar there.
  const pMode = () => (SCENE === 'presentation' ? 'bar' : S.show.partnerMode);
  const cardShown = () => !!(S.show.overlays.partner && partnersOn().length && pMode() === 'card');
  const bottomStack = () => {
    // offsets (px from bottom) used by lower third / promo depending on bars shown
    const bar = S.show.overlays.partner && partnersOn().length > 0 && pMode() === 'bar';
    const tick = S.show.overlays.ticker && tickerItems().length > 0;
    return { bar, tick, base: (bar ? BAR_H : 0) + (tick ? TICK_H : 0) };
  };

  R.lowerThird = [() => {
    const sp = activeSpeaker();
    // Talk: speakers who have a frame get their name plate highlighted instead.
    if (sp && SCENE === 'talk' && platedSpeakers().includes(sp.id)) return null;
    return sp ? { id: sp.id, name: sp.name, role: sp.role } : null;
  }, (d) => d ? `<div class="abs lt dock-follow ${d.role ? '' : 'solo'}" style="bottom:calc(var(--dock) + 40px)"><div class="lt-clip"><div class="lt-mark"><img src="${MARK_W}" alt=""></div><div class="lt-text"><div class="lt-name"><span>${esc(d.name)}</span></div>${d.role ? `<div class="lt-role"><span>${esc(d.role)}</span></div>` : ''}</div></div></div>` : ''];

  // A viewer comment the operator puts on screen; sits above the lower third when both show.
  R.comment = [() => {
    const c = S.live.comment;
    if (!c?.text) return null;
    const lt = SCENE !== 'presentation' && !!R.lowerThird[0]();
    return { at: c.at, name: c.name, text: c.text, platform: c.platform || '', lt };
  }, (d) => {
    if (!d) return '';
    const tag = d.platform === 'youtube' ? 'YouTube' : d.platform === 'facebook' ? 'Facebook' : 'ความคิดเห็น';
    return `<div class="abs comment-wrap dock-follow" style="bottom:calc(var(--dock) + ${d.lt ? 190 : 40}px)"><div class="comment upd a-rise ${IN(0)}">
      <div class="comment-head"><span class="comment-tag">${tag}</span>${d.name ? `<b>${esc(d.name)}</b>` : ''}</div>
      <p>${esc(d.text)}</p></div></div>`;
  }];

  // Partner as a corner card (bar mode lives in the dock below).
  R.partners = [() => {
    if (!cardShown()) return null;
    return { portrait: isPortrait(), list: pmini(), slots: SCENE === 'talk' ? (talkColumn() ? 1 : 2) : 0 };
  }, (d) => (d ? partnerCard(d.list, d.slots) : '')];

  // ---- bottom dock: one box holding the ticker row above the partner row ----
  // Each row is a slot whose height animates 0 ↔ full, so the rows can never drift
  // apart or overlap: the partner row growing pushes the ticker up in the same frame.
  const DOCK = {
    t: {
      data: () => (S.show.overlays.ticker && tickerItems().length ? { items: tickerItems() } : null),
      html: (d) => `<div class="dock-row ticker" data-ticker>
        <div class="label"><i></i><b>อัปเดต</b>${d.items.length > 1 ? `<span class="n" data-tn>1/${d.items.length}</span>` : ''}</div>
        <div class="viewport">${d.items.map((t, i) => `<div class="msg ${i ? '' : 'cur'}"><span>${esc(t)}</span></div>`).join('')}</div></div>`
    },
    p: {
      data: () => (S.show.overlays.partner && partnersOn().length && pMode() === 'bar' ? { list: pmini(), speed: S.show.partnerSpeed, lined: SCENE !== 'main' } : null),
      html: (d) => {
        // Fixed 200px slots (+ margins ≈ 265px each): repeat until one copy is wider than
        // the 1688px viewport, so the loop never shows an empty gap.
        let items = d.list.slice();
        while (items.length * 265 < 1900) items = items.concat(d.list);
        const html = items.map((p) => logoHtml(p) + '<i class="div"></i>').join('');
        const dur = Math.max(20, items.length * (d.speed / 8));
        return `<div class="dock-row pbar ${d.lined ? 'lined' : ''}"><div class="label"><b>OUR PARTNERS</b><span>พันธมิตรของเรา</span></div>
          <div class="viewport"><div class="track" style="--dur:${dur}s">${html}${html}</div></div></div>`;
      }
    }
  };
  R.dock = [() => 1, () => `<div class="abs dock in a-bar" style="--d:100ms"><div class="slot t" data-slot="t"></div><div class="slot p" data-slot="p"></div></div>`];
  const dockState = { t: { key: undefined, timer: null }, p: { key: undefined, timer: null } };
  function updateDock(force) {
    for (const k of ['t', 'p']) {
      const slot = stage.querySelector(`[data-slot="${k}"]`);
      if (!slot) return;
      const d = DOCK[k].data();
      const key = JSON.stringify(d);
      const st = dockState[k];
      if (key === st.key && !force) continue;
      st.key = key;
      clearTimeout(st.timer);
      if (d) {
        slot.innerHTML = DOCK[k].html(d);
        slot.classList.add('on');
        if (k === 't') startTicker();
      } else {
        if (k === 't') tickGen++;
        slot.classList.remove('on');
        st.timer = setTimeout(() => { if (!slot.classList.contains('on')) slot.innerHTML = ''; }, 600);
      }
    }
  }

  function slidesHtml(list) {
    return list.map((p, i) => `<div class="slide ${i ? '' : 'cur'}" data-slide="${i}">${logoImg(p)}</div>`).join('');
  }
  // Card spot: bottom-right above the dock. Talk uses a smaller card so it clears the
  // frames; with one big frame it sits in the right column under the QR.
  function partnerCard(list, slots) {
    const o = ordered(list);
    const pos = slots === 1 ? 'right:40px;top:680px;bottom:auto;width:280px' : 'right:48px;bottom:calc(var(--dock) + 24px)';
    return `<div class="abs pcard dock-follow ${slots ? 'compact' : ''} upd a-rise in" style="${pos};--d:200ms" data-rotate="${o.length}" data-heads="${esc(JSON.stringify(o.map((p) => (p.tier === 'main' ? 'MAIN PARTNER' : 'OUR PARTNERS'))))}">
      <div class="head"><em data-head style="font-style:normal">${o[0].tier === 'main' ? 'MAIN PARTNER' : 'OUR PARTNERS'}</em><span data-count>1 / ${o.length}</span></div>
      <div class="slides">${slidesHtml(o)}</div>${o.length > 1 ? '<div class="prog"><i class="run"></i></div>' : ''}</div>`;
  }

  R.promo = [() => {
    if (!S.show.overlays.qr || !S.show.info.promoUrl) return null;
    const card = cardShown();
    const portrait = isPortrait();
    let pos = portrait
      ? `right:40px;bottom:calc(var(--dock) + ${card ? 268 : 36}px)`
      : `right:48px;bottom:calc(var(--dock) + ${card ? 268 : 40}px)`;
    let cls = portrait ? 'compact' : '';
    if (!portrait) {
      if (!manualLayout() && SCENE === 'presentation') pos = 'left:1440px;top:780px;width:440px';
      if (presFull()) { pos = `right:${1920 - presCircle().x + 32}px;bottom:calc(var(--dock) + 32px)`; cls = 'compact'; }
      if (!manualLayout() && SCENE === 'talk') {
        cls = 'compact';
        if (talkColumn()) { pos = 'right:40px;top:max(420px, calc(160px + var(--client-h)));width:280px'; cls += ' stack'; }
        else pos = `right:${card ? 448 : 48}px;bottom:calc(var(--dock) + ${card ? 24 : 14}px)`;
      }
    } else if (presFull()) {
      pos = `left:40px;bottom:calc(var(--dock) + 36px)`;
    }
    return { url: S.show.info.promoUrl, cap: S.show.info.promoCaption, pos, cls };
  }, (d) => d ? `<div class="abs promo-wrap dock-follow" style="${d.pos}"><div class="promo ${d.cls} upd a-pop ${IN(350, 'pop')}"><img src="${qrUrl(d.url)}" alt=""><div class="cap"><small>SCAN ME</small>${esc(d.cap || 'สแกนเพื่อดูรายละเอียด')}</div></div></div>` : ''];

  // Client card: bottom-right on Main, stacked above the Partner card and QR (partner card is 244px
  // tall, QR 156px); top-right elsewhere; in Talk's right column above the QR.
  R.client = [() => {
    const c = S.show.client || {};
    if (!S.show.overlays.client || !String(c.name || '').trim()) return null;
    const portrait = isPortrait();
    let pos = portrait ? 'right:40px;top:128px;width:420px' : 'right:48px;top:124px;width:460px';
    let low = false;
    if (!portrait && !manualLayout() && SCENE === 'talk') pos = 'right:40px;top:136px;width:280px';
    else if (SCENE === 'main') {
      pos = `right:${portrait ? 40 : 48}px;bottom:calc(var(--dock) + ${cardShown() ? 268 : 40}px + var(--promo-gap));width:${portrait ? 420 : 460}px`;
      low = true;
    }
    const t = (v) => String(v || '').trim();
    const rows = [['โทร', t(c.phone)], ['LINE', t(c.line)], ['เว็บ', t(c.website)], ['', t(c.contact)]].filter(([, v]) => v);
    return { name: t(c.name), person: t(c.person), logo: c.logo || '', rows, pos, low, sm: SCENE === 'talk' || portrait };
  }, (d) => d ? `<div class="abs client-wrap ${d.low ? 'dock-follow' : ''}" style="${d.pos}"><div class="client ${d.sm ? 'sm' : ''} upd ${IN(160, d.low ? 'right' : 'drop')}">
      ${d.logo ? `<div class="client-logo ${IN(420, 'pop')}"><img src="/media/partners/${esc(d.logo)}" alt=""></div>` : ''}
      <div class="client-text ${IN(500, 'right')}"><small>ลูกค้าของเรา</small><b>${esc(d.name)}</b>${d.person ? `<span class="person">${esc(d.person)}</span>` : ''}</div>
      ${d.rows.length ? `<ul class="client-rows">${d.rows.map(([k, v], i) => `<li class="${IN(620 + i * 90, 'right')}">${k ? `<em>${k}</em>` : ''}<span>${esc(v)}</span></li>`).join('')}</ul>` : ''}</div></div>` : ''];

  // Talk background + frames (frames match video holes, so they never move)
  R.talkStage = [() => ({
    format: isPortrait() ? '9:16' : '16:9',
    boxes: talkBoxes().map((b) => ({ kind: b.kind, waiting: b.waiting, down: b.kind === 'camera' && camDown(b.id), sp: b.speakerId })),
    names: S.live.layout?.names !== false,
    speakers: S.show.speakers.map((s) => ({ id: s.id, name: s.name, role: s.role }))
  }), (d) => {
    const frames = talkFrames(d.boxes.length || 1);
    const holes = frames.map(innerOf);
    const plates = frames.map((f, i) => {
      const box = d.boxes[i] || {};
      const sp = d.names && box.sp ? d.speakers.find((x) => x.id === box.sp) : null;
      const fill = box.down ? downHtml(i === 0 && frames.length === 1)
        : box.waiting ? `<div class="waiting"><span class="dots"><i></i><i></i><i></i></span>รอแขกเชื่อมต่อ</div>` : '';
      const small = frames.length >= 3 && i > 0 || frames.length === 4;
      const plate = sp ? `<div data-sp="${esc(sp.id)}" class="plate ${small ? 'sm' : ''} upd a-left ${IN(250 + i * 120, 'left')}"><div class="n">${esc(sp.name)}</div>${sp.role ? `<div class="r">${esc(sp.role)}</div>` : ''}</div>` : '';
      return `<div class="abs frame" style="left:${f.x}px;top:${f.y}px;width:${f.w}px;height:${f.h}px">${fill}${plate}</div>`;
    }).join('');
    return maskSvg(holes, '#EEF2F8', true) + plates;
  }];

  // Main: the camera's picture is gone → brand colour and logo instead of a black screen.
  R.mainDown = [activeCamDown, (down) => down ? `<div class="abs main-down upd a-fade in">${downHtml(true)}</div>` : ''];

  R.header = [() => ({ topic: S.show.info.topic, sponsor: boothSponsor(), co: eventLogo() }), (d) => `<div class="abs header ${d.sponsor ? 'paired' : ''}">
      <div class="logo-pill ${IN(0, 'drop')}"><img class="mark" src="${MARK_W}" alt=""><img class="word" src="${WORD_W}" alt="">${coLogo()}${pairedLogo(d.sponsor)}</div>
      <div class="topic upd a-rise ${IN(120)}">${d.topic ? `<span>${esc(d.topic)}</span>` : ''}</div>
    </div>`];
  // Own region (not inside the header) so turning it on/off animates in and out.
  R.talkBadge = [() => ({ on: S.show.overlays.badge, loc: boothLocation() }), ({ on, loc }) => on ? badgeHtml(`flat talk-badge upd a-drop ${IN(200, 'drop')}`, loc) : ''];

  // Insert clip: same co-brand and LIVE spots as the interview, so nothing jumps at the cut.
  // Loop (big screen at the booth): only a small corner mark.
  R.boothBrand = [() => ({ mode: boothMode(), sponsor: boothSponsor(), co: eventLogo() }), ({ mode, sponsor }) => {
    if (mode === 'insert') return `<div class="abs logo-pill upd a-drop ${IN(0, 'drop')}"><img class="mark" src="${MARK_W}" alt=""><img class="word" src="${WORD_W}" alt="${esc(S.show.brand.name)}">${coLogo()}${pairedLogo(sponsor)}</div>`;
    if (mode === 'loop') return `<div class="abs logo-pill booth-mark upd a-fade ${IN(0)}"><img class="mark" src="${MARK_W}" alt=""><img class="word" src="${WORD_W}" alt="${esc(S.show.brand.name)}">${pairedLogo(sponsor)}</div>`;
    return '';
  }];
  R.boothBadge = [() => boothMode() === 'insert' && { on: S.show.overlays.badge, loc: boothLocation() }, (d) => d?.on ? badgeHtml(`upd a-drop ${IN(80, 'drop')}`, d.loc) : ''];
  R.boothCaption = [() => boothMode() === 'insert' && { name: S.live.booth.name.replace(/\.(mp4|webm)$/i, ''), startedAt: S.live.booth.startedAt, duration: S.live.booth.duration }, (d) => d ? `<div class="abs booth-caption upd a-rise ${IN(160)}">
      <div class="row"><b>คลิปแนะนำ</b><span class="name">${esc(d.name)}</span>${d.duration ? `<span class="left" data-booth-left>${boothLeft()}</span>` : ''}</div>
      ${d.duration ? `<div class="bar"><i style="animation-duration:${d.duration}ms;animation-delay:${d.startedAt - Date.now()}ms"></i></div>` : ''}
    </div>` : ''];

  R.presStage = [() => ({ format: isPortrait() ? '9:16' : '16:9', down: activeCamDown(), full: presFull() }), ({ down, full }) => {
    // Full: the screen is the whole picture; only a ring around the round camera.
    if (full) return `<div class="abs pres-ring upd a-pop ${IN(150, 'pop')}">${down ? downHtml(false) : ''}</div>`;
    const pres = presGeom();
    const holes = [innerOf(pres.screen), innerOf(pres.camera)];
    const fr = (f, inside = '') => `<div class="abs frame sm" style="left:${f.x}px;top:${f.y}px;width:${f.w}px;height:${f.h}px">${inside}</div>`;
    return maskSvg(holes, '#EEF2F8', false) + fr(pres.screen) + fr(pres.camera, down ? downHtml(false) : '');
  }];

  R.presBadge = [() => !presFull() && S.show.overlays.badge, (on) => on ? `<span class="abs live-chip pres-chip upd a-drop ${IN(120, 'drop')}"><i></i>LIVE</span>` : ''];

  R.presSide = [() => (presFull() ? null : { sp: S.show.speakers[0] || null, topic: S.show.overlays.qr && S.show.info.promoUrl ? '' : S.show.info.topic, co: eventLogo() }), (d) => d ? `
    <div class="abs pres-side ${IN(0, 'drop')}"><div class="logo-pill"><img class="mark" src="${MARK_W}" alt=""><img class="word" src="${WORD_W}" alt="">${coLogo('sm')}</div></div>
    <div class="abs pres-info">${d.sp ? `<div class="n upd ${IN(150)}">${esc(d.sp.name)}</div><div class="r upd ${IN(220)}">${esc(d.sp.role)}</div>` : ''}
      ${d.topic ? `<hr class="in a-line" style="--d:300ms"><div class="k ${IN(360)}">TOPIC</div><div class="t ${IN(420)}">${esc(d.topic)}</div>` : ''}</div>` : ''];

  // Full: logo + LIVE in one small pill top-right, the speaker's name on the camera ring.
  R.presFull = [() => (presFull() ? { format: isPortrait() ? '9:16' : '16:9', logo: S.show.overlays.logo, live: S.show.overlays.badge, sp: S.show.speakers[0]?.name || '' } : null), (d) => {
    if (!d) return '';
    const live = d.live ? `<span class="live-chip"><i></i>LIVE</span>` : '';
    const corner = d.logo || d.live ? `<div class="abs pres-corner upd a-drop ${IN(0, 'drop')}">${d.logo ? `<img class="mark" src="${MARK_W}" alt=""><img class="word" src="${WORD_W}" alt="">` : ''}${live}</div>` : '';
    const c = presCircle();
    const name = d.sp ? `<div class="abs pres-name" style="left:${c.x - 40}px;top:${c.y + c.w - 22}px;width:${c.w + 80}px"><span class="upd a-rise ${IN(300)}">${esc(d.sp)}</span></div>` : '';
    return corner + name;
  }];

  R.presSub = [() => (presFull() ? '' : S.show.info.subtopic || ''), (sub) => sub ? `<div class="abs pres-sub"><b class="${IN(200, 'pop')}">หัวข้อย่อย</b><span class="upd a-left ${IN(280, 'left')}">${esc(sub)}</span></div>` : ''];

  // Starting Soon
  R.startingBg = [() => 1, () => `
    <div class="abs full blue"></div>
    <img class="abs motif" src="${MARK_W}" alt="" style="right:-420px;top:-200px;width:1300px;height:1300px">`];

  R.startingBody = [() => ({ topic: S.show.info.topic || `ไลฟ์สดจาก ${S.show.brand.name}`, tagline: S.show.brand.tagline, co: eventLogo() }), (d) => `
    <div class="abs brand-row on-blue ${IN(0, 'drop')}"><img class="mark" src="${MARK_W}" alt=""><div><img class="word" src="${WORD_W}" alt=""><div class="tag">${esc(d.tagline)}</div></div>${coLogo('lg')}</div>
    <div class="abs ss-main" style="color:#fff">
      <div class="eyebrow ${IN(150, 'fade')}"><span class="ln in a-line" style="--d:150ms"></span>STARTING SOON · เริ่มไลฟ์เร็วๆ นี้</div>
      ${d.topic ? `<div class="topic ${IN(260, 'up')}">${esc(d.topic)}</div>` : ''}
      <div class="${IN(420)}">${countBlock('starting')}</div>
    </div>`];

  R.startingPeople = [() => S.show.speakers.slice(0, 3).map((s) => ({ name: s.name, role: s.role })), (list) => {
    if (!list.length) return '';
    const initial = (n) => esc((String(n).replace(/^(คุณ|ดร\.|Dr\.?|Mr\.?|Ms\.?|Mrs\.?)\s*/i, '').trim()[0] || '·').toUpperCase());
    return `<div class="abs ss-people" style="color:#fff"><div class="k ${IN(300, 'fade')}">ผู้ร่วมรายการ</div>
      ${list.map((p, i) => `<div class="p ${IN(380 + i * 110, 'right')}"><span class="ix">${initial(p.name)}</span><span class="t"><b>${esc(p.name)}</b>${p.role ? `<span>${esc(p.role)}</span>` : ''}</span></div>`).join('')}</div>`;
  }];

  R.startingPartners = [() => pmini(), (list) => {
    if (!list.length) return '';
    const o = ordered(list).slice(0, 6);
    return `<div class="abs ss-partners ${IN(200, 'bar')}"><div class="label ${IN(450, 'fade')}"><b>OUR PARTNERS</b><span>พันธมิตรของเรา</span></div><div class="vr"></div>
      <div class="logos">${o.map((p, i) => logoHtml(p, (p.tier === 'main' ? 'main ' : '') + `in a-rise`, ` style="--d:${520 + i * 80}ms"`)).join('')}</div></div>`;
  }];

  // Waiting
  R.waitingBody = [() => ({ name: S.show.brand.name, tagline: S.show.brand.tagline, co: eventLogo() }), (d) => `
    <div class="abs brand-row on-blue ${IN(0, 'drop')}"><img class="mark" src="${MARK_W}" alt=""><div><img class="word" src="${WORD_W}" alt="${esc(d.name)}"><div class="tag">${esc(d.tagline)}</div></div>${coLogo('lg')}</div>
    <div class="abs wait-main">
      <div class="eyebrow ${IN(120, 'fade')}"><span class="ln in a-line" style="--d:120ms"></span>WAITING</div>
      <h1 class="${IN(200, 'up')}">รอเริ่มรายการ</h1>
      <div class="wait-status ${IN(320)}"><span class="dots" aria-hidden="true"><i></i><i></i><i></i></span>กำลังเตรียมถ่ายทอดสด</div>
    </div>`];

  // Venue screen (its own OBS scene, not Program): loops the booth clips, logo when stopped.
  R.boothScreen = [() => !!(S.live.boothScreen?.on && S.live.boothScreen.clips.length), (playing) => playing
    ? '<div class="abs booth-screen"><video playsinline></video></div>'
    : `<div class="abs booth-screen idle"><img src="${MARK_W}" alt=""><img class="word" src="${WORD_W}" alt=""></div>`];

  R.waitingVideo = [() => !!S.show.waitingClips?.length, (hasClips) => hasClips ? `
    <div class="abs wait-clip ${IN(340, 'fade')}"><video muted playsinline preload="metadata"></video></div>` : ''];

  R.waitingDeck = [() => {
    const { brand, info, overlays, speakers } = S.show;
    return {
      topic: String(info.topic || '').trim() || `ยินดีต้อนรับสู่ ${brand.name}`,
      detail: String(info.subtopic || '').trim() || brand.tagline,
      custom: String(info.waitingSlides || ''),
      speakers: speakers.filter((s) => s.name).slice(0, 3).map(({ name, role }) => ({ name, role })),
      partners: overlays.partner ? ordered(pmini()) : [],
      url: overlays.qr ? String(info.promoUrl || '').trim() : '',
      caption: info.promoCaption,
      socials: brand.socials || {},
      brand: brand.name,
      event: eventCard()
    };
  }, (d) => {
    const paragraphs = (title, body, kicker = '') => `${kicker ? `<div class="wait-kicker">${kicker}</div>` : ''}<h2>${esc(title)}</h2>${body ? `<p>${esc(body)}</p>` : ''}`;
    const slides = [{ label: 'รายการวันนี้', html: paragraphs(d.topic, d.detail, 'TODAY') }];
    const lines = d.custom.split(/\r?\n/).map((line) => line.split('|')).filter(([title, ...detail]) => title.trim() || detail.join('|').trim());
    lines.forEach(([title, ...detail], i) => {
      const body = detail.join('|').trim();
      slides.push({ label: 'ข้อมูลรายการ', html: paragraphs(title.trim() || body, title.trim() ? body : '', `${pad(i + 1)} / ${pad(lines.length)}`) });
    });
    if (d.speakers.length) {
      const rows = d.speakers.map(({ name, role }) => `<li><strong>${esc(name)}</strong>${role ? `<span>${esc(role)}</span>` : ''}</li>`).join('');
      slides.push({ label: 'ผู้ร่วมรายการ', html: `<ul class="wait-list">${rows}</ul>` });
    }
    for (const partner of d.partners) {
      slides.push({ label: 'พันธมิตรผู้สนับสนุน', html: `<div class="wait-partner">${logoImg(partner)}${partner.logo ? `<strong>${esc(partner.name)}</strong>` : ''}</div>` });
    }
    const socials = [['Facebook', d.socials.facebook], ['LINE OA', d.socials.line], ['Website', d.socials.website]].filter(([, value]) => value);
    if (d.url || socials.length) {
      const rows = socials.map(([label, value]) => `<li><strong>${esc(label)}</strong><span>${esc(value)}</span></li>`).join('');
      const qr = d.url ? `<div class="wait-qr"><img src="${esc(qrUrl(d.url))}" alt="Promo QR"><p>${esc(d.caption || 'สแกนเพื่อดูรายละเอียด')}</p></div>` : '';
      const intro = `<div class="wait-kicker">FOLLOW US</div><h3>ติดตาม ${esc(d.brand)}</h3><p class="sub">ไม่พลาดไลฟ์ถัดไป</p>`;
      slides.push({ label: 'ติดตามเรา', html: `<div class="wait-contact"><div class="socials-col">${intro}${rows ? `<ul class="wait-list socials-list">${rows}</ul>` : ''}</div>${qr}</div>` });
    }
    const ev = d.event;
    const foot = ev ? `<div class="wait-foot">${ev.logo ? `<img src="/media/partners/${esc(ev.logo)}" alt="">` : ''}<div>${ev.name ? `<b>${esc(ev.name)}</b>` : ''}<span>${esc([ev.date, ev.place].filter(Boolean).join(' · '))}</span></div><em>LIVE FROM</em></div>` : '';
    return `<div class="abs wait-deck ${IN(260, 'right')}" data-rotate="${slides.length}" data-heads="${esc(JSON.stringify(slides.map((s) => s.label)))}">
      <div class="wait-deck-head"><b data-head>${slides[0].label}</b>${slides.length > 1 ? `<span data-count>1 / ${slides.length}</span>` : ''}</div>
      <div class="wait-slides">${slides.map((s, i) => `<div class="slide ${i ? '' : 'cur'}" data-slide="${i}" aria-hidden="${i !== 0}"><div class="wait-content">${s.html}</div></div>`).join('')}</div>
      ${slides.length > 1 ? '<div class="prog"><i class="run"></i></div>' : ''}
      ${foot}
    </div>`;
  }];

  // BRB
  R.brbBg = [() => 1, () => `
    <div class="abs full white"></div>
    <img class="abs motif" src="${MARK_B}" alt="" style="left:-380px;bottom:-520px;width:1200px;height:1200px;opacity:.06">`];

  R.brbBody = [() => ({ msg: S.show.info.brbMessage || 'ขอพักสักครู่ แล้วจะกลับมาต่อในไม่ช้า', co: eventLogo() }), (d) => `
    <div class="abs brand-row ${IN(0, 'drop')}"><img class="mark" src="${MARK_B}" alt="" style="width:64px;height:64px"><img class="word" src="${WORD_B}" alt="" style="height:26px;width:234px">${coLogo('lg on-light')}</div>
    <div class="abs brb-main">
      <div class="eyebrow ${IN(120, 'fade')}"><span class="ln in a-line" style="--d:120ms"></span>BE RIGHT BACK</div>
      <h1 class="${IN(200, 'up')}">พักสักครู่</h1>
      ${d.msg ? `<div class="msg upd ${IN(320)}">${esc(d.msg)}</div>` : ''}
      <div class="${IN(440)}">${countBlock('brb')}</div>
    </div>`];

  R.brbShowcase = [() => ({ list: pmini(), event: eventCard(), url: S.show.overlays.qr ? S.show.info.promoUrl : '', cap: S.show.info.promoCaption }), ({ list, event: ev, url, cap }) => {
    // No partners yet: plug the event the show is broadcasting from, like the Ending card does.
    if (!list.length) return ev ? `<div class="abs showcase brb-event ${IN(300, 'right')}">
      <div class="head"><div><b>LIVE FROM</b><span>ถ่ายทอดสดจากงาน</span></div></div>
      ${eventCardHtml(ev, 'ev')}
      ${url ? `<div class="promo-row"><img src="${qrUrl(url)}" alt=""><div class="cap"><small>SCAN ME</small>${esc(cap || 'สแกนเพื่อดูรายละเอียด')}</div></div>` : ''}</div>` : '';
    const o = ordered(list);
    const heads = o.map((p) => (p.tier === 'main' ? 'MAIN PARTNER' : 'OUR PARTNERS'));
    return `<div class="abs showcase ${IN(300, 'right')}" data-rotate="${o.length}" data-heads="${esc(JSON.stringify(heads))}">
      <div class="head"><div><b data-head>${heads[0]}</b><span>ขอบคุณผู้สนับสนุน</span></div><span data-count>1 / ${o.length}</span></div>
      <div class="slides">${slidesHtml(o)}</div>
      <div class="foot">${o.map((p, i) => `<span class="${i ? '' : 'cur'}" data-name="${i}">${esc(p.name)}</span>`).join('')}</div>
      ${o.length > 1 ? '<div class="prog"><i class="run"></i></div>' : ''}</div>`;
  }];

  // Ending
  R.endingBody = [() => ({ brand: S.show.brand, co: eventLogo() }), (d) => {
    const s = d.brand.socials || {};
    const rows = [['Facebook', s.facebook], ['LINE OA', s.line], ['Website', s.website]].filter((r) => r[1]);
    return `<div class="abs full blue"></div>
      <img class="abs motif" src="${MARK_W}" alt="" style="left:-300px;top:-300px;width:1100px;height:1100px;opacity:.06">
      <div class="abs end-left">
        <div class="end-marks"><img class="mark ${IN(0, 'pop')}" src="${MARK_W}" alt="">${d.co ? `<span class="${IN(120, 'pop')}">${coLogo('xl')}</span>` : ''}</div><img class="word ${IN(100)}" src="${WORD_W}" alt="${esc(d.brand.name)}">
        <div class="tag ${IN(160)}">${esc(d.brand.tagline)}</div>
        <h1 class="${IN(260, 'up')}">ขอบคุณที่รับชม</h1><div class="en ${IN(380, 'fade')}">THANK YOU FOR WATCHING</div>
        ${rows.length ? `<div class="socials">${rows.map(([l, v], i) => `<div class="${IN(480 + i * 90, 'left')}"><span>${l}</span>${esc(v)}</div>`).join('')}</div>` : ''}
      </div>`;
  }];

  R.endingPartners = [() => ({ list: pmini(), url: S.show.info.promoUrl, cap: S.show.info.promoCaption, event: eventCard() }), (d) => {
    const main = d.list.find((p) => p.tier === 'main');
    const rest = d.list.filter((p) => p !== main).slice(0, 9);
    const mainHtml = main ? `<div class="mainp ${IN(420, 'pop')}"><small>MAIN PARTNER</small>${logoImg(main)}</div>` : '';
    // 1 → 1 col, 2–4 → 2 cols, 5–9 → 3 cols
    const cols = rest.length <= 1 ? 1 : rest.length <= 4 ? 2 : 3;
    const rows = Math.ceil(rest.length / cols);
    const maxH = main ? 320 : 560; // leave room for the Main Partner box
    const grid = rest.length ? `<div class="grid" style="grid-template-columns:repeat(${cols},minmax(0,1fr));max-height:${Math.min(maxH, rows * 220)}px">${rest.map((p, i) => `<div class="cell ${IN(520 + i * 70, 'pop')}">${p.logo ? `<img src="/media/partners/${esc(p.logo)}" alt="${esc(p.name)}">` : esc(p.name)}</div>`).join('')}</div>` : '';
    const promo = d.url ? `<div class="promo-row ${IN(700)}"><img src="${qrUrl(d.url)}" alt=""><div class="cap"><small>SCAN ME</small>${esc(d.cap || 'สแกนเพื่อดูรายละเอียด')}</div></div>` : '';
    // No partners yet: the card is about the event instead of standing empty.
    const ev = !mainHtml && !grid && d.event;
    const evHtml = ev ? eventCardHtml(ev, 'end-event') : '';
    if (!mainHtml && !grid && !promo && !evHtml) return '';
    const label = ev ? '<b>LIVE FROM</b><span>ถ่ายทอดสดจากงาน</span>' : mainHtml || grid ? '<b>OUR PARTNERS</b><span>ขอบคุณพันธมิตรที่ร่วมสนับสนุน</span>' : '';
    return `<div class="abs end-right ${IN(250, 'right')}">${label ? `<div class="label ${IN(380, 'fade')}">${label}</div>` : ''}${mainHtml}${grid}${evHtml}${promo}</div>`;
  }];

  R.replayBadge = [() => S.live.replay || { name: '', speed: 100 }, (d) => {
    const slow = Number(d.speed) === 50;
    return `<div class="abs badge replay-badge ${IN(60, 'right')}"><div class="live replay-pill"><i class="dot"></i>REPLAY${slow ? ' · 0.5×' : ''}</div></div>`;
  }];

  const LAYOUT = {
    main: ['mainDown', 'logo', 'badge', 'client', 'dock', 'partners', 'promo', 'lowerThird', 'comment'],
    talk: ['talkStage', 'header', 'talkBadge', 'client', 'dock', 'partners', 'promo', 'lowerThird', 'comment'],
    // Presentation already names the speaker in its side column, so no lower third here.
    presentation: ['presStage', 'presSide', 'presBadge', 'presSub', 'presFull', 'dock', 'promo', 'comment'],
    starting: ['startingBg', 'startingBody', 'startingPeople', 'startingPartners'],
    brb: ['brbBg', 'brbBody', 'brbShowcase'],
    ending: ['endingBody', 'endingPartners'],
    waiting: ['startingBg', 'waitingBody', 'waitingVideo', 'waitingDeck'],
    booth: ['boothBrand', 'boothBadge', 'boothCaption'],
    boothscreen: ['boothScreen'],
    replay: ['logo', 'replayBadge'],
    transition: []
  };

  const layout = LAYOUT[SCENE] || LAYOUT.main;
  const freelyPlaced = ['main', 'talk', 'presentation'].includes(SCENE)
    ? LAYOUT.main.filter((name) => name !== 'mainDown')
    : layout;
  const regions = [...new Set([...layout, ...freelyPlaced])].map((name) => {
    const el = document.createElement('div');
    el.dataset.region = name;
    stage.appendChild(el);
    return { name, el, last: undefined, leaveTimer: null };
  });
  const testLabel = document.createElement('div');
  testLabel.className = 'overlay-test-label';
  testLabel.textContent = 'ข้อมูลทดสอบ';
  testLabel.hidden = true;
  if (SCENE !== 'transition') stage.appendChild(testLabel);
  const waitingClock = document.createElement('div');
  waitingClock.className = 'overlay-waiting-clock';
  waitingClock.hidden = true;
  if (SCENE === 'waiting') stage.appendChild(waitingClock);

  function markSpeaking() {
    const sp = activeSpeaker();
    const id = sp?.id;
    const talking = new Set(S.show.overlays.autoName ? speakingNow().map((s) => s.id) : []);
    for (const p of document.querySelectorAll('.plate[data-sp]')) p.classList.toggle('speaking', p.dataset.sp === id || talking.has(p.dataset.sp));
    // Talk with one big frame: a lower third for someone without a frame sits over the
    // video, so the frame's own name plate steps aside while it shows.
    const over = SCENE === 'talk' && talkCount() === 1 && sp && !platedSpeakers().includes(sp.id);
    stage.classList.toggle('lt-over', !!over);
  }

  // Things stacked on the bottom dock glide with it (same timing as the bars sliding
  // in/out) instead of re-rendering, so nothing overlaps mid-animation.
  let lastDock = null;
  function setDock() {
    const s = bottomStack();
    if (lastDock === s.base) return;
    stage.style.setProperty('--dock', s.base + 'px');
    stage.style.setProperty('--dock-bar', (s.bar ? BAR_H : 0) + 'px');
    lastDock = s.base;
  }

  let renderedCountdown, renderedSpeaker;
  function render() {
    if (!S) return;
    testLabel.hidden = S.show.rundown?.test !== true && !S.show.partners.some(({ mock, on }) => mock && on);
    waitingClock.hidden = !S.live.countdown.durationMs;
    if (SCENE === 'waiting') waitingClock.textContent = cdText(cdLeft());
    renderedCountdown = cdState();
    renderedSpeaker = activeSpeaker()?.id;
    setDock();
    document.documentElement.dataset.format = isPortrait() ? '9:16' : '16:9';
    document.documentElement.style.setProperty('--blue', S.show.brand.blue || '#0047AF');
    const visibleRegions = manualLayout() ? freelyPlaced : layout;
    for (const r of regions) {
      const [select, draw] = R[r.name];
      const visible = visibleRegions.includes(r.name);
      const data = visible ? select() : null;
      const key = JSON.stringify([visible, data]);
      if (key === r.last) continue;
      r.last = key;
      const html = visible ? draw(data) : '';
      clearTimeout(r.leaveTimer);
      if (!html && r.el.childElementCount && !r.el.classList.contains('leaving')) {
        // animate out, then empty (unless something new arrived meanwhile)
        r.el.classList.add('leaving');
        r.leaveTimer = setTimeout(() => { r.el.classList.remove('leaving'); r.el.innerHTML = ''; measureStack(); }, 460);
        continue;
      }
      r.el.classList.remove('leaving');
      r.el.innerHTML = html;
      if (r.name === 'dock') updateDock(true);
      if (r.el.querySelector('[data-rotate]')) startRotate(r.el);
    }
    updateDock();
    watchStack();
    markSpeaking();
    if (SCENE === 'starting' || SCENE === 'brb') syncCountdown();
  }

  // Client card and QR stack by their real heights (caption wraps, logo loads late), so they never overlap.
  const stackRO = new ResizeObserver(measureStack);
  function measureStack() {
    const promo = stage.querySelector('[data-region="promo"] .promo');
    const client = stage.querySelector('[data-region="client"] .client');
    const gap = promo ? promo.offsetHeight + 16 + 'px' : '0px';
    const wrap = client?.parentElement;
    const was = stage.style.getPropertyValue('--promo-gap');
    if (wrap && !wrap.dataset.placed) {
      // A card that just appeared starts at its final spot instead of sliding through the QR.
      wrap.style.transition = 'none';
      stage.style.setProperty('--promo-gap', gap);
      void wrap.offsetHeight;
      wrap.style.transition = '';
      wrap.dataset.placed = '1';
    } else {
      // QR arriving under a shown card: the card glides up first, then the QR pops into the space.
      if (wrap && promo && was === '0px' && gap !== was) promo.style.animationDelay = '.3s';
      stage.style.setProperty('--promo-gap', gap);
    }
    stage.style.setProperty('--client-h', (client?.offsetHeight || 0) + 'px');
  }
  function watchStack() {
    stackRO.disconnect();
    for (const el of stage.querySelectorAll('[data-region="promo"] .promo, [data-region="client"] .client')) stackRO.observe(el);
    measureStack();
  }

  // ---- entrance when this scene goes on air ----
  let enterTimer = null, wasOnAir = false;
  function playEntrance(base = 0) {
    if (stage.classList.contains('enter')) {
      stage.classList.remove('enter');
      void stage.offsetWidth;
    }
    stage.classList.remove('armed');
    stage.style.setProperty('--base', base + 'ms');
    stage.classList.add('enter');
    clearTimeout(enterTimer);
    enterTimer = setTimeout(() => stage.classList.remove('enter'), base + 2600);
  }
  // While this scene is off air its entrance elements wait hidden ("armed"), so when it
  // cuts in nothing flashes before the entrance plays. Studio-mode preview shows it static.
  function arm(on) {
    if (on && !stage.classList.contains('armed')) { clearTimeout(enterTimer); stage.classList.remove('enter'); stage.classList.add('armed'); }
    if (!on) stage.classList.remove('armed');
  }
  // The state arrives just after the cut; under Logo Wipe the panel still covers ~150ms more.
  const enterBase = () => (S?.show.transition === 'wipe' ? 80 : 0);
  const playingWaiting = () => S.live.program === 'waiting' || S.live.waitingPlayback || qs.has('onair') || (S.live.studio && S.live.preview === 'waiting');
  const failedClips = new Set();
  let playlistKey = '';

  function loadClip(video, file, play = playingWaiting()) {
    video.dataset.file = file;
    video.src = `/media/waiting/${encodeURIComponent(file)}?k=${encodeURIComponent(KEY)}`;
    if (play) video.play().catch(() => {});
  }

  function syncBoothScreen() {
    const video = stage.querySelector('.booth-screen video');
    if (!video) return;
    const clips = S.live.boothScreen.clips;
    const key = clips.join(',');
    if (key !== playlistKey) {
      playlistKey = key;
      failedClips.clear();
    }
    video.muted = !(window.obsstudio && S.live.boothScreen?.sound); // muted unless OBS monitor output is explicitly enabled
    video.loop = clips.length === 1;
    if (!clips.includes(video.dataset.file) || failedClips.has(video.dataset.file)) {
      const next = clips.find((f) => !failedClips.has(f));
      if (!next) return;
      loadClip(video, next, false);
    }
    if (video.paused) playBoothClip(video);
  }
  // If the browser refuses to autoplay with sound, keep the picture moving muted.
  function playBoothClip(video) {
    video.play().catch(() => { video.muted = true; video.play().catch(() => {}); });
  }
  if (SCENE === 'boothscreen') {
    let retryTimer = null;
    const next = (event) => {
      const video = event.target;
      if (video.tagName !== 'VIDEO') return;
      const clips = S.live.boothScreen?.clips || [];
      if (!clips.length) return;
      const cur = video.dataset.file;
      if (event.type === 'error' && cur) failedClips.add(cur);
      const idx = clips.indexOf(cur);
      const ordered = clips.slice(idx + 1).concat(clips.slice(0, idx + 1));
      const pick = ordered.find((f) => !failedClips.has(f));
      if (pick) {
        loadClip(video, pick, false);
        playBoothClip(video);
      } else {
        // Every clip failed (e.g. server restarting): back off before retrying.
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          failedClips.clear();
          syncBoothScreen();
        }, 5000);
      }
    };
    stage.addEventListener('ended', next, true);
    stage.addEventListener('error', next, true);
  }

  function syncWaitingVideo() {
    const video = stage.querySelector('.wait-clip video');
    if (!video) return;
    const audioOn = S.live.program === 'waiting' || S.live.waitingPlayback === 'handover';
    video.muted = !(window.obsstudio && audioOn && S.live.waitingClipAudio);
    const clips = S.show.waitingClips || [];
    const key = clips.map((clip) => clip.file).join(',');
    if (key !== playlistKey) {
      playlistKey = key;
      failedClips.clear();
    }
    video.loop = clips.length === 1;
    const current = clips.find((clip) => clip.file === video.dataset.file && !failedClips.has(clip.file));
    if (!current) {
      const next = clips.find((clip) => !failedClips.has(clip.file));
      if (next) loadClip(video, next.file);
      else video.pause();
    } else if (playingWaiting()) {
      if (video.paused && !video.error) video.play().catch(() => {});
    } else video.pause();
  }

  if (SCENE === 'waiting') {
    const advance = (event) => {
      const video = event.target;
      if (video.tagName !== 'VIDEO' || !video.dataset.file) return;
      const { file } = video.dataset;
      if (event.type === 'error') failedClips.add(file);
      const clips = S.show.waitingClips || [];
      const index = clips.findIndex((clip) => clip.file === file);
      const ordered = clips.slice(index + 1).concat(clips.slice(0, index + 1));
      const next = ordered.find((clip) => !failedClips.has(clip.file));
      if (next) loadClip(video, next.file);
    };
    stage.addEventListener('ended', advance, true);
    stage.addEventListener('error', advance, true);
  }

  function followProgram(first) {
    const onAir = onScene(S.live.program) || qs.has('onair'); // ?onair = preview outside OBS
    const previewing = S.live.studio && S.live.preview === SCENE;
    if (onAir) {
      if (!wasOnAir) {
        playEntrance(first ? 0 : enterBase());
        if (SCENE === 'waiting' && !first) startRotate(stage);
      }
    }
    else arm(!previewing);
    if (SCENE === 'waiting') syncWaitingVideo();
    if (SCENE === 'boothscreen') syncBoothScreen();
    wasOnAir = onAir;
  }

  // ---- ticker: one message at a time, long ones pan to show the end ----
  let tickGen = 0;
  function startTicker() {
    const gen = ++tickGen;
    const box = document.querySelector('[data-ticker]');
    if (!box) return;
    const msgs = [...box.querySelectorAll('.msg')];
    let i = 0;
    const show = () => {
      if (gen !== tickGen || !box.isConnected) return;
      msgs.forEach((m, k) => { m.classList.toggle('prev', k !== i && m.classList.contains('cur')); m.classList.toggle('cur', k === i); });
      const n = box.querySelector('[data-tn]');
      if (n) n.textContent = `${i + 1}/${msgs.length}`;
      const span = msgs[i].querySelector('span');
      span.style.transition = 'none';
      span.style.transform = 'none';
      const over = span.scrollWidth - msgs[i].clientWidth;
      let slot = 7000;
      if (over > 0) {
        const pan = Math.max(2500, over * 22); // ~45px/s
        slot = 2200 + pan + 2200;
        setTimeout(() => {
          if (gen !== tickGen || !box.isConnected) return;
          span.style.transition = `transform ${pan}ms linear`;
          span.style.transform = `translateX(${-over}px)`;
        }, 2200);
      }
      if (msgs.length > 1 || over > 0) setTimeout(() => { if (gen !== tickGen) return; i = (i + 1) % msgs.length; show(); }, slot);
    };
    requestAnimationFrame(show);
  }

  // ---- showcase rotation ----
  function startRotate(scope) {
    const box = scope.querySelector('[data-rotate]');
    if (!box) return;
    const n = Number(box.dataset.rotate) || 1;
    if (n < 2) return;
    const gen = (box._gen = (box._gen || 0) + 1);
    const heads = JSON.parse(box.dataset.heads || '[]');
    let i = 0;
    const show = (prev) => {
      box.querySelectorAll('[data-slide]').forEach((s) => {
        const k = Number(s.dataset.slide);
        s.classList.toggle('prev', k === prev);
        s.classList.toggle('cur', k === i);
        if (s.hasAttribute('aria-hidden')) s.setAttribute('aria-hidden', k !== i);
      });
      box.querySelectorAll('[data-name]').forEach((s) => s.classList.toggle('cur', Number(s.dataset.name) === i));
      const c = box.querySelector('[data-count]');
      if (c) c.textContent = `${i + 1} / ${n}`;
      const h = box.querySelector('[data-head]');
      if (h && heads[i]) h.textContent = heads[i];
      const bar = box.querySelector('.prog i');
      if (bar) { bar.classList.remove('run'); void bar.offsetWidth; bar.classList.add('run'); }
    };
    const step = () => {
      if (!box.isConnected || gen !== box._gen) return;
      const prev = i;
      i = (i + 1) % n;
      show(prev);
      setTimeout(step, SLIDE_MS);
    };
    show();
    setTimeout(step, SLIDE_MS);
  }

  // ticking bits: clock, countdown, lower-third expiry
  if (SCENE !== 'transition') {
    setInterval(() => {
      if (!S) return;
      const clock = clockText();
      for (const el of document.querySelectorAll('[data-clock]')) {
        if (el.textContent !== clock) el.textContent = clock;
      }
      for (const el of document.querySelectorAll('[data-booth-left]')) {
        const left = boothLeft();
        if (el.textContent !== left) el.textContent = left;
      }
      if (cdState() !== renderedCountdown || activeSpeaker()?.id !== renderedSpeaker) render();
      if (SCENE === 'waiting' && !waitingClock.hidden) waitingClock.textContent = cdText(cdLeft());
      if ((SCENE === 'starting' || SCENE === 'brb') && renderedCountdown === 'run') tickCountdown();
    }, 250);
  }

  const wipe = SCENE === 'transition' ? mountLogoWipe(stage) : null;

  // Images that failed (e.g. server was restarting) retry by themselves.
  document.addEventListener('error', (e) => {
    const img = e.target;
    if (img.tagName !== 'IMG') return;
    const tries = Number(img.dataset.tries || 0);
    if (tries >= 20) return;
    img.dataset.tries = tries + 1;
    setTimeout(() => {
      const raw = img.isConnected && img.getAttribute('src');
      if (!raw) return;
      const base = raw.replace(/([?&])r=\d+$/, '');
      img.src = base + (base.includes('?') ? '&' : '?') + 'r=' + Date.now();
    }, 1500);
  }, true);

  // Live connection over WebSocket. OBS's embedded browser allows only 6 HTTP
  // connections per host, so overlays on EventSource would starve each other.
  let fresh = true, firstState = true, coverSent;
  function connect() {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${location.host}/ws?k=${encodeURIComponent(KEY)}`);
    ws.onmessage = (e) => {
      const { event, data } = JSON.parse(e.data);
      if (event === 'state') {
        S = data;
        if (SCENE === 'transition') {
          document.documentElement.dataset.format = isPortrait() ? '9:16' : '16:9';
          document.documentElement.style.setProperty('--blue', S.show.brand.blue || '#0047AF');
          const sponsor = boothSponsor();
          wipe.setSponsor(sponsor ? `/media/partners/${encodeURIComponent(sponsor.logo)}` : '');
          return;
        }
        if (fresh) {
          // after a (re)connect, redraw everything so nothing stale or broken stays on screen
          failedClips.clear();
          for (const r of regions) r.last = undefined;
          fresh = false;
        }
        render();
        followProgram(firstState);
        firstState = false;
        const cover = S.live.presentationCover;
        if (SCENE === 'presentation' && S.live.program === SCENE && cover && cover !== coverSent) {
          coverSent = cover;
          requestAnimationFrame(() => requestAnimationFrame(() => {
            if (S.live.presentationCover === cover && S.live.program === SCENE) {
              fetch(`/api/presentation-covered?k=${encodeURIComponent(KEY)}&id=${encodeURIComponent(cover)}`, { method: 'POST' }).catch(() => {});
            }
          }));
        }
      } else if (event === 'wipe') wipe?.play();
    };
    ws.onclose = () => {
      fresh = true;
      if (SCENE === 'waiting' && S?.live.waitingPlayback) {
        S.live.waitingPlayback = null;
        syncWaitingVideo();
      }
      setTimeout(connect, 1000);
    };
  }
  connect();
})();
