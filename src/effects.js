// Менеджер эффектов: включение/выключение, параметры, переинициализация при смене моделей.
// Используется и оверлеем, и редактором, поэтому эффект выглядит одинаково и там и там.

export function createEffectsManager({ ctx, getSceneState }) {
  const urls = new Map();     // name -> url
  const loaded = new Map();   // name -> { fx, json }

  function valuesFor(fx, name) {
    const v = {};
    for (const [k, p] of Object.entries(fx.params || {})) v[k] = p.default;
    return { ...v, ...(getSceneState()?.effects?.[name] || {}) };
  }

  async function enable(name) {
    if (loaded.has(name) || !urls.has(name)) return;
    try {
      const mod = await import(/* @vite-ignore */ urls.get(name));
      const fx = mod.default;
      const values = valuesFor(fx, name);
      await fx.init?.(ctx, values);
      loaded.set(name, { fx, json: JSON.stringify(values) });
      console.log('[effect] включён', name);
    } catch (e) {
      console.error('[effect] не удалось включить', name, e);
    }
  }

  function disable(name) {
    const entry = loaded.get(name);
    if (!entry) return;
    loaded.delete(name);                         // сначала убираем из цикла, потом dispose
    try { entry.fx.dispose?.(ctx); } catch (e) { console.error('[effect] ошибка dispose', name, e); }
    console.log('[effect] выключен', name);
  }

  function updateParams() {
    for (const [name, entry] of loaded) {
      const values = valuesFor(entry.fx, name);
      const json = JSON.stringify(values);
      if (json === entry.json) continue;
      entry.json = json;
      try { entry.fx.setParams?.(values, ctx); } catch (e) { console.error('[effect] ошибка setParams', name, e); }
    }
  }

  // Появилась/пропала модель: эффект перебирает материалы заново
  async function reinitAll() {
    for (const [name, entry] of loaded) {
      try { entry.fx.dispose?.(ctx); } catch (e) { console.error('[effect] ошибка dispose', name, e); }
      try { await entry.fx.init?.(ctx, valuesFor(entry.fx, name)); } catch (e) { console.error('[effect] ошибка init', name, e); }
    }
  }

  function update(dt) {
    for (const { fx } of loaded.values()) fx.update?.(dt, ctx);
  }

  // Нужны ли жёсткие пиксели (без сглаживания) хотя бы одному из эффектов
  async function needsHardPixels(names) {
    for (const name of names) {
      const url = urls.get(name);
      if (!url) continue;
      try {
        const mod = await import(/* @vite-ignore */ url);
        if (mod.default?.antialias === false) return true;
      } catch { /* сломанный эффект не должен мешать запуску */ }
    }
    return false;
  }

  return {
    register(list) { for (const { name, url } of list) urls.set(name, url); },
    enable, disable, updateParams, reinitAll, update, needsHardPixels,
    loadedNames: () => [...loaded.keys()]
  };
}
