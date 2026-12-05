// Контроллер анимаций оверлея.
//  - «базовая» анимация (по умолчанию) выбирается в редакторе и хранится в сцене; если не выбрана — модель стоит в позе покоя;
//  - моды могут перебить её (play / playOnce) и вернуть обратно (restore).
// Ничего не выбирается автоматически: никаких «первых по алфавиту».

const MIN_FADE = 0.001;   // нулевая длительность перехода ломает интерполяцию в three.js

export function createAnimationController({ THREE, bus }) {
  let mixer = null;
  let clips = [];
  let baseName = null;
  let currentName = null;
  let currentAction = null;
  let override = false;
  let returnAfterOnce = false;

  function playByName(name, { fade = 0.3, loop = true } = {}) {
    const clip = clips.find((c) => c.name === name);
    if (!clip || !mixer) {
      console.warn(`[anim] нет клипа "${name}". Загружены: ${clips.map((c) => c.name).join(', ') || 'ничего'}`);
      return false;
    }
    const next = mixer.clipAction(clip);
    next.reset();
    next.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
    next.clampWhenFinished = !loop;
    next.play();
    if (currentAction && currentAction !== next) currentAction.crossFadeTo(next, Math.max(fade, MIN_FADE), false);
    currentAction = next;
    currentName = name;
    bus.emit('animation', { name });
    return true;
  }

  // остановить анимацию: кости плавно вернутся в позу покоя
  function stop(fade = 0.3) {
    if (currentAction) {
      currentAction.fadeOut(Math.max(fade, MIN_FADE));
      currentAction = null;
    }
    if (currentName !== null) {
      currentName = null;
      bus.emit('animation', { name: null });
    }
  }

  const controller = {
    // --- служебное, для ядра ---
    attach(m, list) { mixer = m; clips = list; },
    setBase(name, fade = 0.3) {
      if (name === baseName) return;
      baseName = name;
      if (override) return;                       // мод перебивает — не мешаем
      if (name) playByName(name, { fade }); else stop(fade);
    },
    handleFinished(e) {
      if (override && returnAfterOnce && e.action === currentAction) controller.restore();
    },

    // --- API для модов ---
    list: () => clips.map((c) => c.name),
    current: () => currentName,
    base: () => baseName,
    play(name, opts = {}) {
      const ok = playByName(name, { ...opts, loop: opts.loop !== false });
      if (ok) { override = true; returnAfterOnce = false; }
      return ok;
    },
    playOnce(name, opts = {}) {
      const ok = playByName(name, { ...opts, loop: false });
      if (ok) { override = true; returnAfterOnce = opts.restore !== false; }
      return ok;
    },
    // вернуться к базовой анимации (или к позе покоя, если она не выбрана)
    restore(opts = {}) {
      override = false;
      returnAfterOnce = false;
      const fade = opts.fade ?? 0.3;
      if (baseName) playByName(baseName, { fade, loop: true }); else stop(fade);
    }
  };
  return controller;
}
