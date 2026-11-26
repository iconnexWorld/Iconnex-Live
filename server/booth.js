import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { BOOTH_DECKS, sceneById } from './scenes.js';
import { WAITING_DIR } from './store.js';
import { FILE } from './waiting-clip.js';
import { isLocalHost } from './net.js';

const PLAYING = 'OBS_MEDIA_STATE_PLAYING';
const ENDED = new Set(['OBS_MEDIA_STATE_ENDED', 'OBS_MEDIA_STATE_STOPPED', 'OBS_MEDIA_STATE_ERROR']);
const MONITOR_NONE = 'OBS_MONITORING_TYPE_NONE';
const STALL_MS = 2500;
const KICK_AFTER_MS = 900; // poll runs every second
const KICK_BEFORE_MS = 1000;
const MONITOR_AND_OUTPUT = 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT';

export class BoothPlayback {
  constructor(live) {
    this.live = live;
    this.current = null;
    this.job = null;
    this.cleanup = null;
    this.target = null;
    this.ticket = 0;
    this.mutes = new Map();
    this.error = '';
  }

  get busy() { return !!(this.job || this.cleanup); }

  snapshot() {
    const active = this.current;
    return {
      busy: this.busy,
      mode: active?.mode ?? null,
      name: active?.clip.name ?? '',
      file: active?.clip.file ?? '',
      startedAt: active?.startedAt ?? 0,
      duration: active?.duration ?? 0,
      error: this.error
    };
  }

  // For the overlay on the deck scenes: what is (or is about to be) on air.
  onAir() {
    const active = this.current ?? this.cueing;
    if (!active) return null;
    return { mode: active.mode, name: active.clip.name, startedAt: active.startedAt, duration: active.duration };
  }

  call(type, data) { return this.live.obs.call(type, data, 1500); }
  changed() { this.live.hub.changed(); }

  async program() {
    const scene = await this.call('GetCurrentProgramScene');
    return scene.currentProgramSceneName ?? scene.sceneName;
  }

  status(deck) { return this.call('GetMediaInputStatus', { inputName: deck.input }); }

  async stopDeck(deck) {
    if (!deck) return;
    await this.call('SetInputMute', { inputName: deck.input, inputMuted: true }).catch(() => {});
    await this.call('TriggerMediaInputAction', { inputName: deck.input, mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_STOP' }).catch(() => {});
  }

  cancelPending() { this.ticket++; }

  takeMutes() {
    const result = this.mutes;
    this.mutes = new Map();
    return result;
  }

  async restoreMics() {
    const saved = this.takeMutes();
    const failed = await Promise.all([...saved].map(([inputName, inputMuted]) =>
      this.call('SetInputMute', { inputName, inputMuted }).then(() => null, () => inputName)
    ));
    if (failed.some(Boolean)) {
      for (const input of failed.filter(Boolean)) this.mutes.set(input, saved.get(input));
      this.error = `คืนเสียงไมค์ไม่ได้ · ${failed.filter(Boolean).join(', ')}`;
    }
  }

  async muteMics(ticket) {
    const mics = this.live.state.audio.filter(({ microphone, name }) => microphone || name.startsWith('IX Mic '));
    const before = await Promise.all(mics.map(async ({ name }) => [name, (await this.call('GetInputMute', { inputName: name })).inputMuted]));
    this.check(ticket);
    for (const [name, muted] of before) if (!this.mutes.has(name)) this.mutes.set(name, muted);
    const muted = await Promise.allSettled(before.filter(([, on]) => !on).map(([inputName]) => this.call('SetInputMute', { inputName, inputMuted: true })));
    if (muted.some(({ status }) => status === 'rejected')) throw new Error('OBS ปิดไมค์สำหรับคลิปไม่ครบ');
    const confirmed = await Promise.all(before.map(([inputName]) => this.call('GetInputMute', { inputName })));
    if (confirmed.some(({ inputMuted }) => !inputMuted)) throw new Error('OBS ยังไม่ยืนยันว่าปิดไมค์ครบ');
  }

  clips(mode, file) {
    const { show } = this.live.store;
    const ids = mode === 'loop' ? show.booth.loop : show.booth.inserts.includes(file) ? [file] : [];
    const catalog = new Map(show.waitingClips.filter((clip) => FILE.test(clip.file)).map((clip) => [clip.file, clip]));
    return ids.map((id) => catalog.get(id)).filter(Boolean);
  }

  check(ticket) {
    if (ticket !== this.ticket || !this.live.state.installed || this.live.state.safe.active) throw new Error('หยุดเตรียมคลิปบูธแล้ว');
  }

  async cut(name, wipe = false) {
    await this.live.useTransition('cut_transition');
    // Logo Wipe covers the switch between interview and clip, not between two loop clips.
    if (wipe && this.live.store.show.transition === 'wipe') await this.live.startWipe();
    await this.call('SetCurrentProgramScene', { sceneName: name });
    let confirmed = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await this.program() === name) { confirmed = true; break; }
      await wait(75);
    }
    if (!confirmed) throw new Error('OBS ยังไม่ยืนยันฉากบน Program');
    this.live.set({ program: this.live.sceneId(name), programName: name });
  }

  async cue(deck, clip, ticket) {
    const { station } = this.live.store;
    const local = isLocalHost(station.obs.host);
    const settings = {
      is_local_file: local, looping: false, clear_on_media_end: false,
      restart_on_activate: false, close_when_inactive: false,
      ...(local ? { local_file: path.join(WAITING_DIR, clip.file) } : { input: this.live.urls.clip(clip.file) })
    };
    await this.live.installer.prepareBooth(deck, settings, this.live.urls.overlay('booth'));
    this.check(ticket);
    const pa = station.boothMonitor;
    if (pa && this.live.state.audio.some(({ name, monitorType }) => (
      monitorType && monitorType !== MONITOR_NONE && !BOOTH_DECKS.some(({ input }) => input === name)
    ))) throw new Error('ปิด Audio Monitoring ของแชนเนลอื่นก่อนส่งเสียงคลิปเข้าลำโพงบูธ');
    await this.call('SetInputAudioMonitorType', { inputName: deck.input, monitorType: pa ? MONITOR_AND_OUTPUT : MONITOR_NONE });
    await this.call('TriggerMediaInputAction', { inputName: deck.input, mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART' });
    // The cursor holds its first frame until the deck scene is on air, so >0 is "ready".
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      this.check(ticket);
      const { mediaState, mediaCursor, mediaDuration } = await this.status(deck);
      if (mediaState === PLAYING && mediaCursor > 0) return { startedAt: Date.now() - mediaCursor, duration: mediaDuration > 0 ? mediaDuration : 0, cursor: mediaCursor, movedAt: Date.now() };
      if (mediaState === 'OBS_MEDIA_STATE_ERROR') break;
      await wait(75);
    }
    throw new Error(`OBS เปิดคลิปไม่ได้ · ${clip.name}`);
  }

  start(mode, file, advance = false) {
    if (this.busy) throw new Error('กำลังจัดคิวคลิป รอสักครู่');
    const clips = this.clips(mode, file);
    if (!clips.length) throw new Error(mode === 'loop' ? 'เพิ่มคลิปในคิววนก่อน' : 'เลือกคลิปแทรกจากคลัง');
    const old = this.current;
    const skip = advance ? clips.findIndex((clip) => clip.file === old?.clip.file) + 1 : 0;
    const queue = [...clips.slice(skip), ...clips.slice(0, skip)];
    const ticket = ++this.ticket;
    this.error = '';
    this.job = this.play(mode, queue, old, ticket, advance).finally(() => {
      this.job = null;
      this.changed();
    });
    this.changed();
    return this.job;
  }

  async play(mode, queue, old, ticket, advance) {
    const from = await this.program();
    const fallback = old?.returnScene ?? (BOOTH_DECKS.some(({ obs }) => obs === from) ? sceneById('main').obs : from);
    const deck = BOOTH_DECKS.find(({ obs }) => obs !== from);
    let lastError;
    for (const clip of queue) {
      let timing;
      try {
        timing = await this.cue(deck, clip, ticket);
      } catch (error) {
        await this.stopDeck(deck);
        this.check(ticket);
        lastError = error;
        continue;
      }
      try {
        await this.live.changeProgram(async () => {
          this.check(ticket);
          if (await this.program() !== from) throw new Error('Program เปลี่ยนแล้ว · เลือกคลิปอีกครั้ง');
          await this.muteMics(ticket);
          this.check(ticket);
          if (old) await this.call('SetInputMute', { inputName: old.deck.input, inputMuted: true });
          if (await this.program() !== from) throw new Error('Program เปลี่ยนแล้ว · เลือกคลิปอีกครั้ง');
          this.check(ticket);
          this.target = deck.obs;
          this.cueing = { mode, clip, ...timing };
          await this.cut(deck.obs, !old);
          this.current = { mode, clip, deck, returnScene: fallback, ...timing };
          await this.call('SetInputMute', { inputName: deck.input, inputMuted: false });
        });
      } catch (error) {
        if (this.current?.deck === deck) {
          this.error = `คลิปขึ้นจอแล้ว แต่เปิดเสียงไม่ได้ · ${clip.name}`;
          await this.stopDeck(old?.deck);
        } else {
          await this.stopDeck(deck);
          if (!old) await this.restoreMics();
          else if (ticket === this.ticket && this.current === old) {
            await this.call('SetInputMute', { inputName: old.deck.input, inputMuted: false }).catch(() => {});
          }
        }
        throw error;
      } finally {
        this.target = null;
        this.cueing = null;
      }
      await this.stopDeck(old?.deck);
      if (lastError) this.error = `ข้ามคลิปที่เล่นไม่ได้ · ${lastError.message}`;
      return;
    }
    if (advance && old) await this.returnFrom(old);
    throw lastError;
  }

  async returnFrom(active) {
    await this.live.changeProgram(async () => {
      if (await this.program() !== active.deck.obs) return;
      this.target = active.returnScene;
      try {
        await this.cut(active.returnScene, true);
      } catch (error) {
        if (active.returnScene === sceneById('main').obs) throw error;
        this.target = sceneById('main').obs;
        await this.cut(this.target);
      } finally {
        this.target = null;
      }
    });
    await this.leave(active);
  }

  async returnToInterview() {
    this.cancelPending();
    await this.job?.catch(() => {});
    if (this.current) await this.returnFrom(this.current);
    else await this.restoreMics();
  }

  leave(active) {
    if (this.current !== active) return this.cleanup;
    this.current = null;
    this.cleanup = (async () => {
      await this.stopDeck(active.deck);
      await this.restoreMics();
    })().finally(() => {
      this.cleanup = null;
      this.changed();
    });
    this.changed();
    return this.cleanup;
  }

  programChanged(name) {
    if (!this.current || name === this.current.deck.obs || name === this.target) return;
    this.cancelPending();
    this.leave(this.current);
  }

  async recover() {
    this.programChanged(this.live.state.programName);
    if (!this.current && !this.busy && !this.live.state.safe.active && this.mutes.size) {
      await this.restoreMics();
      this.changed();
    }
  }

  async poll() {
    if (!this.current || this.busy || this.polling) return;
    this.polling = true;
    const active = this.current;
    try {
      const { mediaState, mediaCursor } = await this.status(active.deck);
      if (this.current !== active || this.busy) return;
      if (!ENDED.has(mediaState)) {
        // OBS sometimes leaves a clip frozen on its first frame after the cut: restart it once.
        // Frozen later on, a still frame would stay on air: move on after 2.5 s.
        if (mediaState !== PLAYING || mediaCursor !== active.cursor) {
          active.cursor = mediaCursor;
          active.movedAt = Date.now();
          return;
        }
        const still = Date.now() - (active.movedAt ?? Date.now());
        if (!active.kicked && mediaCursor < KICK_BEFORE_MS && still >= KICK_AFTER_MS) {
          active.kicked = true;
          active.movedAt = active.startedAt = Date.now();
          await this.call('TriggerMediaInputAction', { inputName: active.deck.input, mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART' });
          this.changed();
          return;
        }
        if (still < STALL_MS) return;
        this.error = `คลิปค้างใน OBS · ข้าม ${active.clip.name}`;
        this.changed();
      }
      if (active.mode === 'loop') await this.start('loop', null, true);
      else await this.returnFrom(active);
    } catch (error) {
      this.error = error.message;
      this.changed();
    } finally {
      this.polling = false;
    }
  }
}
