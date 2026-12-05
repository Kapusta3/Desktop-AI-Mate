// Мод: пока модель тащат мышью, играет выбранная анимация.
// После отпускания возвращается обычная (та, что выбрана в редакторе).
// Анимацию выбирают в редакторе сцены (Ctrl+Alt+S) → Моды → этот мод.

export default {
  name: 'Анимация при перетаскивании',
  version: '1.0.0',
  description: 'Пока модель тащат мышью, играет выбранная анимация, после отпускания возвращается обычная.',

  params: {
    animation: { type: 'animation', label: 'Анимация при перетаскивании', default: '' },
    fade:      { label: 'Плавность перехода (с)', min: 0, max: 1, step: 0.05, default: 0.2 }
  },

  init(api) {
    api.on('dragstart', () => {
      const name = api.params.animation;
      if (!name) {                             // анимация не выбрана — ничего не делаем
        api.log('перетаскивание: анимация не выбрана (редактор → Моды → этот мод)');
        return;
      }
      let played = 0;
      for (const m of api.models) if (m.animation.play(name, { fade: api.params.fade })) played++;   // у всех моделей в сцене
      api.log(played ? `перетаскивание → ${name} (моделей: ${played})` : `клип ${name} не загружен ни у одной модели`);
    });

    api.on('dragend', () => {
      if (!api.params.animation) return;
      for (const m of api.models) m.animation.restore({ fade: api.params.fade });   // вернёт анимацию модели или позу покоя
    });
  }
};
