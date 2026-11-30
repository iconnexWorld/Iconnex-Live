// The live controller: owns runtime state, turns panel actions into OBS
// requests, and mirrors OBS events back into state for every client.
import fs from 'node:fs';
import path from 'node:path';
import { BOOTH_DECKS, BOOTH_OVERLAY, BOOTH_SCREEN, COLLECTION, PRES_CAM_SCENE, SCENES, SRC, MUSIC_SLOTS, sceneById, sceneByObsName } from './scenes.js';
import { Installer, FX, COMP_PRESETS } from './installer.js';
import { DEVICE_KINDS, CAMERA_RES, TALK_MAX, MANAGED_INPUT, newDevice, resolveLayout, speakingNow } from './devices.js';
import { pngHasPicture } from './png.js';
import { SCENE_AUDIO_FADE_MS, SceneAudioFade } from './scene-audio.js';
import { newId, removePartnerLogo, SCENE_MUSIC_DIR } from './store.js';
import { sceneMusicTracks } from './scene-music.js';
import { isLocalHost } from './net.js';
import { BoothPlayback } from './booth.js';
import { startAutoRehearsal } from './rehearsal.js';
import { Rundown, validateRundown } from './rundown.js';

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
const SILENT_OVERLAYS = new Set([...SCENES.filter(({ id }) => id !== 'waiting').map(({ id }) => SRC.overlay(id)), BOOTH_OVERLAY]);
const MANAGED_GRAPHICS = new Set([...SILENT_OVERLAYS, WAITING_AUDIO, SRC.transition, ...BOOTH_DECKS.map((deck) => deck.input)]);
const MIXER_COLORS = new Set(['blue', 'teal', 'amber', 'violet', 'rose', 'slate']);
const MONITOR_TYPES = new Set(['OBS_MONITORING_TYPE_NONE', 'OBS_MONITORING_TYPE_MONITOR_ONLY', 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT']);
const MIC_COLORS = ['teal', 'violet', 'rose', 'amber', 'blue', 'slate'];
const meterDb = (mul) => mul > 0 ? Math.max(-60, Math.floor(20 * Math.log10(mul))) : -60;
const customSceneId = (name, uuid) => uuid ? `obs:${uuid}` : `obs-name:${encodeURIComponent(name)}`;

export class Live {
  constructor({ store, obs, hub, urls }) {
    this.store = store;
    this.obs = obs;
    this.hub = hub;
    this.urls = urls; // { overlay(sceneId), transition }
    this.installer = new Installer(obs, (id) => this.isManualScene(id));
    this.sceneAudio = new SceneAudioFade(obs);
    this.booth = new BoothPlayback(this);
    this.rundown = new Rundown(this);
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
      countdown: { endsAt: null },
      waitingPlayback: null,
      boothScreen: { on: false, muted: false }, // venue screen looping clips apart from Program
      down: [], // camera ids with no picture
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
      await this.booth.recover();
      await this.sceneAudio.recover(this.state.audio.map((channel) => channel.name));
      await this.queueDevices(() => this.syncSceneMusic());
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
      this.rundown.stop('OBS ขาดการเชื่อมต่อ · คืนการควบคุมแล้ว');
      this.booth.cancelPending();
      this._currentTransition = this._transitions = null;
      this.collectionChanging = false;
      this.sceneRefresh++;
      this.audioRefresh++;
      this.events.stream++;
      this.events.record++;
      this.streamStarting = this.recordStarting = false;
      this.levels = {};
      this.set({ installed: false, waitingInstalled: false, customScenes: [], sceneSources: [], audio: [], speaking: [] });
    });
    obs.on('event', (type, data) => {
      if (type === 'CurrentSceneTransitionChanged') this._currentTransition = null;
      if (type === 'SceneTransitionCreated' || type === 'SceneTransitionRemoved') this._transitions = null;
      this.onObsEvent(type, data);
    });

    setInterval(() => this.poll(), 1000);
    setInterval(() => {
      const run = this.rundown.run;
      if (run?.status === 'running' && run.steps[run.index]?.type === 'clip') void this.rundown.tick();
    }, 120);
    setInterval(() => {
      if (!this.levelsDirty) return;
      this.levelsDirty = false;
      this.hub.send('levels', this.levels, 'panel');
    }, 100);
  }

  set(patch) {
    Object.assign(this.state, patch);
    if (patch.stream?.active) this.state.rehearsal = null;
    this.hub.changed();
  }

  sceneId(name, customScenes = this.state.customScenes) {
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
      const { program, preview, studio, lowerThird, countdown, waitingPlayback, audio } = this.state;
      const partners = show.partners.map(({ id, name, tier, on, logo, mock }) => ({ id, name, tier, on, logo, ...(mock ? { mock: true } : {}) }));
      const waitingClipAudio = audio.some((channel) => channel.name === WAITING_AUDIO && !channel.muted);
      const waitingClips = show.waitingClips?.filter((clip) => clip.waiting !== false);
      const library = new Set(show.waitingClips?.map((clip) => clip.file));
      const boothScreen = { on: !!this.state.boothScreen?.on, clips: (show.booth?.loop || []).filter((file) => library.has(file)) };
      return { show: { ...show, waitingClips, partners }, live: { program, preview, studio, lowerThird, countdown, waitingClipAudio, waitingPlayback, down: this.state.down, speaking: this.state.speaking, layout: this.layout(), manualScenes: station.manualScenes || [], booth: this.booth?.onAir() ?? null, boothScreen } };
    }
    const mixer = new Map(station.mixerChannels.map((channel) => [channel.input, channel]));
    const audio = this.state.audio.map((channel) => {
      const custom = mixer.get(channel.name);
      return { ...channel, alias: custom?.alias || '', color: custom?.color || '', hidden: !!custom?.hidden };
    });
    const { customScenes = [], ...state } = this.state;
    return {
      show,
      live: { ...state, audio, layout: this.layout(), booth: this.booth?.snapshot(), rundown: this.rundown?.snapshot() },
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
        music: this.store.musicFile()?.split(/[\\/]/).pop() || null
      }
    };
  }

  // ---------- OBS state sync ----------

  async refreshAll() {
    if (this.collectionChanging) return;
    const obs = this.obs;
    const generation = ++this.sceneRefresh;
    const since = { ...this.events };
    const [collection, sceneList, studio, stream, record] = await Promise.all([
      obs.call('GetSceneCollectionList'), obs.call('GetSceneList'),
      obs.call('GetStudioModeEnabled'), obs.call('GetStreamStatus'), obs.call('GetRecordStatus')
    ]);
    const { currentSceneCollectionName } = collection;
    const { scenes } = sceneList;
    const names = new Set(scenes.map((s) => s.sceneName));
    const installed = currentSceneCollectionName === COLLECTION && SCENES.every((s) => s.id === 'waiting' || names.has(s.obs));
    const customScenes = currentSceneCollectionName === COLLECTION
      ? scenes.filter(({ sceneName }) => sceneName !== PRES_CAM_SCENE && !sceneByObsName(sceneName) && !BOOTH_DECKS.some((deck) => deck.obs === sceneName))
        .sort((a, b) => a.sceneIndex - b.sceneIndex)
        .map(({ sceneName, sceneUuid }) => ({ id: customSceneId(sceneName, sceneUuid), obs: sceneName, uuid: sceneUuid }))
      : [];
    const currentProgramSceneName = sceneList.currentProgramSceneName
      ?? (await obs.call('GetCurrentProgramScene')).currentProgramSceneName;
    const { studioModeEnabled } = studio;
    const previewName = studioModeEnabled
      ? sceneList.currentPreviewSceneName ?? (await obs.call('GetCurrentPreviewScene').catch(() => null))?.currentPreviewSceneName ?? null
      : null;
    if (generation !== this.sceneRefresh) return;
    const patch = {
      installed,
      waitingInstalled: installed && names.has(sceneById('waiting').obs),
      collection: currentSceneCollectionName,
      customScenes
    };
    if (since.scene === this.events.scene) Object.assign(patch, {
      programName: currentProgramSceneName,
      studio: studioModeEnabled,
      previewName
    });
    patch.program = this.sceneId(Object.hasOwn(patch, 'programName') ? patch.programName : this.state.programName, customScenes);
    patch.preview = this.sceneId(Object.hasOwn(patch, 'previewName') ? patch.previewName : this.state.previewName, customScenes);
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
      ...Object.values(MUSIC_SLOTS).map(({ input, label }) => [input, 'เพลง · ' + label]),
      ...BOOTH_DECKS.map((deck) => [deck.input, `คลิปบูธ ${deck.input.at(-1)}`]),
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
      const sceneSources = this.state.collection === COLLECTION
        ? [...kinds.keys()].filter((name) => !MANAGED_GRAPHICS.has(name) && !globals.has(name)).sort((a, b) => a.localeCompare(b))
        : [];
      this.set({ audio: channels.filter(Boolean), sceneSources });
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
      const update = { audio: this.state.audio.map((a) => a.name === name ? { ...a, ...patch } : a) };
      const safe = this.state.safe;
      if (safe?.active && !safe.pending && typeof patch.muted === 'boolean' && Object.hasOwn(safe.prevMutes, name)) {
        const unmuted = safe.unmuted.filter((input) => input !== name);
        if (!patch.muted) unmuted.push(name);
        update.safe = { ...safe, unmuted, unverified: safe.unverified.filter((input) => input !== name) };
      }
      this.set(update);
    }
  }

  onObsEvent(type, d) {
    switch (type) {
      case 'CurrentProgramSceneChanged':
        this.events.scene++;
        this.set({
          program: this.sceneId(d.sceneName), programName: d.sceneName,
          ...(this.state.safe?.active && !this.state.safe.pending ? {
            safe: { ...this.state.safe, sceneFailed: d.sceneName !== sceneById('brb').obs }
          } : {})
        });
        this.booth?.programChanged(d.sceneName);
        this.rundown?.programChanged(d.sceneName);
        break;
      case 'CurrentPreviewSceneChanged':
        this.events.scene++;
        this.set({ preview: this.sceneId(d.sceneName), previewName: d.sceneName });
        break;
      case 'StudioModeStateChanged':
        this.events.scene++;
        this.set(d.studioModeEnabled ? { studio: true } : { studio: false, preview: null, previewName: null });
        if (d.studioModeEnabled) this.refreshAll().catch(() => {});
        break;
      case 'StreamStateChanged':
        this.events.stream++;
        this.streamStarting = d.outputState === 'OBS_WEBSOCKET_OUTPUT_STARTING';
        this.set({ stream: { ...this.state.stream, active: d.outputActive } });
        void this.rundown?.tick();
        break;
      case 'RecordStateChanged':
        this.events.record++;
        this.recordStarting = d.outputState === 'OBS_WEBSOCKET_OUTPUT_STARTING';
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
        const muted = new Set(this.state.audio.filter((ch) => ch.muted).map((ch) => ch.name));
        const speaking = speakingNow(this.store.station.devices.mics, levels, muted, this.heard, Date.now());
        if (speaking.join() !== this.state.speaking.join()) this.set({ speaking });
        break;
      }
      case 'CurrentSceneCollectionChanging':
        this.collectionChanging = true;
        this.sceneRefresh++;
        this.audioRefresh++;
        this.set({ installed: false, waitingInstalled: false, customScenes: [], sceneSources: [] });
        break;
      case 'CurrentSceneCollectionChanged':
        this.collectionChanging = false;
        // Fall through to refresh the new collection.
      case 'SceneNameChanged':
      case 'SceneListChanged':
        if (!this.state.install.running) this.refreshAll().catch(() => {});
        break;
      case 'InputCreated':
      case 'InputRemoved':
      case 'InputNameChanged':
        if (!this.collectionChanging && !this.state.install.running) this.refreshAudio().catch(() => {});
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
      case 'MediaInputPlaybackEnded':
        if (this.booth?.current?.deck.input === d.inputName) this.booth.poll();
        if (this.booth?.current?.mode === 'script' && this.booth.current.deck.input === d.inputName) void this.rundown?.tick();
        if (!isLocalHost(this.store.station?.obs?.host)) {
          const slot = Object.entries(MUSIC_SLOTS).find(([, config]) => config.loop && config.input === d.inputName);
          if (slot && sceneMusicTracks(this.store.show.sceneMusic)[slot[0]]) {
            this.obs.call('GetCurrentProgramScene').then(({ currentProgramSceneName }) => {
              if (slot[1].scenes.includes(sceneByObsName(currentProgramSceneName)?.id)) {
                return this.obs.call('TriggerMediaInputAction', { inputName: d.inputName, mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART' });
              }
            }).catch(() => {});
          }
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
      const beforeStream = this.events.stream;
      if (this.state.stream.active || this.state.rehearsal) {
        const st = await this.obs.call('GetStreamStatus');
        patch.stream = { active: st.outputActive, timecode: (st.outputTimecode || '').split('.')[0] };
      }
      if (this.state.record.active) {
        const before = this.events.record;
        const rc = await this.obs.call('GetRecordStatus');
        if (before === this.events.record) patch.record = { active: rc.outputActive, timecode: (rc.outputTimecode || '').split('.')[0] };
      }
      if (beforeStream !== this.events.stream) delete patch.stream;
      this.set(patch);
    } catch {}
    if (++this.pollTick % 2 === 0) await this.probeCameras().catch(() => {});
    await this.booth?.poll();
    await this.rundown?.tick();
  }

  /** A used camera whose picture is fully transparent (or that OBS cannot capture) counts as down.
   *  Only cameras with a device chosen: "no camera picked yet" is setup, not a lost camera. */
  async probeCameras() {
    if (!this.state.installed) return this.state.down.length && this.set({ down: [] });
    const layout = this.layout();
    const picked = new Set(this.store.station.devices.cameras.filter((c) => c.device).map((c) => c.id));
    const usedCameras = this.isManualScene('talk') ? [] : layout.talk.filter((b) => b.kind === 'camera');
    if (!this.isManualScene('main') || !this.isManualScene('presentation')) usedCameras.push(layout.camera);
    const used = new Map(usedCameras.filter((c) => c && picked.has(c.id)).map((c) => [c.id, c.obs]));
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
      if (plan) await this.sceneAudio.levels([...plan.outgoing, ...plan.incoming], 0);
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
    if (this.state.stream.active || this.state.record.active || this.state.install.running || this.booth?.busy || this.booth?.current) {
      throw Object.assign(new Error(`${what}ได้เมื่อไม่ได้ไลฟ์ อัดวิดีโอ หรือติดตั้ง Scene`), { statusCode: 409 });
    }
  }

  async showReplaced() {
    if (this.rundown) this.rundown.run = null;
    clearTimeout(this.ltTimer);
    this.set({ lowerThird: { speakerId: null, until: 0 }, countdown: { endsAt: null } });
    await this.applyDevices();
    await this.queueDevices(() => this.syncSceneMusic());
  }

  sceneMusicContext() {
    const tracks = sceneMusicTracks(this.store.show.sceneMusic);
    const local = isLocalHost(this.store.station.obs.host);
    return {
      musicFile: this.store.musicFile(),
      sceneMusic: Object.fromEntries(Object.entries(tracks).map(([slot, track]) => {
        const file = track && path.join(SCENE_MUSIC_DIR, track.file);
        return [slot, file && fs.existsSync(file) ? (local ? file : this.urls.music(track.file)) : null];
      }))
    };
  }

  async syncSceneMusic() {
    if (!this.state.installed || !this.obs.status.connected || this.collectionChanging || this.state.install.running) return;
    try {
      await this.installer.syncSceneMusic(this.sceneMusicContext());
      this.set({ musicWarning: '' });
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
      return this.state.musicWarning;
    });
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
        if (name === PRES_CAM_SCENE || sceneByObsName(name) || this.sceneId(name)) throw new Error('มีฉากชื่อนี้แล้ว');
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
        'rehearsalEnd', 'rehearsalAuto', 'countdown', 'rundownSave'].includes(a.type)) {
        throw new Error('กดหยุดสคริปต์ก่อนเปลี่ยนฉากหรือแก้ลำดับ');
      }
    }
    if (this.autoRehearsal && this.state.rehearsal === this.autoRehearsal.session && rehearsalRun !== this.autoRehearsal && [
      'scene', 'take', 'studio', 'record', 'safe', 'countdown', 'mute', 'rehearsalEnd',
      'boothLoop', 'boothInsert', 'playClip', 'boothReturn', 'boothTalk'
    ].includes(a.type)) throw new Error('รอให้ซ้อมอัตโนมัติจบ หรือกดหยุดทดสอบ');
    if (this.state.install?.running && ['scene', 'take', 'studio', 'stream', 'record', 'safe', 'rehearsalStart', 'rehearsalEnd'].includes(a.type)) {
      throw new Error('รอให้ติดตั้ง Scene เสร็จก่อน');
    }
    if (this.outputChange === 'rehearsalEnd' && ['scene', 'take', 'studio', 'safe'].includes(a.type)) {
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
      case 'createCustomScene':
      case 'addSceneSource':
      case 'addCustomSceneSource':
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
        // playClip: any library clip, full screen once, then back to the scene it left.
        return this.booth.start({ boothLoop: 'loop', boothInsert: 'insert', playClip: 'clip' }[a.type], a.file);
      case 'boothReturn':
        return this.booth.returnToInterview();
      case 'boothTalk':
        if (!this.state.installed || this.state.install.running || this.state.safe.active || this.safeChange) {
          throw new Error('เชื่อมต่อ OBS และออกจาก Safe ก่อนขึ้นฉากสัมภาษณ์');
        }
        this.booth.cancelPending();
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
        return this.set({ boothScreen: { ...this.state.boothScreen, on: a.on } });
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
        if (this.state.studio) return this.obs.call('SetCurrentPreviewScene', { sceneName: target.obs });
        this.booth?.cancelPending();
        await this.switchProgram(a.id, rehearsalRun?.guard);
        if (a.id !== 'brb' && this.state.safe.active) await this.leaveSafeAudio();
        return;
      }
      case 'take': {
        await this.safeChange?.catch(() => {});
        this.booth?.cancelPending();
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
          if (this.state.safe.active && preview !== sceneById('brb').obs) await this.leaveSafeAudio();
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
        const limits = a.type === 'event' ? { name: 120, place: 120 } : { name: 120, person: 120, phone: 60, line: 60, website: 120, contact: 200 };
        const target = show[a.type];
        for (const [k, max] of Object.entries(limits)) if (typeof a.patch?.[k] === 'string') target[k] = a.patch[k].slice(0, max);
        const oldLogo = target.logo;
        if (a.patch?.logo === '') target.logo = '';
        this.showSaved();
        if (oldLogo && !target.logo) removePartnerLogo(show, oldLogo);
        return;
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

  async enterSafe(guard) {
    guard?.();
    if (this.state.safe.active) return;
    const returnScene = this.booth?.current?.returnScene;
    this.booth?.cancelPending();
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
  async leaveSafeAudio() {
    const { prevMutes } = this.state.safe;
    this.set({ safe: { ...this.state.safe, pending: true } });
    const mics = Object.entries(prevMutes || {});
    const results = await Promise.allSettled(mics.map(([name, muted]) => this.obs.call('SetInputMute', { inputName: name, inputMuted: muted }, 1000)));
    this.set({ safe: { active: false, prevScene: null, prevSceneName: null, prevMutes: {} } });
    const failed = mics.filter((_, i) => results[i].status === 'rejected').map(([name]) => name);
    if (failed.length) throw new Error(`คืนสถานะไมค์ไม่ได้ · ${failed.join(', ')}`);
  }

  async exitSafe(guard) {
    if (!this.state.safe.active) return;
    const { prevScene, prevSceneName } = this.state.safe;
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
    await this.leaveSafeAudio();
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
    if (this.state.installed && (await this.installer.inputNames()).get(BOOTH_OVERLAY) === 'browser_source'
      && await this.installer.refreshBrowserUrl(BOOTH_OVERLAY, this.urls.overlay('booth'))) reloaded.add(BOOTH_OVERLAY);
    for (const name of [...SCENES.map((s) => SRC.overlay(s.id)), SRC.transition, BOOTH_OVERLAY]) {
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
    if (kind === 'mic' && a.speakerId !== undefined) {
      if (a.speakerId && !this.store.show.speakers.some((sp) => sp.id === a.speakerId)) throw new Error('ไม่พบผู้พูด');
      out.speakerId = a.speakerId || null;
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
    // A new name or speaker link only changes labels; anything else has to reach OBS.
    if (Object.keys(fields).some((key) => key !== 'name' && key !== 'speakerId')) await this.applyDevices();
    else await this.refreshAudio().catch(() => {});
  }

  async deviceRemove(a) {
    if (this.state.stream.active || this.state.record.active) throw new Error('ลบอุปกรณ์ระหว่างไลฟ์หรืออัดไม่ได้ · ปิดเสียงหรือเปลี่ยนกล้องแทน');
    if (a.everywhere === true) {
      await this.queueDevices(async () => {
        if (!this.state.installed || !this.obs.status.connected) {
          throw new Error('เชื่อมต่อ OBS และเปิด collection Iconnex Live ก่อนลบออกจากทุกฉาก');
        }
        if (this.state.stream.active || this.state.record.active) throw new Error('หยุดไลฟ์หรืออัดก่อนลบอุปกรณ์');
        const dev = this.deviceList(a.kind).list.find((d) => d.id === a.id);
        if (!dev) return;
        await this.installer.removeInputEverywhere(dev.obs);
        if ((await this.installer.inputNames()).has(dev.obs)) {
          throw new Error('OBS ยังมี Source นี้อยู่ ตรวจรายการ Sources แล้วลองลบอีกครั้ง');
        }
      });
    }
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
    if (this.state.install.running || this.sceneEditing) throw new Error('รอให้ OBS ทำงานปัจจุบันเสร็จก่อนติดตั้ง Scene');
    const log = [];
    const push = (line) => {
      log.push(line);
      this.set({ install: { running: true, log: [...log] } });
    };
    this.set({ install: { running: true, log } });
    try {
      await this.installer.install({ ...this.installContext(), log: push });
      await this.refreshAll();
      this.set({ musicWarning: '' });
    } catch (e) {
      push('ผิดพลาด: ' + e.message);
      await this.refreshAll().catch(() => {});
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
