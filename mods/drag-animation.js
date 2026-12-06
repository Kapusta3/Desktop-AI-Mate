// Мод: пока модель тащат мышью, играет выбранная анимация и модель поворачивается боком (по умолчанию на 90° вправо).
// После отпускания возвращается обычная анимация модели и прежний поворот.
// Настройки: редактор сцены (Ctrl+Alt+S) → «Проект» → mods → drag-animation.js.

const DEG = Math.PI / 180;
const turnedByApi = new WeakMap();   // api → { id модели → { vrm, offset } } — чтобы dispose мог вернуть повороты

export default {
  name: 'Перетаскивание: анимация и поворот',
  version: '1.1.0',
  description: 'Пока модель тащат мышью, играет выбранная анимация, а сама модель поворачивается боком. После отпускания всё возвращается.',

  params: {
    animation: { type: 'animation', label: 'Анимация при перетаскивании', default: '' },
    fade:      { label: 'Плавность перехода анимации (с)', min: 0, max: 1, step: 0.05, default: 0.2 },
    turn:      { label: 'Поворот вправо при перетаскивании (°, минус — влево)', min: -180, max: 180, step: 5, default: 90 },
    turnTime:  { label: 'Время поворота (с)', min: 0, max: 1, step: 0.05, default: 0.2 }
  },

  init(api) {
    let dragging = false;
    const turned = new Map();   // id модели → { vrm, offset (градусы, уже применённые к модели) }
    turnedByApi.set(api, turned);

    api.on('dragstart', () => {
      dragging = true;
      const name = api.params.animation;
      if (!name) { api.log('перетаскивание: анимация не выбрана (редактор → Проект → mods → этот мод); поворот работает и без неё'); return; }
      let played = 0;
      for (const m of api.models) if (m.animation.play(name, { fade: api.params.fade })) played++;   // у всех моделей в сцене
      api.log(played ? `перетаскивание → ${name} (моделей: ${played})` : `клип ${name} не загружен ни у одной модели`);
    });

    api.on('dragend', () => {
      dragging = false;
      if (!api.params.animation) return;
      for (const m of api.models) m.animation.restore({ fade: api.params.fade });   // вернёт анимацию модели или позу покоя
    });

    // поворот: двигаем модель к цели с постоянной скоростью; применяем только разницу,
    // поэтому ничего не мешает собственному повороту модели (например, 180° у VRM 0.x)
    api.on('update', ({ dt }) => {
      const goal = dragging ? api.params.turn : 0;
      for (const m of api.models) {
        let st = turned.get(m.id);
        if (!st || st.vrm !== m.vrm) { st = { vrm: m.vrm, offset: 0 }; turned.set(m.id, st); }   // модель перезагрузилась — отсчёт заново
        if (st.offset === goal) continue;
        const speed = api.params.turnTime > 0 ? Math.max(Math.abs(api.params.turn), 1) / api.params.turnTime : Infinity;
        const step = Math.min(Math.abs(goal - st.offset), speed * dt);
        const next = Number.isFinite(step) ? st.offset + Math.sign(goal - st.offset) * step : goal;
        m.vrm.scene.rotation.y += (next - st.offset) * DEG;
        st.offset = next;
      }
    });
  },

  dispose(api) {
    // вернуть модели в исходный поворот
    for (const st of turnedByApi.get(api)?.values() ?? []) st.vrm.scene.rotation.y -= st.offset * DEG;
    turnedByApi.delete(api);
  }
};
