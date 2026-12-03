// Шаблон собственного эффекта. Скопируй в effects/my-effect.js и добавь "my-effect" в config.json → effects.
// ctx содержит: THREE, renderer, scene, camera, canvas, light, vrm, setRenderScale(), getRenderScale().
export default {
  name: 'my-effect',
  init(ctx) {
    // вызывается один раз после загрузки модели
  },
  update(dt, ctx) {
    // каждый кадр до рендера; dt — секунды
  },
  dispose(ctx) {
    // вернуть всё как было
  }
};
