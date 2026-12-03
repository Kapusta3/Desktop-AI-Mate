import * as THREE from 'three';
import { loadVRMFromBuffer, loadMixamoClip } from './vrmLoader.js';

const api = window.overlay;
const canvas = document.getElementById('c');

const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: false, premultipliedAlpha: true });
renderer.setClearColor(0x000000, 0);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 50);
const light = new THREE.DirectionalLight(0xffffff, Math.PI);
light.position.set(0.5, 1, 1);
scene.add(light, new THREE.AmbientLight(0xffffff, 0.6));

// Корневая группа модели: к ней применяется положение/поворот/масштаб из редактора
const modelRoot = new THREE.Group();
scene.add(modelRoot);

function applySceneState(s) {
  const m = s?.model;
  if (!m) return;
  modelRoot.position.set(...m.position);
  modelRoot.rotation.y = THREE.MathUtils.degToRad(m.rotationY);
  modelRoot.scale.setScalar(m.scale);
}

let renderScale = 0.5;
function applySize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setPixelRatio(renderScale);
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', applySize);

// Контекст, который получают эффекты
const ctx = {
  THREE, renderer, scene, camera, canvas, light, modelRoot,
  vrm: null,
  setRenderScale(s) { renderScale = s; applySize(); },
  getRenderScale: () => renderScale
};

const clock = new THREE.Clock();
let mixer = null;
const effects = [];
const clips = [];
let clipIndex = -1;
let currentAction = null;

function playClip(i) {
  if (!clips.length || !mixer) return;
  clipIndex = (i + clips.length) % clips.length;
  const next = mixer.clipAction(clips[clipIndex]);
  next.reset().play();
  if (currentAction && currentAction !== next) currentAction.crossFadeTo(next, 0.4, false);
  currentAction = next;
}

function fitCamera(cfg) {
  const box = new THREE.Box3().setFromObject(ctx.vrm.scene);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const margin = cfg.camera.fitMargin ?? 1.15;
  const dist = (size.y / 2) * margin / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  camera.near = Math.max(dist / 100, 0.001);
  camera.far = dist * 20;
  camera.position.set(0, center.y, dist);
  camera.lookAt(0, center.y, 0);
  camera.updateProjectionMatrix();
  console.log('[fit] model size', size.toArray().map((v) => +v.toFixed(3)), 'camera distance', +dist.toFixed(3));
}

function relaxedPose(vrm) {
  // Опускаем руки из T-позы, пока нет анимаций
  const h = vrm.humanoid;
  h.getNormalizedBoneNode('leftUpperArm').rotation.z = -1.2;
  h.getNormalizedBoneNode('rightUpperArm').rotation.z = 1.2;
}

async function loadVRM(path) {
  const vrm = await loadVRMFromBuffer(await api.readFile(path));
  modelRoot.add(vrm.scene);
  return vrm;
}

const effectUrls = new Map();   // name -> url
const loadedEffects = new Map(); // name -> instance

async function enableEffect(name) {
  if (loadedEffects.has(name) || !effectUrls.has(name)) return;
  try {
    const mod = await import(/* @vite-ignore */ effectUrls.get(name));
    const fx = mod.default;
    await fx.init?.(ctx);
    loadedEffects.set(name, fx);
    effects.push(fx);
    console.log('[effect] enabled', name);
  } catch (e) {
    console.error('[effect] failed', name, e);
  }
}

function disableEffect(name) {
  const fx = loadedEffects.get(name);
  if (!fx) return;
  const i = effects.indexOf(fx);
  if (i >= 0) effects.splice(i, 1);   // сначала убираем из цикла, потом dispose
  try { fx.dispose?.(ctx); } catch (e) { console.error('[effect] dispose failed', name, e); }
  loadedEffects.delete(name);
  console.log('[effect] disabled', name);
}

let blinkTimer = 2;
function updateBlink(dt) {
  const em = ctx.vrm?.expressionManager;
  if (!em) return;
  blinkTimer -= dt;
  const t = -blinkTimer;
  em.setValue('blink', blinkTimer < 0 ? Math.max(0, 1 - Math.abs(t - 0.07) / 0.07) : 0);
  if (t > 0.14) blinkTimer = 2 + Math.random() * 4;
}

function tick() {
  requestAnimationFrame(tick);
  const dt = Math.min(clock.getDelta(), 0.1);
  mixer?.update(dt);
  ctx.vrm?.update(dt);
  updateBlink(dt);
  for (const fx of effects) fx.update?.(dt, ctx);
  renderer.render(scene, camera);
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
  renderScale = cfg.renderScale ?? 0.5;
  camera.fov = cfg.camera.fov;
  camera.position.set(0, cfg.camera.height, cfg.camera.distance);
  camera.lookAt(0, cfg.camera.height * 0.9, 0);
  applySize();

  api.onEditMode((on) => document.body.classList.toggle('edit', on));
  api.onNextAnimation(() => playClip(clipIndex + 1));

  if (!setup.model) {
    console.warn('Положи .vrm в папку assets/');
  } else {
    const vrm = await loadVRM(setup.model);
    ctx.vrm = vrm;
    if (cfg.camera.autoFit !== false) fitCamera(cfg);
    mixer = new THREE.AnimationMixer(vrm.scene);
    for (const p of setup.animations) {
      try {
        clips.push(loadMixamoClip(await api.readFile(p), vrm, p.split(/[\\/]/).pop()));
      } catch (e) { console.error('[anim] failed', p, e); }
    }
    if (clips.length && cfg.autoPlay) playClip(0); else relaxedPose(vrm);
  }

  applySceneState(setup.scene);          // после подбора камеры: камера не должна «ехать» за моделью
  api.onSceneChanged(applySceneState);

  // эффекты — после загрузки модели: им нужен ctx.vrm
  for (const { name, url } of setup.availableEffects) effectUrls.set(name, url);
  for (const name of setup.enabledEffects) await enableEffect(name);
  api.onToggleEffect(({ name, on }) => (on ? enableEffect(name) : disableEffect(name)));
  tick();
}

main().catch(console.error);
