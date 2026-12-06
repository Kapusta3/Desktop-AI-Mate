import * as THREE from 'three';
import { loadVRMFromBuffer, loadAnimationClip, animOptions, disposeVRM, relaxedPose } from './vrmLoader.js';
import { Bus, createMods } from './mods.js';
import { setupInteraction } from './interaction.js';
import { createRuntime, visibleBounds, computeFrame, applyPerspectiveCamera, getCameraViewport } from './runtime.js';
import { createEffectsManager } from './effects.js';

const api = window.overlay;
const canvas = document.getElementById('c');

const scene = new THREE.Scene();
// Камера — объект сцены (как в Unity): её положение, поворот и fov задаются в редакторе
const camera = new THREE.PerspectiveCamera(30, 1, 0.05, 100);
const light = new THREE.DirectionalLight(0xffffff, Math.PI);
light.position.set(0.5, 1, 1);
scene.add(light, new THREE.AmbientLight(0xffffff, 0.6));

// Рендерер создаётся в main(): сглаживание можно задать только при создании контекста.
// Эффекты с `antialias: false` (PS1) просят жёсткие пиксели; без них модель рисуется гладко.
let renderer = null;
let currentAA = true;
let renderScale = window.devicePixelRatio || 1;   // по умолчанию — родное разрешение, без пикселизации
let sceneState = null;

function createRenderer(antialias) {
  currentAA = antialias;
  renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias, premultipliedAlpha: true });
  renderer.setClearColor(0x000000, 0);
  ctx.renderer = renderer;
}

function applySize() {
  if (!renderer) return;
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setPixelRatio(renderScale);
  renderer.setSize(w, h, false);
  // «жёсткие» пиксели нужны, только когда эффект рисует в меньшем разрешении
  canvas.style.imageRendering = renderScale < (window.devicePixelRatio || 1) ? 'pixelated' : 'auto';
  const data = runtime.getCameraData();
  if (data) applyOverlayCamera(data, camera);
}
window.addEventListener('resize', applySize);

// Контекст, который получают эффекты
const ctx = {
  THREE, renderer: null, scene, camera, canvas, light, modelRoot: null,
  get vrm() { return runtime.getPrimary()?.vrm ?? null; },
  setRenderScale(s) { renderScale = s; applySize(); },
  getRenderScale: () => renderScale
};

const bus = new Bus();
const clock = new THREE.Clock();
let interaction = null;
let previewRequest = null;
api.onPreviewRequest((id) => { previewRequest = id; });
let readyByRuntime = false, readyByMods = false, readyEmitted = false;
function maybeReady() {
  if (readyByRuntime && readyByMods && !readyEmitted) { readyEmitted = true; bus.emit('ready', { models: runtime.getModels() }); }
}

// ---------- мир: модели, группы, анимации (общий код с редактором) ----------
const runtime = createRuntime({
  THREE, api, bus,
  loaders: { loadVRM: loadVRMFromBuffer, loadClip: loadAnimationClip, disposeVRM, relaxedPose },
  cameraObject: camera,
  applyCamera: applyOverlayCamera,
  onModelsChanged: async () => {
    await effects.reinitAll();            // эффекты перебирают материалы заново
    frameCameraOnce();
  },
  onReady: () => { readyByRuntime = true; frameCameraOnce(); maybeReady(); }
});
ctx.modelRoot = runtime.root;
scene.add(runtime.root);

const effects = createEffectsManager({ ctx, getSceneState: () => sceneState });

// ---------- камера ----------
// Камера сама НЕ двигается при добавлении, дублировании и удалении моделей. Единственное исключение — самый первый кадр:
// пока камера ни разу не подгонялась (новая сцена или старая версия), она один раз ставится так, чтобы модели были в кадре.
// Дальше — только вручную (инспектор камеры, кнопка «Подогнать под модели»).
let framing = false;
function applyOverlayCamera(data, camera) {
  const width = Math.max(1, window.innerWidth);
  const height = Math.max(1, window.innerHeight);
  applyPerspectiveCamera(data, camera, width / height);
  const frame = getCameraViewport(camera.aspect, width, height);
  renderer.setViewport(frame.x, frame.y, frame.width, frame.height);
}

function frameCameraOnce() {
  const cam = runtime.getCameraData();
  if (!readyByRuntime || !cam || cam.framed || framing) return;
  const shown = runtime.getModels().filter((m) => isShown(m.group));
  if (!shown.length) return;
  framing = true;
  if (cam.parent != null) { api.sceneOp({ op: 'update', id: cam.id, patch: { framed: true } }); return; }   // камера привязана к объекту — не трогаем
  runtime.update(0);                     // применяем начальную позу до измерения границ
  const box = visibleBounds(THREE, runtime.root);
  if (box.isEmpty()) { framing = false; return; }
  const aspect = window.innerWidth / Math.max(1, window.innerHeight);
  const { position, far } = computeFrame(THREE, box, { ...cam, aspect });
  const group = runtime.getEntry(cam.id).group;
  group.position.set(...position);
  group.rotation.set(0, 0, 0);
  applyOverlayCamera({ ...cam, far }, camera);
  api.sceneOp({ op: 'update', id: cam.id, patch: { position, rotation: [0, 0, 0], far, framed: true } });
}
const isShown = (o) => { for (let p = o; p; p = p.parent) if (!p.visible) return false; return true; };

// ---------- моды ----------
const mods = createMods({
  THREE, scene, camera, get renderer() { return renderer; }, modelRoot: runtime.root, bus,
  getPrimary: () => runtime.getPrimary(),
  getModels: () => runtime.getModels(),
  getSceneState: () => sceneState
});

function tick() {
  requestAnimationFrame(tick);
  const dt = Math.min(clock.getDelta(), 0.1);
  const cam = runtime.getCameraData();
  if (!readyByRuntime && cam && !cam.framed && cam.parent == null) return;
  runtime.update(dt, () => bus.emit('update', { dt }));   // моды меняют позу/мимику между анимацией и физикой
  effects.update(dt);
  renderer.render(scene, camera);
  if (previewRequest !== null) {
    api.sendPreview({ id: previewRequest, samples: runtime.capturePreview() });
    previewRequest = null;
  }
  interaction?.afterRender();
}

// Ресайз окна за уголки (видны в режиме редактирования)
document.querySelectorAll('.grip').forEach((el) => {
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    const sx = e.screenX, sy = e.screenY, corner = el.dataset.corner;
    api.resizeStart();
    const move = (ev) => api.resizeMove(corner, ev.screenX - sx, ev.screenY - sy);
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      api.resizeEnd();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  });
});

async function main() {
  const setup = await api.getSetup();
  const cfg = setup.config;
  sceneState = setup.scene;

  effects.register(setup.availableEffects);
  createRenderer(!(await effects.needsHardPixels(setup.enabledEffects)));
  applySize();

  interaction = setupInteraction({
    renderer, canvas, bus,
    bridge: { setInteractive: api.setInteractive, dragStart: api.dragStart, dragMove: api.dragMove, dragEnd: api.dragEnd }
  });
  api.onEditMode((on) => {
    document.body.classList.toggle('edit', on);
    interaction.setEditing(on);
  });

  runtime.setAnimOptions(animOptions(cfg));
  runtime.setAssets(setup);
  api.onAssetsChanged((a) => runtime.setAssets(a));
  api.onConfigChanged((c) => runtime.setAnimOptions(animOptions(c)));

  for (const name of setup.enabledEffects) await effects.enable(name);

  runtime.applyState(setup.scene);       // создаёт объекты и начинает загрузку моделей
  api.onSceneChanged((s) => {
    const wasFramed = runtime.getCameraData()?.framed;
    sceneState = s;
    runtime.applyState(s);
    if (wasFramed && !runtime.getCameraData()?.framed) {
      framing = false;
      frameCameraOnce();
    }
    effects.updateParams();
    mods.updateParams();
    bus.emit('scene', s);
  });

  api.onToggleEffect(async ({ name, on }) => {
    // если для нового набора эффектов нужно другое сглаживание — перезапускаем оверлей
    const names = new Set(effects.loadedNames());
    on ? names.add(name) : names.delete(name);
    if (!(await effects.needsHardPixels([...names])) !== currentAA) { location.reload(); return; }
    on ? await effects.enable(name) : effects.disable(name);
  });

  // моды — в самом конце: к этому моменту есть сцена и эффекты
  mods.register(setup.availableMods);
  for (const { id } of setup.availableMods) {
    if (!cfg.disabledMods.includes(id)) await mods.enable(id);
  }
  api.onToggleMod(({ id, on }) => (on ? mods.enable(id) : mods.disable(id)));
  mods.updateParams();
  readyByMods = true;
  maybeReady();

  tick();
}

main().catch(console.error);
