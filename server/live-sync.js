// OBS → state: reads scenes, outputs and audio from OBS and mirrors OBS events
// into Live.state. Base class of Live (live.js); methods use Live's fields.
import { BOOTH_DECKS, BOOTH_OVERLAY, BOOTH_SCREEN, COLLECTION, fullFrameFor, presentationFor, PRES_CAM_SCENE, presFullFor, REPLAY_SCENE, SCENES, SRC, MUSIC_SLOTS, MUSIC_SCENE_IDS, inner, normalizeFormat, sceneById, sceneByObsName, talkFrames } from './scenes.js';
import { CIRCLE_MASK, CIRCLE_MASK_MATTE, DEVICE_PROP, FX, frameMatches } from './installer.js';
import { MANAGED_INPUT, speakingNow } from './devices.js';
import { pngHasPicture } from './png.js';
import { sceneMusicTracks } from './scene-music.js';
import { isLocalHost } from './net.js';

export const WAITING_AUDIO = SRC.overlay('waiting');
const SILENT_OVERLAYS = new Set([...SCENES.filter(({ id }) => id !== 'waiting').map(({ id }) => SRC.overlay(id)), BOOTH_OVERLAY, BOOTH_SCREEN.input, REPLAY_SCENE.overlay, CIRCLE_MASK_MATTE]);
const MANAGED_GRAPHICS = new Set([...SILENT_OVERLAYS, WAITING_AUDIO, SRC.transition, ...BOOTH_DECKS.map((deck) => deck.input), REPLAY_SCENE.input]);
const MIC_COLORS = ['teal', 'violet', 'rose', 'amber', 'blue', 'slate'];
const PLAYING_MEDIA = new Set(['OBS_MEDIA_STATE_PLAYING', 'OBS_MEDIA_STATE_OPENING', 'OBS_MEDIA_STATE_BUFFERING']);
const STOPPED_MEDIA = new Set(['OBS_MEDIA_STATE_NONE', 'OBS_MEDIA_STATE_STOPPED', 'OBS_MEDIA_STATE_ENDED']);
const meterDb = (mul) => mul > 0 ? Math.max(-60, Math.floor(20 * Math.log10(mul))) : -60;
export const customSceneId = (name, uuid) => uuid ? `obs:${uuid}` : `obs-name:${encodeURIComponent(name)}`;

export class LiveSync {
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
      // The booth screen scene feeds the venue projector only: never offer it as a Program scene.
      ? scenes.filter(({ sceneName }) => sceneName !== PRES_CAM_SCENE && sceneName !== BOOTH_SCREEN.obs && sceneName !== REPLAY_SCENE.obs && !sceneByObsName(sceneName) && !BOOTH_DECKS.some((deck) => deck.obs === sceneName))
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
      [SRC.sharedMusic, 'เพลงต่อเนื่อง · รอ / พัก / จบ'],
      ...Object.values(MUSIC_SLOTS).map(({ input, label }) => [input, 'เพลง · ' + label]),
      ...BOOTH_DECKS.map((deck) => [deck.input, `คลิปบูธ ${deck.input.at(-1)}`]),
      [REPLAY_SCENE.input, 'เสียงคลิป Replay'],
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
        const unmuted = (safe.unmuted || []).filter((input) => input !== name);
        if (!patch.muted) unmuted.push(name);
        update.safe = { ...safe, unmuted, unverified: (safe.unverified || []).filter((input) => input !== name) };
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
        this.replay?.onProgramChanged(d.sceneName);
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
        this.sharedMusicReady = false;
        this.booth?.cancelPending();
        if (this.booth) this.booth.current = null;
        this.replay?.reset();
        this.sceneRefresh++;
        this.audioRefresh++;
        this.set({ installed: false, waitingInstalled: false, customScenes: [], sceneSources: [], down: [], cameraConfigured: [], cameraFrames: {}, cameraOnAir: {} });
        break;
      case 'CurrentSceneCollectionChanged':
        this.collectionChanging = false;
        if (!this.state.install.running) {
          this.refreshAll().then(() => this.queueDevices(() => this.syncSceneMusic())).catch(() => {});
        }
        break;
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
      case 'ReplayBufferStateChanged':
      case 'ReplayBufferSaved':
        this.replay?.onEvent(type, d);
        break;
      case 'MediaInputPlaybackEnded':
        if (d.inputName === SRC.sharedMusic) void this.syncSharedMusicPlayback();
        if (this.booth?.current?.deck.input === d.inputName) this.booth.poll();
        if (d.inputName === REPLAY_SCENE.input) void this.replay?.poll();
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

  syncSharedMusicPlayback() {
    const ready = () => this.sharedMusicReady && this.state.installed && this.obs.status.connected && !this.state.install?.running;
    if (!ready()) return;
    const work = (this.sharedMusicWork || Promise.resolve()).then(async () => {
      if (!ready()) return;
      // Leaving: let the switch (and its audio fade) finish before pausing, or the song cuts off mid-fade.
      if (!MUSIC_SCENE_IDS.has(this.state.program)) await this.programChange?.catch(() => {});
      if (!ready()) return;
      const program = this.state.program;
      const inputName = SRC.sharedMusic;
      const { mediaState } = await this.obs.call('GetMediaInputStatus', { inputName }, 1500);
      if (!ready() || this.state.program !== program) return;
      const play = MUSIC_SCENE_IDS.has(program);
      let action;
      if (play && mediaState === 'OBS_MEDIA_STATE_PAUSED') action = 'PLAY';
      else if (play && STOPPED_MEDIA.has(mediaState)) action = 'RESTART';
      else if (!play && PLAYING_MEDIA.has(mediaState)) action = 'PAUSE';
      if (action) await this.obs.call('TriggerMediaInputAction', { inputName, mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_' + action }, 1500);
    }).catch((error) => console.warn('[obs] shared music', error.message));
    this.sharedMusicWork = work;
    return work.finally(() => { if (this.sharedMusicWork === work) this.sharedMusicWork = null; });
  }

  async poll() {
    if (!this.obs.status.connected || this.polling) return;
    this.polling = true;
    try {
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
      if (++this.pollTick % 2 === 0) {
        void this.restoreVideoLayout();
        await this.probeCameras().catch(() => {});
      }
      await this.booth?.poll();
      await this.replay?.poll();
      await this.rundown?.tick();
    } finally {
      this.polling = false;
    }
  }

  probeCameras() {
    this.cameraProbe ??= this.readCameraHealth().finally(() => { this.cameraProbe = null; });
    return this.cameraProbe;
  }

  async readCameraHealth() {
    if (!this.state.installed || this.deviceChange) return;
    const generation = this.events.scene;
    const layout = this.layout();
    const cameras = this.store.station.devices.cameras;
    const configured = await Promise.all(cameras.map(async (camera) => {
      if (camera.device) return true;
      const settings = await this.obs.call('GetInputSettings', { inputName: camera.obs }).catch(() => null);
      return settings ? !!settings.inputSettings[DEVICE_PROP[settings.inputKind]] : this.state.cameraConfigured.includes(camera.id);
    }));
    const cameraConfigured = cameras.filter((_, i) => configured[i]).map(({ id }) => id);
    const scenes = [...new Set([this.state.program, this.state.studio ? this.state.preview : null])]
      .filter((id) => ['main', 'talk', 'presentation'].includes(id) && !this.isManualScene(id));
    const used = new Map();
    const cameraOnAir = {};
    const sceneLayouts = {};
    const recovering = !!this.cameraNeedsRestore;
    for (const id of scenes) {
      let camera = layout.camera;
      if (recovering && id !== 'talk') {
        const name = id === 'presentation' ? PRES_CAM_SCENE : sceneById(id).obs;
        const items = await this.installer.sceneItems(name).catch(() => null);
        camera = cameras.filter(({ obs }) => items?.get(obs)?.sceneItemEnabled)
          .sort((a, b) => items.get(b.obs).sceneItemIndex - items.get(a.obs).sceneItemIndex)[0];
        if (items) cameraOnAir[id] = camera?.id ?? null;
      }
      sceneLayouts[id] = { ...layout, camera };
      const placed = id === 'talk' ? layout.talk.filter((item) => item.kind === 'camera') : [camera];
      for (const source of placed) if (source && cameraConfigured.includes(source.id)) used.set(source.id, source.obs);
    }
    const signal = await Promise.all([...used].map(async ([id, sourceName]) => {
      const picture = await this.obs.call('GetSourceScreenshot', { sourceName, imageFormat: 'png', imageWidth: 16, imageHeight: 9 })
        .then(({ imageData }) => pngHasPicture(Buffer.from(imageData.split(',')[1] || '', 'base64')), () => false);
      return picture ? null : id;
    }));
    const down = signal.filter(Boolean);
    const healthy = new Set([...used.keys()].filter((id) => !down.includes(id)));
    const framesUnchecked = new Set();
    const cameraFrames = {};
    for (const scene of scenes) {
      const frameLayout = sceneLayouts[scene];
      const frames = await this.checkCameraFrames(scene, frameLayout, healthy).catch(() => {
        const affected = scene === 'talk' ? frameLayout.talk.filter((item) => item.kind === 'camera') : [frameLayout.camera];
        for (const camera of affected) if (healthy.has(camera?.id)) framesUnchecked.add(camera.id);
        return this.state.cameraFrames[scene] || [];
      });
      if (frames.length) cameraFrames[scene] = frames;
    }
    if (!this.state.installed || this.deviceChange || generation !== this.events.scene || recovering !== !!this.cameraNeedsRestore
      || JSON.stringify(layout) !== JSON.stringify(this.layout())) return;
    const patch = { cameraConfigured, down, cameraFrames, cameraOnAir };
    if (Object.entries(patch).some(([key, value]) => JSON.stringify(value) !== JSON.stringify(this.state[key]))) this.set(patch);
    return { signalChecked: new Set(used.keys()), framesUnchecked };
  }

  async checkCameraFrames(scene, layout, healthy) {
    const full = layout.pres === 'full';
    const format = normalizeFormat(this.store.show?.format);
    const fullFrame = fullFrameFor(format);
    const presGeom = presentationFor(format);
    const presFull = presFullFor(format);
    const rects = scene === 'talk' ? talkFrames(layout.talk.length, format).map(inner)
      : [scene === 'main' ? fullFrame : full ? presFull.camera : inner(presGeom.camera)];
    const placements = (scene === 'talk' ? layout.talk : [layout.camera])
      .map((camera, i) => ({ camera, rect: rects[i] })).filter(({ camera }) => camera && healthy.has(camera.id));
    if (!placements.length) return [];
    const sceneName = sceneById(scene).obs;
    if (scene === 'presentation') {
      const parent = (await this.installer.sceneItems(sceneName)).get(PRES_CAM_SCENE);
      if (!parent?.sceneItemEnabled || !frameMatches(await this.installer.itemTransform(sceneName, parent), fullFrame)) return [layout.camera.id];
      const { filters } = await this.obs.call('GetSourceFilterList', { sourceName: PRES_CAM_SCENE });
      if (!!filters.find((filter) => filter.filterName === CIRCLE_MASK)?.filterEnabled !== full) return [layout.camera.id];
    }
    const itemScene = scene === 'presentation' ? PRES_CAM_SCENE : sceneName;
    const items = await this.installer.sceneItems(itemScene);
    const bad = [];
    for (const { camera, rect } of placements) {
      const item = items.get(camera.obs);
      if (!item?.sceneItemEnabled || !frameMatches(await this.installer.itemTransform(itemScene, item), rect, scene !== 'main')) bad.push(camera.id);
    }
    return bad;
  }
}
