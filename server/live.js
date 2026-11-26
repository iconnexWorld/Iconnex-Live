// The live controller: owns runtime state, turns panel actions into OBS
// requests, and mirrors OBS events back into state for every client.
import fs from 'node:fs';
import { COLLECTION, SCENES, SRC, sceneById, sceneByObsName } from './scenes.js';
import { Installer, FX, COMP_PRESETS } from './installer.js';
import { DEVICE_KINDS, CAMERA_RES, TALK_MAX, MANAGED_INPUT, newDevice, resolveLayout } from './devices.js';
import { pngHasPicture } from './png.js';
import { SCENE_AUDIO_FADE_MS, SceneAudioFade } from './scene-audio.js';
import { newId, removePartnerLogo } from './store.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WIPE_COVER_MS = 450; // after full cover, with room for the browser's next frame
const WIPE_DURATION_MS = 1000; // keep in sync with overlay.css
const WIPE_RENDER_MARGIN_MS = 50;
const WIPE_AUDIO_OVERLAP_MS = 220;
const WAITING_PREROLL_MS = 125;
const WAITING_AUDIO_PREROLL_MS = 250;
const WAITING_FADE_DELAY_MS = 90; // OBS activates the Browser Source's audio after the native fade starts.
const WAITING_AUDIO = SRC.overlay('waiting');
const WAITING_SCENE = sceneById('waiting').obs;
const SILENT_OVERLAYS = new Set(SCENES.filter(({ id }) => id !== 'waiting').map(({ id }) => SRC.overlay(id)));
const MIXER_COLORS = new Set(['blue', 'teal', 'amber', 'violet', 'rose', 'slate']);
const MONITOR_TYPES = new Set(['OBS_MONITORING_TYPE_NONE', 'OBS_MONITORING_TYPE_MONITOR_ONLY', 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT']);
const MIC_COLORS = ['teal', 'violet', 'rose', 'amber', 'blue', 'slate'];
const meterDb = (mul) => mul > 0 ? Math.max(-60, Math.floor(20 * Math.log10(mul))) : -60;

export class Live {
  constructor({ store, obs, hub, urls }) {
    this.store = store;
    this.obs = obs;
    this.hub = hub;
    this.urls = urls; // { overlay(sceneId), transition }
    this.installer = new Installer(obs);
    this.sceneAudio = new SceneAudioFade(obs);
    this.globalAudio = new Set();
    this.state = {
      obs: obs.status,
      installed: false,
      waitingInstalled: false,
      collection: null,
      program: null, // scene id or null
      programName: null,
      preview: null,
      studio: false,
      stream: { active: false, timecode: '' },
      record: { active: false, timecode: '' },
      stats: { fps: 0, cpu: 0, drop: 0 },
      audio: [], // [{name, label, muted, volumeDb, monitorType}]
      safe: { active: false, prevScene: null, prevMutes: {} },
      lowerThird: { speakerId: null, until: 0 },
      countdown: { endsAt: null },
      waitingPlayback: null,
      down: [], // camera ids with no picture
      install: { running: false, log: [] }
    };
    this.levels = {};
    this.levelsDirty = false;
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
      await this.sceneAudio.recover(this.state.audio.map((channel) => channel.name));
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
          await this.applyDevices();
          this.devicesSynced = true;
        } catch (e) {
          console.warn('[obs] device sync', e.message);
        }
      }
    });
    obs.on('disconnected', () => {
      this._currentTransition = this._transitions = null;
      this.sceneRefresh++;
      this.audioRefresh++;
      this.events.stream++;
      this.events.record++;
      this.levels = {};
      this.set({ installed: false, waitingInstalled: false, audio: [] });
    });
    obs.on('event', (type, data) => {
      if (type === 'CurrentSceneTransitionChanged') this._currentTransition = null;
      if (type === 'SceneTransitionCreated' || type === 'SceneTransitionRemoved') this._transitions = null;
      this.onObsEvent(type, data);
    });

    setInterval(() => this.poll(), 1000);
    setInterval(() => {
      if (!this.levelsDirty) return;
      this.levelsDirty = false;
      this.hub.send('levels', this.levels, 'panel');
    }, 100);
  }

  set(patch) {
    Object.assign(this.state, patch);
    this.hub.changed();
  }

  /** Public snapshot for clients. Never includes passwords or tokens. */
  snapshot(role) {
    const { show, station } = this.store;
    if (role === 'overlay') {
      const { program, preview, studio, lowerThird, countdown, waitingPlayback, audio } = this.state;
      const partners = show.partners.map(({ id, name, tier, on, logo }) => ({ id, name, tier, on, logo }));
      const waitingClipAudio = audio.some((channel) => channel.name === WAITING_AUDIO && !channel.muted);
      return { show: { ...show, partners }, live: { program, preview, studio, lowerThird, countdown, waitingClipAudio, waitingPlayback, down: this.state.down, layout: this.layout() } };
    }
    const mixer = new Map(station.mixerChannels.map((channel) => [channel.input, channel]));
    const audio = this.state.audio.map((channel) => {
      const custom = mixer.get(channel.name);
      return { ...channel, alias: custom?.alias || '', color: custom?.color || '', hidden: !!custom?.hidden };
    });
    return {
      show,
      live: { ...this.state, audio, layout: this.layout() },
      limits: Object.fromEntries(Object.entries(DEVICE_KINDS).map(([k, v]) => [k, v.max])),
      scenes: SCENES.map(({ id, th, en }) => ({ id, th, en })),
      station: {
        obs: { host: station.obs.host, port: station.obs.port, hasPassword: !!station.obs.password },
        devices: station.devices,
        httpPort: station.httpPort,
        music: this.store.musicFile()?.split(/[\\/]/).pop() || null
      }
    };
  }

  // ---------- OBS state sync ----------

  async refreshAll() {
    const obs = this.obs;
    const generation = ++this.sceneRefresh;
    const since = { ...this.events };
    const [collection, sceneList, current, studio, stream, record] = await Promise.all([
      obs.call('GetSceneCollectionList'), obs.call('GetSceneList'), obs.call('GetCurrentProgramScene'),
      obs.call('GetStudioModeEnabled'), obs.call('GetStreamStatus'), obs.call('GetRecordStatus')
    ]);
    const { currentSceneCollectionName } = collection;
    const { scenes } = sceneList;
    const names = new Set(scenes.map((s) => s.sceneName));
    const installed = currentSceneCollectionName === COLLECTION && SCENES.every((s) => s.id === 'waiting' || names.has(s.obs));
    const { currentProgramSceneName } = current;
    const { studioModeEnabled } = studio;
    let preview = null;
    if (studioModeEnabled) {
      const p = await obs.call('GetCurrentPreviewScene').catch(() => null);
      preview = p ? sceneByObsName(p.currentPreviewSceneName)?.id ?? null : null;
    }
    if (generation !== this.sceneRefresh) return;
    const patch = {
      installed,
      waitingInstalled: installed && names.has(sceneById('waiting').obs),
      collection: currentSceneCollectionName
    };
    if (since.scene === this.events.scene) Object.assign(patch, {
      program: sceneByObsName(currentProgramSceneName)?.id ?? null,
      programName: currentProgramSceneName,
      studio: studioModeEnabled,
      preview
    });
    if (since.stream === this.events.stream) patch.stream = { active: stream.outputActive, timecode: stream.outputTimecode || '' };
    if (since.record === this.events.record) patch.record = { active: record.outputActive, timecode: record.outputTimecode || '' };
    this.set(patch);
    await this.refreshAudio();
  }

  async refreshAudio() {
    const generation = ++this.audioRefresh;
    const call = (request, inputName) => this.obs.call(request, { inputName });
    const [{ inputs }, special] = await Promise.all([
      this.obs.call('GetInputList'), this.obs.call('GetSpecialInputs').catch(() => ({}))
    ]);
    const kinds = new Map(inputs.map(({ inputName, inputKind }) => [inputName, inputKind]));
    const { cameras, mics } = this.store.station.devices;
    const guests = this.store.show.guests || [];
    const labels = new Map([
      ...mics.map((m) => [m.obs, m.name]),
      [special.desktop1, 'เสียงคอม 1'], [special.desktop2, 'เสียงคอม 2'],
      [special.mic1, 'ไมค์ OBS 1'], [special.mic2, 'ไมค์ OBS 2'],
      [special.mic3, 'ไมค์ OBS 3'], [special.mic4, 'ไมค์ OBS 4'],
      [SRC.music, 'เพลงรอ'], [WAITING_AUDIO, 'เสียงคลิป Waiting'],
      ...cameras.map((c) => [c.obs, `เสียง${c.name}`]), ...guests.map((g) => [g.obs, g.name])
    ].filter(([name]) => name));
    const globals = new Set(Object.values(special).filter(Boolean));
    const ixMics = new Set(mics.map((m) => m.obs));
    const microphones = new Set([...ixMics, special.mic1, special.mic2, special.mic3, special.mic4]);
    const colors = new Map([
      ...mics.map((m, i) => [m.obs, MIC_COLORS[i % MIC_COLORS.length]]),
      [special.desktop1, 'amber'], [special.desktop2, 'amber'],
      [special.mic1, 'teal'], [special.mic2, 'teal'], [special.mic3, 'teal'], [special.mic4, 'teal'],
      [WAITING_AUDIO, 'blue'], [SRC.music, 'violet'], ...guests.map((g, i) => [g.obs, i % 2 ? 'violet' : 'rose'])
    ]);
    const names = new Set([...labels.keys(), ...kinds.keys()]);
    const channels = await Promise.all([...names].map(async (name) => {
      if ((!globals.has(name) && !kinds.has(name)) || name === SRC.transition || SILENT_OVERLAYS.has(name)) return null;
      try {
        if (kinds.get(name) === 'browser_source') {
          const { inputSettings } = await call('GetInputSettings', name);
          if (!inputSettings.reroute_audio) return null;
        }
        const { inputVolumeDb: db } = await call('GetInputVolume', name);
        const [{ inputMuted: muted }, { monitorType }] = await Promise.all([
          call('GetInputMute', name), call('GetInputAudioMonitorType', name).catch(() => ({}))
        ]);
        const fx = ixMics.has(name) ? await this.readFx(name) : null;
        return { name, label: labels.get(name) || name, defaultColor: colors.get(name) || 'slate', volumeDb: Number.isFinite(db) ? db : null, muted, monitorType, fx, managed: MANAGED_INPUT.test(name), microphone: microphones.has(name) || /^(wasapi|coreaudio|pulse)_input_capture$/.test(kinds.get(name) || '') };
      } catch {
        return null;
      }
    }));
    if (this.audioRefresh === generation) {
      this.globalAudio = globals;
      this.set({ audio: channels.filter(Boolean) });
    }
  }

  /** Mic processing as the panel shows it: gain dB, noise on/off, compressor preset, sync ms. */
  async readFx(name) {
    const [{ filters }, sync] = await Promise.all([
      this.obs.call('GetSourceFilterList', { sourceName: name }),
      this.obs.call('GetInputAudioSyncOffset', { inputName: name }).catch(() => ({ inputAudioSyncOffset: 0 }))
    ]);
    const f = (n) => filters.find((x) => x.filterName === n);
    const gain = f(FX.gain), noise = f(FX.noise), comp = f(FX.comp);
    return {
      gain: gain ? Number(gain.filterSettings?.db) || 0 : null,
      noise: noise ? !!noise.filterEnabled : null,
      comp: !comp ? null : !comp.filterEnabled ? 'off' : (Number(comp.filterSettings?.ratio) || 0) >= 8 ? 'strong' : 'speech',
      sync: sync.inputAudioSyncOffset || 0
    };
  }

  async refreshFx(name) {
    if (!this.state.audio.some((a) => a.name === name && a.fx)) return;
    const fx = await this.readFx(name).catch(() => null);
    if (fx) this.updateAudio(name, { fx });
  }

  updateAudio(name, patch) {
    if (this.state.audio.some((a) => a.name === name)) {
      this.set({ audio: this.state.audio.map((a) => a.name === name ? { ...a, ...patch } : a) });
    }
  }

  onObsEvent(type, d) {
    switch (type) {
      case 'CurrentProgramSceneChanged':
        this.events.scene++;
        this.set({ program: sceneByObsName(d.sceneName)?.id ?? null, programName: d.sceneName });
        break;
      case 'CurrentPreviewSceneChanged':
        this.events.scene++;
        this.set({ preview: sceneByObsName(d.sceneName)?.id ?? null });
        break;
      case 'StudioModeStateChanged':
        this.events.scene++;
        this.set(d.studioModeEnabled ? { studio: true } : { studio: false, preview: null });
        break;
      case 'StreamStateChanged':
        this.events.stream++;
        this.set({ stream: { ...this.state.stream, active: d.outputActive } });
        break;
      case 'RecordStateChanged':
        this.events.record++;
        this.set({ record: { ...this.state.record, active: d.outputActive } });
        break;
      case 'InputMuteStateChanged':
        this.updateAudio(d.inputName, { muted: d.inputMuted });
        break;
      case 'InputVolumeChanged':
        this.updateAudio(d.inputName, { volumeDb: Number.isFinite(d.inputVolumeDb) ? d.inputVolumeDb : null });
        break;
      case 'InputAudioMonitorTypeChanged':
        this.updateAudio(d.inputName, { monitorType: d.monitorType });
        break;
      case 'InputVolumeMeters': {
        const channels = new Set(this.state.audio.map((a) => a.name));
        const levels = Object.create(null);
        for (const inp of d.inputs) {
          if (channels.has(inp.inputName)) levels[inp.inputName] = (inp.inputLevelsMul || []).slice(0, 2).map((ch) => meterDb(ch[1]));
        }
        this.levels = levels;
        this.levelsDirty = true;
        break;
      }
      case 'CurrentSceneCollectionChanged':
      case 'SceneListChanged':
      case 'InputCreated':
      case 'InputRemoved':
      case 'InputNameChanged':
        this.refreshAll().catch(() => {});
        break;
      case 'SourceFilterEnableStateChanged':
      case 'SourceFilterSettingsChanged':
        this.refreshFx(d.sourceName).catch(() => {});
        break;
      case 'InputAudioSyncOffsetChanged':
        this.refreshFx(d.inputName).catch(() => {});
        break;
      case 'InputSettingsChanged':
        if (/^IX Guest( |$)/.test(d.inputName) || Object.hasOwn(d.inputSettings || {}, 'reroute_audio')) {
          this.refreshAudio().catch(() => {});
        }
        break;
    }
  }

  async poll() {
    if (!this.obs.status.connected) return;
    try {
      const s = await this.obs.call('GetStats');
      const drop = s.outputTotalFrames ? (100 * s.outputSkippedFrames) / s.outputTotalFrames : 0;
      const stats = { fps: Math.round(s.activeFps), cpu: Math.round(s.cpuUsage), drop: Math.round(drop * 10) / 10 };
      const patch = { stats };
      if (this.state.stream.active) {
        const before = this.events.stream;
        const st = await this.obs.call('GetStreamStatus');
        if (before === this.events.stream) patch.stream = { active: st.outputActive, timecode: (st.outputTimecode || '').split('.')[0] };
      }
      if (this.state.record.active) {
        const before = this.events.record;
        const rc = await this.obs.call('GetRecordStatus');
        if (before === this.events.record) patch.record = { active: rc.outputActive, timecode: (rc.outputTimecode || '').split('.')[0] };
      }
      this.set(patch);
    } catch {}
    if (++this.pollTick % 2 === 0) await this.probeCameras().catch(() => {});
  }

  /** A used camera whose picture is fully transparent (or that OBS cannot capture) counts as down.
   *  Only cameras with a device chosen: "no camera picked yet" is setup, not a lost camera. */
  async probeCameras() {
    if (!this.state.installed) return this.state.down.length && this.set({ down: [] });
    const layout = this.layout();
    const picked = new Set(this.store.station.devices.cameras.filter((c) => c.device).map((c) => c.id));
    const used = new Map([layout.camera, ...layout.talk.filter((b) => b.kind === 'camera')].filter((c) => c && picked.has(c.id)).map((c) => [c.id, c.obs]));
    const down = [];
    for (const [id, obs] of used) {
      const ok = await this.obs.call('GetSourceScreenshot', { sourceName: obs, imageFormat: 'png', imageWidth: 16, imageHeight: 9 })
        .then(({ imageData }) => pngHasPicture(Buffer.from(imageData.split(',')[1] || '', 'base64')), () => false);
      if (!ok) down.push(id);
    }
    if (down.join() !== this.state.down.join()) this.set({ down });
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

  /** Run the configured picture and audio transition around the Program switch. */
  async withTransition(go, from, to) {
    const { transition, audioFade, waitingClips } = this.store.show;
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
    const cueWaiting = (audioFade || overlap) && waitingClips?.length && (enteringWaiting || leavingWaiting);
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
        const at = Date.now();
        this.wipeUntil = at + WIPE_DURATION_MS + WIPE_RENDER_MARGIN_MS;
        this.hub.send('wipe', { at, duration: WIPE_DURATION_MS + WIPE_RENDER_MARGIN_MS });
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
      if (plan) await this.sceneAudio.levels([...plan.outgoing, ...plan.incoming], 0);
      if (wipe && overlap) await this.useTransition('cut_transition').catch(() => {});
    }
  }

  switchProgram(id) {
    const s = sceneById(id);
    if (!s) throw new Error('ไม่รู้จัก Scene นี้');
    return this.changeProgram(async () => {
      const current = async () => (await this.obs.call('GetCurrentProgramScene')).currentProgramSceneName;
      const from = await current();
      if (from === s.obs) return;
      const go = () => this.obs.call('SetCurrentProgramScene', { sceneName: s.obs });
      await this.withTransition(go, from, s.obs);
      // Confirm after the handover so OBS never receives a second cut during its fade.
      if (this.state.programName !== s.obs) {
        if (await current() !== s.obs) {
          await go();
          if (this.state.programName !== s.obs && await current() !== s.obs) return;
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
    if (this.state.stream.active || this.state.record.active || this.state.install.running) {
      throw Object.assign(new Error(`${what}ได้เมื่อไม่ได้ไลฟ์ อัดวิดีโอ หรือติดตั้ง Scene`), { statusCode: 409 });
    }
  }

  async showReplaced() {
    clearTimeout(this.ltTimer);
    this.set({ lowerThird: { speakerId: null, until: 0 }, countdown: { endsAt: null } });
    await this.applyDevices();
  }

  // ---------- actions from the Control Panel ----------

  async action(a) {
    if (this.state.install?.running && ['scene', 'take', 'studio', 'stream', 'record', 'safe'].includes(a.type)) {
      throw new Error('รอให้ติดตั้ง Scene เสร็จก่อน');
    }
    const show = this.store.show;
    switch (a.type) {
      case 'loadDemoShow': {
        this.assertCanReplaceShow('โหลดเทมเพลต');
        this.store.loadDemoShow();
        return this.showReplaced();
      }
      case 'scene': {
        const target = sceneById(a.id);
        if (!target) throw new Error('ไม่รู้จัก Scene นี้');
        if (a.id === 'waiting' && !this.state.waitingInstalled) throw new Error('ติดตั้ง Scene Waiting ในแท็บตั้งค่าก่อน');
        await this.safeChange?.catch(() => {});
        // Picking a scene during Safe leaves Safe: give the mics back too.
        if (this.state.safe.active) await this.leaveSafeAudio();
        if (this.state.studio) return this.obs.call('SetCurrentPreviewScene', { sceneName: target.obs });
        return this.switchProgram(a.id);
      }
      case 'take':
        return this.changeProgram(async () => {
          const go = () => this.obs.call('TriggerStudioModeTransition');
          if (!show.audioFade && show.transition !== 'fade') return this.withTransition(go);
          const [program, preview] = await Promise.all([
            this.obs.call('GetCurrentProgramScene'), this.obs.call('GetCurrentPreviewScene')
          ]);
          return this.withTransition(go, program.currentProgramSceneName, preview.currentPreviewSceneName);
        });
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
        return this.obs.call(a.on ? 'StartStream' : 'StopStream');
      case 'record':
        return this.obs.call(a.on ? 'StartRecord' : 'StopRecord');
      case 'mute':
        return this.obs.call('SetInputMute', { inputName: a.input, inputMuted: !!a.muted });
      case 'volume':
        if (!this.state.audio.some((channel) => channel.name === a.input)) throw new Error('ไม่พบแชนเนลเสียงนี้');
        if (!Number.isFinite(a.db) || a.db < -100 || a.db > 26) throw new Error('ระดับเสียงต้องอยู่ระหว่าง −100 ถึง +26 dB');
        return this.obs.call('SetInputVolume', { inputName: a.input, inputVolumeDb: a.db });
      case 'audioMonitoring':
        if (!this.state.audio.some((channel) => channel.name === a.input && channel.monitorType)) throw new Error('แชนเนลนี้ไม่รองรับ Audio Monitoring');
        if (!MONITOR_TYPES.has(a.monitorType)) throw new Error('โหมดฟังเสียงไม่ถูกต้อง');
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
        if (!(a.key in show.overlays)) throw new Error('ไม่รู้จัก overlay นี้');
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
      case 'safe': {
        const change = (this.safeChange || Promise.resolve()).catch(() => {}).then(() => a.on ? this.enterSafe() : this.exitSafe());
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
      case 'brand': {
        const s = a.patch?.socials || {};
        for (const k of ['facebook', 'line', 'website']) if (typeof s[k] === 'string') show.brand.socials[k] = s[k].slice(0, 120);
        if (typeof a.patch?.tagline === 'string') show.brand.tagline = a.patch.tagline.slice(0, 160);
        return this.showSaved();
      }
      case 'speakerAdd': {
        const id = newId();
        show.speakers.push({ id, name: String(a.name || 'ผู้พูดใหม่').slice(0, 80), role: String(a.role || '').slice(0, 120) });
        this.showSaved();
        return { id };
      }
      case 'speakerUpdate': {
        const sp = show.speakers.find((x) => x.id === a.id);
        if (!sp) throw new Error('ไม่พบผู้พูด');
        if (typeof a.name === 'string') sp.name = a.name.slice(0, 80);
        if (typeof a.role === 'string') sp.role = a.role.slice(0, 120);
        return this.showSaved();
      }
      case 'speakerDelete':
        show.speakers = show.speakers.filter((x) => x.id !== a.id);
        return this.showSaved();
      case 'speakerMove':
        show.speakers = move(show.speakers, a.id, a.dir);
        return this.showSaved();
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
      case 'camera': {
        const cam = this.store.station.devices.cameras.find((c) => c.id === a.id);
        if (!cam) throw new Error('ไม่พบกล้องนี้');
        show.activeCamera = cam.id;
        this.showSaved();
        if (this.state.installed) await this.queueDevices(() => this.installer.showCamera(this.store.station.devices.cameras, cam.obs));
        return;
      }
      case 'screen': {
        const scr = this.store.station.devices.screens.find((c) => c.id === a.id);
        if (!scr) throw new Error('ไม่พบจอนี้');
        show.activeScreen = scr.id;
        this.showSaved();
        if (this.state.installed) await this.queueDevices(() => this.installer.showScreen(this.store.station.devices.screens, scr.obs));
        return;
      }
      case 'talk': return this.talkChange(a);
      case 'presLayout': {
        if (a.mode !== 'split' && a.mode !== 'full') throw new Error('รูปแบบหน้านำเสนอไม่ถูกต้อง');
        if (show.presLayout === a.mode) return;
        show.presLayout = a.mode;
        this.store.saveShow();
        // Whichever side covers more goes first: OBS before the graphics drop their background,
        // the graphics' background before OBS shrinks the screen back.
        const obsMove = () => this.state.installed && this.queueDevices(() => this.installer.applyPresLayout(this.layout(), this.store.station.devices));
        if (a.mode === 'full') await obsMove();
        this.hub.changed();
        if (a.mode === 'split') await obsMove();
        return;
      }
      case 'mixerFx': return this.mixerFx(a);
      case 'reloadOverlays':
        return this.reloadOverlays();
      case 'lowerThirdSeconds':
        show.lowerThirdSeconds = Math.min(30, Math.max(3, Number(a.seconds) || 8));
        return this.showSaved();
      default:
        throw new Error('ไม่รู้จักคำสั่ง ' + a.type);
    }
  }

  async enterSafe() {
    if (this.state.safe.active) return;
    const prevMutes = {};
    for (const a of this.state.audio) if (a.microphone || a.name.startsWith('IX Mic ')) prevMutes[a.name] = a.muted;
    this.set({ safe: { active: true, prevScene: this.state.program, prevSceneName: this.state.programName, prevMutes } });
    // Audio is the urgent part: mute first, all at once. Then go to BRB with the
    // show's transition (Logo Wipe covers the screen within ~0.4s).
    await Promise.all(Object.keys(prevMutes).map((name) => this.obs.call('SetInputMute', { inputName: name, inputMuted: true }).catch(() => {})));
    if (this.state.studio) await this.obs.call('SetStudioModeEnabled', { studioModeEnabled: false });
    await this.switchProgram('brb');
  }

  /** Turn Safe off and restore mic mutes; returns where Safe was entered from. */
  async leaveSafeAudio() {
    const { prevScene, prevSceneName, prevMutes } = this.state.safe;
    this.set({ safe: { active: false, prevScene: null, prevSceneName: null, prevMutes: {} } });
    for (const [name, muted] of Object.entries(prevMutes || {})) await this.obs.call('SetInputMute', { inputName: name, inputMuted: muted }).catch(() => {});
    return { prevScene, prevSceneName };
  }

  async exitSafe() {
    if (!this.state.safe.active) return;
    const { prevScene, prevSceneName } = await this.leaveSafeAudio();
    const brb = sceneById('brb').obs;
    if (prevScene && prevScene !== 'brb') return this.switchProgram(prevScene);
    // Entered from a hand-made OBS scene: go back to it. From BRB (or unknown): Main.
    if (prevSceneName && prevSceneName !== brb && !prevScene) {
      return this.changeProgram(() => this.withTransition(() => this.obs.call('SetCurrentProgramScene', { sceneName: prevSceneName }), this.state.programName, prevSceneName));
    }
    return this.switchProgram('main');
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
    }
    for (const name of [...SCENES.map((s) => SRC.overlay(s.id)), SRC.transition]) {
      if (reloaded.has(name)) continue;
      await this.obs.call('PressInputPropertiesButton', { inputName: name, propertyName: 'refreshnocache' }).catch(() => {});
    }
    if (reloaded.has(WAITING_AUDIO)) await this.refreshAudio();
  }

  // ---------- devices ----------

  layout() {
    return resolveLayout(this.store.show, this.store.station);
  }

  /** One OBS device change at a time; scene switches and installs never interleave with it. */
  queueDevices(work) {
    const run = (this.deviceChange || Promise.resolve()).catch(() => {}).then(work);
    this.deviceChange = run;
    return run.finally(() => { if (this.deviceChange === run) this.deviceChange = null; });
  }

  /** Make OBS match the saved device lists (no-op until the scenes are installed). */
  async applyDevices() {
    if (!this.state.installed || !this.obs.status.connected) return;
    const { station, show } = this.store;
    await this.queueDevices(() => this.installer.syncDevices({ devices: station.devices, guests: show.guests, layout: this.layout() }));
    await this.refreshAudio();
  }

  deviceList(kind) {
    const k = DEVICE_KINDS[kind];
    if (!k) throw new Error('ไม่รู้จักประเภทอุปกรณ์');
    const owner = k.home === 'show' ? this.store.show : this.store.station.devices;
    return { k, owner, list: owner[k.list] };
  }

  saveDevices(kind) {
    if (DEVICE_KINDS[kind].home === 'show') this.store.saveShow();
    else this.store.saveStation();
    this.hub.changed();
  }

  /** Validated editable fields of one device. */
  deviceFields(kind, a) {
    const out = {};
    if (a.name != null) {
      const name = String(a.name).trim().slice(0, 40);
      if (!name) throw new Error('ตั้งชื่ออุปกรณ์ก่อน');
      out.name = name;
    }
    if (kind !== 'guest' && typeof a.device === 'string') out.device = a.device.slice(0, 400);
    if (kind === 'camera' && a.res != null) {
      if (!CAMERA_RES.includes(a.res)) throw new Error('ความละเอียดกล้องไม่ถูกต้อง');
      out.res = a.res;
    }
    if (kind === 'guest' && typeof a.url === 'string') {
      const url = a.url.trim().slice(0, 1000);
      if (url && (!/^https?:\/\//i.test(url) || !URL.canParse(url))) throw new Error('ลิงก์แขกต้องขึ้นต้นด้วย https:// หรือ http://');
      out.url = url;
    }
    return out;
  }

  async deviceAdd(a) {
    const { k, list } = this.deviceList(a.kind);
    if (list.length >= k.max) throw new Error(`เพิ่ม${k.label}ได้สูงสุด ${k.max} ${k.label === 'แขก' ? 'คน' : 'ตัว'}`);
    const fields = this.deviceFields(a.kind, a);
    if (a.kind === 'mic' && !fields.device) fields.device = 'default';
    const dev = newDevice(a.kind, list, fields);
    list.push(dev);
    try { this.saveDevices(a.kind); }
    catch (error) { list.pop(); throw error; }
    await this.applyDevices();
    return { id: dev.id };
  }

  async deviceUpdate(a) {
    const { list } = this.deviceList(a.kind);
    const dev = list.find((d) => d.id === a.id);
    if (!dev) throw new Error('ไม่พบอุปกรณ์นี้');
    const fields = this.deviceFields(a.kind, a);
    const before = { ...dev };
    Object.assign(dev, fields);
    try { this.saveDevices(a.kind); }
    catch (error) { Object.assign(dev, before); throw error; }
    // A new name only changes labels; anything else has to reach OBS.
    if (Object.keys(fields).some((key) => key !== 'name')) await this.applyDevices();
    else await this.refreshAudio().catch(() => {});
  }

  async deviceRemove(a) {
    if (this.state.stream.active || this.state.record.active) throw new Error('ลบอุปกรณ์ระหว่างไลฟ์หรืออัดไม่ได้ · ปิดเสียงหรือเปลี่ยนกล้องแทน');
    const { owner, k, list } = this.deviceList(a.kind);
    const dev = list.find((d) => d.id === a.id);
    if (!dev) return;
    owner[k.list] = list.filter((d) => d !== dev);
    try { this.saveDevices(a.kind); }
    catch (error) { owner[k.list] = list; throw error; }
    const { station } = this.store;
    if (station.mixerChannels.some((c) => c.input === dev.obs)) {
      station.mixerChannels = station.mixerChannels.filter((c) => c.input !== dev.obs);
      this.store.saveStation();
    }
    await this.applyDevices();
  }

  /** Talk boxes: count 1–4, what each box shows (swapping when taken), its speaker, name plates on/off. */
  async talkChange(a) {
    const talk = this.store.show.talk;
    const before = JSON.stringify(talk);
    if (a.count != null) {
      const n = Math.round(Number(a.count));
      if (!(n >= 1 && n <= TALK_MAX)) throw new Error(`จำนวนกรอบต้องเป็น 1–${TALK_MAX}`);
      talk.count = n;
    }
    if (typeof a.names === 'boolean') talk.names = a.names;
    if (a.box) {
      const i = Number(a.box.index);
      if (!(i >= 0 && i < TALK_MAX)) throw new Error('ไม่พบกรอบนี้');
      const box = talk.boxes[i];
      if (a.box.src !== undefined) {
        const valid = a.box.src === null || this.layoutSources().includes(a.box.src);
        if (!valid) throw new Error('ไม่พบกล้องหรือแขกนี้');
        // Each source has one picture in Talk: taking one that another box shows swaps them.
        const shown = this.layout().talk.map((b) => b.kind && `${b.kind}:${b.id}`);
        const j = shown.indexOf(a.box.src);
        if (a.box.src && j >= 0 && j !== i) talk.boxes[j].src = shown[i] || null;
        box.src = a.box.src;
      }
      if (a.box.speakerId !== undefined) {
        if (a.box.speakerId !== null && !this.store.show.speakers.some((sp) => sp.id === a.box.speakerId)) throw new Error('ไม่พบผู้พูด');
        box.speakerId = a.box.speakerId;
      }
    }
    if (JSON.stringify(talk) === before) return;
    this.showSaved();
    if (this.state.installed) {
      const { station, show } = this.store;
      await this.queueDevices(() => this.installer.applyTalkLayout(this.layout(), station.devices.cameras, show.guests));
    }
  }

  layoutSources() {
    return [...this.store.station.devices.cameras.map((c) => `camera:${c.id}`), ...(this.store.show.guests || []).map((g) => `guest:${g.id}`)];
  }

  /** Mic processing for IX mics: gain, noise suppression, compressor preset, sync offset. */
  async mixerFx(a) {
    const channel = this.state.audio.find((c) => c.name === a.input);
    if (!channel?.fx) throw new Error('ปรับเสียงได้เฉพาะไมค์ที่เพิ่มในหน้าอุปกรณ์');
    const sourceName = a.input;
    if (a.gain != null) {
      const db = Number(a.gain);
      if (!Number.isFinite(db) || db < -30 || db > 30) throw new Error('Gain ต้องอยู่ระหว่าง −30 ถึง +30 dB');
      await this.obs.call('SetSourceFilterSettings', { sourceName, filterName: FX.gain, filterSettings: { db }, overlay: true });
    }
    if (typeof a.noise === 'boolean') {
      await this.obs.call('SetSourceFilterEnabled', { sourceName, filterName: FX.noise, filterEnabled: a.noise });
    }
    if (a.comp != null) {
      if (!['off', 'speech', 'strong'].includes(a.comp)) throw new Error('โหมด Compressor ไม่ถูกต้อง');
      if (a.comp !== 'off') await this.obs.call('SetSourceFilterSettings', { sourceName, filterName: FX.comp, filterSettings: COMP_PRESETS[a.comp], overlay: true });
      await this.obs.call('SetSourceFilterEnabled', { sourceName, filterName: FX.comp, filterEnabled: a.comp !== 'off' });
    }
    if (a.sync != null) {
      const ms = Math.round(Number(a.sync));
      if (!Number.isFinite(ms) || ms < 0 || ms > 2000) throw new Error('ชดเชยเสียงได้ 0–2000 ms');
      await this.obs.call('SetInputAudioSyncOffset', { inputName: sourceName, inputAudioSyncOffset: ms });
    }
    await this.refreshFx(sourceName);
  }

  async install() {
    if (this.state.install.running) throw new Error('กำลังติดตั้งอยู่');
    const log = [];
    const push = (line) => {
      log.push(line);
      this.set({ install: { running: true, log: [...log] } });
    };
    this.set({ install: { running: true, log } });
    try {
      await this.installer.install({
        overlayUrl: this.urls.overlay,
        transitionUrl: this.urls.transition(),
        devices: this.store.station.devices,
        guests: this.store.show.guests,
        layout: this.layout(),
        musicFile: this.store.musicFile(),
        log: push
      });
      await this.refreshAll();
    } catch (e) {
      push('ผิดพลาด: ' + e.message);
      throw e;
    } finally {
      this.set({ install: { running: false, log: [...log] } });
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
    if (!cameras.length) ok('กล้องพร้อม', false, 'ยังไม่มีกล้อง · เพิ่มในหน้าอุปกรณ์', true);
    for (const cam of cameras) {
      const down = this.state.down.includes(cam.id);
      ok(`${cam.name} พร้อม`, !!cam.device && !down, !cam.device ? 'ยังไม่ได้เลือกกล้อง' : down ? 'ไม่มีภาพ' : 'ผ่าน', true);
    }
    const micNames = new Set(micList.map((m) => m.obs));
    const mics = this.state.audio.filter((a) => micNames.has(a.name));
    const silent = mics.filter((m) => m.muted || Math.max(-60, ...(this.levels[m.name] || [])) <= -59).map((m) => m.label);
    ok('ไมค์มีสัญญาณ', mics.length > 0 && silent.length === 0, mics.length === 0 ? 'ยังไม่มีไมค์' : silent.length ? `${silent.join(', ')} ไม่มีเสียง` : 'ผ่าน', true);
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
