// Cameras, mics, screens and guests: saved lists, Talk boxes and mic processing,
// kept in step with OBS. Base class of Live (live.js), between LiveSync and Live.
import { FX, COMP_PRESETS } from './installer.js';
import { DEVICE_KINDS, CAMERA_RES, TALK_MAX, newDevice, resolveLayout } from './devices.js';
import { LiveSync } from './live-sync.js';

export class LiveDevices extends LiveSync {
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
}
