// The live controller: owns runtime state, turns panel actions into OBS
// requests, and mirrors OBS events back into state for every client.
import fs from 'node:fs';
import path from 'node:path';
import { BOOTH_DECKS, BOOTH_OVERLAY, BOOTH_SCREEN, PRES_CAM_SCENE, REPLAY_SCENE, SCENES, SRC, canvasFor, normalizeFormat, sceneById, sceneByObsName } from './scenes.js';
import { CIRCLE_MASK_MATTE, Installer } from './installer.js';
import { DEVICE_KINDS } from './devices.js';
import { SCENE_AUDIO_FADE_MS, SceneAudioFade } from './scene-audio.js';
import { newId, presetMedia, removePartnerLogo, SCENE_MUSIC_DIR } from './store.js';
import { sceneMusicTracks, sharedMusicTrack } from './scene-music.js';
import { isLocalHost } from './net.js';
import { BoothPlayback } from './booth.js';
import { startAutoRehearsal } from './rehearsal.js';
import { Rundown, validateRundown } from './rundown.js';
import { LiveChat } from './live-chat.js';
import { ReplayController } from './replay.js';
import { LiveDevices } from './live-devices.js';
import { WAITING_AUDIO, customSceneId } from './live-sync.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WIPE_COVER_MS = 450; // after full cover, with room for the browser's next frame
const WIPE_DURATION_MS = 1000; // keep in sync with overlay.css
const WIPE_RENDER_MARGIN_MS = 50;
const WIPE_AUDIO_OVERLAP_MS = 220;
const WAITING_PREROLL_MS = 125;
const WAITING_AUDIO_PREROLL_MS = 250;
const WAITING_FADE_DELAY_MS = 90; // OBS activates the Browser Source's audio after the native fade starts.
const WAITING_SCENE = sceneById('waiting').obs;
const MIXER_COLORS = new Set(['blue', 'teal', 'amber', 'violet', 'rose', 'slate']);
const MONITOR_TYPES = new Set(['OBS_MONITORING_TYPE_NONE', 'OBS_MONITORING_TYPE_MONITOR_ONLY', 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT']);

export class Live extends LiveDevices {
  constructor({ store, obs, hub, urls }) {
    super();
    this.store = store;
    this.obs = obs;
    this.hub = hub;
    this.urls = urls; // { overlay(sceneId), transition }
    this.installer = new Installer(obs, (id) => this.isManualScene(id), {
      isRemote: () => !isLocalHost(store.station.obs.host),
      maskUrl: (canvas, cam) => urls.circleMask?.(canvas, cam) || '',
      format: () => store.show.format || '16:9'
    });
    this.sceneAudio = new SceneAudioFade(obs);
    this.booth = new BoothPlayback(this);
    this.rundown = new Rundown(this);
    this.chat = new LiveChat({ onChange: () => this.hub.changed() });
    this.replay = new ReplayController(this);
    this.globalAudio = new Set();
    this.state = {
      obs: obs.status,
      installed: false,
      waitingInstalled: false,
      collection: null,
      customScenes: [],
      sceneSources: [],
      program: null, // scene id or null
      programName: null,
      preview: null,
      previewName: null,
      studio: false,
      stream: { active: false, timecode: '' },
      record: { active: false, timecode: '' },
      rehearsal: null,
      rehearsalRun: null,
      musicWarning: '',
      stats: { fps: 0, cpu: 0, drop: 0 },
      audio: [], // [{name, label, muted, volumeDb, monitorType}]
      safe: { active: false, prevScene: null, prevMutes: {} },
      lowerThird: { speakerId: null, until: 0 },
      comment: null, // { name, text, at } viewer comment on screen until hidden
      recentComments: [], // last few shown, so the panel can put one back up quickly
      countdown: { endsAt: null },
      waitingPlayback: null,
      boothScreen: { on: false, muted: false }, // venue screen looping clips apart from Program
      down: [], // camera ids with no picture
      cameraConfigured: [],
      cameraFrames: {},
      cameraOnAir: {},
      speaking: [], // speaker ids whose linked mic is live (devices.js speakingNow)
      install: { running: false, log: [] }
    };
    this.levels = {};
    this.levelsDirty = false;
    this.heard = {};
    this.ltTimer = null;
    this.sceneRefresh = 0;
    this.audioRefresh = 0;
    this.events = { scene: 0, stream: 0, record: 0 };
    this.programChange = null;
    this.wipeUntil = 0;
    this.pollTick = 0;
    this.deviceChange = null;

    obs.on('status', (s) => this.set({ obs: s }));
    obs.on('connected', async () => {
      await this.refreshAll().catch((e) => console.warn('[obs] refresh', e.message));
      await this.restoreVideoLayout();
      await this.booth.recover();
      await this.replay.refresh().catch(() => {});
      await this.sceneAudio.recover(this.state.audio.map((channel) => channel.name));
      await this.boothScreenAudio().catch(() => {});
      await this.queueDevices(() => this.syncSceneMusic());
      await this.clearMissingMedia();
      // Once per app start: reload overlay pages so OBS runs this version's code.
      if (!this.overlaysReloaded && this.state.installed) {
        try {
          await this.reloadOverlays();
          this.overlaysReloaded = true;
        } catch (e) {
          console.warn('[obs] overlay refresh', e.message);
        }
      }
      // Once per app start: bring OBS up to the saved device lists (new mic filters after an upgrade, etc.).
      if (!this.devicesSynced && this.state.installed && !this.state.stream.active && !this.state.record.active) {
        try {
          this.devicesSynced = await this.applyDevices();
        } catch (e) {
          console.warn('[obs] device sync', e.message);
        }
      }
    });
    obs.on('disconnected', () => {
      this.sharedMusicReady = false;
      this.installer.kinds = null;
      this.rundown.stop('OBS ขาดการเชื่อมต่อ · คืนการควบคุมแล้ว');
      this.booth.cancelPending();
      this.booth.current = null;
      this.replay.reset();
      this._currentTransition = this._transitions = null;
      this.collectionChanging = false;
      this.sceneRefresh++;
      this.audioRefresh++;
      this.events.stream++;
      this.events.record++;
      this.streamStarting = this.recordStarting = false;
      this.levels = {};
      this.set({ installed: false, waitingInstalled: false, customScenes: [], sceneSources: [], audio: [], speaking: [], down: [], cameraConfigured: [], cameraFrames: {}, cameraOnAir: {}, stream: { active: false, timecode: '' }, record: { active: false, timecode: '' } });
    });
    obs.on('event', (type, data) => {
      if (type === 'CurrentSceneTransitionChanged') this._currentTransition = null;
      if (type === 'SceneTransitionCreated' || type === 'SceneTransitionRemoved') this._transitions = null;
      this.onObsEvent(type, data);
    });

    setInterval(() => this.poll(), 1000);
    setInterval(() => {
      const run = this.rundown.run;
      if (run?.status === 'running' && (run.steps[run.index]?.type === 'clip' || !run.entered)) void this.rundown.tick();
    }, 120);
    setInterval(() => {
      if (!this.levelsDirty) return;
      this.levelsDirty = false;
      this.hub.send('levels', this.levels, 'panel');
    }, 100);
  }

  set(patch) {
    const program = this.state.program;
    Object.assign(this.state, patch);
    if (patch.stream?.active) this.state.rehearsal = null;
    this.hub.changed();
    if (program !== this.state.program) void this.syncSharedMusicPlayback();
  }

  sceneId(name, customScenes = this.state.customScenes) {
    if (name === REPLAY_SCENE.obs) return REPLAY_SCENE.id;
    return sceneByObsName(name)?.id ?? BOOTH_DECKS.find((deck) => deck.obs === name)?.id
      ?? customScenes?.find((scene) => scene.obs === name)?.id ?? null;
  }

  sceneTarget(id) {
    return sceneById(id) ?? this.state.customScenes?.find((scene) => scene.id === id);
  }

  isManualScene(id) {
    return this.store.station?.manualScenes?.includes(id) === true;
  }

  /** Public snapshot for clients. Never includes passwords or tokens. */
  snapshot(role) {
    const { show, station } = this.store;
    if (role === 'overlay') {
      const { program, preview, studio, lowerThird, comment, countdown, waitingPlayback, audio } = this.state;
      const partners = show.partners.map(({ id, name, tier, on, logo, mock }) => ({ id, name, tier, on, logo, ...(mock ? { mock: true } : {}) }));
      const waitingClipAudio = audio.some((channel) => channel.name === WAITING_AUDIO && !channel.muted);
      const waitingClips = show.waitingClips?.filter((clip) => clip.waiting !== false);
      const library = new Set(show.waitingClips?.map((clip) => clip.file));
      const boothScreen = { on: !!this.state.boothScreen?.on, sound: !!(station.boothMonitor && !this.state.boothScreen?.muted), clips: (show.booth?.loop || []).filter((file) => library.has(file)) };
      const layout = this.layout();
      if (this.presentationCover) layout.pres = 'split';
      const { down, cameraFrames, cameraOnAir, speaking } = this.state;
      return { show: { ...show, waitingClips, partners }, live: { program, preview, studio, lowerThird, comment, countdown, waitingClipAudio, waitingPlayback, down, cameraFrames, cameraOnAir, cameraRecovering: !!this.cameraNeedsRestore, presentationCover: this.presentationCover?.id ?? null, speaking, layout, manualScenes: station.manualScenes || [], booth: this.booth?.onAir() ?? null, boothScreen, replay: this.replay?.onAir() ?? null } };
    }
    const mixer = new Map(station.mixerChannels.map((channel) => [channel.input, channel]));
    const audio = this.state.audio.map((channel) => {
      const custom = mixer.get(channel.name);
      return { ...channel, alias: custom?.alias || '', color: custom?.color || '', hidden: !!custom?.hidden };
    });
    const { customScenes = [], ...state } = this.state;
    return {
      show,
      live: { ...state, sharedMusic: !!sharedMusicTrack(show.sceneMusic), videoRecovering: !!(this.cameraNeedsRestore || this.screenNeedsRestore || this.presentationNeedsRestore), audio, layout: this.layout(), booth: this.booth?.snapshot(), rundown: this.rundown?.snapshot(), chat: this.chat?.snapshot(), replay: this.replay?.snapshot() },
      limits: Object.fromEntries(Object.entries(DEVICE_KINDS).map(([k, v]) => [k, v.max])),
      scenes: [
        ...SCENES.map(({ id, th, en }) => ({ id, th, en, manual: this.isManualScene(id) })),
        ...customScenes.map(({ id, obs }) => ({ id, th: obs, custom: true }))
      ],
      station: {
        obs: { host: station.obs.host, port: station.obs.port, hasPassword: !!station.obs.password },
        devices: station.devices,
        boothMonitor: !!station.boothMonitor,
        httpPort: station.httpPort,
        music: this.store.musicFile()?.split(/[\\/]/).pop() || null,
        presets: this.store.listPresets?.() || [],
        chat: { hasYtKey: !!station.chat?.ytApiKey, hasFbToken: !!station.chat?.fbToken }
      }
    };
  }

  // ---------- helpers ----------

  async transitionByKind(kind) {
    // Cached: asking OBS for the list on every switch added a round trip to each press.
    if (!this._transitions || !this._transitions[kind]) {
      const { transitions } = await this.obs.call('GetSceneTransitionList');
      this._transitions = Object.fromEntries(transitions.map((t) => [t.transitionKind, t.transitionName]));
    }
    return this._transitions[kind];
  }

  async useTransition(kind, durationMs) {
    const name = await this.transitionByKind(kind);
    if (!name) return false;
    if (this._currentTransition === name && !durationMs) return true;
    await this.obs.call('SetCurrentSceneTransition', { transitionName: name }).catch((e) => { this._transitions = null; throw e; });
    this._currentTransition = name;
    if (durationMs) await this.obs.call('SetCurrentSceneTransitionDuration', { transitionDuration: durationMs }).catch(() => {});
    return true;
  }

  changeProgram(change) {
    const pending = (this.programChange || Promise.resolve()).catch(() => {}).then(async () => {
      const remaining = this.wipeUntil - Date.now();
      if (remaining > 0) await sleep(remaining);
      return change();
    });
    this.programChange = pending;
    return pending.finally(() => {
      if (this.programChange === pending) this.programChange = null;
    });
  }

  /** Play the Logo Wipe; with `cover` resolve once it fully covers the picture. */
  // Booth screen sound plays on the booth speakers only (audio monitoring), never in the stream mix.
  async boothScreenAudio() {
    if (!(await this.installer.inputNames()).has(BOOTH_SCREEN.input)) return;
    // No mixer track at all: even if OBS reports "Monitor and Output", nothing reaches stream or recording.
    await this.obs.call('SetInputAudioTracks', { inputName: BOOTH_SCREEN.input, inputAudioTracks: { 1: false, 2: false, 3: false, 4: false, 5: false, 6: false } });
    const on = !!this.store.station.boothMonitor && !this.state.boothScreen.muted;
    await this.obs.call('SetInputAudioMonitorType', { inputName: BOOTH_SCREEN.input, monitorType: on ? 'OBS_MONITORING_TYPE_MONITOR_ONLY' : 'OBS_MONITORING_TYPE_NONE' });
    await this.obs.call('SetInputMute', { inputName: BOOTH_SCREEN.input, inputMuted: !on });
  }

  async startWipe(cover = true) {
    const at = Date.now();
    this.wipeUntil = at + WIPE_DURATION_MS + WIPE_RENDER_MARGIN_MS;
    this.hub.send('wipe', { at, duration: WIPE_DURATION_MS + WIPE_RENDER_MARGIN_MS });
    if (cover) await sleep(WIPE_COVER_MS);
  }

  /** Run the configured picture and audio transition around the Program switch. */
  async withTransition(go, from, to) {
    const { transition: selected, audioFade, waitingClips } = this.store.show;
    // Only automatically arranged scenes can guarantee the full-screen Logo Wipe source.
    const needsFade = (name) => {
      const scene = sceneByObsName(name);
      return name && (!scene || this.isManualScene(scene.id));
    };
    const transition = selected === 'wipe' && [from, to].some(needsFade) ? 'fade' : selected;
    const wipe = transition === 'wipe';
    const fadeMs = transition === 'fade' ? SCENE_AUDIO_FADE_MS : wipe && audioFade ? WIPE_AUDIO_OVERLAP_MS : 0;
    const overlap = fadeMs > 0 && await this.useTransition('fade_transition', fadeMs);
    if (!overlap) await this.useTransition('cut_transition');

    const enteringWaiting = to === WAITING_SCENE && from !== WAITING_SCENE;
    const leavingWaiting = from === WAITING_SCENE && to !== WAITING_SCENE;
    // Native Fade blends Program audio, but not direct monitoring or late Browser Source audio.
    const fadeWaiting = transition === 'fade' && enteringWaiting;
    const targets = audioFade || fadeWaiting
      ? new Set(this.state.audio.filter(({ name, monitorType }) => !this.globalAudio.has(name) && (
        (fadeWaiting && name === WAITING_AUDIO) || (audioFade && (!overlap || (monitorType && monitorType !== 'OBS_MONITORING_TYPE_NONE')))
      )).map(({ name }) => name))
      : null;
    const plan = targets?.size ? await this.sceneAudio.plan(from, to, targets) : null;
    const cueWaiting = (audioFade || overlap) && waitingClips?.some((clip) => clip.waiting !== false) && (enteringWaiting || leavingWaiting);
    let prerollStarted = cueWaiting && enteringWaiting ? Date.now() : null;
    try {
      if (prerollStarted) this.set({ waitingPlayback: 'preroll' });
      const incoming = plan?.incoming.length ? await this.sceneAudio.prime(plan.incoming) : [];
      const outgoing = plan?.outgoing ?? [];
      const waitingChannel = this.state.audio?.find(({ name }) => name === WAITING_AUDIO);
      const waitingMonitor = waitingChannel?.monitorType;
      if (prerollStarted && (incoming.includes(WAITING_AUDIO) || waitingMonitor === 'OBS_MONITORING_TYPE_NONE')) {
        this.set({ waitingPlayback: 'handover' });
        prerollStarted = Date.now();
      }
      if (wipe) {
        this.startWipe(false);
        if (!overlap && outgoing.length) {
          await sleep(WIPE_COVER_MS - SCENE_AUDIO_FADE_MS);
          await this.sceneAudio.ramp(outgoing, false);
        } else await sleep(WIPE_COVER_MS);
      } else if (!overlap && outgoing.length) await this.sceneAudio.ramp(outgoing, false);

      if (prerollStarted) {
        const preroll = waitingChannel && !waitingChannel.muted ? WAITING_AUDIO_PREROLL_MS : WAITING_PREROLL_MS;
        const remaining = preroll - (Date.now() - prerollStarted);
        if (remaining > 0) await sleep(remaining);
      }
      if (cueWaiting) this.set({ waitingPlayback: 'handover' });
      if (overlap) {
        const delayWaiting = fadeWaiting && incoming.includes(WAITING_AUDIO);
        const otherIncoming = delayWaiting ? incoming.filter((name) => name !== WAITING_AUDIO) : incoming;
        const [switchResult] = await Promise.allSettled([
          go(), sleep(fadeMs + 40),
          outgoing.length ? this.sceneAudio.ramp(outgoing, false, fadeMs) : null,
          otherIncoming.length ? this.sceneAudio.ramp(otherIncoming, true, fadeMs) : null,
          delayWaiting ? sleep(WAITING_FADE_DELAY_MS).then(() => this.sceneAudio.ramp([WAITING_AUDIO], true, fadeMs)) : null
        ]);
        if (switchResult.status === 'rejected') throw switchResult.reason;
      } else {
        await go();
        if (incoming.length) await this.sceneAudio.ramp(incoming, true);
      }
    } finally {
      if (cueWaiting) this.set({ waitingPlayback: null });
      // Clear the outgoing Browser Source playback before putting its monitor trim back at unity.
      if (cueWaiting && leavingWaiting && plan?.outgoing.includes(WAITING_AUDIO)) await sleep(90);
      if (plan) {
        const all = [...plan.outgoing, ...plan.incoming];
        const done = await this.sceneAudio.levels(all, 0);
        if (Array.isArray(done)) {
          const missed = all.filter((name) => !done.includes(name));
          if (missed.length) await this.sceneAudio.recover(missed).catch(() => {});
        }
      }
      if (wipe && overlap) await this.useTransition('cut_transition').catch(() => {});
    }
  }

  switchProgram(id, guard) {
    return this.changeProgram(async () => {
      const s = this.sceneTarget(id);
      if (!s) throw new Error('ไม่พบฉากนี้ใน OBS');
      if (this.restoringScene === id) throw new Error('รอคืนเลย์เอาต์ของฉากนี้ให้เสร็จก่อน');
      const current = async () => (await this.obs.call('GetCurrentProgramScene')).currentProgramSceneName;
      const from = await current();
      if (from === s.obs) {
        if (this.state.programName !== s.obs) this.set({ program: id, programName: s.obs });
        return;
      }
      const go = () => {
        guard?.();
        return this.obs.call('SetCurrentProgramScene', { sceneName: s.obs });
      };
      await this.withTransition(go, from, s.obs);
      // Confirm after the handover so OBS never receives a second cut during its fade.
      if (this.state.programName !== s.obs) {
        if (await current() !== s.obs) {
          await go();
          if (this.state.programName !== s.obs && await current() !== s.obs) throw new Error('OBS ยังไม่ยืนยันการสลับฉาก');
        }
        if (this.state.programName !== s.obs) this.set({ program: id, programName: s.obs });
      }
    });
  }

  showSaved() {
    this.store.saveShow();
    this.hub.changed();
  }

  /** Template or Show Package import: only while nothing is on air or being built. */
  assertCanReplaceShow(what) {
    if (this.rundown?.active || this.rundown?.busy) throw Object.assign(new Error('หยุดลำดับรายการก่อนเปลี่ยนข้อมูล'), { statusCode: 409 });
    if (this.autoRehearsal) throw Object.assign(new Error('หยุดซ้อมอัตโนมัติก่อนเปลี่ยน Show Package'), { statusCode: 409 });
    if (this.state.stream.active || this.state.record.active || this.state.install.running || this.deviceChange || this.booth?.busy || this.booth?.current || this.replay?.busy || this.replay?.playing) {
      throw Object.assign(new Error(`${what}ได้เมื่อไม่ได้ไลฟ์ อัดวิดีโอ เล่นคลิป หรือติดตั้ง Scene`), { statusCode: 409 });
    }
  }

  async applyFormatToObs(format = this.store.show.format) {
    if (!this.state.installed || !this.obs.status.connected) return;
    const target = normalizeFormat(format);
    const canvas = canvasFor(target);
    await this.queueDevices(async () => {
      await this.obs.call('SetVideoSettings', {
        baseWidth: canvas.w, baseHeight: canvas.h,
        outputWidth: canvas.w, outputHeight: canvas.h,
        fpsNumerator: 30, fpsDenominator: 1
      });
      await this.installer.configureScenes(this.installContext(), SCENES, true);
    });
  }

  async showReplaced() {
    if (this.rundown) this.rundown.run = null;
    clearTimeout(this.ltTimer);
    this.set({ lowerThird: { speakerId: null, until: 0 }, countdown: { endsAt: null } });
    if (this.state.installed && this.obs.status.connected) {
      const currentVideo = await this.obs.call('GetVideoSettings').catch(() => null);
      const want = canvasFor(this.store.show.format);
      if (currentVideo && (currentVideo.baseWidth !== want.w || currentVideo.baseHeight !== want.h)) {
        await this.applyFormatToObs(this.store.show.format).catch((e) => console.warn('[obs] format sync', e.message));
      } else {
        await this.applyDevices();
      }
      await this.queueDevices(() => this.syncSceneMusic());
      return;
    }
    await this.applyDevices();
    await this.queueDevices(() => this.syncSceneMusic());
  }

  sceneMusicContext() {
    const tracks = sceneMusicTracks(this.store.show.sceneMusic);
    const local = isLocalHost(this.store.station.obs.host);
    const sceneMusic = Object.fromEntries(Object.entries(tracks).map(([slot, track]) => {
      const file = track && path.join(SCENE_MUSIC_DIR, track.file);
      return [slot, file && fs.existsSync(file) ? (local ? file : this.urls.music(track.file)) : null];
    }));
    return { musicFile: this.store.musicFile(), sceneMusic, sharedMusicFile: sharedMusicTrack(tracks) ? sceneMusic.waiting : null };
  }

  async syncSceneMusic() {
    if (!this.state.installed || !this.obs.status.connected || this.collectionChanging || this.state.install.running) return;
    try {
      const context = this.sceneMusicContext();
      this.sharedMusicReady = false;
      await this.sharedMusicWork;
      await this.installer.syncSceneMusic(context);
      this.sharedMusicReady = !!context.sharedMusicFile;
      this.set({ musicWarning: '' });
      await this.syncSharedMusicPlayback();
      await this.refreshAudio();
    } catch (error) {
      this.set({ musicWarning: error.message });
    }
  }

  setSceneMusic(slots, track, targetShow) {
    return this.queueDevices(async () => {
      if (this.store.show !== targetShow) throw new Error('ข้อมูลรายการเปลี่ยนแล้ว · เลือกเพลงอีกครั้ง');
      if (this.state.install.running) throw new Error('รอให้ติดตั้ง Scene เสร็จก่อนเปลี่ยนเพลง');
      const previous = this.store.show.sceneMusic;
      this.store.show.sceneMusic = { ...sceneMusicTracks(previous) };
      for (const slot of slots) this.store.show.sceneMusic[slot] = track;
      try { this.showSaved(); }
      catch (error) {
        this.store.show.sceneMusic = previous;
        throw error;
      }
      await this.syncSceneMusic();
      // Replaced tracks can be GBs each: drop files no slot uses any more (OBS has moved off them above).
      const used = new Set(Object.values(sceneMusicTracks(this.store.show.sceneMusic)).filter(Boolean).map(({ file }) => file));
      const kept = presetMedia();
      for (const old of Object.values(sceneMusicTracks(previous))) {
        if (old && !used.has(old.file) && !kept.has(old.file) && !this.state.musicWarning) await fs.promises.rm(path.join(SCENE_MUSIC_DIR, old.file), { force: true }).catch(() => {});
      }
      return this.state.musicWarning;
    });
  }

  /** OBS on this machine only: its paths are on our disk. */
  async clearMissingMedia() {
    if (!this.state.installed || !isLocalHost(this.store.station.obs.host)) return;
    await this.installer.clearMissingMedia().catch((e) => console.warn('[obs] missing media', e.message));
  }

  // ---------- actions from the Control Panel ----------

  async stopRehearsalRecording(stillRehearsing) {
    const result = await this.obs.call('StopRecord');
    // OBS acknowledges StopRecord before the recording file closes.
    const deadline = Date.now() + 5000;
    while (stillRehearsing()) {
      if (!(await this.obs.call('GetRecordStatus')).outputActive) break;
      if (Date.now() >= deadline) throw new Error('OBS ยังหยุดอัดไม่เสร็จ');
      await sleep(100);
    }
    return result?.outputPath;
  }

  async outputAction(a) {
    if (this.state.install?.running) throw new Error('รอให้ติดตั้ง Scene เสร็จก่อน');
    if (this.outputChange) throw new Error('รอให้ OBS ทำคำสั่งสตรีมหรืออัดวิดีโอก่อน');
    this.outputChange = a.type;
    try {
      const rehearsal = this.state.rehearsal;
      switch (a.type) {
        case 'stream':
          if (a.on && rehearsal) throw new Error('จบซ้อมก่อนเริ่มไลฟ์');
          return await this.obs.call(a.on ? 'StartStream' : 'StopStream');
        case 'record':
          return await this.obs.call(a.on ? 'StartRecord' : 'StopRecord');
        case 'rehearsalStart': {
          if (rehearsal) return;
          if (!this.state.installed || this.collectionChanging) throw new Error('เปิด Scene collection “Iconnex Live” และติดตั้ง Scene ก่อน');
          if (this.state.safe.active || this.safeChange) throw new Error('ออกจาก Safe ก่อนเริ่มซ้อม');
          const [stream, record, program] = await Promise.all([
            this.obs.call('GetStreamStatus'), this.obs.call('GetRecordStatus'),
            this.obs.call('GetCurrentProgramScene')
          ]);
          if (stream.outputActive || record.outputActive || this.state.stream.active || this.state.record.active
            || this.streamStarting || this.recordStarting) {
            throw new Error('หยุดสตรีมและหยุดอัดก่อนเริ่มซ้อม');
          }
          if (!this.state.installed || this.collectionChanging) throw new Error('Scene collection เปลี่ยนระหว่างเริ่มซ้อม');
          if (this.state.safe.active || this.safeChange) throw new Error('ออกจาก Safe ก่อนเริ่มซ้อม');
          if (!program.currentProgramSceneName) throw new Error('OBS ยังไม่ยืนยันฉากที่ออกจอก่อนซ้อม');
          this.set({ rehearsal: { programName: program.currentProgramSceneName, startedAt: Date.now() } });
          return;
        }
        case 'rehearsalEnd': {
          if (!rehearsal) return;
          if (!this.state.installed || this.collectionChanging) throw new Error('กลับไปที่ Scene collection “Iconnex Live” เพื่อจบซ้อม');
          const stillRehearsing = async () => {
            if (this.state.rehearsal !== rehearsal) return false;
            const { outputActive } = await this.obs.call('GetStreamStatus');
            if (outputActive) this.set({ stream: { ...this.state.stream, active: true } });
            if (this.streamStarting) throw new Error('OBS กำลังเริ่มสตรีม · รอให้สถานะอัปเดต');
            return this.state.rehearsal === rehearsal;
          };
          await this.safeChange?.catch(() => {});
          await this.changeProgram(async () => {
            if (!await stillRehearsing()) return;
            const { outputActive: recording } = await this.obs.call('GetRecordStatus');
            if (this.recordStarting) throw new Error('OBS กำลังเริ่มอัดวิดีโอ · รอให้สถานะอัปเดต');
            if (recording) {
              if (a.stopRecording !== true) throw new Error('OBS กำลังอัดวิดีโอ · ยืนยันหยุดอัดก่อนจบซ้อม');
              if (!await stillRehearsing()) return;
              await this.stopRehearsalRecording(() => this.state.rehearsal === rehearsal);
            }
            if (this.state.rehearsal !== rehearsal) return;
            const { currentProgramSceneName } = await this.obs.call('GetCurrentProgramScene');
            if (!await stillRehearsing()) return;
            if (!this.state.installed || this.collectionChanging) throw new Error('Scene collection เปลี่ยนระหว่างจบซ้อม');
            if (currentProgramSceneName !== rehearsal.programName) {
              await this.obs.call('SetCurrentProgramScene', { sceneName: rehearsal.programName });
              if (this.state.rehearsal !== rehearsal) return;
              const program = (await this.obs.call('GetCurrentProgramScene')).currentProgramSceneName;
              if (program !== rehearsal.programName) throw new Error('OBS ยังไม่ยืนยันการกลับฉากก่อนซ้อม');
              this.set({ program: this.sceneId(program), programName: program });
            }
            if (this.state.rehearsal !== rehearsal) return;
            if (this.state.safe.active) await this.leaveSafeAudio();
            if (this.state.rehearsal === rehearsal) this.set({ rehearsal: null });
          });
        }
      }
    } finally {
      this.outputChange = null;
    }
  }

  async editScene(a) {
    if (!this.state.installed || this.collectionChanging) throw new Error('เปิด Scene collection “Iconnex Live” และติดตั้ง Scene ก่อน');
    if (this.sceneEditing || this.restoringScene || this.state.install.running) throw new Error('รอให้ OBS ทำงานปัจจุบันเสร็จก่อน');
    this.sceneEditing = true;
    try {
      if (a.type === 'createCustomScene') {
        const name = typeof a.name === 'string' ? a.name.trim() : '';
        if (!name || name.length > 100 || !name.isWellFormed() || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('ใส่ชื่อฉากหนึ่งบรรทัด ความยาว 1–100 ตัวอักษร');
        if (name === PRES_CAM_SCENE || name === BOOTH_SCREEN.obs || sceneByObsName(name) || this.sceneId(name)) throw new Error('มีฉากชื่อนี้แล้ว');
        const { sceneUuid } = await this.obs.call('CreateScene', { sceneName: name });
        await this.refreshAll().catch(() => {});
        return { id: customSceneId(name, sceneUuid) };
      }
      const scene = this.sceneTarget(a.id);
      if (!scene || (a.id === 'waiting' && !this.state.waitingInstalled)) throw new Error('ไม่พบฉากนี้ใน OBS');
      if (!this.state.sceneSources.includes(a.source)) throw new Error('ไม่พบ Source นี้ใน OBS');
      const target = scene.uuid ? { sceneUuid: scene.uuid } : { sceneName: scene.obs };
      const { sceneItems } = await this.obs.call('GetSceneItemList', target);
      if (!this.state.installed || !this.sceneTarget(scene.id)) throw new Error('ฉากใน OBS เปลี่ยนแล้ว ลองเลือกใหม่');
      const existing = sceneItems.find(({ sourceName }) => sourceName === a.source);
      if (existing) return { sourceHidden: existing.sceneItemEnabled === false };
      const sourceHidden = Boolean(this.state.stream?.active || this.state.record?.active);
      const wipe = sceneItems.find(({ sourceName }) => sourceName === SRC.transition);
      const { sceneItemId } = await this.obs.call('CreateSceneItem', { ...target, sourceName: a.source, sceneItemEnabled: !wipe && !sourceHidden });
      if (wipe) {
        // Insert below Logo Wipe before showing the new source on air.
        const item = { ...target, sceneItemId };
        try {
          await this.obs.call('SetSceneItemIndex', { ...item, sceneItemIndex: wipe.sceneItemIndex });
          if (!sourceHidden) await this.obs.call('SetSceneItemEnabled', { ...item, sceneItemEnabled: true });
        } catch (error) {
          if (this.state.installed) await this.obs.call('RemoveSceneItem', item).catch(() => {});
          throw error;
        }
      }
      return { sourceHidden };
    } finally {
      this.sceneEditing = false;
    }
  }

  async action(a, rehearsalRun) {
    if (this.rundown?.active || this.rundown?.busy) {
      if (a.type === 'safe' && a.on) this.rundown.stop('เปิด Safe · คืนการควบคุมแล้ว');
      else if (['scene', 'take', 'studio', 'boothLoop', 'boothInsert', 'playClip', 'boothReturn', 'boothTalk',
        'replayPlay', 'replayStop', 'replayToggle', 'rehearsalEnd', 'rehearsalAuto', 'countdown', 'rundownSave'].includes(a.type)) {
        throw new Error('กดหยุดสคริปต์ก่อนเปลี่ยนฉากหรือแก้ลำดับ');
      }
    }
    if (this.autoRehearsal && this.state.rehearsal === this.autoRehearsal.session && rehearsalRun !== this.autoRehearsal && [
      'scene', 'take', 'studio', 'record', 'safe', 'countdown', 'mute', 'rehearsalEnd',
      'boothLoop', 'boothInsert', 'playClip', 'boothReturn', 'boothTalk', 'replayPlay', 'replayStop', 'replayToggle'
    ].includes(a.type)) throw new Error('รอให้ซ้อมอัตโนมัติจบ หรือกดหยุดทดสอบ');
    if (this.state.install?.running && ['scene', 'take', 'studio', 'stream', 'record', 'safe', 'rehearsalStart', 'rehearsalEnd',
      'screen', 'talk', 'deviceAdd', 'deviceUpdate', 'deviceRemove', 'replayPlay', 'replayStop', 'replayToggle'].includes(a.type)) {
      throw new Error('รอให้ติดตั้ง Scene เสร็จก่อน');
    }
    if (this.outputChange === 'rehearsalEnd' && ['scene', 'take', 'studio', 'safe', 'boothLoop', 'boothInsert', 'playClip', 'boothReturn', 'boothTalk', 'replayPlay', 'replayStop'].includes(a.type)) {
      throw new Error('รอให้ OBS คืนฉากก่อนซ้อม');
    }
    const show = this.store.show;
    switch (a.type) {
      case 'rundownSave': {
        const next = validateRundown(a.rundown, show);
        const previous = show.rundown;
        show.rundown = next;
        try { this.showSaved(); }
        catch (error) { show.rundown = previous; throw error; }
        if (this.rundown) {
          this.rundown.run = null;
          this.hub.changed();
        }
        return;
      }
      case 'rundownStart':
        return this.rundown.start(a.mode);
      case 'rundownControl':
        return this.rundown.control(a.command);
      case 'rundownUpdateQueue':
        return this.rundown.updateQueue(a.upcoming, a.expectedIndex);
      case 'rehearsalAuto':
        return startAutoRehearsal(this);
      case 'rehearsalAutoStop':
        if (this.autoRehearsal) this.autoRehearsal.cancelled = true;
        return;
      case 'loadDemoShow': {
        this.assertCanReplaceShow('โหลดเทมเพลต');
        this.store.loadDemoShow();
        return this.showReplaced();
      }
      case 'presetSave':
        if (a.name != null && typeof a.name !== 'string') throw new Error('ชื่อ Preset ไม่ถูกต้อง');
        this.store.savePreset(a.slot, a.name);
        return this.hub.changed();
      case 'presetLoad':
        this.assertCanReplaceShow('โหลด Preset');
        this.store.loadPreset(a.slot);
        return this.showReplaced();
      case 'presetDelete':
        this.store.deletePreset(a.slot);
        return this.hub.changed();
      case 'createCustomScene':
      case 'addSceneSource':
        return this.editScene(a);
      case 'boothClip': {
        const clip = show.waitingClips.find((item) => item.file === a.file);
        if (!clip || !['waiting', 'loop', 'inserts'].includes(a.list)) throw new Error('ไม่พบคลิปในคลัง');
        if (a.list === 'waiting') {
          if (typeof a.on !== 'boolean') throw new Error('เลือกว่าจะให้คลิปขึ้นหน้ารอหรือไม่');
          const previous = clip.waiting;
          clip.waiting = a.on;
          try { return this.showSaved(); }
          catch (error) { clip.waiting = previous; throw error; }
        }
        const previous = show.booth[a.list];
        const list = [...previous];
        if (typeof a.on === 'boolean') {
          if (a.on && !list.includes(a.file)) list.push(a.file);
          show.booth[a.list] = a.on ? list : list.filter((file) => file !== a.file);
        } else if (a.list === 'loop' && [-1, 1].includes(a.dir)) {
          const index = list.indexOf(a.file);
          const to = index + a.dir;
          if (index >= 0 && to >= 0 && to < list.length) [list[index], list[to]] = [list[to], list[index]];
          show.booth.loop = list;
        } else if (a.list === 'loop' && a.before !== a.file && list.includes(a.file) && list.includes(a.before)) {
          const ordered = list.filter((file) => file !== a.file);
          ordered.splice(ordered.indexOf(a.before), 0, a.file);
          show.booth.loop = ordered;
        }
        try { return this.showSaved(); }
        catch (error) { show.booth[a.list] = previous; throw error; }
      }
      case 'boothSponsor': {
        if (a.id !== '' && !show.partners.some((partner) => partner.id === a.id && partner.on && partner.logo)) {
          throw new Error('เลือก Partner ที่เปิดใช้งานและมีโลโก้');
        }
        const previous = show.booth.sponsorId;
        show.booth.sponsorId = a.id;
        try { return this.showSaved(); }
        catch (error) { show.booth.sponsorId = previous; throw error; }
      }
      case 'boothLocation': {
        if (typeof a.text !== 'string' || a.text.length > 80) throw new Error('ชื่องานยาวเกิน 80 ตัวอักษร');
        const previous = show.booth.location;
        show.booth.location = a.text.trim();
        try { return this.showSaved(); }
        catch (error) { show.booth.location = previous; throw error; }
      }
      case 'boothMonitor': {
        if (typeof a.on !== 'boolean' || this.booth.busy || this.booth.current) throw new Error('กลับจากคลิปก่อนเปลี่ยนเสียงหน้างาน');
        const previous = this.store.station.boothMonitor;
        this.store.station.boothMonitor = a.on;
        try { this.store.saveStation(); }
        catch (error) { this.store.station.boothMonitor = previous; throw error; }
        await this.boothScreenAudio().catch(() => {});
        this.hub.changed();
        return;
      }
      case 'boothLoop':
      case 'boothInsert':
      case 'playClip':
        if (!this.state.installed || this.state.install.running) throw new Error('เชื่อมต่อ OBS และติดตั้ง Scene ก่อนเล่นคลิป');
        if (this.state.safe.active || this.safeChange) throw new Error('ออกจาก Safe ก่อนเล่นคลิป');
        if (this.replay?.busy || this.replay?.playing) throw new Error('หยุดเล่น Replay ก่อนเปิดคลิป');
        // playClip: any library clip, full screen once, then back to the scene it left.
        return this.booth.start({ boothLoop: 'loop', boothInsert: 'insert', playClip: 'clip' }[a.type], a.file);
      case 'boothReturn':
        return this.booth.returnToInterview();
      case 'boothTalk':
        if (!this.state.installed || this.state.install.running || this.state.safe.active || this.safeChange) {
          throw new Error('เชื่อมต่อ OBS และออกจาก Safe ก่อนขึ้นฉากสัมภาษณ์');
        }
        this.booth.cancelPending();
        this.replay?.cancel();
        return this.switchProgram('main');
      case 'boothProjector': {
        if (!Number.isInteger(a.monitorIndex) || a.monitorIndex < 0) throw new Error('เลือกจอใหญ่ที่จะใช้');
        const { monitors } = await this.obs.call('GetMonitorList');
        if (!monitors.some((monitor) => monitor.monitorIndex === a.monitorIndex)) throw new Error('ไม่พบจอที่เลือกใน OBS');
        return this.obs.call('OpenVideoMixProjector', { videoMixType: 'OBS_WEBSOCKET_VIDEO_MIX_TYPE_PROGRAM', monitorIndex: a.monitorIndex });
      }
      case 'boothScreenOpen': {
        if (!Number.isInteger(a.monitorIndex) || a.monitorIndex < 0) throw new Error('เลือกจอใหญ่ที่จะใช้');
        if (!this.state.installed) throw new Error('ติดตั้งฉากใน OBS ก่อน');
        const { monitors } = await this.obs.call('GetMonitorList');
        if (!monitors.some((monitor) => monitor.monitorIndex === a.monitorIndex)) throw new Error('ไม่พบจอที่เลือกใน OBS');
        await this.installer.prepareBoothScreen(this.urls.overlay('boothscreen'));
        await this.boothScreenAudio();
        await this.obs.call('OpenSourceProjector', { sourceName: BOOTH_SCREEN.obs, monitorIndex: a.monitorIndex });
        return this.set({ boothScreen: { ...this.state.boothScreen, on: true } });
      }
      case 'boothScreenPlay':
        if (typeof a.on !== 'boolean') throw new Error('เลือกเล่นหรือหยุด');
        this.set({ boothScreen: { ...this.state.boothScreen, on: a.on } });
        if (a.on) await this.boothScreenAudio().catch(() => {});
        return;
      case 'boothScreenMute':
        if (typeof a.on !== 'boolean') throw new Error('เลือกปิดหรือเปิดเสียงจอบูธ');
        this.set({ boothScreen: { ...this.state.boothScreen, muted: a.on } });
        return this.boothScreenAudio();
      case 'manualScene': {
        const scene = sceneById(a.id);
        if (!scene || typeof a.on !== 'boolean') throw new Error('เลือกฉากสำเร็จรูปที่จะจัดเอง');
        if (!this.state.installed || (a.id === 'waiting' && !this.state.waitingInstalled)) throw new Error('ติดตั้งฉากใน OBS ก่อน');
        if (this.state.install.running) throw new Error('รอให้ซ่อม Scene เสร็จก่อน');
        return this.queueDevices(async () => {
          if (!this.state.installed) throw new Error('เชื่อมต่อ OBS และเปิด collection Iconnex Live ก่อน');
          const { station } = this.store;
          const previous = station.manualScenes || [];
          if (previous.includes(a.id) === a.on) return;
          const next = previous.filter((id) => id !== a.id);
          if (a.on) next.push(a.id);
          else {
            this.restoringScene = a.id;
            try {
              await this.programChange?.catch(() => {});
              if (this.state.stream?.active || this.state.record?.active) {
                const { currentProgramSceneName } = await this.obs.call('GetCurrentProgramScene');
                if (currentProgramSceneName === scene.obs) throw new Error('สลับไปฉากอื่นก่อนคืนเลย์เอาต์ของฉากที่กำลังออกอากาศ');
              }
              await this.installer.restoreScene(scene, this.installContext());
            } finally {
              this.restoringScene = null;
            }
          }
          station.manualScenes = next;
          try { this.store.saveStation(); }
          catch (error) { station.manualScenes = previous; throw error; }
          this.hub.changed();
        });
      }
      case 'scene': {
        const target = this.sceneTarget(a.id);
        if (!target) throw new Error('ไม่รู้จัก Scene นี้');
        if (this.restoringScene === a.id) throw new Error('รอคืนเลย์เอาต์ของฉากนี้ให้เสร็จก่อน');
        if (a.id === 'waiting' && !this.state.waitingInstalled) throw new Error('ติดตั้ง Scene Waiting ในแท็บตั้งค่าก่อน');
        await this.safeChange?.catch(() => {});
        const safeSession = this.state.safe?.active ? this.state.safe.prevMutes : null;
        if (this.state.studio) return this.obs.call('SetCurrentPreviewScene', { sceneName: target.obs });
        this.booth?.cancelPending();
        this.replay?.cancel();
        await this.switchProgram(a.id, rehearsalRun?.guard);
        if (a.id !== 'brb' && safeSession) await this.leaveSafeAudio(safeSession);
        return;
      }
      case 'take': {
        await this.safeChange?.catch(() => {});
        const safeSession = this.state.safe?.active ? this.state.safe.prevMutes : null;
        this.booth?.cancelPending();
        this.replay?.cancel();
        return this.changeProgram(async () => {
          const currentPreview = async () => (await this.obs.call('GetCurrentPreviewScene')).currentPreviewSceneName;
          const [program, preview] = await Promise.all([
            this.obs.call('GetCurrentProgramScene'), currentPreview()
          ]);
          const changed = () => new Error('ฉาก Preview เปลี่ยนแล้ว · ตรวจภาพก่อนกด TAKE อีกครั้ง');
          if (!preview || (a.preview != null && a.preview !== preview)) throw changed();
          if (this.restoringScene && this.sceneId(preview) === this.restoringScene) throw new Error('รอคืนเลย์เอาต์ของฉากนี้ให้เสร็จก่อน');
          const go = async () => {
            if (await currentPreview() !== preview) throw changed();
            rehearsalRun?.guard();
            await this.obs.call('TriggerStudioModeTransition');
          };
          await this.withTransition(go, program.currentProgramSceneName, preview);
          if (this.state.programName !== preview) {
            const current = (await this.obs.call('GetCurrentProgramScene')).currentProgramSceneName;
            if (current !== preview) throw new Error('OBS ยังไม่ยืนยันว่า Preview ขึ้นจอแล้ว');
            this.set({ program: this.sceneId(preview), programName: preview });
          }
          if (safeSession && preview !== sceneById('brb').obs) await this.leaveSafeAudio(safeSession);
        });
      }
      case 'studio':
        return this.obs.call('SetStudioModeEnabled', { studioModeEnabled: !!a.on });
      case 'transition':
        if (!['wipe', 'fade', 'cut'].includes(a.kind)) throw new Error('transition ไม่ถูกต้อง');
        show.transition = a.kind;
        return this.showSaved();
      case 'audioFade':
        show.audioFade = !!a.on;
        return this.showSaved();
      case 'stream':
      case 'record':
      case 'rehearsalStart':
      case 'rehearsalEnd':
        return this.outputAction(a);
      case 'mute':
        return this.obs.call('SetInputMute', { inputName: a.input, inputMuted: !!a.muted });
      case 'volume':
        if (!this.state.audio.some((channel) => channel.name === a.input)) throw new Error('ไม่พบแชนเนลเสียงนี้');
        if (!Number.isFinite(a.db) || a.db < -100 || a.db > 26) throw new Error('ระดับเสียงต้องอยู่ระหว่าง −100 ถึง +26 dB');
        return this.obs.call('SetInputVolume', { inputName: a.input, inputVolumeDb: a.db });
      case 'audioMonitoring':
        if (!this.state.audio.some((channel) => channel.name === a.input && channel.monitorType)) throw new Error('แชนเนลนี้ไม่รองรับ Audio Monitoring');
        if (!MONITOR_TYPES.has(a.monitorType)) throw new Error('โหมดฟังเสียงไม่ถูกต้อง');
        if (this.store.station.boothMonitor && (this.booth?.busy || this.booth?.current)
          && a.monitorType !== 'OBS_MONITORING_TYPE_NONE' && !BOOTH_DECKS.some((deck) => deck.input === a.input)) {
          throw new Error('ลำโพงหน้างานใช้เสียงคลิปบูธอยู่');
        }
        return this.obs.call('SetInputAudioMonitorType', { inputName: a.input, monitorType: a.monitorType });
      case 'mixerChannel': {
        if (!this.state.audio.some((channel) => channel.name === a.input)) throw new Error('ไม่พบแชนเนลเสียงนี้');
        if (typeof a.alias !== 'string' || a.alias.length > 60 || (a.color !== '' && !MIXER_COLORS.has(a.color)) || (a.hidden != null && typeof a.hidden !== 'boolean')) {
          throw new Error('ชื่อหรือสีของแชนเนลไม่ถูกต้อง');
        }
        const alias = a.alias.trim();
        const { station } = this.store;
        const previous = station.mixerChannels;
        const hidden = a.hidden ?? !!previous.find((channel) => channel.input === a.input)?.hidden;
        station.mixerChannels = previous.filter((channel) => channel.input !== a.input);
        if (alias || a.color || hidden) station.mixerChannels.push({ input: a.input, alias, color: a.color, ...(hidden ? { hidden } : {}) });
        try {
          this.store.saveStation();
        } catch (error) {
          station.mixerChannels = previous;
          throw error;
        }
        this.hub.changed();
        return;
      }
      case 'overlay':
        if (!Object.hasOwn(show.overlays, a.key)) throw new Error('ไม่รู้จัก overlay นี้');
        show.overlays[a.key] = !!a.on;
        return this.showSaved();
      case 'lowerThird': {
        if (a.speakerId && !show.speakers.some((speaker) => speaker.id === a.speakerId)) throw new Error('ไม่พบผู้พูด');
        clearTimeout(this.ltTimer);
        if (!a.speakerId) {
          this.set({ lowerThird: { speakerId: null, until: 0 } });
          return;
        }
        const ms = Math.max(3, Number(show.lowerThirdSeconds) || 8) * 1000;
        this.set({ lowerThird: { speakerId: a.speakerId, until: Date.now() + ms } });
        this.ltTimer = setTimeout(() => this.set({ lowerThird: { speakerId: null, until: 0 } }), ms);
        return;
      }
      case 'comment': {
        if (a.text == null || a.text === '') return this.set({ comment: null });
        if (typeof a.text !== 'string' || (a.name != null && typeof a.name !== 'string')) throw new Error('ข้อความคอมเมนต์ไม่ถูกต้อง');
        const text = a.text.replace(/\s+/g, ' ').trim();
        const name = (a.name || '').replace(/\s+/g, ' ').trim();
        const platform = a.platform === 'youtube' || a.platform === 'facebook' ? a.platform : '';
        if (!text || text.length > 280 || name.length > 60) throw new Error('คอมเมนต์ยาวได้ 280 ตัวอักษร ชื่อ 60 ตัวอักษร');
        const comment = { name, text, ...(platform ? { platform } : {}), at: Date.now() };
        const entry = { name, text, ...(platform ? { platform } : {}) };
        const recent = [entry, ...this.state.recentComments.filter((c) => c.text !== text || c.name !== name)].slice(0, 5);
        return this.set({ comment, recentComments: recent });
      }
      case 'chatStart': {
        const platform = a.platform;
        if (platform !== 'youtube' && platform !== 'facebook') throw new Error('รองรับเฉพาะ YouTube หรือ Facebook');
        const station = this.store.station;
        station.chat ??= { ytApiKey: '', fbToken: '' };
        const keyField = platform === 'youtube' ? 'ytApiKey' : 'fbToken';
        const passed = typeof a.token === 'string' ? a.token.trim() : '';
        const token = passed || station.chat[keyField] || '';
        const started = await this.chat.start({ platform, source: a.source, token });
        if (started && passed && passed !== station.chat[keyField]) {
          station.chat[keyField] = passed;
          this.store.saveStation();
          this.hub.changed();
        }
        return;
      }
      case 'chatForgetToken': {
        const platform = a.platform;
        if (platform !== 'youtube' && platform !== 'facebook') throw new Error('รองรับเฉพาะ YouTube หรือ Facebook');
        const station = this.store.station;
        station.chat ??= { ytApiKey: '', fbToken: '' };
        const keyField = platform === 'youtube' ? 'ytApiKey' : 'fbToken';
        if (station.chat[keyField]) {
          station.chat[keyField] = '';
          this.store.saveStation();
          this.hub.changed();
        }
        return;
      }
      case 'chatStop':
        this.chat.stop();
        return;
      case 'chatClear':
        this.chat.clear();
        return;
      case 'replayToggle':
        return this.replay.toggle(!!a.on);
      case 'replaySave':
        return this.replay.save();
      case 'replayPlay':
        return this.replay.play({ path: a.path, speed: a.speed, muteClip: a.muteClip !== false });
      case 'replayStop':
        return this.replay.stop();
      case 'safe': {
        const change = (this.safeChange || Promise.resolve()).catch(() => {}).then(() => a.on
          ? this.enterSafe(rehearsalRun?.guard) : this.exitSafe(rehearsalRun?.guard));
        this.safeChange = change;
        return change.finally(() => { if (this.safeChange === change) this.safeChange = null; });
      }
      case 'countdown': {
        if (a.minutes != null) {
          const minutes = Number(a.minutes);
          if (!Number.isFinite(minutes)) throw new Error('ระบุเวลานับถอยหลังเป็นนาที');
          show.countdownMinutes = Math.min(120, Math.max(1, Math.round(minutes)));
        }
        if (a.run === true) this.set({ countdown: { endsAt: Date.now() + show.countdownMinutes * 60000 } });
        if (a.run === false) this.set({ countdown: { endsAt: null } });
        return this.showSaved();
      }
      case 'info': {
        const allowed = ['topic', 'subtopic', 'brbMessage', 'ticker', 'promoUrl', 'promoCaption'];
        for (const k of allowed) if (typeof a.patch?.[k] === 'string') show.info[k] = a.patch[k].slice(0, 400);
        if (typeof a.patch?.waitingSlides === 'string') show.info.waitingSlides = a.patch.waitingSlides.slice(0, 2400);
        return this.showSaved();
      }
      case 'promoQr': {
        if (typeof a.url !== 'string' || typeof a.caption !== 'string' || a.url.length > 400 || a.caption.length > 400) {
          throw new Error('ลิงก์และข้อความชวนสแกนต้องไม่เกิน 400 ตัวอักษร');
        }
        const url = a.url.trim();
        if (url && (!/^https?:\/\//i.test(url) || !URL.canParse(url))) throw new Error('ใส่ลิงก์ที่ขึ้นต้นด้วย https:// หรือ http://');
        const previous = show.info;
        show.info = { ...previous, promoUrl: url, promoCaption: a.caption.trim() };
        try { return this.showSaved(); }
        catch (error) { show.info = previous; throw error; }
      }
      case 'event':
      case 'client': {
        // Text fields only; logos come in through /api/<event|client>/logo. logo: '' removes it.
        const limits = a.type === 'event' ? { name: 120, place: 120, date: 120 } : { name: 120, person: 120, phone: 60, line: 60, website: 120, contact: 200 };
        const target = show[a.type];
        const previous = { ...target };
        for (const [k, max] of Object.entries(limits)) if (typeof a.patch?.[k] === 'string') target[k] = a.patch[k].slice(0, max);
        const oldLogo = target.logo;
        if (a.patch?.logo === '') target.logo = '';
        try { this.showSaved(); }
        catch (error) { show[a.type] = previous; throw error; }
        if (oldLogo && !target.logo) removePartnerLogo(show, oldLogo);
        return;
      }
      case 'brand': {
        const p = a.patch || {};
        if (p.name != null && (typeof p.name !== 'string' || !p.name.trim())) throw new Error('ใส่ชื่อแบรนด์');
        if (p.blue != null && !/^#[\da-f]{6}$/i.test(p.blue)) throw new Error('สีแบรนด์ต้องเป็นรหัสสีแบบ #0047AF');
        const removed = typeof p.resetLogo === 'string' && Object.hasOwn(show.brand.logos, p.resetLogo) ? show.brand.logos[p.resetLogo] : '';
        const previous = structuredClone(show.brand);
        const s = p.socials || {};
        for (const k of ['facebook', 'line', 'website']) if (typeof s[k] === 'string') show.brand.socials[k] = s[k].slice(0, 120);
        if (typeof p.tagline === 'string') show.brand.tagline = p.tagline.slice(0, 160);
        if (typeof p.name === 'string') show.brand.name = p.name.trim().slice(0, 60);
        if (typeof p.blue === 'string') show.brand.blue = p.blue.toUpperCase();
        if (removed) show.brand.logos[p.resetLogo] = '';
        try { this.showSaved(); }
        catch (error) { show.brand = previous; throw error; }
        if (removed) {
          removePartnerLogo(show, removed);
          await this.reloadOverlays().catch(() => {});
        }
        return;
      }
      // Speaker edits swap in a new list, so a failed save can put the old one back.
      case 'speakerAdd':
      case 'speakerUpdate':
      case 'speakerDelete':
      case 'speakerMove': {
        const previous = show.speakers;
        let next;
        let result;
        if (a.type === 'speakerAdd') {
          result = { id: newId() };
          next = [...previous, { id: result.id, name: String(a.name || 'ผู้พูดใหม่').slice(0, 80), role: String(a.role || '').slice(0, 120) }];
        } else if (a.type === 'speakerUpdate') {
          const sp = previous.find((x) => x.id === a.id);
          if (!sp) throw new Error('ไม่พบผู้พูด');
          const patch = {};
          if (typeof a.name === 'string') patch.name = a.name.slice(0, 80);
          if (typeof a.role === 'string') patch.role = a.role.slice(0, 120);
          next = previous.map((x) => x === sp ? { ...x, ...patch } : x);
        } else if (a.type === 'speakerDelete') next = previous.filter((x) => x.id !== a.id);
        else next = move(previous, a.id, a.dir);
        show.speakers = next;
        try { this.showSaved(); }
        catch (error) { show.speakers = previous; throw error; }
        return result;
      }
      case 'partnerAdd':
        show.partners.push({ id: newId(), name: String(a.name || 'Partner ใหม่').slice(0, 80), tier: 'partner', on: true, logo: null });
        return this.showSaved();
      case 'partnerUpdate': {
        const p = show.partners.find((x) => x.id === a.id);
        if (!p) throw new Error('ไม่พบ Partner');
        if (typeof a.name === 'string') p.name = a.name.slice(0, 80);
        if (a.tier === 'main' || a.tier === 'partner') p.tier = a.tier;
        if (typeof a.on === 'boolean') p.on = a.on;
        if (a.company && typeof a.company === 'object') {
          p.company ??= {};
          for (const [key, max] of Object.entries({ industry: 120, description: 600, website: 300, email: 160 })) {
            if (typeof a.company[key] === 'string') p.company[key] = a.company[key].trim().slice(0, max);
          }
        }
        return this.showSaved();
      }
      case 'partnerDelete': {
        const previous = show.partners;
        const partner = previous.find((x) => x.id === a.id);
        if (!partner) return;
        show.partners = previous.filter((x) => x.id !== a.id);
        try { this.showSaved(); }
        catch (error) { show.partners = previous; throw error; }
        removePartnerLogo(show, partner.logo);
        return;
      }
      case 'partnerMove':
        show.partners = move(show.partners, a.id, a.dir);
        return this.showSaved();
      case 'partnerMode':
        if (a.mode === 'bar' || a.mode === 'card') show.partnerMode = a.mode;
        return this.showSaved();
      case 'deviceAdd': return this.deviceAdd(a);
      case 'deviceUpdate': return this.deviceUpdate(a);
      case 'deviceRemove': return this.deviceRemove(a);
      case 'camera':
      case 'screen': return this.selectVideoInput(a.type, a.id);
      case 'talk': return this.talkChange(a);
      case 'presLayout': return this.changePresentation(a.mode);
      case 'mixerFx': return this.mixerFx(a);
      case 'reloadOverlays':
        return this.reloadOverlays();
      case 'lowerThirdSeconds':
        show.lowerThirdSeconds = Math.min(30, Math.max(3, Number(a.seconds) || 8));
        return this.showSaved();
      case 'format': {
        if (a.format !== '16:9' && a.format !== '9:16') throw new Error('อัตราส่วนภาพต้องเป็น 16:9 หรือ 9:16');
        const next = normalizeFormat(a.format);
        this.assertCanReplaceShow('เปลี่ยนอัตราส่วนภาพ');
        return this.queueDevices(async () => {
          if (this.state.stream.active || this.state.record.active || this.state.install.running || this.booth?.busy || this.booth?.current || this.replay?.busy || this.replay?.playing) {
            throw Object.assign(new Error('เปลี่ยนอัตราส่วนภาพได้เมื่อไม่ได้ไลฟ์ อัดวิดีโอ เล่นคลิป หรือติดตั้ง Scene'), { statusCode: 409 });
          }
          const previous = normalizeFormat(show.format);
          if (previous === next) return;
          show.format = next;
          const syncObs = async (fmt) => {
            if (!this.state.installed || !this.obs.status.connected) return;
            const canvas = canvasFor(fmt);
            await this.obs.call('SetVideoSettings', {
              baseWidth: canvas.w, baseHeight: canvas.h,
              outputWidth: canvas.w, outputHeight: canvas.h,
              fpsNumerator: 30, fpsDenominator: 1
            });
            await this.installer.configureScenes(this.installContext(), SCENES, true);
          };
          try {
            await syncObs(next);
            this.showSaved();
          } catch (error) {
            show.format = previous;
            await syncObs(previous).catch(() => {});
            throw error;
          }
        });
      }
      default:
        throw new Error('ไม่รู้จักคำสั่ง ' + a.type);
    }
  }

  async enterSafe(guard) {
    guard?.();
    await this.safeAudioRestore?.catch(() => {});
    guard?.();
    if (this.state.safe.active) return;
    const returnScene = this.booth?.current?.returnScene || this.replay?.playing?.returnScene;
    this.booth?.cancelPending();
    this.replay?.cancel();
    const prevMutes = {};
    for (const a of this.state.audio) if (a.microphone || a.name.startsWith('IX Mic ')) prevMutes[a.name] = a.muted;
    for (const [name, muted] of this.booth?.takeMutes() ?? []) prevMutes[name] = muted;
    this.set({ safe: {
      active: true, pending: true,
      prevScene: returnScene ? this.sceneId(returnScene) : this.state.program,
      prevSceneName: returnScene || this.state.programName, prevMutes
    } });
    // Audio is the urgent part: mute first, all at once. Then go to BRB with the
    // show's transition (Logo Wipe covers the screen within ~0.4s).
    const names = Object.keys(prevMutes);
    await Promise.allSettled(names.map((name) => this.obs.call('SetInputMute', { inputName: name, inputMuted: true }, 1000)));
    const checkMutes = Promise.all(names.map(async (name) => {
      const verified = await this.obs.call('GetInputMute', { inputName: name }, 1000)
        .then(({ inputMuted }) => inputMuted, () => null);
      if (typeof verified === 'boolean') this.updateAudio(name, { muted: verified });
      return { name, verified };
    }));
    let sceneFailed = false;
    try {
      guard?.();
      if (this.state.studio) await this.obs.call('SetStudioModeEnabled', { studioModeEnabled: false }).catch(() => {});
      await this.switchProgram('brb', guard);
      if (this.state.program !== 'brb') {
        const { currentProgramSceneName } = await this.obs.call('GetCurrentProgramScene', {}, 1000);
        sceneFailed = currentProgramSceneName !== sceneById('brb').obs;
      }
    } catch {
      sceneFailed = true;
    }
    const mics = await checkMutes;
    const unmuted = mics.filter(({ verified }) => verified === false).map(({ name }) => name);
    const unverified = mics.filter(({ verified }) => typeof verified !== 'boolean').map(({ name }) => name);
    this.set({ safe: { ...this.state.safe, pending: false, sceneFailed, unmuted, unverified } });
  }

  /** Restore mic mutes after OBS confirms the return scene. */
  async leaveSafeAudio(session = this.state.safe.prevMutes) {
    const safe = this.state.safe;
    if (!safe.active || session !== safe.prevMutes) return;
    if (this.safeAudioRestore) return this.safeAudioRestore;
    if (safe.pending) return;
    this.set({ safe: { ...safe, pending: true } });
    this.safeAudioRestore = (async () => {
      const mics = Object.entries(session || {});
      const results = await Promise.allSettled(mics.map(([name, muted]) => this.obs.call('SetInputMute', { inputName: name, inputMuted: muted }, 1000)));
      // 600 = ResourceNotFound: a mic removed from OBS has nothing left to restore, so it must not pin Safe.
      const failed = mics.filter((_, i) => results[i].status === 'rejected' && results[i].reason?.code !== 600);
      if (failed.length) {
        const restoreFailed = failed.map(([name]) => name);
        this.set({ safe: { ...safe, pending: false, prevMutes: Object.fromEntries(failed), restoreFailed } });
        throw new Error(`คืนสถานะไมค์ไม่ได้ · ${restoreFailed.join(', ')}`);
      }
      this.set({ safe: { active: false, prevScene: null, prevSceneName: null, prevMutes: {} } });
    })();
    try { await this.safeAudioRestore; }
    finally { this.safeAudioRestore = null; }
  }

  async exitSafe(guard) {
    if (!this.state.safe.active) return;
    const { prevScene, prevSceneName, prevMutes, restoreFailed } = this.state.safe;
    if (restoreFailed?.length) {
      guard?.();
      return this.leaveSafeAudio(prevMutes);
    }
    const brb = sceneById('brb').obs;
    if (prevScene && prevScene !== 'brb' && this.sceneTarget(prevScene)) await this.switchProgram(prevScene, guard);
    // Entered from a hand-made OBS scene: go back to it. From BRB (or unknown): Main.
    else if (prevSceneName && prevSceneName !== brb && !prevScene) {
      await this.changeProgram(async () => {
        await this.withTransition(() => {
          guard?.();
          return this.obs.call('SetCurrentProgramScene', { sceneName: prevSceneName });
        }, this.state.programName, prevSceneName);
        if ((await this.obs.call('GetCurrentProgramScene')).currentProgramSceneName !== prevSceneName) throw new Error('OBS ยังไม่ยืนยันการกลับฉากเดิม');
      });
    } else await this.switchProgram('main', guard);
    guard?.();
    await this.leaveSafeAudio(prevMutes);
  }

  async reloadOverlays() {
    const reloaded = new Set(); // sources whose new settings already reloaded the page
    if (this.state.installed) {
      const inputs = await this.installer.inputNames();
      const scenes = SCENES.filter((s) => s.id !== 'waiting' || this.state.waitingInstalled);
      if (await this.installer.ensureTransition(this.urls.transition(), inputs, false, scenes)) reloaded.add(SRC.transition);
      for (const { id } of scenes) {
        const name = SRC.overlay(id);
        if (inputs.get(name) === 'browser_source' && await this.installer.refreshBrowserUrl(name, this.urls.overlay(id))) reloaded.add(name);
      }
      if (inputs.get(BOOTH_OVERLAY) === 'browser_source' && await this.installer.refreshBrowserUrl(BOOTH_OVERLAY, this.urls.overlay('booth'))) reloaded.add(BOOTH_OVERLAY);
      if (inputs.get(REPLAY_SCENE.overlay) === 'browser_source' && await this.installer.refreshBrowserUrl(REPLAY_SCENE.overlay, this.urls.overlay('replay'))) reloaded.add(REPLAY_SCENE.overlay);
    }
    for (const name of [...SCENES.map((s) => SRC.overlay(s.id)), SRC.transition, BOOTH_OVERLAY, BOOTH_SCREEN.input, REPLAY_SCENE.overlay, CIRCLE_MASK_MATTE]) {
      if (reloaded.has(name)) continue;
      await this.obs.call('PressInputPropertiesButton', { inputName: name, propertyName: 'refreshnocache' }).catch(() => {});
    }
    if (reloaded.has(WAITING_AUDIO)) await this.refreshAudio();
  }

  installContext() {
    return {
      overlayUrl: this.urls.overlay,
      transitionUrl: this.urls.transition(),
      devices: this.store.station.devices,
      guests: this.store.show.guests,
      layout: this.layout(),
      ...this.sceneMusicContext()
    };
  }

  async install() {
    if (this.rundown?.active || this.rundown?.busy) throw new Error('หยุดลำดับรายการก่อนติดตั้ง Scene');
    if (this.autoRehearsal) throw new Error('หยุดซ้อมอัตโนมัติก่อนติดตั้ง Scene');
    if (this.state.install.running || this.sceneEditing || this.deviceChange || this.outputChange || this.streamStarting || this.recordStarting) {
      throw new Error('รอให้ OBS ทำงานปัจจุบันเสร็จก่อนติดตั้ง Scene');
    }
    const log = [];
    const push = (line) => {
      log.push(line);
      this.set({ install: { running: true, log: [...log] } });
    };
    this.set({ install: { running: true, log } });
    try {
      const context = this.installContext();
      await this.sharedMusicWork;
      await this.installer.install({ ...context, log: push });
      this.sharedMusicReady = !!context.sharedMusicFile;
      await this.refreshAll();
      this.set({ musicWarning: '' });
    } catch (e) {
      push('ผิดพลาด: ' + e.message);
      await this.refreshAll().catch(() => {});
      throw e;
    } finally {
      this.set({ install: { running: false, log: [...log] } });
      await this.syncSharedMusicPlayback();
    }
  }

  async preflight() {
    const checks = [];
    const ok = (label, pass, note, warn = false) => checks.push({ label, status: pass ? 'ok' : warn ? 'warn' : 'fail', note });
    const c = this.obs.status.connected;
    ok('เชื่อมต่อ OBS', c, c ? 'ผ่าน' : 'ยังไม่ได้เชื่อมต่อ');
    if (!c) return checks;
    ok('ติดตั้ง Scene แล้ว', this.state.installed, this.state.installed ? 'ผ่าน' : 'ยังไม่ได้ติดตั้ง');
    const { cameras, mics: micList } = this.store.station.devices;
    const checked = await this.probeCameras().catch(() => null);
    const badFrames = Object.values(this.state.cameraFrames).flat();
    if (!cameras.length) ok('กล้องพร้อม', false, 'ยังไม่มีกล้อง · เพิ่มในหน้าอุปกรณ์', true);
    for (const cam of cameras) {
      const configured = !!cam.device || this.state.cameraConfigured.includes(cam.id);
      const down = this.state.down.includes(cam.id);
      const badFrame = badFrames.includes(cam.id);
      const signalChecked = checked?.signalChecked.has(cam.id);
      const frameUnchecked = checked?.framesUnchecked.has(cam.id);
      ok(`${cam.name} พร้อม`, configured && signalChecked && !down && !badFrame && !frameUnchecked,
        !configured ? 'ยังไม่ได้เลือกกล้อง' : !signalChecked ? 'ยังไม่ได้ตรวจภาพ · เปิดฉากกล้องใน Preview'
          : down ? 'กล้องไม่มีสัญญาณ' : frameUnchecked ? 'มีสัญญาณกล้อง · OBS ยังไม่ยืนยันกรอบฉาก' : badFrame ? 'ภาพในกรอบฉากผิด' : 'มีภาพ', true);
    }
    const micNames = new Set(micList.map((m) => m.obs));
    const mics = this.state.audio.filter((a) => micNames.has(a.name));
    // Muted and silent need different fixes (press unmute vs check the cable), so say which.
    const muted = mics.filter((m) => m.muted).map((m) => m.label);
    const silent = mics.filter((m) => !m.muted && Math.max(-60, ...(this.levels[m.name] || [])) <= -59).map((m) => m.label);
    const micNote = mics.length === 0 ? 'ยังไม่มีไมค์'
      : [muted.length && `${muted.join(', ')} ปิดเสียงอยู่`, silent.length && `${silent.join(', ')} ไม่มีสัญญาณ`].filter(Boolean).join(' · ') || 'ผ่าน';
    ok('ไมค์มีสัญญาณ', mics.length > 0 && !muted.length && !silent.length, micNote, true);
    try {
      const { streamServiceSettings: s } = await this.obs.call('GetStreamServiceSettings');
      const set = !!(s && (s.key || s.server || s.service));
      ok('ตั้งค่าบริการสตรีมแล้ว', set, set ? 'ผ่าน' : 'ยังไม่ได้ใส่ข้อมูลสตรีมใน OBS', true);
    } catch {
      ok('ตั้งค่าบริการสตรีมแล้ว', false, 'อ่านค่าไม่ได้', true);
    }
    try {
      const { recordDirectory } = await this.obs.call('GetRecordDirectory');
      const st = fs.statfsSync(recordDirectory);
      const gb = Math.floor((st.bavail * st.bsize) / 1e9);
      ok('พื้นที่ดิสก์', gb >= 10, `ว่าง ${gb} GB`, true);
    } catch {
      ok('พื้นที่ดิสก์', true, 'ตรวจไม่ได้', true);
    }
    return checks;
  }
}

function move(list, id, dir) {
  const i = list.findIndex((x) => x.id === id);
  const j = i + (dir === 'up' ? -1 : 1);
  if (i < 0 || j < 0 || j >= list.length) return list;
  const out = list.slice();
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}
