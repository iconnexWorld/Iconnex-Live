import { setTimeout as sleep } from 'node:timers/promises';

const FILTER = 'IX · Scene Audio Fade';
const KIND = 'gain_filter';
const SILENT_DB = -60;
const PREROLL_DB = -90;
export const SCENE_AUDIO_FADE_MS = 300;

export class SceneAudioFade {
  constructor(obs) {
    this.obs = obs;
  }

  async sceneSources(sceneName, targets) {
    const seen = new Set();
    const sources = new Set();
    const walk = async (name, group = false) => {
      if (seen.has(name)) return;
      seen.add(name);
      const kind = group ? 'GetGroupSceneItemList' : 'GetSceneItemList';
      const { sceneItems } = await this.obs.call(kind, { sceneName: name }, 300);
      await Promise.all(sceneItems.map(async (item) => {
        if (item.sceneItemEnabled === false) return;
        if (targets.has(item.sourceName)) sources.add(item.sourceName);
        if (item.isGroup || item.sourceType === 'OBS_SOURCE_TYPE_SCENE') await walk(item.sourceName, item.isGroup);
      }));
    };
    await walk(sceneName);
    return sources;
  }

  async filter(sourceName) {
    const { filters } = await this.obs.call('GetSourceFilterList', { sourceName }, 300);
    return filters.find((f) => f.filterName === FILTER);
  }

  async prepare(sources) {
    const prepared = await Promise.all(sources.map(async (sourceName) => {
      try {
        const filter = await this.filter(sourceName);
        if (filter) return filter.filterKind === KIND && filter.filterEnabled !== false ? sourceName : null;
        await this.obs.call('CreateSourceFilter', {
          sourceName, filterName: FILTER, filterKind: KIND, filterSettings: { db: 0 }
        }, 300);
        return sourceName;
      } catch {
        return null;
      }
    }));
    return prepared.filter(Boolean);
  }

  async plan(from, to, targets) {
    if (!from || !to || from === to || !targets.size) return null;
    try {
      const [oldSources, newSources] = await Promise.all([this.sceneSources(from, targets), this.sceneSources(to, targets)]);
      const [outgoing, incoming] = await Promise.all([
        this.prepare([...oldSources].filter((name) => !newSources.has(name))),
        this.prepare([...newSources].filter((name) => !oldSources.has(name)))
      ]);
      return { outgoing, incoming };
    } catch {
      return null;
    }
  }

  gain(sourceName, db, timeoutMs = 250) {
    return this.obs.call('SetSourceFilterSettings', { sourceName, filterName: FILTER, filterSettings: { db }, overlay: true }, timeoutMs);
  }

  async levels(sources, db, timeoutMs = 250) {
    const results = await Promise.allSettled(sources.map((source) => this.gain(source, db, timeoutMs)));
    return sources.filter((_, index) => results[index].status === 'fulfilled');
  }

  prime(sources) {
    return this.levels(sources, PREROLL_DB);
  }

  async ramp(sources, fadeIn, duration = SCENE_AUDIO_FADE_MS) {
    if (!(duration > 0)) {
      await this.levels(sources, fadeIn ? 0 : SILENT_DB);
      return;
    }
    const start = performance.now();
    while (sources.length) {
      await sleep(Math.min(20, Math.max(0, duration - (performance.now() - start))));
      const progress = Math.min(1, (performance.now() - start) / duration);
      // Ease into and out of silence so the final OBS audio block does not drop abruptly.
      const fraction = Math.sin((fadeIn ? progress : 1 - progress) * Math.PI / 2) ** 2;
      const db = Math.max(SILENT_DB, 20 * Math.log10(fraction));
      sources = await this.levels(sources, db);
      if (progress === 1) break;
    }
  }

  async recover(sources) {
    await Promise.allSettled(sources.map(async (source) => {
      const filter = await this.filter(source);
      if (filter?.filterKind === KIND && filter.filterSettings?.db !== 0) await this.gain(source, 0, 1000);
    }));
  }
}
