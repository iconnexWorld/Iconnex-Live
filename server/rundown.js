import { sceneById } from './scenes.js';
import { SCRIPT_FADE_MS } from './booth.js';

const RUNNING = new Set(['running', 'paused', 'failed']);
const MEDIA = 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_';

function sameStep(a, b) {
  if (!a && !b) return true;
  if (!a || !b || a.type !== b.type) return false;
  return a.type === 'clip'
    ? a.file === b.file && (a.startMs || 0) === (b.startMs || 0) && (a.endMs ?? null) === (b.endMs ?? null)
    : a.scene === b.scene && a.seconds === b.seconds;
}

export function validateRundown(value, show) {
  if (!value || !Array.isArray(value.steps) || value.steps.length > 40) throw new Error('ลำดับรายการต้องมีไม่เกิน 40 ขั้น');
  const clips = new Set(show.waitingClips.map(({ file }) => file));
  const steps = value.steps.map((step, index) => {
    if (step?.type === 'clip' && clips.has(step.file)) {
      const startMs = step.startMs ?? 0;
      const endMs = step.endMs ?? null;
      if (!Number.isSafeInteger(startMs) || startMs < 0
        || (endMs !== null && (!Number.isSafeInteger(endMs) || endMs <= startMs))) {
        throw new Error('ขั้นที่ ' + (index + 1) + ' · เวลาจบต้องอยู่หลังเวลาเริ่ม');
      }
      return { type: 'clip', file: step.file, ...(startMs ? { startMs } : {}), ...(endMs !== null ? { endMs } : {}) };
    }
    if (step?.type === 'scene' && sceneById(step.scene) && Number.isInteger(step.seconds)
      && step.seconds >= 0 && step.seconds <= 3600 && (step.seconds > 0 || index === value.steps.length - 1)) {
      return { type: 'scene', scene: step.scene, seconds: step.seconds };
    }
    throw new Error('เลือกฉากหรือคลิปและตรวจเวลาในขั้นที่ ' + (index + 1) + ' · ตั้ง 0 ได้เฉพาะขั้นสุดท้าย');
  });
  return { test: value.test === true, steps };
}

export class Rundown {
  constructor(live) {
    this.live = live;
    this.run = null;
    this.busy = false;
  }

  get active() { return RUNNING.has(this.run?.status); }

  snapshot() {
    const r = this.run;
    return r ? {
      status: r.status, mode: r.mode, index: r.index, deadline: r.deadline,
      remainingMs: r.remainingMs, error: r.error, entered: r.entered, busy: this.busy
    } : null;
  }

  changed() { this.live.hub.changed(); }

  valid(run) {
    const { state, obs } = this.live;
    return this.run === run && this.active && obs.status.connected && obs.config === run.connection
      && state.installed && !this.live.collectionChanging && !state.safe?.active && !this.live.safeChange && (run.mode === 'live'
        ? state.stream.active
        : !state.stream.active && !this.live.streamStarting && state.rehearsal === run.rehearsal);
  }

  restoreCountdown(run) {
    const countdown = run.countdown;
    run.countdown = null;
    if (countdown && this.live.state.countdown === countdown) this.live.set({ countdown: run.previousCountdown });
  }

  stop(note = '') {
    if (!this.active) return;
    const run = this.run;
    run.status = 'stopped';
    run.error = note;
    this.live.booth.cancelPending();
    this.restoreCountdown(run);
    this.changed();
  }

  programChanged(name) {
    const run = this.run;
    if (!this.active || this.busy || !run.entered) return;
    const expected = run.clip?.deck.obs ?? sceneById(run.steps[run.index].scene)?.obs;
    if (expected && name !== expected) this.stop('เปลี่ยนฉากจาก OBS · คืนการควบคุมแล้ว');
  }

  async start(mode) {
    const { live } = this;
    if (this.active || this.busy) throw new Error('มีลำดับรายการกำลังทำงานอยู่');
    if (!['live', 'rehearsal'].includes(mode)) throw new Error('เลือกว่าจะรันจริงหรือซ้อม');
    if (!live.state.installed || !live.obs.status.connected || live.state.install.running || live.state.safe.active
      || live.programChange || live.safeChange || live.autoRehearsal || live.booth.busy || live.booth.current
      || live.replay?.busy || live.replay?.playing) {
      throw new Error('เชื่อมต่อ OBS ติดตั้งฉาก และออกจาก Safe ก่อนเริ่ม');
    }
    const { steps } = validateRundown(live.store.show.rundown, live.store.show);
    if (!steps.length) throw new Error('เพิ่มอย่างน้อยหนึ่งขั้นก่อนรัน');
    if (!live.state.waitingInstalled && steps.some(({ scene }) => scene === 'waiting')) throw new Error('ติดตั้งฉาก Waiting ก่อนรัน');
    this.busy = true;
    try {
      const { outputActive } = await live.obs.call('GetStreamStatus');
      if (mode === 'live' && (!outputActive || !live.state.stream.active)) throw new Error('เริ่มสตรีมใน OBS หรือแผงควบคุมก่อนกดรันรายการ');
      if (mode === 'rehearsal') {
        if (outputActive || live.streamStarting) throw new Error('หยุดสตรีมก่อนซ้อมลำดับรายการ');
        if (!live.state.rehearsal) await live.outputAction({ type: 'rehearsalStart' });
      }
      if (live.state.safe.active || live.safeChange) throw new Error('เปิด Safe ระหว่างเริ่มลำดับรายการ · คืนการควบคุมแล้ว');
      this.run = {
        mode, steps, status: 'running', index: 0, entered: false, deadline: 0,
        rehearsal: live.state.rehearsal, connection: live.obs.config, previousCountdown: live.state.countdown
      };
    } finally {
      this.busy = false;
      this.changed();
    }
    void this.tick();
  }

  advance(run) {
    this.restoreCountdown(run);
    run.entered = false;
    run.deadline = 0;
    run.remainingMs = null;
    run.error = '';
    run.clip = null;
    run.finishing = false;
    if (run.index + 1 === run.steps.length) run.status = 'complete';
    else run.index++;
  }

  async control(command) {
    if (command === 'stop') return this.stop();
    const run = this.run;
    if (!this.active || this.busy) throw new Error('รอให้ OBS เปลี่ยนขั้นให้เสร็จก่อน');
    if (!this.valid(run)) return this.stop('สถานะ OBS หรือสตรีมเปลี่ยน');
    this.busy = true;
    try {
      const { scene, seconds } = run.steps[run.index];
      if (command === 'pause' && run.status === 'running' && run.entered) {
        if (run.clip) await this.mediaCommand(run, 'PAUSE');
        if (scene) {
          run.remainingMs = Math.max(0, run.deadline - Date.now());
          if (run.countdown) this.setCountdown(run, { endsAt: null, remainingMs: run.remainingMs, durationMs: seconds * 1000 });
        }
        if (this.valid(run)) run.status = 'paused';
      } else if (command === 'resume' && run.status === 'paused') {
        if (run.clip) {
          await this.mediaCommand(run, 'PLAY');
          run.movedAt = Date.now();
        } else {
          run.deadline = Date.now() + run.remainingMs;
          if (run.countdown) this.setCountdown(run, { endsAt: run.deadline, durationMs: seconds * 1000 });
        }
        if (this.valid(run)) run.status = 'running';
      } else if (command === 'skip' && (run.entered || run.status !== 'running')) {
        const current = this.live.booth.current;
        const outgoing = run.clip ?? (current?.mode === 'script' ? current : null);
        if (outgoing && run.index + 1 === run.steps.length) {
          run.clip = outgoing;
          run.finishing = true;
        }
        else this.advance(run);
        if (run.status !== 'complete') run.status = 'running';
      } else if (run.status === 'failed' && command === 'retry') {
        const pending = run.prefetch;
        run.prefetch = null;
        await pending?.done;
        if (!this.valid(run)) return;
        this.restoreCountdown(run);
        if (!run.finishing) {
          run.entered = false;
          run.clip = null;
        }
        run.error = '';
        run.status = 'running';
      } else {
        throw new Error('คำสั่งนี้ใช้ไม่ได้กับขั้นปัจจุบัน');
      }
    } finally {
      this.busy = false;
      this.changed();
    }
    void this.tick();
  }

  startPrefetch(run) {
    const next = run.steps[run.index + 1];
    if (next?.type !== 'clip' || !this.live.booth.prepareScript) return;
    const guard = () => {
      if (!this.valid(run)) throw new Error('คืนการควบคุมให้คนคุมแล้ว');
    };
    const prefetch = { index: run.index + 1 };
    run.prefetch = prefetch;
    prefetch.done = this.live.booth.prepareScript(next, guard).then(
      prepared => { prefetch.prepared = prepared; },
      error => { prefetch.error = error; }
    );
  }

  /** Replace the upcoming steps (strictly after the active step) while running, without disturbing what is on air. */
  async updateQueue(upcoming, expectedIndex) {
    const run = this.run;
    if (!this.active) throw new Error('ลำดับรายการไม่ได้กำลังรันอยู่');
    if (this.busy) throw new Error('รอให้ OBS เปลี่ยนขั้นให้เสร็จก่อน');
    if (run.finishing) throw new Error('กำลังจบคลิปสุดท้ายของลำดับรายการ');
    if (!this.valid(run)) {
      this.stop('สถานะ OBS หรือสตรีมเปลี่ยน');
      throw new Error('สถานะ OBS หรือสตรีมเปลี่ยน · คืนการควบคุมแล้ว');
    }
    if (expectedIndex != null && expectedIndex !== run.index) {
      throw Object.assign(new Error('ขั้นปัจจุบันเปลี่ยนไปแล้ว · ตรวจคิวถัดไปอีกครั้งแล้วกดอัปเดต'), { statusCode: 409 });
    }
    if (!Array.isArray(upcoming)) throw new Error('คิวถัดไปไม่ถูกต้อง');
    const { live } = this;
    const frozen = run.steps.slice(0, run.index + 1);
    const nextPlan = validateRundown(
      { test: live.store.show.rundown?.test === true, steps: [...frozen, ...upcoming] },
      live.store.show
    );
    if (!live.state.waitingInstalled && upcoming.some(({ scene }) => scene === 'waiting')) {
      throw new Error('ติดตั้งฉาก Waiting ก่อนใช้ในลำดับรายการ');
    }
    const oldNext = run.steps[run.index + 1];
    const newNext = nextPlan.steps[run.index + 1];
    const nextChanged = !sameStep(oldNext, newNext);
    const previous = live.store.show.rundown;
    live.store.show.rundown = nextPlan;
    try {
      live.showSaved?.();
    } catch (error) {
      live.store.show.rundown = previous;
      throw error;
    }
    run.steps = nextPlan.steps;
    if (!nextChanged) {
      this.changed();
      return;
    }
    this.busy = true;
    try {
      const oldPrefetch = run.prefetch;
      if (oldPrefetch) {
        run.prefetch = null;
        live.booth.cancelPending();
        await oldPrefetch.done?.catch(() => {});
        const deck = oldPrefetch.prepared?.deck;
        if (deck && live.booth.current?.deck !== deck && !live.booth.busy && live.booth.stopDeck) {
          await live.booth.stopDeck(deck);
        }
      }
      if (this.valid(run) && run.entered && run.clip && live.booth.current === run.clip) {
        this.startPrefetch(run);
      }
    } finally {
      this.busy = false;
      this.changed();
    }
  }

  /** A rundown that ends on a clip would leave its last frame on air with the mics muted: go back like a played clip does. */
  async finishClip(run) {
    run.finishing = true;
    const { booth } = this.live;
    if (booth.current === run.clip) await booth.returnFrom(run.clip);
    else if (!booth.current) {
      await booth.cleanup;
      if (booth.mutes.size) await booth.restoreMics();
    }
    if (booth.mutes.size) throw new Error('คืนเสียงไมค์จากคลิปสุดท้ายไม่ได้ · ลองอีกครั้ง');
    if (this.valid(run)) this.advance(run);
  }

  async mediaCommand(run, name) {
    await this.live.obs.call('TriggerMediaInputAction', { inputName: run.clip.deck.input, mediaAction: MEDIA + name });
  }

  setCountdown(run, countdown) {
    run.countdown = countdown;
    this.live.set({ countdown });
  }

  async enter(run, step) {
    const { live } = this;
    const guard = () => {
      if (!this.valid(run)) throw new Error('คืนการควบคุมให้คนคุมแล้ว');
    };
    if (step.type === 'scene') {
      await live.switchProgram(step.scene, guard);
      guard();
      await live.booth.cleanup;
      if (live.booth.mutes.size && !live.booth.current) throw new Error('คืนเสียงไมค์ไม่ได้');
      guard();
      if (!step.seconds) return this.advance(run);
      run.deadline = Date.now() + step.seconds * 1000;
      if (['waiting', 'starting', 'brb'].includes(step.scene)) {
        this.setCountdown(run, { endsAt: run.deadline, durationMs: step.seconds * 1000 });
      }
    } else {
      const prefetch = run.prefetch?.index === run.index ? run.prefetch : null;
      run.prefetch = null;
      if (prefetch) await prefetch.done;
      guard();
      if (prefetch?.error) throw prefetch.error;
      await live.booth.start('script', step.file, false, guard, { ...step, prepared: prefetch?.prepared });
      guard();
      if (live.booth.current?.clip.file !== step.file) throw new Error('OBS ยังไม่ยืนยันคลิปบนจอ');
      run.clip = live.booth.current;
      run.cursor = Math.max(run.clip.cursor || 0, step.startMs || 0);
      run.endMs = run.clip.duration || step.endMs || 0;
      run.clip.duration = Math.max(0, run.endMs - (step.startMs || 0));
      run.remainingMs = run.endMs > 0 ? Math.max(0, run.endMs - run.cursor) : null;
      run.movedAt = Date.now();
      run.kicked = false;
      this.startPrefetch(run);
    }
    run.entered = true;
  }

  async checkClip(run) {
    const { live } = this;
    const { mediaState, mediaCursor, mediaDuration } = await live.booth.status(run.clip.deck);
    if (!this.valid(run) || run.status !== 'running') return;
    const step = run.steps[run.index];
    if (!run.endMs && mediaDuration > 0) {
      run.endMs = step.endMs ?? mediaDuration;
      run.clip.duration = Math.max(0, run.endMs - (step.startMs || 0));
    }
    if (mediaCursor > run.cursor) {
      run.cursor = mediaCursor;
      run.movedAt = Date.now();
    }
    if (run.endMs > 0) run.remainingMs = Math.max(0, run.endMs - run.cursor);
    if (mediaState === 'OBS_MEDIA_STATE_ERROR') throw new Error('OBS เปิดคลิปนี้ไม่ได้');
    const ended = mediaState === 'OBS_MEDIA_STATE_ENDED' && (run.cursor > 0 || mediaDuration > 0);
    const reachedOut = step.endMs != null && run.remainingMs === 0;
    const readyForFade = run.prefetch?.prepared && run.remainingMs != null && run.remainingMs <= SCRIPT_FADE_MS;
    if (ended || reachedOut || readyForFade) {
      const outgoing = run.clip;
      if (reachedOut && !ended) await this.mediaCommand(run, 'PAUSE');
      if (!this.valid(run)) return;
      if (run.index + 1 === run.steps.length) return this.finishClip(run);
      this.advance(run);
      if (run.status === 'running' && run.steps[run.index].type === 'clip' && run.prefetch) {
        try {
          await this.enter(run, run.steps[run.index]);
        } catch (error) {
          if (step.endMs != null && !reachedOut && this.valid(run) && live.booth.current === outgoing) {
            await live.obs.call('TriggerMediaInputAction', { inputName: outgoing.deck.input, mediaAction: MEDIA + 'PAUSE' }).catch(() => {});
          }
          throw error;
        }
      }
      return;
    }
    const idle = Date.now() - run.movedAt;
    if (!run.kicked && !step.startMs && run.cursor < 1000 && idle >= 1500) {
      run.kicked = true;
      await this.mediaCommand(run, 'RESTART');
    } else if (idle >= 9000) {
      throw new Error('คลิปหยุดหรือภาพค้างใน OBS');
    }
  }

  async tick() {
    const run = this.run;
    if (!this.active) return;
    if (!this.valid(run)) return this.stop('สถานะ OBS หรือสตรีมเปลี่ยน · คืนการควบคุมแล้ว');
    if (this.busy || run.status !== 'running') return;
    const { status, index, entered, remainingMs } = run;
    this.busy = true;
    try {
      const step = run.steps[run.index];
      if (run.finishing) await this.finishClip(run);
      else if (!run.entered) await this.enter(run, step);
      else if (run.clip) {
        if (this.live.booth.current !== run.clip) return this.stop('เปลี่ยนฉากจาก OBS · คืนการควบคุมแล้ว');
        await this.checkClip(run);
      } else if (this.live.state.programName !== sceneById(step.scene).obs) {
        return this.stop('เปลี่ยนฉากจาก OBS · คืนการควบคุมแล้ว');
      } else if (Date.now() >= run.deadline) this.advance(run);
    } catch (error) {
      if (this.valid(run)) {
        run.status = 'failed';
        run.error = error.message;
      }
    } finally {
      this.busy = false;
      if (run.status !== status || run.index !== index || run.entered !== entered
        || Math.ceil((run.remainingMs ?? -1000) / 1000) !== Math.ceil((remainingMs ?? -1000) / 1000)) {
        this.changed();
      }
    }
  }
}
