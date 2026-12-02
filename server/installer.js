// Builds (or repairs) the "Iconnex Live" scene collection over obs-websocket.
// Safe to run again: existing inputs are updated, missing ones created.
// Never touches other scene collections (ADR 0002).
import fs from 'node:fs';
import path from 'node:path';
import { COLLECTION, SCENES, SRC, CANVAS, canvasFor, fullFrameFor, normalizeFormat, talkFrames, presentationFor, presFullFor, PRES_CAM_SCENE, inner, sceneByObsName, BOOTH_DECKS, BOOTH_OVERLAY, BOOTH_SCREEN, REPLAY_SCENE, MUSIC_SLOTS } from './scenes.js';
import { MANAGED_INPUT } from './devices.js';
import { DATA_DIR } from './store.js';
import { circleMaskPng } from './png.js';

const SCENE = Object.fromEntries(SCENES.map((s) => [s.id, s.obs]));
const RES = { 1080: '1920x1080', 720: '1280x720' };
export const CIRCLE_MASK = 'IX Circle Mask';
export const CIRCLE_MASK_MATTE = 'IX Circle Mask Matte';
export const VIDEO_RESTORE_FAILED = 'VIDEO_RESTORE_FAILED';
export const FX = { gain: 'IX Gain', noise: 'IX Noise Suppression', comp: 'IX Compressor', limiter: 'IX Limiter' };
export const COMP_PRESETS = {
  speech: { ratio: 4, threshold: -18, attack_time: 6, release_time: 60, output_gain: 0 },
  strong: { ratio: 10, threshold: -24, attack_time: 3, release_time: 50, output_gain: 3 }
};

const KIND_CHOICES = {
  video: ['dshow_input', 'av_capture_input_v2', 'av_capture_input', 'v4l2_input'],
  screen: ['monitor_capture', 'screen_capture', 'display_capture', 'xshm_input', 'pipewire-desktop-capture-source'],
  audioIn: ['wasapi_input_capture', 'coreaudio_input_capture', 'pulse_input_capture'],
  browser: ['browser_source'],
  media: ['ffmpeg_source']
};
const browserSettings = (url, rerouteAudio = false, canvas = CANVAS) => ({ url, width: canvas.w, height: canvas.h, fps_custom: false, reroute_audio: rerouteAudio, shutdown: false, restart_when_active: false, css: '' });

export function frameMatches(t = {}, rect, fill = false) {
  const geometry = [t.positionX - rect.x, t.positionY - rect.y, t.boundsWidth - rect.w, t.boundsHeight - rect.h, t.rotation];
  if (!geometry.every((value) => Math.abs(value) < 2) || t.alignment !== 5 || t.boundsAlignment !== 0) return false;
  const crop = [t.cropLeft, t.cropRight, t.cropTop, t.cropBottom];
  if (!fill) return t.boundsType === 'OBS_BOUNDS_SCALE_INNER' && crop.every((value) => value === 0);
  const width = t.sourceWidth - t.cropLeft - t.cropRight;
  const height = t.sourceHeight - t.cropTop - t.cropBottom;
  if (!(width > 0 && height > 0)) return false;
  if (t.boundsType === 'OBS_BOUNDS_SCALE_OUTER' && t.cropToBounds) return true;
  if (t.boundsType !== 'OBS_BOUNDS_SCALE_INNER') return false;
  const scale = Math.min(rect.w / width, rect.h / height);
  return Math.max(rect.w - width * scale, rect.h - height * scale) <= Math.max(2, 2 * scale);
}

// Settings key that holds the device id, per input kind.
export const DEVICE_PROP = {
  dshow_input: 'video_device_id',
  av_capture_input_v2: 'device',
  av_capture_input: 'device',
  v4l2_input: 'device_id',
  wasapi_input_capture: 'device_id',
  coreaudio_input_capture: 'device_id',
  pulse_input_capture: 'device_id',
  monitor_capture: 'monitor_id',
  screen_capture: 'display_uuid',
  display_capture: 'display'
};

export class Installer {
  constructor(obs, manual = () => false, opts = {}) {
    this.obs = obs;
    this.kinds = null;
    this.opts = opts;
    this.isRemote = () => !!opts.isRemote?.();
    this.maskUrl = (canvas, cam) => opts.maskUrl?.(canvas, cam) || '';
    this.format = () => normalizeFormat(opts.format?.());
    this.canvas = () => canvasFor(this.format());
    this.fullFrame = () => fullFrameFor(this.format());
    this.maskFile = () => path.join(DATA_DIR, this.format() === '9:16' ? 'presentation-circle-mask-9x16.png' : 'presentation-circle-mask.png');
    this.isManual = (name) => manual(name === PRES_CAM_SCENE ? 'presentation' : sceneByObsName(name)?.id);
  }

  async kind(type) {
    if (!this.kinds) this.kinds = (await this.obs.call('GetInputKindList', { unversioned: false })).inputKinds;
    const k = KIND_CHOICES[type].find((c) => this.kinds.includes(c));
    if (!k) throw new Error(`OBS เครื่องนี้ไม่มี source ประเภท ${type}`);
    return k;
  }

  async inputNames() {
    const { inputs } = await this.obs.call('GetInputList');
    return new Map(inputs.map((i) => [i.inputName, i.inputKind]));
  }

  /** Empty the file path of IX music and booth decks whose file is gone, so OBS stops asking about missing files at start. */
  async clearMissingMedia() {
    const existing = await this.inputNames();
    const managed = [SRC.music, SRC.sharedMusic, ...Object.values(MUSIC_SLOTS).map((slot) => slot.input), ...BOOTH_DECKS.map((deck) => deck.input), REPLAY_SCENE.input];
    const cleared = [];
    for (const inputName of managed.filter((name) => existing.has(name))) {
      const { inputSettings } = await this.obs.call('GetInputSettings', { inputName });
      if (inputSettings.local_file && !fs.existsSync(inputSettings.local_file)) {
        await this.obs.call('SetInputSettings', { inputName, inputSettings: { local_file: '' } });
        cleared.push(inputName);
      }
    }
    return cleared;
  }

  async prepareBooth(deck, settings, overlayUrl) {
    const [{ scenes }, existing] = await Promise.all([this.obs.call('GetSceneList'), this.inputNames()]);
    const kind = await this.kind('media');
    if (existing.has(deck.input) && existing.get(deck.input) !== kind) {
      throw new Error(`${deck.input} ต้องเป็น Media Source`);
    }
    if (!scenes.some((scene) => scene.sceneName === deck.obs)) {
      await this.obs.call('CreateScene', { sceneName: deck.obs });
    }
    if (existing.has(deck.input)) await this.obs.call('SetInputMute', { inputName: deck.input, inputMuted: true });
    const frame = this.fullFrame();
    const ids = await this.ensureInput(deck.input, kind, settings, [deck.obs], existing);
    await this.obs.call('SetInputMute', { inputName: deck.input, inputMuted: true });
    await this.place(deck.obs, ids[deck.obs], frame);
    // Graphics above the clip, then the Logo Wipe on top so it covers the switch here too.
    const browser = await this.kind('browser');
    const overlay = await this.ensureInput(BOOTH_OVERLAY, browser, existing.has(BOOTH_OVERLAY) ? null : browserSettings(overlayUrl, false, frame), [deck.obs], existing);
    if (existing.get(BOOTH_OVERLAY) === browser) await this.refreshBrowserUrl(BOOTH_OVERLAY, overlayUrl);
    await this.place(deck.obs, overlay[deck.obs], frame);
    await this.toTop(deck.obs, overlay[deck.obs]);
    if (existing.get(SRC.transition) === browser) {
      const wipe = await this.ensureInput(SRC.transition, browser, null, [deck.obs], existing);
      await this.place(deck.obs, wipe[deck.obs], frame);
      await this.toTop(deck.obs, wipe[deck.obs]);
    }
  }

  async prepareReplay(settings, overlayUrl) {
    const [{ scenes }, existing] = await Promise.all([this.obs.call('GetSceneList'), this.inputNames()]);
    const kind = await this.kind('media');
    if (existing.has(REPLAY_SCENE.input) && existing.get(REPLAY_SCENE.input) !== kind) {
      throw new Error(`${REPLAY_SCENE.input} ต้องเป็น Media Source`);
    }
    if (!scenes.some((scene) => scene.sceneName === REPLAY_SCENE.obs)) {
      await this.obs.call('CreateScene', { sceneName: REPLAY_SCENE.obs });
    }
    const frame = this.fullFrame();
    const ids = await this.ensureInput(REPLAY_SCENE.input, kind, settings, [REPLAY_SCENE.obs], existing);
    await this.place(REPLAY_SCENE.obs, ids[REPLAY_SCENE.obs], frame);
    const browser = await this.kind('browser');
    const hadOverlay = existing.get(REPLAY_SCENE.overlay) === browser;
    const overlay = await this.ensureInput(REPLAY_SCENE.overlay, browser, existing.has(REPLAY_SCENE.overlay) ? null : browserSettings(overlayUrl, false, frame), [REPLAY_SCENE.obs], existing);
    if (hadOverlay) await this.refreshBrowserUrl(REPLAY_SCENE.overlay, overlayUrl);
    await this.place(REPLAY_SCENE.obs, overlay[REPLAY_SCENE.obs], frame);
    await this.toTop(REPLAY_SCENE.obs, overlay[REPLAY_SCENE.obs]);
    if (existing.get(SRC.transition) === browser) {
      const wipe = await this.ensureInput(SRC.transition, browser, null, [REPLAY_SCENE.obs], existing);
      await this.place(REPLAY_SCENE.obs, wipe[REPLAY_SCENE.obs], frame);
      await this.toTop(REPLAY_SCENE.obs, wipe[REPLAY_SCENE.obs]);
    }
  }

  async prepareBoothScreen(url) {
    const [{ scenes }, existing] = await Promise.all([this.obs.call('GetSceneList'), this.inputNames()]);
    if (!scenes.some((scene) => scene.sceneName === BOOTH_SCREEN.obs)) await this.obs.call('CreateScene', { sceneName: BOOTH_SCREEN.obs });
    const browser = await this.kind('browser');
    const frame = this.fullFrame();
    // Audio routed into OBS so it can go to the booth speakers (monitor only) and never into the stream mix.
    const existed = existing.has(BOOTH_SCREEN.input);
    const ids = await this.ensureInput(BOOTH_SCREEN.input, browser, existed ? null : browserSettings(url, true, frame), [BOOTH_SCREEN.obs], existing);
    if (existed) await this.obs.call('SetInputSettings', { inputName: BOOTH_SCREEN.input, inputSettings: { reroute_audio: true }, overlay: true });
    await this.refreshBrowserUrl(BOOTH_SCREEN.input, url);
    await this.place(BOOTH_SCREEN.obs, ids[BOOTH_SCREEN.obs], frame);
  }

  async itemId(sceneName, sourceName) {
    try {
      return (await this.obs.call('GetSceneItemId', { sceneName, sourceName })).sceneItemId;
    } catch {
      return null;
    }
  }

  /** Make sure input exists with settings and is placed in each scene given. Returns {sceneName: itemId}. */
  async ensureInput(name, kind, settings, sceneNames, existing) {
    const ids = {};
    if (!existing.has(name)) {
      const res = await this.obs.call('CreateInput', { sceneName: sceneNames[0], inputName: name, inputKind: kind, inputSettings: settings, sceneItemEnabled: true });
      existing.set(name, kind);
      ids[sceneNames[0]] = res.sceneItemId;
    } else if (settings) {
      await this.obs.call('SetInputSettings', { inputName: name, inputSettings: settings, overlay: true });
    }
    for (const sceneName of sceneNames) {
      if (ids[sceneName]) continue;
      ids[sceneName] = (await this.itemId(sceneName, name)) ?? (await this.obs.call('CreateSceneItem', { sceneName, sourceName: name, sceneItemEnabled: true })).sceneItemId;
    }
    return ids;
  }

  async place(sceneName, itemId, rect, extra = {}) {
    await this.obs.call('SetSceneItemTransform', {
      sceneName,
      sceneItemId: itemId,
      sceneItemTransform: {
        positionX: rect.x,
        positionY: rect.y,
        alignment: 5,
        boundsType: 'OBS_BOUNDS_SCALE_INNER',
        boundsAlignment: 0,
        boundsWidth: rect.w,
        boundsHeight: rect.h,
        rotation: 0,
        cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0,
        ...extra
      }
    });
  }

  async itemTransform(sceneName, item) {
    if (item.sceneItemTransform) return item.sceneItemTransform;
    const { sceneItemTransform } = await this.obs.call('GetSceneItemTransform', { sceneName, sceneItemId: item.sceneItemId });
    return sceneItemTransform;
  }

  async toTop(sceneName, itemId) {
    const { sceneItems } = await this.obs.call('GetSceneItemList', { sceneName });
    await this.obs.call('SetSceneItemIndex', { sceneName, sceneItemId: itemId, sceneItemIndex: sceneItems.length - 1 });
  }

  /** Returns true when settings were rewritten (OBS reloads the page itself then). */
  async refreshBrowserUrl(name, url) {
    const { inputSettings } = await this.obs.call('GetInputSettings', { inputName: name });
    const waiting = name === SRC.overlay('waiting');
    const enableAudio = waiting && !inputSettings.reroute_audio;
    if (enableAudio) {
      // Mute before routing so an upgraded scene cannot put clip audio on air by itself.
      await this.obs.call('SetInputMute', { inputName: name, inputMuted: true });
    }
    const canvas = this.canvas();
    const sizeChanged = (Number.isFinite(inputSettings.width) && inputSettings.width !== canvas.w)
      || (Number.isFinite(inputSettings.height) && inputSettings.height !== canvas.h);
    if (enableAudio || sizeChanged || inputSettings.url !== url || inputSettings.shutdown || inputSettings.restart_when_active) {
      await this.obs.call('SetInputSettings', { inputName: name, inputSettings: browserSettings(url, waiting || !!inputSettings.reroute_audio, canvas), overlay: true });
      return true;
    }
    return false;
  }

  async ensureOverlay(scene, url, browser, existing, enable = false) {
    const { id, obs: sceneName } = scene;
    const name = SRC.overlay(id);
    const waiting = id === 'waiting';
    const frame = this.fullFrame();
    const settings = waiting && existing.has(name) ? null : browserSettings(url, false, frame);
    const items = await this.ensureInput(name, browser, settings, [sceneName], existing);
    if (waiting) await this.refreshBrowserUrl(name, url);
    const sceneItemId = items[sceneName];
    await this.place(sceneName, sceneItemId, frame);
    await this.toTop(sceneName, sceneItemId);
    if (enable) await this.obs.call('SetSceneItemEnabled', { sceneName, sceneItemId, sceneItemEnabled: true });
  }

  async ensureTransition(url, existing, reinstall = false, scenes = SCENES) {
    scenes = scenes.filter(({ obs }) => !this.isManual(obs));
    if (!scenes.length) return false;
    const obs = this.obs;
    const frame = this.fullFrame();
    const settings = browserSettings(url, false, frame);
    const inputKind = existing.get(SRC.transition);
    let reloaded = true; // created or settings rewritten → page loads fresh
    if (!inputKind || reinstall) {
      await this.ensureInput(SRC.transition, await this.kind('browser'), settings, scenes.map((s) => s.obs), existing);
    } else if (inputKind === 'browser_source') {
      reloaded = await this.refreshBrowserUrl(SRC.transition, url);
    } else {
      throw new Error(`${SRC.transition} ต้องเป็น Browser Source`);
    }

    for (const { obs: sceneName } of scenes) {
      const { sceneItems } = await obs.call('GetSceneItemList', { sceneName });
      const item = sceneItems.find((i) => i.sourceName === SRC.transition);
      const sceneItemId = item?.sceneItemId ?? (await obs.call('CreateSceneItem', { sceneName, sourceName: SRC.transition, sceneItemEnabled: true })).sceneItemId;
      if (!item || !inputKind || reinstall) await this.place(sceneName, sceneItemId, frame);
      if (item && item.sceneItemIndex !== sceneItems.length - 1) {
        await obs.call('SetSceneItemIndex', { sceneName, sceneItemId, sceneItemIndex: sceneItems.length - 1 });
      }
      if (item && !item.sceneItemEnabled) {
        await obs.call('SetSceneItemEnabled', { sceneName, sceneItemId, sceneItemEnabled: true });
      }
    }
    return reloaded;
  }

  /** Fill the frame from the center while keeping the source aspect ratio. */
  async fillCrop(sceneName, itemId, rect) {
    const { sceneItemTransform } = await this.obs.call('GetSceneItemTransform', { sceneName, sceneItemId: itemId });
    if (typeof sceneItemTransform.cropToBounds === 'boolean') {
      // OBS recomputes the crop when the camera starts or changes resolution.
      return this.place(sceneName, itemId, rect, { boundsType: 'OBS_BOUNDS_SCALE_OUTER', cropToBounds: true });
    }

    const { sourceWidth: sw, sourceHeight: sh } = sceneItemTransform;
    if (!(sw > 0 && sh > 0)) return this.place(sceneName, itemId, rect);
    const target = rect.w / rect.h;
    let cropX = 0, cropY = 0;
    if (sw / sh > target) cropX = Math.floor((sw - sh * target) / 2);
    else cropY = Math.floor((sh - sw / target) / 2);
    await this.place(sceneName, itemId, rect, { cropLeft: cropX, cropRight: cropX, cropTop: cropY, cropBottom: cropY });
  }

  /**
   * Full install. `ctx` = { overlayUrl(sceneId), transitionUrl, devices, guests, layout, musicFile, log }
   */
  async install(ctx) {
    const log = ctx.log || (() => {});
    const obs = this.obs;
    const outputRequests = ['GetStreamStatus', 'GetRecordStatus', 'GetVirtualCamStatus', 'GetReplayBufferStatus'];
    const outputs = await Promise.all(outputRequests.map((type, i) => obs.call(type).catch((error) => {
      if (i >= 2 && error.code === 604) return {};
      throw error;
    })));
    if (outputs.some((output) => output.outputActive)) throw new Error('หยุดไลฟ์ บันทึก หรือเอาต์พุต OBS ก่อนติดตั้ง Scene');

    log('เตรียม Scene collection');
    const { sceneCollections, currentSceneCollectionName } = await obs.call('GetSceneCollectionList');
    const createdCollection = !sceneCollections.includes(COLLECTION);
    if (createdCollection) await obs.call('CreateSceneCollection', { sceneCollectionName: COLLECTION });
    else if (currentSceneCollectionName !== COLLECTION) await obs.call('SetCurrentSceneCollection', { sceneCollectionName: COLLECTION });
    this.kinds = null;

    const canvas = this.canvas();
    try {
      await obs.call('SetVideoSettings', { baseWidth: canvas.w, baseHeight: canvas.h, outputWidth: canvas.w, outputHeight: canvas.h, fpsNumerator: 30, fpsDenominator: 1 });
    } catch (e) {
      log(`ตั้งขนาดจอ ${canvas.w}×${canvas.h} ไม่สำเร็จ: ` + e.message);
    }

    log('สร้าง Scene');
    const { scenes, currentProgramSceneName } = await obs.call('GetSceneList');
    const have = new Set(scenes.map((s) => s.sceneName));
    for (const s of SCENES) if (!have.has(s.obs)) await obs.call('CreateScene', { sceneName: s.obs });
    await this.configureScenes(ctx, SCENES, true);

    if (createdCollection || !currentProgramSceneName) await obs.call('SetCurrentProgramScene', { sceneName: SCENE.main });
    // Only the placeholder from a collection created by this install may be removed.
    const placeholder = createdCollection && scenes.length === 1 && !SCENES.some((s) => s.obs === scenes[0].sceneName) ? scenes[0].sceneName : null;
    if (placeholder) {
      const { sceneItems } = await obs.call('GetSceneItemList', { sceneName: placeholder });
      if (sceneItems.length === 0) await obs.call('RemoveScene', { sceneName: placeholder }).catch(() => {});
    }
    log('ติดตั้งเสร็จ');
  }

  async configureScenes(ctx, scenes, fullRepair) {
    const log = ctx.log || (() => {});
    const existing = await this.inputNames();
    log('ใส่กล้อง ไมค์ จอแชร์ และแขก');
    await this.syncDevices(ctx, existing, fullRepair);

    const automatic = scenes.filter(({ obs }) => !this.isManual(obs));
    await this.syncSceneMusic(ctx, scenes, existing);

    if (!automatic.length) return;
    log('ใส่ Overlay');
    const browser = await this.kind('browser');
    for (const scene of automatic) await this.ensureOverlay(scene, ctx.overlayUrl(scene.id), browser, existing, !fullRepair);
    await this.ensureTransition(ctx.transitionUrl, existing, fullRepair, automatic);
  }

  restoreScene(scene, ctx) {
    const scoped = new Installer(this.obs, (id) => id !== scene.id, this.opts);
    return scoped.configureScenes(ctx, [scene], false);
  }

  async syncSceneMusic(ctx, scenes, existing) {
    if (!scenes) {
      const { scenes: available } = await this.obs.call('GetSceneList');
      const names = new Set(available.map(({ sceneName }) => sceneName));
      scenes = SCENES.filter(({ obs }) => names.has(obs));
    }
    existing ??= await this.inputNames();
    const selected = ctx.sceneMusic || {};
    const toggle = async (sceneName, sceneItemId, sceneItemEnabled) => {
      if (sceneItemId == null) return;
      const args = { sceneName, sceneItemId };
      const current = await this.obs.call('GetSceneItemEnabled', args);
      if (current.sceneItemEnabled !== sceneItemEnabled) {
        await this.obs.call('SetSceneItemEnabled', { ...args, sceneItemEnabled });
      }
    };
    const ensure = async (input, file, loop, names, keepPosition = false) => {
      if (!file || !names.length) return;
      const kind = await this.kind('media');
      if (existing.has(input) && existing.get(input) !== kind) throw new Error(input + ' ต้องเป็น Media Source');
      const isLocal = !/^http(s)?:\/\//i.test(file);
      const settings = {
        is_local_file: isLocal, local_file: isLocal ? file : '', input: isLocal ? '' : file,
        looping: loop, restart_on_activate: !keepPosition, close_when_inactive: !keepPosition,
        ...(keepPosition && !isLocal ? { seekable: true } : {})
      };
      const old = existing.has(input) ? (await this.obs.call('GetInputSettings', { inputName: input })).inputSettings : null;
      const same = old && Object.entries(settings).every(([key, value]) => (old[key] ?? '') === value);
      const ids = await this.ensureInput(input, kind, same ? null : settings, names, existing);
      await Promise.all(names.map(name => toggle(name, ids[name], true)));
    };

    const groups = Object.entries(MUSIC_SLOTS).map(([slot, config]) => ({
      slot, config, names: scenes.filter(({ id }) => config.scenes.includes(id)).map(({ obs }) => obs)
    })).filter(({ names }) => names.length);
    const musicScenes = groups.flatMap(({ names }) => names);
    const disable = async (input, names) => {
      if (!existing.has(input)) return;
      for (const name of names) await toggle(name, await this.itemId(name, input), false);
    };
    if (ctx.sharedMusicFile) {
      await disable(SRC.music, musicScenes);
      for (const { config, names } of groups) await disable(config.input, names);
      await ensure(SRC.sharedMusic, ctx.sharedMusicFile, true, musicScenes, true);
      return;
    }
    if (existing.has(SRC.sharedMusic)) {
      await disable(SRC.sharedMusic, musicScenes);
      const { inputSettings } = await this.obs.call('GetInputSettings', { inputName: SRC.sharedMusic });
      if (inputSettings.local_file || inputSettings.input) {
        await this.obs.call('SetInputSettings', { inputName: SRC.sharedMusic, inputSettings: { local_file: '', input: '' }, overlay: true });
      }
    }
    const legacyGroups = groups.filter(({ slot }) => slot !== 'ending');
    const legacyNames = legacyGroups.filter(({ slot }) => !Object.hasOwn(selected, slot))
      .flatMap(({ names }) => names.filter(name => !this.isManual(name)));
    await ensure(SRC.music, ctx.musicFile, true, legacyNames);

    for (const { slot, config, names } of groups) {
      if (slot !== 'ending' && existing.has(SRC.music)) {
        for (const name of names) {
          if (legacyNames.includes(name) && ctx.musicFile) continue;
          if (this.isManual(name) && !Object.hasOwn(selected, slot)) continue;
          await toggle(name, await this.itemId(name, SRC.music), false);
        }
      }
      if (selected[slot]) await ensure(config.input, selected[slot], config.loop, names);
      else if (existing.has(config.input)) {
        for (const name of names) await toggle(name, await this.itemId(name, config.input), false);
      }
    }
  }

  // OBS 33 answers RemoveInput with success but keeps an input that scenes still use
  // (later CreateSceneItem on it fails). Remove its scene items first; the input goes with them.
  async removeInputEverywhere(inputName, preserve) {
    const { scenes } = await this.obs.call('GetSceneList');
    for (const { sceneName } of scenes) {
      if (preserve && (preserve.has(sceneName) || (!sceneByObsName(sceneName) && sceneName !== PRES_CAM_SCENE))) continue;
      const { sceneItems } = await this.obs.call('GetSceneItemList', { sceneName });
      for (const it of sceneItems) {
        if (it.sourceName === inputName) await this.obs.call('RemoveSceneItem', { sceneName, sceneItemId: it.sceneItemId }).catch(() => {});
      }
    }
    if (!preserve) await this.obs.call('RemoveInput', { inputName }).catch(() => {});
  }

  async userSceneInputs() {
    const { scenes } = await this.obs.call('GetSceneList');
    const inputs = new Set();
    const seen = new Set();
    const read = async (sceneName, group = false) => {
      if (seen.has(sceneName)) return;
      seen.add(sceneName);
      const { sceneItems } = await this.obs.call(group ? 'GetGroupSceneItemList' : 'GetSceneItemList', { sceneName });
      for (const { sourceName, sourceType, isGroup } of sceneItems) {
        if (isGroup || sourceType === 'OBS_SOURCE_TYPE_SCENE') await read(sourceName, isGroup);
        else inputs.add(sourceName);
      }
    };
    for (const { sceneName } of scenes) {
      if (this.isManual(sceneName) || (!sceneByObsName(sceneName) && sceneName !== PRES_CAM_SCENE && sceneName !== BOOTH_SCREEN.obs && sceneName !== REPLAY_SCENE.obs && !BOOTH_DECKS.some((deck) => deck.obs === sceneName))) await read(sceneName);
    }
    return { inputs, scenes: seen };
  }

  /** Mic chain, in order: Gain → Noise Suppression → Compressor (off until chosen) → Limiter. */
  async ensureMicFilters(inputName) {
    const { filters } = await this.obs.call('GetSourceFilterList', { sourceName: inputName });
    const names = new Set(filters.map((f) => f.filterName));
    const chain = [
      [FX.gain, 'gain_filter', { db: 0 }, true],
      [FX.noise, 'noise_suppress_filter_v2', { method: 'rnnoise' }, true],
      [FX.comp, 'compressor_filter', COMP_PRESETS.speech, false],
      [FX.limiter, 'limiter_filter', { threshold: -6, release_time: 60 }, true]
    ];
    for (const [filterName, filterKind, filterSettings, on] of chain) {
      if (names.has(filterName)) continue;
      const made = await this.obs.call('CreateSourceFilter', { sourceName: inputName, filterName, filterKind, filterSettings }).then(() => true, () => false);
      if (made && !on) await this.obs.call('SetSourceFilterEnabled', { sourceName: inputName, filterName, filterEnabled: false }).catch(() => {});
    }
    let index = 0;
    for (const [filterName] of chain) {
      await this.obs.call('SetSourceFilterIndex', { sourceName: inputName, filterName, filterIndex: index }).then(() => index++, () => {});
    }
  }

  /** OBS settings for one device. Camera resolution is only set on Windows (DirectShow). */
  deviceSettings(type, dev, inputKind) {
    const prop = DEVICE_PROP[inputKind];
    if (type === 'guest') return { url: dev.url || 'about:blank' };
    if (type === 'mic') return { [prop]: dev.device || 'default' };
    const out = dev.device && prop ? { [prop]: dev.device } : {};
    if (type === 'camera' && inputKind === 'dshow_input') {
      if (RES[dev.res]) Object.assign(out, { res_type: 1, resolution: RES[dev.res], frame_interval: 333333 });
      else out.res_type = 0;
    }
    return out;
  }

  /** Whether the camera's device lists the chosen resolution. True when it can't tell yet
   *  (another device is still set on the input, or OBS gives no list). */
  async hasResolution(inputName, settings) {
    const { inputSettings } = await this.obs.call('GetInputSettings', { inputName });
    if (settings.video_device_id && inputSettings.video_device_id !== settings.video_device_id) return true;
    try {
      const { propertyItems } = await this.obs.call('GetInputPropertiesListPropertyItems', { inputName, propertyName: 'resolution' });
      return !propertyItems.length || propertyItems.some((p) => p.itemValue === settings.resolution);
    } catch {
      return true;
    }
  }

  /** Like ensureInput, but leaves a running device alone when nothing changed
   *  (re-applying DirectShow settings restarts the camera), and puts new items under the graphics. */
  async ensureDevice(name, kind, settings, sceneNames, existing, createSettings = settings) {
    const ids = {};
    if (!existing.has(name)) {
      const res = await this.obs.call('CreateInput', { sceneName: sceneNames[0], inputName: name, inputKind: kind, inputSettings: createSettings, sceneItemEnabled: false });
      existing.set(name, kind);
      ids[sceneNames[0]] = res.sceneItemId;
      await this.obs.call('SetSceneItemIndex', { sceneName: sceneNames[0], sceneItemId: res.sceneItemId, sceneItemIndex: 0 });
    } else if (existing.get(name) !== kind) {
      throw new Error(`${name} ใน OBS เป็น source คนละประเภท · ลบออกจาก OBS แล้วกดซ่อม Scene`);
    } else {
      const { inputSettings } = await this.obs.call('GetInputSettings', { inputName: name });
      if (Object.entries(settings).some(([k, v]) => inputSettings[k] !== v)) {
        await this.obs.call('SetInputSettings', { inputName: name, inputSettings: settings, overlay: true });
      }
    }
    for (const sceneName of sceneNames) {
      if (ids[sceneName]) continue;
      ids[sceneName] = await this.itemId(sceneName, name);
      if (ids[sceneName] == null) {
        ids[sceneName] = (await this.obs.call('CreateSceneItem', { sceneName, sourceName: name, sceneItemEnabled: false })).sceneItemId;
        await this.obs.call('SetSceneItemIndex', { sceneName, sceneItemId: ids[sceneName], sceneItemIndex: 0 });
      }
    }
    return ids;
  }

  /**
   * Make OBS match the device lists: create what is missing, update what changed, remove
   * IX device inputs that are no longer listed, then lay the scenes out.
   * ctx = { devices: {cameras, screens, mics}, guests, layout }
   */
  async syncDevices(ctx, existing, prune = true) {
    existing ??= await this.inputNames();
    const { cameras, screens, mics } = ctx.devices;
    const guests = ctx.guests || [];
    const wanted = new Set([...cameras, ...screens, ...mics, ...guests].map((d) => d.obs));
    const unused = [...existing.keys()].filter((name) => MANAGED_INPUT.test(name) && !wanted.has(name));
    if (prune && unused.length) {
      const manual = await this.userSceneInputs();
      for (const inputName of unused) {
        const preserve = manual.inputs.has(inputName) ? manual.scenes : undefined;
        await this.removeInputEverywhere(inputName, preserve);
        if (!preserve) existing.delete(inputName);
      }
    }
    const automatic = (names) => names.filter((name) => !this.isManual(name));
    const content = automatic([SCENE.main, SCENE.talk, SCENE.presentation]);
    const cameraScenes = automatic([SCENE.main, SCENE.talk, PRES_CAM_SCENE]);
    if (!this.isManual(SCENE.presentation)) await this.ensurePresCamScene(cameras, existing);
    if (cameras.length && cameraScenes.length) {
      const kind = await this.kind('video');
      for (const cam of cameras) {
        const settings = this.deviceSettings('camera', cam, kind);
        // A size the camera can't give shows black (Sony Imaging Edge Webcam only does 1024x576): fall back to auto.
        if (settings.res_type === 1 && existing.has(cam.obs) && !(await this.hasResolution(cam.obs, settings))) settings.res_type = 0;
        await this.ensureDevice(cam.obs, kind, settings, cameraScenes, existing);
        if (settings.res_type === 1 && !(await this.hasResolution(cam.obs, settings))) {
          await this.obs.call('SetInputSettings', { inputName: cam.obs, inputSettings: { res_type: 0 }, overlay: true });
        }
      }
    }
    if (screens.length && !this.isManual(SCENE.presentation)) {
      const kind = await this.kind('screen');
      for (const scr of screens) await this.ensureDevice(scr.obs, kind, this.deviceSettings('screen', scr, kind), [SCENE.presentation], existing);
    }
    if (guests.length && !this.isManual(SCENE.talk)) {
      const kind = await this.kind('browser');
      for (const g of guests) {
        await this.ensureDevice(g.obs, kind, this.deviceSettings('guest', g, kind), [SCENE.talk], existing, browserSettings(g.url || 'about:blank'));
      }
    }
    if (mics.length && content.length) {
      const kind = await this.kind('audioIn');
      for (const mic of mics) {
        const ids = await this.ensureDevice(mic.obs, kind, this.deviceSettings('mic', mic, kind), content, existing);
        // Audio-only items: on in every content scene so a scene switch never drops a mic.
        for (const [sceneName, sceneItemId] of Object.entries(ids)) {
          await this.obs.call('SetSceneItemEnabled', { sceneName, sceneItemId, sceneItemEnabled: true });
        }
        await this.ensureMicFilters(mic.obs);
      }
    }
    await this.applyLayout(ctx.layout, ctx.devices, guests);
  }

  /**
   * Presentation shows its camera through a nested scene so a circle mask can be applied
   * to it (a filter on the camera itself would also cut it round in Main and Talk).
   */
  async ensurePresCamScene(cameras, existing) {
    const obs = this.obs;
    const { scenes } = await obs.call('GetSceneList');
    if (!scenes.some((s) => s.sceneName === PRES_CAM_SCENE)) await obs.call('CreateScene', { sceneName: PRES_CAM_SCENE });
    const pres = await this.sceneItems(SCENE.presentation);
    // Older installs put the cameras straight into Presentation.
    for (const cam of cameras) {
      const old = pres.get(cam.obs);
      if (old) await obs.call('RemoveSceneItem', { sceneName: SCENE.presentation, sceneItemId: old.sceneItemId });
    }
    const frame = this.fullFrame();
    const presFull = presFullFor(this.format());
    const parent = pres.get(PRES_CAM_SCENE);
    if (!parent) {
      const { sceneItemId } = await obs.call('CreateSceneItem', { sceneName: SCENE.presentation, sourceName: PRES_CAM_SCENE, sceneItemEnabled: true });
      await this.place(SCENE.presentation, sceneItemId, frame);
      // Above the shared screen, under the graphics.
      const overlay = pres.get(SRC.overlay('presentation'));
      if (overlay) await obs.call('SetSceneItemIndex', { sceneName: SCENE.presentation, sceneItemId, sceneItemIndex: overlay.sceneItemIndex });
    } else {
      if (!frameMatches(await this.itemTransform(SCENE.presentation, parent), frame)) await this.place(SCENE.presentation, parent.sceneItemId, frame);
      await this.setEnabled(SCENE.presentation, parent, true);
    }
    const maskUrl = this.maskUrl(frame, presFull.camera);
    const remote = this.isRemote() && !!maskUrl;
    const { filters } = await obs.call('GetSourceFilterList', { sourceName: PRES_CAM_SCENE });
    const current = filters.find((f) => f.filterName === CIRCLE_MASK);
    const wantedKind = remote ? 'color_key_filter_v2' : 'mask_filter_v2';
    if (current && current.filterKind && current.filterKind !== wantedKind) {
      await obs.call('RemoveSourceFilter', { sourceName: PRES_CAM_SCENE, filterName: CIRCLE_MASK });
    }
    const needsFilter = !current || (current.filterKind && current.filterKind !== wantedKind);
    if (remote) {
      existing ??= await this.inputNames();
      const browser = await this.kind('browser');
      const hadMatte = existing.get(CIRCLE_MASK_MATTE) === browser;
      const ids = await this.ensureInput(CIRCLE_MASK_MATTE, browser, existing.has(CIRCLE_MASK_MATTE) ? null : browserSettings(maskUrl, false, frame), [PRES_CAM_SCENE], existing);
      if (hadMatte) await this.refreshBrowserUrl(CIRCLE_MASK_MATTE, maskUrl);
      await this.place(PRES_CAM_SCENE, ids[PRES_CAM_SCENE], frame);
      await this.toTop(PRES_CAM_SCENE, ids[PRES_CAM_SCENE]);
      await this.obs.call('SetSceneItemEnabled', { sceneName: PRES_CAM_SCENE, sceneItemId: ids[PRES_CAM_SCENE], sceneItemEnabled: false });
      if (needsFilter) {
        await obs.call('CreateSourceFilter', {
          sourceName: PRES_CAM_SCENE, filterName: CIRCLE_MASK, filterKind: 'color_key_filter_v2',
          filterSettings: { key_color_type: 'custom', key_color: 0xffff00ff, similarity: 1, smoothness: 1 }
        });
        await obs.call('SetSourceFilterEnabled', { sourceName: PRES_CAM_SCENE, filterName: CIRCLE_MASK, filterEnabled: false });
      }
    } else {
      const camItems = await this.sceneItems(PRES_CAM_SCENE);
      const staleMatte = camItems.get(CIRCLE_MASK_MATTE);
      if (staleMatte) await this.setEnabled(PRES_CAM_SCENE, staleMatte, false);
      const maskPath = this.maskFile();
      if (!fs.existsSync(maskPath)) fs.writeFileSync(maskPath, circleMaskPng(frame.w, frame.h, presFull.camera));
      const filterSettings = { type: 'mask_alpha_filter.effect', image_path: maskPath, stretch: false, color: 0xffffff, opacity: 1 };
      if (needsFilter) {
        await obs.call('CreateSourceFilter', {
          sourceName: PRES_CAM_SCENE, filterName: CIRCLE_MASK, filterKind: 'mask_filter_v2', filterSettings
        });
        await obs.call('SetSourceFilterEnabled', { sourceName: PRES_CAM_SCENE, filterName: CIRCLE_MASK, filterEnabled: false });
      } else if (Object.hasOwn(current.filterSettings || {}, 'image_path') && current.filterSettings.image_path !== maskPath) {
        await obs.call('SetSourceFilterSettings', { sourceName: PRES_CAM_SCENE, filterName: CIRCLE_MASK, filterSettings, overlay: true });
      }
    }
  }

  async sceneItems(sceneName) {
    const { sceneItems } = await this.obs.call('GetSceneItemList', { sceneName });
    return new Map(sceneItems.map((it) => [it.sourceName, it]));
  }

  async setEnabled(sceneName, item, on) {
    if (item && item.sceneItemEnabled !== on) {
      await this.obs.call('SetSceneItemEnabled', { sceneName, sceneItemId: item.sceneItemId, sceneItemEnabled: on });
    }
  }

  showCamera(cameras, activeObs) {
    return this.switchVideoInput([SCENE.main, PRES_CAM_SCENE], cameras, activeObs, 'กล้อง');
  }

  showScreen(screens, activeObs) {
    return this.switchVideoInput([SCENE.presentation], screens, activeObs, 'จอแชร์');
  }

  async switchVideoInput(sceneNames, sources, activeObs, label) {
    const scenes = sceneNames.filter((name) => !this.isManual(name));
    const placements = await Promise.all(scenes.map(async (sceneName) => ({ sceneName, items: await this.sceneItems(sceneName) })));
    const missing = placements.find(({ items }) => !items.has(activeObs));
    if (missing) throw new Error(`ไม่พบ${label}ที่เลือกใน ${missing.sceneName} · ตรวจ Sources หรือซ่อม Scene แล้วลองใหม่`);

    const changes = [];
    const set = async (sceneName, item, enabled) => {
      if (!item || item.sceneItemEnabled === enabled) return;
      changes.push({ sceneName, sceneItemId: item.sceneItemId, sceneItemEnabled: item.sceneItemEnabled });
      await this.setEnabled(sceneName, item, enabled);
    };
    try {
      for (const { sceneName, items } of placements) await set(sceneName, items.get(activeObs), true);
      for (const { sceneName, items } of placements) {
        const target = items.get(activeObs);
        if (target.sceneItemEnabled) continue;
        const { sceneItemEnabled } = await this.obs.call('GetSceneItemEnabled', { sceneName, sceneItemId: target.sceneItemId });
        if (!sceneItemEnabled) throw new Error(`OBS ยังไม่ยืนยันภาพ${label}ที่เลือกใน ${sceneName} · ลองใหม่`);
      }
      for (const { sceneName, items } of placements) {
        for (const source of sources) if (source.obs !== activeObs) await set(sceneName, items.get(source.obs), false);
      }
    } catch (error) {
      const unrestored = new Set();
      for (const previous of changes.reverse()) {
        // Leave the replacement visible if the old input could not be restored in this scene.
        if (!previous.sceneItemEnabled && unrestored.has(previous.sceneName)) continue;
        await this.obs.call('SetSceneItemEnabled', previous).catch(() => unrestored.add(previous.sceneName));
      }
      if (unrestored.size) throw Object.assign(new Error(`OBS ยังไม่ยืนยันการคืน${label}เดิม · ตรวจภาพใน OBS แล้วลองใหม่`, { cause: error }), { code: VIDEO_RESTORE_FAILED });
      throw error;
    }
  }

  /** Position and show/hide every camera, screen and guest for the resolved layout. */
  async applyLayout(layout, devices, guests) {
    const { cameras, screens } = devices;
    const frame = this.fullFrame();
    if (!this.isManual(SCENE.main)) {
      const main = await this.sceneItems(SCENE.main);
      for (const cam of cameras) {
        const it = main.get(cam.obs);
        if (it) await this.place(SCENE.main, it.sceneItemId, frame);
      }
    }
    await this.applyPresLayout(layout, devices);
    if (layout.camera) await this.showCamera(cameras, layout.camera.obs);
    if (layout.screen) await this.showScreen(screens, layout.screen.obs);
    await this.applyTalkLayout(layout, cameras, guests);
  }

  /** Presentation split (screen + camera column) or full (screen fills, circle camera). */
  async applyPresLayout(layout, { cameras, screens }) {
    if (this.isManual(SCENE.presentation)) return;
    const full = layout.pres === 'full';
    const format = this.format();
    const frame = fullFrameFor(format);
    const presGeom = presentationFor(format);
    const presFull = presFullFor(format);
    const [cams, pres, { filters }] = await Promise.all([
      this.sceneItems(PRES_CAM_SCENE), this.sceneItems(SCENE.presentation), this.obs.call('GetSourceFilterList', { sourceName: PRES_CAM_SCENE })
    ]);
    if (!pres.get(PRES_CAM_SCENE)?.sceneItemEnabled) throw new Error('ฉากนำเสนอไม่แสดงแหล่งภาพกล้อง · ตรวจ Sources หรือซ่อม Scene');
    if ((layout.camera && !cams.has(layout.camera.obs)) || (layout.screen && !pres.has(layout.screen.obs))) {
      throw new Error('ฉากนำเสนอขาดกล้องหรือจอแชร์ที่เลือก · ตรวจ Sources หรือซ่อม Scene');
    }
    const mask = filters.find((filter) => filter.filterName === CIRCLE_MASK);
    if (full && !mask) throw new Error('ฉากนำเสนอขาด Mask กล้องวงกลม · ซ่อม Scene แล้วลองใหม่');
    const matte = cams.get(CIRCLE_MASK_MATTE);
    const setMask = (filterEnabled) => this.obs.call('SetSourceFilterEnabled', { sourceName: PRES_CAM_SCENE, filterName: CIRCLE_MASK, filterEnabled });
    // Mask first when going round, last when going back, so the camera never shows square.
    if (full) {
      if (matte) {
        await this.toTop(PRES_CAM_SCENE, matte.sceneItemId);
        await this.setEnabled(PRES_CAM_SCENE, matte, true);
      }
      if (!mask.filterEnabled) await setMask(true);
    }
    for (const cam of cameras) {
      const it = cams.get(cam.obs);
      if (it) await this.fillCrop(PRES_CAM_SCENE, it.sceneItemId, full ? presFull.camera : inner(presGeom.camera));
    }
    for (const scr of screens) {
      const it = pres.get(scr.obs);
      if (it) await this.place(SCENE.presentation, it.sceneItemId, full ? frame : inner(presGeom.screen));
    }
    if (!full) {
      if (mask?.filterEnabled) await setMask(false);
      if (matte) await this.setEnabled(PRES_CAM_SCENE, matte, false);
    }
  }

  /** Talk: each box shows one camera or guest; sources without a box are hidden. */
  async applyTalkLayout(layout, cameras, guests) {
    if (this.isManual(SCENE.talk)) return;
    const sceneName = SCENE.talk;
    const items = await this.sceneItems(sceneName);
    const frames = talkFrames(layout.talk.length, this.format());
    const boxOf = new Map(layout.talk.map((b, i) => [b.obs, i]));
    for (const src of [...cameras, ...guests]) {
      const it = items.get(src.obs);
      if (!it) continue;
      const i = boxOf.get(src.obs);
      if (i == null) { await this.setEnabled(sceneName, it, false); continue; }
      await this.fillCrop(sceneName, it.sceneItemId, inner(frames[i]));
      await this.setEnabled(sceneName, it, true);
    }
  }

  /** Selectable devices for cameras, screens and mics, read from OBS's own property lists. */
  async listDevices() {
    const out = { camera: [], screen: [], mic: [] };
    const existing = await this.inputNames();
    const read = async (inputName, kind) => {
      const prop = DEVICE_PROP[kind];
      if (!prop) return [];
      try {
        const { propertyItems } = await this.obs.call('GetInputPropertiesListPropertyItems', { inputName, propertyName: prop });
        return propertyItems.filter((p) => p.itemEnabled !== false).map((p) => ({ id: String(p.itemValue), name: p.itemName }));
      } catch {
        return [];
      }
    };
    for (const [key, type] of [['camera', 'video'], ['screen', 'screen'], ['mic', 'audioIn']]) {
      let kind;
      try { kind = await this.kind(type); } catch { continue; }
      const all = [...existing];
      const name = all.find(([n, k]) => k === kind && MANAGED_INPUT.test(n))?.[0] || all.find(([, k]) => k === kind)?.[0];
      if (name) { out[key] = await read(name, kind); continue; }
      // Nothing of this kind yet: read the list from a hidden throwaway input.
      const probe = `IX Probe ${key}`;
      try {
        await this.obs.call('CreateInput', { sceneName: SCENE.main, inputName: probe, inputKind: kind, inputSettings: {}, sceneItemEnabled: false });
        out[key] = await read(probe, kind);
      } catch {} finally {
        await this.removeInputEverywhere(probe);
      }
    }
    return out;
  }
}
