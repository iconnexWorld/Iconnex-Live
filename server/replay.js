// Instant replay using OBS's built-in Replay Buffer over obs-websocket v5.
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { BOOTH_DECKS, REPLAY_SCENE, sceneById } from './scenes.js';
import { SCENE_AUDIO_FADE_MS } from './scene-audio.js';

const PLAYING = 'OBS_MEDIA_STATE_PLAYING';
const ENDED = new Set(['OBS_MEDIA_STATE_ENDED', 'OBS_MEDIA_STATE_STOPPED', 'OBS_MEDIA_STATE_ERROR']);
const MEDIA = 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_';
const MAX_CLIPS = 10;
const STALL_MS = 2500;
const KICK_AFTER_MS = 900;
const KICK_BEFORE_MS = 1000;

export class ReplayController {
  constructor(live) {
    this.live = live;
    this.available = true;
    this.active = false;
    this.saving = false;
    this.busy = false;
    this.polling = false;
    this.target = null;
    this.playing = null; // { path, name, speed, muteClip, startedAt, duration, returnScene, lastCursor, lastMove, kicked }
    this.clips = []; // [{ path, name, savedAt }] newest first
    this.error = '';
    this.ticket = 0;
  }

  snapshot() {
    return {
      available: this.available,
      active: this.active,
      saving: this.saving,
      busy: this.busy,
      playing: this.playing ? {
        path: this.playing.path,
        name: this.playing.name,
        speed: this.playing.speed,
        startedAt: this.playing.startedAt,
        duration: this.playing.duration
      } : null,
      clips: this.clips.map(({ path: p, name, savedAt }) => ({ path: p, name, savedAt })),
      error: this.error
    };
  }

  onAir() {
    const p = this.playing;
    if (!p) return null;
    return { name: p.name, speed: p.speed, startedAt: p.startedAt, duration: p.duration };
  }

  changed() { this.live.hub.changed(); }
  call(type, data) { return this.live.obs.call(type, data, 2000); }

  recordClip(savedPath) {
    if (!savedPath || typeof savedPath !== 'string') return;
    const name = path.basename(savedPath);
    this.clips = [{ path: savedPath, name, savedAt: Date.now() }, ...this.clips.filter((c) => c.path !== savedPath)].slice(0, MAX_CLIPS);
  }

  async refresh() {
    try {
      const { outputActive } = await this.call('GetReplayBufferStatus');
      this.available = true;
      this.active = !!outputActive;
      this.error = '';
      if (this.active && !this.clips.length) {
        const last = await this.call('GetLastReplayBufferReplay').catch(() => null);
        if (last?.savedReplayPath) this.recordClip(last.savedReplayPath);
      }
    } catch (error) {
      if (error?.code === 604) {
        this.available = false;
        this.active = false;
      }
    }
    this.changed();
  }

  reset() {
    this.ticket++;
    this.active = false;
    this.saving = false;
    this.busy = false;
    this.playing = null;
    this.error = '';
  }

  /** Abort any active or cueing replay immediately (e.g. Safe mode). */
  cancel() {
    this.ticket++;
    const wasPlaying = !!this.playing;
    this.playing = null;
    this.busy = false;
    if (wasPlaying) void this.stopInput();
    this.changed();
  }

  onEvent(type, data = {}) {
    if (type === 'ReplayBufferStateChanged') {
      this.available = true;
      this.active = !!data.outputActive;
      if (!this.active) this.saving = false;
      this.error = '';
      this.changed();
    } else if (type === 'ReplayBufferSaved') {
      this.saving = false;
      this.error = '';
      this.recordClip(data.savedReplayPath);
      this.changed();
    }
  }

  onProgramChanged(sceneName) {
    if (!this.playing || sceneName === REPLAY_SCENE.obs || this.target === REPLAY_SCENE.obs) return;
    this.ticket++;
    this.playing = null;
    void this.stopInput();
    this.changed();
  }

  async stopInput() {
    await this.call('SetInputMute', { inputName: REPLAY_SCENE.input, inputMuted: true }).catch(() => {});
    await this.call('TriggerMediaInputAction', { inputName: REPLAY_SCENE.input, mediaAction: MEDIA + 'STOP' }).catch(() => {});
  }

  async toggle(on) {
    if (!this.live.obs.status.connected) throw new Error('ยังไม่ได้เชื่อมต่อ OBS');
    try {
      await this.call(on ? 'StartReplayBuffer' : 'StopReplayBuffer');
      this.available = true;
      this.active = !!on;
      this.error = '';
      this.changed();
    } catch (error) {
      if (error?.code === 604) {
        this.available = false;
        this.active = false;
        this.error = 'เปิด Replay Buffer ใน OBS → Settings → Output → Replay Buffer ก่อน';
        this.changed();
        throw new Error(this.error);
      }
      throw error;
    }
  }

  async save() {
    if (!this.live.obs.status.connected) throw new Error('ยังไม่ได้เชื่อมต่อ OBS');
    if (!this.active) throw new Error('เปิด Replay Buffer ก่อนบันทึก Replay');
    if (this.saving) return;
    this.saving = true;
    this.error = '';
    const before = this.clips[0]?.path || '';
    const beforeAt = this.clips[0]?.savedAt || 0;
    this.changed();
    try {
      await this.call('SaveReplayBuffer');
      const deadline = Date.now() + 4000;
      while (this.saving && Date.now() < deadline) {
        await wait(200);
        if (!this.saving) break;
        const last = await this.call('GetLastReplayBufferReplay').catch(() => null);
        if (last?.savedReplayPath && (last.savedReplayPath !== before || Date.now() - beforeAt > 1500)) {
          this.recordClip(last.savedReplayPath);
          this.saving = false;
          break;
        }
      }
      this.saving = false;
      this.changed();
    } catch (error) {
      this.saving = false;
      this.error = error.message || 'บันทึก Replay ไม่สำเร็จ';
      this.changed();
      throw error;
    }
  }

  async play({ path: filePath, speed = 100, muteClip = true } = {}) {
    if (!this.live.state.installed) throw new Error('ติดตั้ง Scene ใน OBS ก่อนเล่น Replay');
    if (this.live.state.install?.running) throw new Error('รอให้ติดตั้ง Scene เสร็จก่อน');
    if (this.live.state.safe?.active || this.live.safeChange) throw new Error('ออกจาก Safe ก่อนเล่น Replay');
    if (this.live.booth?.busy || this.live.booth?.current) throw new Error('กลับจากคลิปบูธก่อนเล่น Replay');
    if (this.busy) throw new Error('กำลังเตรียม Replay อยู่');
    const clip = filePath ? this.clips.find((c) => c.path === filePath) : this.clips[0];
    if (!clip) throw new Error('ยังไม่มีคลิป Replay ที่บันทึกไว้');
    const speedPercent = Number(speed) === 50 ? 50 : 100;
    const ticket = ++this.ticket;
    this.busy = true;
    this.error = '';
    this.changed();

    const currentProgram = this.live.state.programName;
    const isTransient = !currentProgram || currentProgram === REPLAY_SCENE.obs || BOOTH_DECKS.some((d) => d.obs === currentProgram);
    const returnScene = !isTransient
      ? currentProgram
      : (this.playing?.returnScene || this.live.booth?.current?.returnScene || sceneById('main').obs);

    const guard = () => {
      if (ticket !== this.ticket || !this.live.state.installed || this.live.state.safe?.active || this.live.safeChange) {
        throw new Error('ยกเลิกการเล่น Replay แล้ว');
      }
    };

    try {
      await this.live.installer.prepareReplay({
        is_local_file: true,
        local_file: clip.path,
        looping: false,
        restart_on_activate: true,
        close_when_inactive: true,
        speed_percent: speedPercent
      }, this.live.urls.overlay('replay'));
      guard();
      await this.call('SetInputMute', { inputName: REPLAY_SCENE.input, inputMuted: !!muteClip });
      guard();
      const next = {
        path: clip.path,
        name: clip.name,
        speed: speedPercent,
        muteClip: !!muteClip,
        startedAt: Date.now(),
        duration: 0,
        returnScene,
        lastCursor: -1,
        lastMove: Date.now(),
        kicked: false
      };
      this.target = REPLAY_SCENE.obs;
      try {
        await this.cutTo(REPLAY_SCENE.obs, true, guard, () => {
          this.playing = next;
          this.changed();
        });
      } finally {
        this.target = null;
      }
      if (ticket !== this.ticket || this.playing !== next) return;
      const status = await this.call('GetMediaInputStatus', { inputName: REPLAY_SCENE.input }).catch(() => null);
      if (this.playing === next && status?.mediaDuration > 0) {
        next.duration = Math.round(status.mediaDuration * (100 / speedPercent));
        next.startedAt = Date.now();
        next.lastMove = Date.now();
        this.changed();
      }
    } catch (error) {
      if (ticket === this.ticket) {
        this.playing = null;
        this.error = error.message || 'เล่น Replay ไม่สำเร็จ';
      }
      throw error;
    } finally {
      if (ticket === this.ticket) {
        this.busy = false;
        this.changed();
      }
    }
  }

  async stop() {
    const active = this.playing;
    if (!active) return;
    const ticket = ++this.ticket;
    const back = active.returnScene || sceneById('main').obs;
    const main = sceneById('main').obs;
    this.playing = null;
    this.busy = true;
    this.changed();
    try {
      try {
        await this.cutTo(back, true);
      } catch (error) {
        if (back === main) throw error;
        await this.cutTo(main, true);
      }
    } finally {
      if (this.live.store.show.transition === 'fade') await wait(SCENE_AUDIO_FADE_MS + 40);
      await this.stopInput();
      if (ticket === this.ticket) {
        this.busy = false;
        this.changed();
      }
    }
  }

  async cutTo(sceneName, wipe = true, guard, beforeCut) {
    await this.live.changeProgram(async () => {
      guard?.();
      const transition = this.live.store.show.transition;
      if (wipe && transition === 'wipe') {
        await this.live.useTransition('cut_transition');
        await this.live.startWipe(true);
      } else {
        await this.live.useTransition(transition === 'fade' ? 'fade_transition' : 'cut_transition', transition === 'fade' ? SCENE_AUDIO_FADE_MS : undefined);
      }
      guard?.();
      beforeCut?.();
      await this.call('SetCurrentProgramScene', { sceneName });
      this.live.set({ program: this.live.sceneId(sceneName), programName: sceneName });
    });
  }

  async poll() {
    const p = this.playing;
    if (!p || this.busy || this.polling || !this.live.obs.status.connected) return;
    this.polling = true;
    try {
      const status = await this.call('GetMediaInputStatus', { inputName: REPLAY_SCENE.input }).catch(() => null);
      if (!status || this.playing !== p) return;
      if (status.mediaDuration > 0 && !p.duration) {
        p.duration = Math.round(status.mediaDuration * (100 / p.speed));
        this.changed();
      }
      const now = Date.now();
      if (ENDED.has(status.mediaState)) {
        await this.stop().catch(() => {});
        return;
      }
      if (status.mediaState === PLAYING) {
        const cursor = Number(status.mediaCursor) || 0;
        if (cursor !== p.lastCursor) {
          p.lastCursor = cursor;
          p.lastMove = now;
        } else if (!p.kicked && cursor < KICK_BEFORE_MS && now - p.lastMove >= KICK_AFTER_MS) {
          p.kicked = true;
          p.lastMove = now;
          await this.call('TriggerMediaInputAction', { inputName: REPLAY_SCENE.input, mediaAction: MEDIA + 'RESTART' }).catch(() => {});
        } else if (now - p.lastMove >= STALL_MS) {
          this.error = 'คลิป Replay ค้างใน OBS · กลับฉากเดิมแล้ว';
          await this.stop().catch(() => {});
        }
      }
    } finally {
      this.polling = false;
    }
  }
}
