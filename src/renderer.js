import * as THREE from 'three';
import { loadVRMFromBuffer, loadAnimationClip, animOptions, disposeVRM, relaxedPose } from './vrmLoader.js';
import { Bus, createMods } from './mods.js';
import { setupInteraction } from './interaction.js';
import { createRuntime, visibleBounds } from './runtime.js';
import { createEffectsManager } from './effects.js';

const api = window.overlay;
const canvas = document.getElementById('c');

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 50);
const light = new THREE.DirectionalLight(0xffffff, Math.PI);
light.position.set(0.5, 1, 1);
scene.add(light, new THREE.AmbientLight(0xffffff, 0.6));

// Рендерер создаётся в main(): сглаживание можно задать только при создании контекста.
// Эффекты с `antialias: false` (PS1) просят жёсткие пиксели; без них модель рисуется гладко.
let renderer = null;
let currentAA = true;
let renderScale = window.devicePixelRatio || 1;   // по умолчанию — родное разрешение, без пикселизации
let currentCfg = null;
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
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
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
let readyByRuntime = false, readyByMods = false, readyEmitted = false;
function maybeReady() {
  if (readyByRuntime && readyByMods && !readyEmitted) { readyEmitted = true; bus.emit('ready', { models: runtime.getModels() }); }
}

// ---------- мир: модели, группы, анимации (общий код с редактором) ----------
const runtime = createRuntime({
  THREE, api, bus,
  loaders: { loadVRM: loadVRMFromBuffer, loadClip: loadAnimationClip, disposeVRM, relaxedPose },
  onModelsChanged: async () => {
    await effects.reinitAll();            // эффекты перебирают материалы заново
    lastCameraJson = '';
    if (currentCfg) applyCameraConfig(currentCfg);
  },
  onReady: () => { readyByRuntime = true; maybeReady(); }
});
ctx.modelRoot = runtime.root;
scene.add(runtime.root);

const effects = createEffectsManager({ ctx, getSceneState: () => sceneState });

// ---------- камера ----------
const isShown = (o) => { for (let p = o; p; p = p.parent) if (!p.visible) return false; return true; };

function fitCamera(cfg) {
  const box = visibleBounds(THREE, runtime.root);
  if (box.isEmpty()) return false;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const margin = cfg.camera.fitMargin ?? 1.15;
  const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  let dist = (size.y / 2) * margin / tanHalf;
  // несколько моделей рядом: учитываем ещё и ширину кадра
  if (runtime.getModels().filter((m) => isShown(m.group)).length > 1) {
    dist = Math.max(dist, (size.x / 2) * margin / (tanHalf * camera.aspect));
  }
  camera.near = Math.max(dist / 100, 0.001);
  camera.far = dist * 20;
  camera.position.set(center.x, center.y, center.z + dist);
  camera.lookAt(center.x, center.y, center.z);
  camera.updateProjectionMatrix();
  return true;
}

let lastCameraJson = '';
function applyCameraConfig(cfg) {
  const json = JSON.stringify(cfg.camera);
  if (json === lastCameraJson) return;
  lastCameraJson = json;
  camera.fov = cfg.camera.fov;
  if (cfg.camera.autoFit !== false && fitCamera(cfg)) return;
  camera.position.set(0, cfg.camera.height, cfg.camera.distance);
  camera.lookAt(0, cfg.camera.height * 0.9, 0);
  camera.updateProjectionMatrix();
}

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
  runtime.update(dt, () => bus.emit('update', { dt }));   // моды меняют позу/мимику между анимацией и физикой
  effects.update(dt);
  renderer.render(scene, camera);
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
  currentCfg = cfg;
  sceneState = setup.scene;

  effects.register(setup.availableEffects);
  createRenderer(!(await effects.needsHardPixels(setup.enabledEffects)));
  applySize();
  applyCameraConfig(cfg);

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
  api.onConfigChanged((c) => {
    currentCfg = c;
    runtime.setAnimOptions(animOptions(c));
    applyCameraConfig(c);
  });

  for (const name of setup.enabledEffects) await effects.enable(name);

  runtime.applyState(setup.scene);       // создаёт объекты и начинает загрузку моделей
  api.onSceneChanged((s) => {
    sceneState = s;
    runtime.applyState(s);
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
