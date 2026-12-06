// Система модов: шина событий + загрузка/выгрузка модов + API, который получает каждый мод.

// Заглушки, пока в сцене нет ни одной загруженной модели
const NO_ANIMATION = { list: () => [], current: () => null, base: () => null, play: () => false, playOnce: () => false, restore: () => {} };
const NO_EXPRESSION = { list: () => [], set: () => {} };

export class Bus {
  constructor() { this.handlers = new Map(); }
  on(event, fn) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event).add(fn);
    return () => this.handlers.get(event)?.delete(fn);
  }
  emit(event, data) {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try { fn(data); } catch (e) { console.error(`[mod] ошибка в обработчике "${event}"`, e); }
    }
  }
}

/**
 * core — то, что движок даёт модам:
 * { THREE, scene, camera, renderer, modelRoot, getPrimary(), getModels(), getSceneState(), bus }
 */
export function createMods(core) {
  const bus = core.bus;
  const urls = new Map();     // id -> url
  const loaded = new Map();   // id -> { def, api, offs, paramHandlers, json }

  function valuesFor(def, id) {
    const v = {};
    for (const [k, p] of Object.entries(def.params || {})) v[k] = p.default;
    return { ...v, ...(core.getSceneState()?.mods?.[id] || {}) };
  }

  function disposeEntry(id) {
    const e = loaded.get(id);
    if (!e) return;
    try { e.def.dispose?.(e.api); } catch (err) { console.error(`[mod:${id}] ошибка в dispose`, err); }
    e.offs.forEach((off) => off());
    loaded.delete(id);
  }

  async function enable(id) {
    if (loaded.has(id) || !urls.has(id)) return;
    try {
      const mod = await import(/* @vite-ignore */ urls.get(id));
      const def = mod.default;
      if (!def || typeof def !== 'object') throw new Error('мод должен делать export default { ... }');

      const offs = [];
      const paramHandlers = [];
      const api = {
        id,
        THREE: core.THREE,
        scene: core.scene,
        camera: core.camera,
        renderer: core.renderer,
        modelRoot: core.modelRoot,
        // «основная» модель — первая в сцене; для нескольких моделей есть api.models
        get vrm() { return core.getPrimary()?.vrm ?? null; },
        get models() { return core.getModels(); },
        params: valuesFor(def, id),
        get animation() { return core.getPrimary()?.animation ?? NO_ANIMATION; },
        get expression() { return core.getPrimary()?.expression ?? NO_EXPRESSION; },
        on(event, fn) { const off = bus.on(event, fn); offs.push(off); return off; },
        emit: (event, data) => bus.emit(event, data),
        onParams(fn) { paramHandlers.push(fn); },
        log: (...args) => console.log(`[mod:${id}]`, ...args)
      };
      loaded.set(id, { def, api, offs, paramHandlers, json: JSON.stringify(api.params) });
      await def.init?.(api);
      console.log('[mod] включён', id);
    } catch (e) {
      console.error('[mod] не удалось загрузить', id, e);
      disposeEntry(id);
    }
  }

  function disable(id) {
    if (!loaded.has(id)) return;
    disposeEntry(id);
    console.log('[mod] выключен', id);
  }

  // вызывать при изменении состояния сцены: мод получает новые значения параметров
  function updateParams() {
    for (const [id, e] of loaded) {
      const values = valuesFor(e.def, id);
      const json = JSON.stringify(values);
      if (json === e.json) continue;
      e.json = json;
      e.api.params = values;
      try { e.def.setParams?.(values, e.api); } catch (err) { console.error(`[mod:${id}] ошибка в setParams`, err); }
      e.paramHandlers.forEach((fn) => { try { fn(values); } catch (err) { console.error(err); } });
    }
  }

  return {
    register(list) { for (const { id, url } of list) urls.set(id, url); },
    enable, disable, updateParams,
    isLoaded: (id) => loaded.has(id)
  };
}
