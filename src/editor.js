// Окно-редактор: 3D-вьюпорт сцены (орбитальная камера, сетка) + минимальный инспектор.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { loadVRMFromBuffer, loadMixamoClip } from './vrmLoader.js';

const api = window.overlay;
const viewport = document.getElementById('viewport');

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(window.devicePixelRatio);
viewport.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x232323);
scene.add(new THREE.GridHelper(10, 20, 0x666666, 0x3a3a3a));
scene.add(new THREE.AxesHelper(0.6));
const sun = new THREE.DirectionalLight(0xffffff, Math.PI);
sun.position.set(0.5, 1, 1);
scene.add(sun, new THREE.AmbientLight(0xffffff, 0.6));

const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 200);
camera.position.set(2.5, 1.8, 4);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.target.set(0, 1, 0);

const modelRoot = new THREE.Group();
scene.add(modelRoot);

// --- размеры ---
function resize() {
  const w = viewport.clientWidth, h = viewport.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(viewport);

// --- состояние сцены ---
const ids = { px: 'position.0', py: 'position.1', pz: 'position.2', ry: 'rotationY', sc: 'scale' };
const inputs = Object.fromEntries(Object.keys(ids).map((id) => [id, document.getElementById(id)]));

function applyState(s) {
  const m = s.model;
  modelRoot.position.set(...m.position);
  modelRoot.rotation.y = THREE.MathUtils.degToRad(m.rotationY);
  modelRoot.scale.setScalar(m.scale);
  const values = { px: m.position[0], py: m.position[1], pz: m.position[2], ry: m.rotationY, sc: m.scale };
  for (const [id, el] of Object.entries(inputs)) {
    if (document.activeElement !== el) el.value = +values[id].toFixed(3);
  }
}

let current = null;
function readInputs() {
  const n = (id) => parseFloat(inputs[id].value);
  const model = {
    position: [n('px') || 0, n('py') || 0, n('pz') || 0],
    rotationY: n('ry') || 0,
    scale: Math.max(0.05, n('sc') || 1)
  };
  api.patchScene({ model });
}
Object.values(inputs).forEach((el) => el.addEventListener('input', readInputs));

// --- модель ---
let vrm = null, mixer = null;

function focusModel() {
  const box = new THREE.Box3().setFromObject(modelRoot);
  if (box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const dist = Math.max(size.y, size.x) * 1.4 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / 2 + size.z;
  const dir = camera.position.clone().sub(controls.target).normalize();
  controls.target.copy(center);
  camera.position.copy(center).addScaledVector(dir, dist);
  camera.near = dist / 200;
  camera.far = dist * 50;
  camera.updateProjectionMatrix();
  controls.update();
}
window.addEventListener('keydown', (e) => { if (e.key === 'f' || e.key === 'F') focusModel(); });

async function init() {
  const setup = await api.getSetup();
  current = await api.getScene();
  applyState(current);
  api.onSceneChanged((s) => { current = s; applyState(s); });

  if (setup.model) {
    vrm = await loadVRMFromBuffer(await api.readFile(setup.model));
    modelRoot.add(vrm.scene);
    mixer = new THREE.AnimationMixer(vrm.scene);
    const first = setup.animations[0];
    if (first) {
      try {
        mixer.clipAction(loadMixamoClip(await api.readFile(first), vrm, 'preview')).play();
      } catch (e) { console.error('[anim] failed', e); }
    } else {
      const h = vrm.humanoid;
      h.getNormalizedBoneNode('leftUpperArm').rotation.z = -1.2;
      h.getNormalizedBoneNode('rightUpperArm').rotation.z = 1.2;
    }
    focusModel();
  }
  resize();
  const clock = new THREE.Clock();
  (function loop() {
    requestAnimationFrame(loop);
    const dt = Math.min(clock.getDelta(), 0.1);
    mixer?.update(dt);
    vrm?.update(dt);
    controls.update();
    renderer.render(scene, camera);
  })();
}
init().catch(console.error);
