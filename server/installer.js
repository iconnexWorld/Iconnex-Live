// Builds (or repairs) the "Iconnex Live" scene collection over obs-websocket.
// Safe to run again: existing inputs are updated, missing ones created.
// Never touches other scene collections (ADR 0002).
import { COLLECTION, SCENES, SRC, CANVAS, talkFrames, PRESENTATION, inner } from './scenes.js';

const KIND_CHOICES = {
  video: ['dshow_input', 'av_capture_input_v2', 'av_capture_input', 'v4l2_input'],
  screen: ['monitor_capture', 'screen_capture', 'display_capture', 'xshm_input', 'pipewire-desktop-capture-source'],
  audioIn: ['wasapi_input_capture', 'coreaudio_input_capture', 'pulse_input_capture'],
  browser: ['browser_source'],
  media: ['ffmpeg_source']
};
const browserSettings = (url, rerouteAudio = false) => ({ url, width: CANVAS.w, height: CANVAS.h, fps_custom: false, reroute_audio: rerouteAudio, shutdown: false, restart_when_active: false, css: '' });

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
  constructor(obs) {
    this.obs = obs;
    this.kinds = null;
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
    if (enableAudio || inputSettings.url !== url || inputSettings.shutdown || inputSettings.restart_when_active) {
      await this.obs.call('SetInputSettings', { inputName: name, inputSettings: browserSettings(url, waiting || !!inputSettings.reroute_audio), overlay: true });
      return true;
    }
    return false;
  }

  async ensureOverlay(scene, url, browser, existing) {
    const { id, obs: sceneName } = scene;
    const name = SRC.overlay(id);
    const waiting = id === 'waiting';
    const settings = waiting && existing.has(name) ? null : browserSettings(url);
    const items = await this.ensureInput(name, browser, settings, [sceneName], existing);
    if (waiting) await this.refreshBrowserUrl(name, url);
    await this.place(sceneName, items[sceneName], { x: 0, y: 0, w: CANVAS.w, h: CANVAS.h });
    await this.toTop(sceneName, items[sceneName]);
  }

  async ensureTransition(url, existing, reinstall = false, scenes = SCENES) {
    const obs = this.obs;
    const settings = browserSettings(url);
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
      if (!item || !inputKind || reinstall) await this.place(sceneName, sceneItemId, { x: 0, y: 0, w: CANVAS.w, h: CANVAS.h });
      if (item && item.sceneItemIndex !== sceneItems.length - 1) {
        await obs.call('SetSceneItemIndex', { sceneName, sceneItemId, sceneItemIndex: sceneItems.length - 1 });
      }
      if (item && !item.sceneItemEnabled) {
        await obs.call('SetSceneItemEnabled', { sceneName, sceneItemId, sceneItemEnabled: true });
      }
    }
    return reloaded;
  }

  /** Crop a 16:9-ish camera so it fills a frame of another aspect ratio. */
  async fillCrop(sceneName, itemId, rect) {
    const t = (await this.obs.call('GetSceneItemTransform', { sceneName, sceneItemId: itemId })).sceneItemTransform;
    const sw = t.sourceWidth || 1920;
    const sh = t.sourceHeight || 1080;
    const target = rect.w / rect.h;
    let cropX = 0, cropY = 0;
    if (sw / sh > target) cropX = Math.round((sw - sh * target) / 2);
    else cropY = Math.round((sh - sw / target) / 2);
    await this.place(sceneName, itemId, rect, { cropLeft: cropX, cropRight: cropX, cropTop: cropY, cropBottom: cropY });
  }

  /**
   * Full install. `ctx` = { overlayUrl(sceneId), transitionUrl, devices, guestUrls, talkSlots, musicFile, log }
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

    try {
      await obs.call('SetVideoSettings', { baseWidth: CANVAS.w, baseHeight: CANVAS.h, outputWidth: CANVAS.w, outputHeight: CANVAS.h, fpsNumerator: 30, fpsDenominator: 1 });
    } catch (e) {
      log('ตั้งขนาดจอ 1920×1080 ไม่สำเร็จ: ' + e.message);
    }

    log('สร้าง Scene');
    const { scenes, currentProgramSceneName } = await obs.call('GetSceneList');
    const have = new Set(scenes.map((s) => s.sceneName));
    for (const s of SCENES) if (!have.has(s.obs)) await obs.call('CreateScene', { sceneName: s.obs });
    const name = Object.fromEntries(SCENES.map((s) => [s.id, s.obs]));

    const existing = await this.inputNames();
    const browser = await this.kind('browser');

    log('ใส่กล้อง');
    const videoKind = await this.kind('video');
    const camSettings = ctx.devices.camera ? { [DEVICE_PROP[videoKind]]: ctx.devices.camera } : {};
    const cam = await this.ensureInput(SRC.camera, videoKind, camSettings, [name.main, name.talk, name.presentation], existing);
    await this.place(name.main, cam[name.main], { x: 0, y: 0, w: CANVAS.w, h: CANVAS.h });

    log('ใส่จอแชร์');
    const screenKind = await this.kind('screen');
    const scrSettings = ctx.devices.screen ? { [DEVICE_PROP[screenKind]]: ctx.devices.screen } : {};
    const scr = await this.ensureInput(SRC.screen, screenKind, scrSettings, [name.presentation], existing);
    await this.place(name.presentation, scr[name.presentation], inner(PRESENTATION.screen));
    await this.fillCrop(name.presentation, cam[name.presentation], inner(PRESENTATION.camera));

    log('ใส่ช่องแขกทางไกล');
    const g2 = await this.ensureInput(SRC.guest2, browser, browserSettings(ctx.guestUrls[0] || 'about:blank'), [name.talk], existing);
    const g3 = await this.ensureInput(SRC.guest3, browser, browserSettings(ctx.guestUrls[1] || 'about:blank'), [name.talk], existing);
    await this.applyTalkLayout(ctx.talkSlots, { cam: cam[name.talk], g2: g2[name.talk], g3: g3[name.talk] });

    log('ใส่ไมค์');
    // An explicit empty list means "no mics"; only a missing list falls back to the default mic.
    const mics = Array.isArray(ctx.devices.mics) ? ctx.devices.mics : ['default'];
    const audioKind = mics.some(Boolean) ? await this.kind('audioIn') : null;
    for (let i = 0; i < 3; i++) {
      const micName = SRC.mic(i);
      if (i >= mics.length || !mics[i]) {
        if (existing.has(micName)) {
          await this.removeInputEverywhere(micName);
          existing.delete(micName);
        }
        continue;
      }
      await this.ensureInput(micName, audioKind, { [DEVICE_PROP[audioKind]]: mics[i] }, [name.main, name.talk, name.presentation], existing);
      await this.ensureMicFilters(micName);
    }

    if (ctx.musicFile) {
      log('ใส่เพลงรอ');
      const media = await this.kind('media');
      await this.ensureInput(SRC.music, media, { local_file: ctx.musicFile, looping: true, restart_on_activate: true, close_when_inactive: true, is_local_file: true }, [name.starting, name.brb, name.waiting], existing);
    }

    log('ใส่ Overlay');
    for (const s of SCENES) await this.ensureOverlay(s, ctx.overlayUrl(s.id), browser, existing);
    await this.ensureTransition(ctx.transitionUrl, existing, true);

    if (createdCollection || !currentProgramSceneName) await obs.call('SetCurrentProgramScene', { sceneName: name.main });
    // Only the placeholder from a collection created by this install may be removed.
    const placeholder = createdCollection && scenes.length === 1 && !SCENES.some((s) => s.obs === scenes[0].sceneName) ? scenes[0].sceneName : null;
    if (placeholder) {
      const { sceneItems } = await obs.call('GetSceneItemList', { sceneName: placeholder });
      if (sceneItems.length === 0) await obs.call('RemoveScene', { sceneName: placeholder }).catch(() => {});
    }
    log('ติดตั้งเสร็จ');
  }

  // OBS 33 answers RemoveInput with success but keeps an input that scenes still use
  // (later CreateSceneItem on it fails). Remove its scene items first; the input goes with them.
  async removeInputEverywhere(inputName) {
    const { scenes } = await this.obs.call('GetSceneList');
    for (const { sceneName } of scenes) {
      const { sceneItems } = await this.obs.call('GetSceneItemList', { sceneName });
      for (const it of sceneItems) {
        if (it.sourceName === inputName) await this.obs.call('RemoveSceneItem', { sceneName, sceneItemId: it.sceneItemId }).catch(() => {});
      }
    }
    await this.obs.call('RemoveInput', { inputName }).catch(() => {});
  }

  async ensureMicFilters(inputName) {
    const { filters } = await this.obs.call('GetSourceFilterList', { sourceName: inputName });
    const names = new Set(filters.map((f) => f.filterName));
    if (!names.has('IX Noise Suppression')) {
      await this.obs.call('CreateSourceFilter', { sourceName: inputName, filterName: 'IX Noise Suppression', filterKind: 'noise_suppress_filter_v2', filterSettings: { method: 'rnnoise' } }).catch(() => {});
    }
    if (!names.has('IX Limiter')) {
      await this.obs.call('CreateSourceFilter', { sourceName: inputName, filterName: 'IX Limiter', filterKind: 'limiter_filter', filterSettings: { threshold: -6, release_time: 60 } }).catch(() => {});
    }
  }

  /** Show 1–3 guest frames in Talk. Item ids are looked up when not given. */
  async applyTalkLayout(n, ids) {
    const sceneName = SCENES.find((s) => s.id === 'talk').obs;
    const get = async (src) => this.itemId(sceneName, src);
    const items = [ids?.cam ?? (await get(SRC.camera)), ids?.g2 ?? (await get(SRC.guest2)), ids?.g3 ?? (await get(SRC.guest3))];
    const frames = talkFrames(n);
    for (let i = 0; i < 3; i++) {
      const id = items[i];
      if (id == null) continue;
      const on = i < n;
      await this.obs.call('SetSceneItemEnabled', { sceneName, sceneItemId: id, sceneItemEnabled: on });
      if (on) await this.place(sceneName, id, inner(frames[i]));
    }
  }

  /** List selectable devices for camera, screen and mics (read from OBS's own property lists). */
  async listDevices() {
    const out = { camera: [], screen: [], mic: [] };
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
    const existing = await this.inputNames();
    if (existing.has(SRC.camera)) out.camera = await read(SRC.camera, existing.get(SRC.camera));
    if (existing.has(SRC.screen)) out.screen = await read(SRC.screen, existing.get(SRC.screen));
    const mic = [...existing.keys()].find((n) => n.startsWith('IX Mic '));
    if (mic) out.mic = await read(mic, existing.get(mic));
    return out;
  }
}
