// Редактор сцены: тот же «мир», что и в оверлее (общий runtime и эффекты), плюс интерфейс в духе Unity:
// иерархия (родитель → потомок), проект (ассеты, эффекты, моды), инспектор, вьюпорт с гизмо.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { loadVRMFromBuffer, loadAnimationClip, animOptions, disposeVRM, relaxedPose } from './vrmLoader.js';
import { Bus } from './mods.js';
import { createRuntime, visibleBounds, localTransformUnder, computeFrame, applyPerspectiveCamera, getCameraViewport } from './runtime.js';
import { createEffectsManager } from './effects.js';

const api = window.overlay;
const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const base = (p) => p.split(/[\\/]/).pop();
const toDeg = THREE.MathUtils.radToDeg;
const isShown = (o) => { for (let p = o; p; p = p.parent) if (!p.visible) return false; return true; };

// ---------------- состояние ----------------
let setup = null, S = null, config = null, overlaySize = null;
let sel = { kind: 'scene' };
let tool = 'none';
const tools = ['none', 'translate', 'rotate', 'scale', 'clean'];
let dragging = false;                  // тянут гизмо
let gizmoHistoryGroup = null;
let editSequence = 0;
let syncers = [];
let syncAnimationStatus = null;
let lastTreeSig = '';
const collapsed = new Set();           // свёрнутые узлы иерархии
const reloadStateKey = 'editorReloadState';

const objectOf = (id) => S.objects.find((o) => o.id === id) || null;
const childrenOf = (parentId) => S.objects.filter((o) => (o.parent ?? null) === (parentId ?? null));
function subtree(id) { const out = [id]; for (const c of childrenOf(id)) out.push(...subtree(c.id)); return out; }
const sceneOp = (op, group) => api.sceneOp(op, group);
const historyGroup = () => `${performance.timeOrigin}/${++editSequence}`;
const isSelected = (id) => sel.kind === 'all' || (sel.kind === 'object' && sel.id === id);

// ---------------- 3D: мир, камера, рендерер ----------------
const viewport = $('#viewport');
const world = new THREE.Scene();
world.background = new THREE.Color(0x232323);
const guides = new THREE.Group();
guides.add(new THREE.GridHelper(10, 20, 0x666666, 0x3a3a3a), new THREE.AxesHelper(0.6));
world.add(guides);
const sun = new THREE.DirectionalLight(0xffffff, Math.PI);
sun.position.set(0.5, 1, 1);
world.add(sun, new THREE.AmbientLight(0xffffff, 0.6));

const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 200);
camera.position.set(2.5, 1.8, 4);

// Камера оверлея в редакторе: «пирамида» видимости, как у камеры в Unity
const helperCam = new THREE.PerspectiveCamera(30, 0.72, 0.05, 6);
const cameraFrameHandle = new THREE.Object3D();
helperCam.add(cameraFrameHandle);
const camHelper = new THREE.CameraHelper(helperCam);
world.add(camHelper);
function applyHelperCamera(o, cam) {
  const aspect = overlaySize.width / overlaySize.height;
  applyPerspectiveCamera(o, cam, aspect, Math.min(o.far, o.near + 6));
  camHelper.update();
}

let renderer = null, orbit = null, gizmo = null;
let currentAA = true;
let renderScale = window.devicePixelRatio || 1;

const ctx = {
  THREE, renderer: null, scene: world, camera, canvas: null, light: sun, modelRoot: null,
  get vrm() { return runtime.getPrimary()?.vrm ?? null; },
  setRenderScale(s) { renderScale = s; applySize(); },
  getRenderScale: () => renderScale
};

const bus = new Bus();
let didFocus = false;
const runtime = createRuntime({
  THREE, api, bus,
  preview: true,
  loaders: { loadVRM: loadVRMFromBuffer, loadClip: loadAnimationClip, disposeVRM, relaxedPose },
  cameraObject: helperCam,
  applyCamera: applyHelperCamera,
  decorate: (entry) => {
    if (entry.data.type !== 'group') return;
    const axes = new THREE.AxesHelper(0.25);
    axes.visible = tool !== 'clean';
    axes.userData.editorGuide = true;
    entry.group.add(axes);
  },
  onModelsChanged: async () => {
    await effects.reinitAll();
    if (!didFocus && runtime.getModels().length) { didFocus = true; focusObject(null); }
    refreshGizmo(); softRefreshInspector();
  },
  onClipsChanged: () => softRefreshInspector(),
  onModelError: () => softRefreshInspector()
});
ctx.modelRoot = runtime.root;
world.add(runtime.root);
const effects = createEffectsManager({ ctx, getSceneState: () => S });

function applySize() {
  if (!renderer) return;
  const w = viewport.clientWidth, h = viewport.clientHeight;
  if (!w || !h) return;
  renderer.setPixelRatio(renderScale);
  renderer.setSize(w, h, false);
  renderer.domElement.style.imageRendering = renderScale < (window.devicePixelRatio || 1) ? 'pixelated' : 'auto';
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}

function focusObject(id) {
  let box = new THREE.Box3();
  if (id) {
    const e = runtime.getEntry(id);
    if (e) {
      visibleBounds(THREE, e.group, box);
      if (box.isEmpty()) { e.group.updateWorldMatrix(true, false); const p = new THREE.Vector3().setFromMatrixPosition(e.group.matrixWorld); box = new THREE.Box3(p.clone().subScalar(0.5), p.clone().addScalar(0.5)); }
    }
  } else {
    visibleBounds(THREE, runtime.root, box);
  }
  if (box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const dist = Math.max(size.y, size.x) * 1.4 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / 2 + size.z;
  const dir = camera.position.clone().sub(orbit.target).normalize();
  orbit.target.copy(center);
  camera.position.copy(center).addScaledVector(dir, dist);
  camera.near = dist / 200;
  camera.far = dist * 50;
  camera.updateProjectionMatrix();
  orbit.update();
}

// ---------------- выделение во вьюпорте ----------------
const selectionBounds = new THREE.Box3();
const selectionOutline = new THREE.Box3Helper(selectionBounds, 0x4da3ff);
selectionOutline.visible = false;
world.add(selectionOutline);
function updateSelectionOutline() {
  const entry = sel.kind === 'object' ? runtime.getEntry(sel.id) : null;
  const target = sel.kind === 'all' ? runtime.root : entry?.group;
  selectionOutline.visible = false;
  if (tool === 'clean' || !target || entry?.data.type === 'camera' || !isShown(target)) return;
  visibleBounds(THREE, target, selectionBounds.makeEmpty());
  selectionOutline.visible = !selectionBounds.isEmpty();
}

function setTool(next) {
  const wasClean = tool === 'clean';
  tool = next;
  for (const t of tools) {
    const button = $('#t-' + t);
    button.classList.toggle('on', t === next);
    button.setAttribute('aria-pressed', t === next);
  }
  guides.visible = camHelper.visible = next !== 'clean';
  runtime.root.traverse((node) => {
    if (node.userData.editorGuide) node.visible = guides.visible;
  });
  if (next === 'clean') {
    sel = { kind: 'scene' };
    renderTree();
    renderProject();
    renderInspector();
    selectionOutline.visible = false;
  } else if (wasClean) {
    renderTree();
    renderInspector();
  }
  refreshGizmo();
}
function refreshGizmo() {
  if (!gizmo) return;
  const e = sel.kind === 'object' ? runtime.getEntry(sel.id) : null;
  if (tool === 'none' || tool === 'clean' || !e) { gizmo.detach(); return; }
  const resizingCamera = tool === 'scale' && e.data.type === 'camera';
  gizmo.showZ = !resizingCamera;
  gizmo.setMode(tool);
  if (resizingCamera) {
    cameraFrameHandle.scale.set(e.data.frameWidth, e.data.frameHeight, 1);
    gizmo.attach(cameraFrameHandle);
  } else {
    gizmo.attach(e.group);
  }
}
function sendGizmoTransform() {
  if (sel.kind !== 'object') return;
  const g = runtime.getEntry(sel.id)?.group;
  if (!g) return;
  const o = objectOf(sel.id);
  let patch;
  if (gizmo.object === cameraFrameHandle) {
    const scale = cameraFrameHandle.scale;
    scale.x = THREE.MathUtils.clamp(scale.x, 0.05, 20);
    scale.y = THREE.MathUtils.clamp(scale.y, 0.05, 20);
    patch = { frameWidth: scale.x, frameHeight: scale.y };
    applyHelperCamera({ ...o, ...patch }, helperCam);
  } else {
    patch = {
      position: g.position.toArray(),
      rotation: [g.rotation.x, g.rotation.y, g.rotation.z].map(toDeg),
      scale: g.scale.toArray()
    };
    if (o.type === 'camera') patch.framed = true;
  }
  syncers.forEach((f) => f());
  sceneOp({ op: 'update', id: sel.id, patch }, gizmoHistoryGroup);
}

// ---------------- действия над объектами ----------------
function reparentOperation(id, parentId, beforeId) {
  const e = runtime.getEntry(id);
  if (!e || parentId === id || (parentId && subtree(id).includes(parentId))) return;
  const parentGroup = parentId ? runtime.getEntry(parentId)?.group : runtime.root;
  if (!parentGroup) return;
  return { op: 'reparent', id, parent: parentId ?? null, before: beforeId ?? null,
    transform: localTransformUnder(THREE, e.group, parentGroup) };
}
function reparent(id, parentId, beforeId) {
  const operation = reparentOperation(id, parentId, beforeId);
  if (operation) sceneOp(operation);
}
const addGroup = (parent = null) => sceneOp({ op: 'add', object: { type: 'group', name: 'Группа', parent } });
const addModel = (file, parent = null) => sceneOp({ op: 'add', object: { type: 'model', file, parent } });
const containsCamera = (id) => subtree(id).some((x) => objectOf(x)?.type === 'camera');
function removeObject(id) {
  const o = objectOf(id);
  if (!o || o.type === 'camera') return;                                 // камеру удалить нельзя
  const cam = S.objects.find((x) => x.type === 'camera' && subtree(id).includes(x.id));
  const remove = { op: 'remove', id };
  const moveCamera = cam && reparentOperation(cam.id, null, null);
  sceneOp(moveCamera ? { op: 'batch', operations: [moveCamera, remove] } : remove);
}
function duplicateObject(id) {
  if (!objectOf(id) || containsCamera(id)) return;                       // камера не дублируется
  sceneOp({ op: 'duplicate', id });
}

// «Подогнать под модели» (по требованию, как в Unity): камера сама не двигается
function frameCameraToModels() {
  const cam = runtime.getCameraData();
  if (!cam) return;
  const box = visibleBounds(THREE, runtime.root);
  if (box.isEmpty()) return;
  const f = computeFrame(THREE, box, { ...cam, aspect: overlaySize.width / overlaySize.height });
  let position = f.position, rotation = [0, 0, 0];
  const parentGroup = cam.parent != null ? runtime.getEntry(cam.parent)?.group : null;
  if (parentGroup) {                                                     // камера внутри родителя: пересчитываем в его систему координат
    const tmp = new THREE.Object3D();
    tmp.position.set(...f.position);
    world.add(tmp);
    ({ position, rotation } = localTransformUnder(THREE, tmp, parentGroup));
    world.remove(tmp);
  }
  sceneOp({ op: 'update', id: cam.id, patch: { position, rotation, far: f.far, framed: true } });
}

function select(next) {
  if (tool === 'clean' && next.kind !== 'scene') setTool('none');
  sel = next;
  renderTree();
  renderProject();
  renderInspector();
  updateSelectionOutline();
  refreshGizmo();
}

function reloadEditor() {
  sessionStorage.setItem(reloadStateKey, JSON.stringify({ selection: sel, tool, effects: [...expandedFx] }));
  location.reload();
}

function restoreEditorState() {
  const saved = sessionStorage.getItem(reloadStateKey);
  if (!saved) return;
  sessionStorage.removeItem(reloadStateKey);
  try {
    const state = JSON.parse(saved);
    if (state.selection.kind !== 'object' || objectOf(state.selection.id)) sel = state.selection;
    tool = state.tool;
    for (const name of state.effects) expandedFx.add(name);
  } catch { /* сохранённое состояние редактора недоступно */ }
}

// ---------------- контекстное меню (своё, внутри окна) ----------------
function showMenu(x, y, items) {
  const m = $('#ctxmenu');
  m.innerHTML = '';
  for (const it of items) {
    if (it === '-') { m.appendChild(el('div', 'ms')); continue; }
    const row = el('div', 'mi' + (it.disabled ? ' disabled' : ''), it.label);
    row.addEventListener('click', () => { hideMenu(); it.onClick?.(); });
    m.appendChild(row);
  }
  m.style.display = 'block';
  m.style.left = Math.min(x, window.innerWidth - 230) + 'px';
  m.style.top = Math.min(y, window.innerHeight - m.offsetHeight - 6) + 'px';
}
function hideMenu() { $('#ctxmenu').style.display = 'none'; }
window.addEventListener('mousedown', (e) => { if (!e.target.closest?.('#ctxmenu')) hideMenu(); });
window.addEventListener('blur', hideMenu);

function addMenuItems(parent) {
  return [
    { label: 'Пустая группа', onClick: () => addGroup(parent) },
    '-',
    ...(setup.models.length
      ? setup.models.map((p) => ({ label: `Модель: ${base(p)}`, onClick: () => addModel(base(p), parent) }))
      : [{ label: 'Нет моделей VRM', disabled: true }])
  ];
}
function groupInputEdits(input, onInput) {
  let group = null;
  input.addEventListener('focus', () => { group = historyGroup(); });
  input.addEventListener('pointerdown', () => { group = historyGroup(); });
  input.addEventListener('blur', () => { group = null; });
  input.addEventListener('input', () => onInput(group ||= historyGroup()));
}
function numberInput(value, step, onInput, min) {
  const i = el('input');
  i.type = 'number';
  i.step = step;
  if (min != null) i.min = min;
  i.value = +Number(value).toFixed(3);
  groupInputEdits(i, (group) => { if (Number.isFinite(i.valueAsNumber)) onInput(i.valueAsNumber, group); });
  return i;
}
function syncInput(i, v, force = false) {
  if (force || document.activeElement !== i) i.value = +Number(v).toFixed(3);
}


// Строка из трёх чисел (позиция / поворот / масштаб) выбранного объекта
function vec3Row(box, label, key, step) {
  const row = el('div', 'row');
  row.appendChild(el('label', null, label));
  const cur = () => objectOf(sel.id)?.[key] ?? [0, 0, 0];
  const values = () => {
    const group = dragging && runtime.getEntry(sel.id)?.group;
    if (!group) return cur();
    if (key === 'rotation') return [group.rotation.x, group.rotation.y, group.rotation.z].map(toDeg);
    return group[key].toArray();
  };
  const inputs = [0, 1, 2].map((idx) => {
    const i = numberInput(cur()[idx], step, (value, group) => {
      const next = cur().slice();
      next[idx] = value;
      const patch = { [key]: next };
      if (objectOf(sel.id)?.type === 'camera') patch.framed = true;
      sceneOp({ op: 'update', id: sel.id, patch }, group);
    });
    row.appendChild(i);
    return i;
  });
  syncers.push(() => {
    const current = values();
    inputs.forEach((i, idx) => syncInput(i, current[idx], dragging));
  });
  box.appendChild(row);
}

function paramValues(meta, scope, id) {
  const v = {};
  for (const [k, p] of Object.entries(meta.params)) v[k] = p.default;
  return { ...v, ...(S[scope]?.[id] || {}) };
}

// scope: 'effects' | 'mods' — где в scene.json лежат значения
function paramRow(box, scope, id, meta, key, p) {
  const get = () => paramValues(meta, scope, id)[key];
  const set = (v, group) => api.patchScene({ [scope]: { [id]: { [key]: v } } }, group);
  const row = el('div', 'row param');
  row.appendChild(el('div', 'lbl', p.label || key));
  if (p.type === 'select' || p.type === 'animation') {
    const s = el('select');
    const options = p.type === 'animation'
      ? [['', '(нет)'], ...setup.animations.map((a) => [base(a), base(a)])]
      : p.options.map((o) => [o, o]);
    for (const [value, label] of options) { const op = el('option', null, label); op.value = value; s.appendChild(op); }
    s.value = get() ?? '';
    s.addEventListener('change', () => set(s.value));
    row.appendChild(s);
    s.style.gridColumn = '1 / -1';
    syncers.push(() => { if (document.activeElement !== s) s.value = get() ?? ''; });
  } else if (p.type === 'string') {
    const t = el('input');
    t.type = 'text';
    t.value = get() ?? '';
    t.style.cssText = 'grid-column: 1 / -1; background:#3c3c3c; color:#eee; border:1px solid #555; border-radius:2px; padding:3px 4px;';
    groupInputEdits(t, (group) => set(t.value, group));
    row.appendChild(t);
    syncers.push(() => { if (document.activeElement !== t) t.value = get() ?? ''; });
  } else if (p.type === 'bool') {
    const c = el('input');
    c.type = 'checkbox';
    c.checked = !!get();
    c.addEventListener('change', () => set(c.checked));
    row.appendChild(c);
    syncers.push(() => { c.checked = !!get(); });
  } else {
    const r = el('input');
    r.type = 'range'; r.min = p.min; r.max = p.max; r.step = p.step; r.value = get();
    const n = numberInput(get(), p.step, (v, group) => { r.value = v; set(v, group); });
    groupInputEdits(r, (group) => {
      n.value = +r.valueAsNumber.toFixed(3);
      set(r.valueAsNumber, group);
    });
    row.appendChild(n);
    row.appendChild(r);
    r.style.gridColumn = '1 / -1';
    syncers.push(() => { if (document.activeElement !== r) r.value = get(); syncInput(n, get()); });
  }
  box.appendChild(row);
}

// Блок параметров + кнопки (общий для эффектов и модов)
function paramsBlock(box, scope, id, meta, file, kindForMenu, opts = {}) {
  const head = el('div', 'row one');
  head.appendChild(el('label', null, 'Включён'));
  const cb = el('input');
  cb.type = 'checkbox';
  const isOn = () => (scope === 'effects' ? config.effects.includes(id) : !config.disabledMods.includes(id));
  cb.checked = isOn();
  cb.addEventListener('change', () => (scope === 'effects' ? api.effectToggle(id, cb.checked) : api.modToggle(id, cb.checked)));
  head.appendChild(cb);
  syncers.push(() => { cb.checked = isOn(); });
  if (!opts.noToggle) box.appendChild(head);

  if (meta?.version) box.appendChild(el('div', 'block muted', `Версия ${meta.version}`));
  if (meta && Object.keys(meta.params).length) {
    for (const [key, p] of Object.entries(meta.params)) paramRow(box, scope, id, meta, key, p);
    const b = el('div', 'block');
    const reset = el('button', null, 'Сбросить параметры');
    reset.addEventListener('click', () => {
      const defaults = {};
      for (const [k, p] of Object.entries(meta.params)) defaults[k] = p.default;
      api.patchScene({ [scope]: { [id]: defaults } });
    });
    b.appendChild(reset);
    box.appendChild(b);
  }
  const b2 = el('div', 'block');
  const open = el('button', null, 'Открыть файл…');
  open.addEventListener('click', () => api.ctxMenu({ kind: kindForMenu, path: file }));
  b2.appendChild(open);
  box.appendChild(b2);
}


// ---------------- иерархия ----------------
let dragId = null;
let dragFile = null;      // .vrm, который тащат из панели «Проект»
const effectsMeta = new Map();
const modsMeta = new Map();

function treeSignature() {
  return JSON.stringify([S.objects.map((o) => [o.id, o.name, o.parent, o.visible, o.type]), [...collapsed], sel.kind, sel.id, tool === 'clean']);
}

function clearDropMarks() {
  document.querySelectorAll('.hrow.drop-before, .hrow.drop-after, .hrow.drop-inside').forEach((r) => r.classList.remove('drop-before', 'drop-after', 'drop-inside'));
}
function zoneOf(e, row) {
  const r = row.getBoundingClientRect();
  const y = (e.clientY - r.top) / r.height;
  return y < 0.25 ? 'before' : y > 0.75 ? 'after' : 'inside';
}
function handleDrop(targetId, zone) {
  if (!dragId || targetId === dragId) return;
  if (targetId === null) { reparent(dragId, null, null); return; }
  const target = objectOf(targetId);
  if (!target) return;
  const parent = target.parent ?? null;
  if (zone === 'inside') reparent(dragId, targetId, null);
  else if (zone === 'before') reparent(dragId, parent, targetId);
  else {
    const sibs = childrenOf(parent);
    const next = sibs[sibs.findIndex((s) => s.id === targetId) + 1];
    reparent(dragId, parent, next && next.id !== dragId ? next.id : null);
  }
}

function startRename(id, nameEl) {
  const o = objectOf(id);
  if (!o || !nameEl) return;
  const input = el('input', 'rename');
  input.type = 'text';
  input.value = o.name;
  nameEl.replaceWith(input);
  input.focus();
  input.select();
  let finished = false;
  const done = (commit) => {
    if (finished) return;
    finished = true;
    const v = input.value.trim();
    if (commit && v && v !== o.name) sceneOp({ op: 'update', id, patch: { name: v } });
    renderTree();
  };
  input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); });
  input.addEventListener('blur', () => done(true));
  input.addEventListener('click', (e) => e.stopPropagation());
}

function hierRow(o, depth, hiddenByParent) {
  const row = el('div', 'hrow' + (isSelected(o.id) ? ' sel' : '') + (hiddenByParent || !o.visible ? ' hidden' : ''));
  for (let i = 0; i < depth; i++) row.appendChild(el('span', 'guide'));
  const kids = childrenOf(o.id);
  const fold = el('span', 'fold', kids.length ? (collapsed.has(o.id) ? '▸' : '▾') : '');
  fold.addEventListener('click', (e) => { e.stopPropagation(); collapsed.has(o.id) ? collapsed.delete(o.id) : collapsed.add(o.id); renderTree(); });
  const eye = el('span', 'eye' + (o.visible ? '' : ' off'), o.visible ? '◉' : '○');
  eye.title = 'Показать / скрыть (вместе с потомками)';
  eye.addEventListener('click', (e) => { e.stopPropagation(); sceneOp({ op: 'update', id: o.id, patch: { visible: !o.visible } }); });
  const icon = el('span', 'icon ' + o.type, o.type === 'model' ? '◆' : o.type === 'camera' ? '▣' : '▢');
  const name = el('span', 'name', o.name);
  row.append(fold, eye, icon, name);

  row.draggable = true;
  row.addEventListener('click', () => select({ kind: 'object', id: o.id }));
  row.addEventListener('dblclick', () => startRename(o.id, row.querySelector('.name')));
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault(); e.stopPropagation();
    if (!(sel.kind === 'object' && sel.id === o.id)) select({ kind: 'object', id: o.id });
    const isCam = o.type === 'camera';
    showMenu(e.clientX, e.clientY, [
      { label: 'Переименовать (F2)', onClick: () => startRename(o.id, document.querySelector('.hrow.sel .name')) },
      ...(isCam ? [{ label: 'Подогнать под модели', onClick: frameCameraToModels }] : [
        { label: 'Дублировать (Ctrl+D)', disabled: containsCamera(o.id), onClick: () => duplicateObject(o.id) },
        { label: 'Удалить (Del)', onClick: () => removeObject(o.id) }
      ]),
      '-',
      { label: 'Добавить дочерний: пустая группа', onClick: () => addGroup(o.id) },
      ...setup.models.map((p) => ({ label: `Добавить дочернюю модель: ${base(p)}`, onClick: () => addModel(base(p), o.id) }))
    ]);
  });
  row.addEventListener('dragstart', (e) => { dragId = o.id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', o.id); });
  row.addEventListener('dragend', () => { dragId = null; clearDropMarks(); });
  row.addEventListener('dragover', (e) => {
    if (dragFile) { e.preventDefault(); clearDropMarks(); row.classList.add('drop-inside'); return; }   // модель из проекта — станет потомком
    if (!dragId || dragId === o.id || subtree(dragId).includes(o.id)) return;   // нельзя в себя и в своих потомков
    e.preventDefault();
    clearDropMarks();
    row.classList.add('drop-' + zoneOf(e, row));
  });
  row.addEventListener('dragleave', () => row.classList.remove('drop-before', 'drop-after', 'drop-inside'));
  row.addEventListener('drop', (e) => {
    e.preventDefault();
    if (dragFile) { clearDropMarks(); addModel(dragFile, o.id); dragFile = null; return; }
    const z = zoneOf(e, row); clearDropMarks(); handleDrop(o.id, z); dragId = null;
  });
  return row;
}

function renderTree() {
  const t = $('#tree');
  t.innerHTML = '';
  lastTreeSig = treeSignature();

  const root = el('div', 'hrow root' + (sel.kind === 'scene' && tool !== 'clean' ? ' sel' : ''));
  const rootFold = el('span', 'fold', S.objects.length ? (collapsed.has('__root') ? '▸' : '▾') : '');
  rootFold.addEventListener('click', (e) => { e.stopPropagation(); collapsed.has('__root') ? collapsed.delete('__root') : collapsed.add('__root'); renderTree(); });
  root.append(rootFold, el('span', 'icon', '◈'), el('span', 'name', 'Сцена'));
  root.addEventListener('click', () => select({ kind: 'scene' }));
  root.addEventListener('dragover', (e) => { if (!dragId && !dragFile) return; e.preventDefault(); clearDropMarks(); root.classList.add('drop-inside'); });
  root.addEventListener('dragleave', () => root.classList.remove('drop-inside'));
  root.addEventListener('drop', (e) => {
    e.preventDefault(); clearDropMarks();
    if (dragFile) { addModel(dragFile, null); dragFile = null; return; }
    handleDrop(null); dragId = null;
  });
  t.appendChild(root);

  const walk = (parentId, depth, hidden) => {
    for (const o of childrenOf(parentId)) {
      t.appendChild(hierRow(o, depth, hidden));
      if (!collapsed.has(o.id)) walk(o.id, depth + 1, hidden || !o.visible);
    }
  };
  if (!collapsed.has('__root')) walk(null, 1, false);

  if (!S.objects.length) {
    const hint = el('div', 'block muted', 'Сцена пуста');
    t.appendChild(hint);
  }
}

// ---------------- проект: файлы, как в Unity ----------------
let projectData = null;                         // { root, tree } — дерево файлов проекта
let projFolder = 'assets/models';               // открытая папка (путь от корня проекта, '' = корень)
let projectStatus = null;
const projOpen = new Set(['', 'assets']);       // раскрытые папки в дереве
const projectFileType = 'application/x-vrm-project-file';

function openProjectFolder(rel) {
  projFolder = rel;
  projOpen.add(rel);
  renderProject();
}

function addProjectFolderTarget(element, rel) {
  element.dataset.projectFolder = rel;
}

function showProjectFileError(message) {
  projectStatus = { text: message, detail: message };
  renderProject();
}

async function loadProject() {
  try { projectData = await api.listProject(); } catch (e) { console.error('[project]', e); }
  if (projectData && !findFolder(projFolder)) projFolder = findFolder('assets') ? 'assets' : '';
  renderProject();
}

function findFolder(rel, nodes = projectData?.tree) {
  if (rel === '') return projectData ? { rel: '', name: 'Проект', isDir: true, children: projectData.tree } : null;
  for (const n of nodes || []) {
    if (!n.isDir) continue;
    if (n.rel === rel) return n;
    const r = findFolder(rel, n.children);
    if (r) return r;
  }
  return null;
}

const extOf = (name) => (name.includes('.') ? name.split('.').pop().toLowerCase() : '');
const BADGES = { vrm: 'VRM', fbx: 'FBX', anim: 'ANIM', js: 'JS', json: '{ }', md: 'MD', txt: 'TXT', html: 'HTML', vbs: 'VBS', png: 'IMG', jpg: 'IMG', xml: 'XML' };
const fileBadge = (name) => BADGES[extOf(name)] || (extOf(name) ? extOf(name).slice(0, 4).toUpperCase() : 'FILE');
function fmtSize(n) { return n < 1024 ? `${n} Б` : n < 1048576 ? `${Math.round(n / 1024)} КБ` : `${(n / 1048576).toFixed(1)} МБ`; }

// Что выделяется при клике по файлу: эффект и мод открывают свои настройки, остальное — сведения о файле
function selectionForFile(f) {
  const fx = setup.availableEffects.find((e) => e.file === f.path);
  if (fx) return { kind: 'effect', id: fx.name };
  const md = setup.availableMods.find((m) => m.file === f.path);
  if (md) return { kind: 'mod', id: md.id };
  const ext = extOf(f.name);
  return { kind: 'asset', id: f.path, type: ext === 'vrm' ? 'model' : (ext === 'fbx' || ext === 'anim') ? 'anim' : 'file', size: f.size };
}
const sameSel = (a, b) => a.kind === b.kind && a.id === b.id;

function fileMenu(e, f) {
  const items = [];
  const ext = extOf(f.name);
  if (ext === 'vrm') items.push({ label: 'Добавить в сцену', onClick: () => addModel(f.name) });
  items.push({ label: 'Открыть', onClick: () => api.openPath(f.path) });
  if (['js', 'json', 'md', 'txt', 'html', 'vbs', 'xml'].includes(ext)) items.push({ label: 'Открыть в другой программе…', onClick: () => api.ctxMenu({ kind: 'effect', path: f.path }) });
  items.push('-', { label: 'Показать в папке', onClick: () => api.revealPath(f.path) },
             { label: 'Копировать путь', onClick: () => navigator.clipboard?.writeText(f.path) });
  showMenu(e.clientX, e.clientY, items);
}

function renderProject() {
  const root = $('#project');
  root.innerHTML = '';
  if (!projectData) { root.appendChild(el('div', 'block muted', 'Загрузка списка файлов…')); return; }

  const head = el('div', 'phead');
  const crumbs = el('div', 'crumbs');
  const parts = projFolder ? projFolder.split('/') : [];
  const crumb = (label, rel) => {
    const c = el('span', 'crumb', label);
    addProjectFolderTarget(c, rel);
    c.addEventListener('click', () => openProjectFolder(rel));
    crumbs.appendChild(c);
  };
  crumb('Проект', '');
  parts.forEach((part, i) => { crumbs.appendChild(el('span', 'sepc', '›')); crumb(part, parts.slice(0, i + 1).join('/')); });
  const refresh = el('button', 'small', 'Обновить');
  refresh.addEventListener('click', loadProject);
  head.appendChild(crumbs);
  if (projectStatus) {
    const status = el('span', 'project-status', projectStatus.text);
    status.title = projectStatus.detail;
    status.setAttribute('role', 'status');
    head.appendChild(status);
  }
  head.appendChild(refresh);
  root.appendChild(head);

  const body = el('div', 'pbody');
  const tree = el('div', 'ptree');
  const files = el('div', 'pfiles');
  body.append(tree, files);
  root.appendChild(body);

  // дерево папок
  const addFolder = (label, rel, children, depth) => {
    const dirs = children.filter((c) => c.isDir);
    const row = el('div', 'prow' + (projFolder === rel ? ' sel' : ''));
    addProjectFolderTarget(row, rel);
    row.style.paddingLeft = 6 + depth * 14 + 'px';
    const arrow = el('span', 'fold', dirs.length ? (projOpen.has(rel) ? '▾' : '▸') : '');
    arrow.addEventListener('click', (e) => { e.stopPropagation(); projOpen.has(rel) ? projOpen.delete(rel) : projOpen.add(rel); renderProject(); });
    row.append(arrow, el('span', 'ficon folder', '▰'), el('span', null, label));
    row.addEventListener('click', () => openProjectFolder(rel));
    tree.appendChild(row);
    if (projOpen.has(rel)) for (const d of dirs) addFolder(d.name, d.rel, d.children, depth + 1);
  };
  addFolder('Проект', '', projectData.tree, 0);

  // содержимое выбранной папки
  const folder = findFolder(projFolder);
  const items = folder ? folder.children : [];
  if (projFolder) {
    const parent = parts.slice(0, -1).join('/');
    const row = el('button', 'pfile parent-link');
    row.type = 'button';
    row.setAttribute('aria-label', 'Родительская папка');
    row.append(el('span', 'ficon folder', '▰'), el('span', 'fname', '..'));
    addProjectFolderTarget(row, parent);
    row.addEventListener('click', () => openProjectFolder(parent));
    files.appendChild(row);
  }
  for (const it of items) {
    const sh = it.isDir ? null : selectionForFile(it);
    const row = el('div', 'pfile' + (sh && sameSel(sel, sh) ? ' sel' : ''));
    row.appendChild(el('span', 'ficon' + (it.isDir ? ' folder' : ''), it.isDir ? '▰' : fileBadge(it.name)));
    row.appendChild(el('span', 'fname', it.name));
    if (!it.isDir) row.appendChild(el('span', 'dim', fmtSize(it.size)));
    if (it.isDir) {
      addProjectFolderTarget(row, it.rel);
      row.addEventListener('click', () => openProjectFolder(it.rel));
    } else {
      row.addEventListener('click', () => select({ ...sh }));
      row.addEventListener('dblclick', () => (extOf(it.name) === 'vrm' ? addModel(it.name) : api.openPath(it.path)));
      row.addEventListener('contextmenu', (e) => { e.preventDefault(); select({ ...sh }); fileMenu(e, it); });
      row.draggable = true;
      row.addEventListener('dragstart', (e) => {
        dragFile = extOf(it.name) === 'vrm' ? it.name : null;
        e.dataTransfer.effectAllowed = 'copyMove';
        e.dataTransfer.setData(projectFileType, it.path);
      });
      row.addEventListener('dragend', () => { dragFile = null; clearDropMarks(); });

      const handle = el('span', 'file-export', '↗');
      handle.title = 'Перетащить копию в Проводник';
      handle.draggable = true;
      handle.addEventListener('dragstart', (e) => {
        e.preventDefault();
        e.stopPropagation();
        api.startProjectDrag(it.path);
      });
      row.appendChild(handle);
    }
    files.appendChild(row);
  }
  if (!items.length) files.appendChild(el('div', 'block muted', 'Папка пуста'));
}

function setupAssetDrop() {
  const project = $('#project');
  const externalFiles = (event) => event.dataTransfer?.types.includes('Files');
  const internalFile = (event) => event.dataTransfer?.types.includes(projectFileType);
  let highlighted = null;
  function highlight(target) {
    if (highlighted === target) return;
    highlighted?.classList.remove('drop-target');
    highlighted = target;
    highlighted?.classList.add('drop-target');
  }

  window.addEventListener('dragover', (event) => {
    if (internalFile(event)) {
      const target = event.target.closest?.('[data-project-folder]');
      highlight(target);
      if (target) {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
      }
      return;
    }
    if (!externalFiles(event)) return;
    event.preventDefault();
    const files = event.target.closest?.('.pfiles');
    event.dataTransfer.dropEffect = files ? 'copy' : 'none';
    highlight(files);
  });
  project.addEventListener('dragleave', (event) => {
    if (highlighted && !highlighted.contains(event.relatedTarget)) highlight(null);
  });
  window.addEventListener('dragend', () => highlight(null));
  window.addEventListener('drop', async (event) => {
    highlight(null);
    if (internalFile(event)) {
      const folder = event.target.closest?.('[data-project-folder]');
      if (!folder) return;
      event.preventDefault();
      const source = event.dataTransfer.getData(projectFileType);
      try {
        const result = await api.moveProjectFile(source, folder.dataset.projectFolder);
        if (result.error) {
          showProjectFileError(result.error);
        } else if (result.changed) {
          projectStatus = { text: 'Файл перенесён', detail: base(result.target) };
          renderProject();
        }
      } catch (error) {
        showProjectFileError(error.message);
      }
      return;
    }
    if (!externalFiles(event)) return;
    event.preventDefault();
    if (!event.target.closest?.('.pfiles')) return;
    const files = [...event.dataTransfer.files];
    try {
      const { imported, skipped } = await api.importAssets(files);
      const folders = new Set(imported.map((file) => file.slice(0, file.lastIndexOf('/'))));
      if (folders.size) {
        projFolder = folders.size === 1 ? [...folders][0] : 'assets';
        projOpen.add('assets');
        projOpen.add(projFolder);
      }
      projectStatus = {
        text: [imported.length && `Импортировано: ${imported.length}`, skipped.length && `Пропущено: ${skipped.length}`].filter(Boolean).join(' · ') || 'Нет файлов для импорта',
        detail: skipped.join(', ')
      };
      await loadProject();
    } catch (error) {
      projectStatus = { text: 'Ошибка импорта', detail: error.message };
      renderProject();
    }
  });
}

// ---------------- инспектор ----------------

// ---- информация о модели и статус анимации ----
function computeModelInfo(vrm) {
  let tris = 0, verts = 0;
  const mats = new Set();
  vrm.scene.traverse((o) => {
    if (!o.isMesh) return;
    const g = o.geometry;
    verts += g.attributes.position.count;
    tris += (g.index ? g.index.count : g.attributes.position.count) / 3;
    (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => { if (!m.isOutline) mats.add(m); });
  });
  const meta = vrm.meta || {};
  const authors = meta.authors ?? (meta.author ? [meta.author] : []);
  let bones = 0;
  try { bones = Object.keys(vrm.humanoid.humanBones).length; } catch { /* нет данных */ }
  return {
    title: meta.name ?? meta.title ?? '—', authors: authors.join(', ') || '—',
    version: meta.metaVersion === '0' ? 'VRM 0.x' : 'VRM 1.0',
    tris: Math.round(tris), verts, mats: mats.size, bones
  };
}

function animStatus(o) {
  const m = runtime.getEntry(o.id)?.model;
  if (m?.previewSample) return m.previewSample.animation
    ? `Играет: ${m.previewSample.animation}` : 'Поза покоя';
  if (!o.animation) return 'Поза покоя';
  if (!m) return 'Модель загружается…';
  if (m.failed.has(o.animation)) return 'Ошибка загрузки анимации';
  if (!m.clips.some((c) => c.name === o.animation)) return 'Анимация загружается…';
  return `Играет: ${o.animation}`;
}

function fillInfo(container, o) {
  container.innerHTML = '';
  const entry = runtime.getEntry(o.id);
  const m = entry?.model;
  const add = (k, v) => { container.appendChild(el('span', null, k)); container.appendChild(el('span', null, String(v))); };
  add('Файл', o.file || '—');
  if (!m || m.file !== o.file) {
    add('Состояние', entry?.loadError ?? (o.file ? 'загружается…' : 'нет файла'));
    return;
  }
  const i = computeModelInfo(m.vrm);
  add('Название', i.title); add('Автор', i.authors); add('Формат', i.version);
  add('Треугольников', i.tris.toLocaleString('ru')); add('Вершин', i.verts.toLocaleString('ru'));
  add('Материалов', i.mats); add('Костей', i.bones);
  add('Анимаций загружено', `${m.clips.length} из ${setup.animations.length}`);
}

function selectRow(box, label, options, value, onChange) {
  const row = el('div', 'row one');
  row.appendChild(el('label', null, label));
  const s = el('select');
  const known = options.some(([v]) => v === value);
  const all = known || !value ? options : [...options, [value, `${value} (нет файла)`]];
  for (const [v, text] of all) { const op = el('option', null, text); op.value = v; s.appendChild(op); }
  s.value = value ?? '';
  s.addEventListener('change', () => onChange(s.value));
  row.appendChild(s);
  box.appendChild(row);
  return s;
}

function modelScreenSize(id) {
  const model = runtime.getEntry(id)?.model?.vrm.scene;
  const cam = runtime.getCameraData();
  if (!model || !cam || !isShown(model)) return '—';
  const bounds = visibleBounds(THREE, model);
  if (bounds.isEmpty()) return '—';

  helperCam.updateWorldMatrix(true, false);
  const projected = new THREE.Box2();
  const corner = new THREE.Vector3();
  let closest = Infinity;
  for (const x of [bounds.min.x, bounds.max.x]) {
    for (const y of [bounds.min.y, bounds.max.y]) {
      for (const z of [bounds.min.z, bounds.max.z]) {
        corner.set(x, y, z).applyMatrix4(helperCam.matrixWorldInverse);
        const depth = -corner.z;
        if (depth < cam.near) return '—';
        closest = Math.min(closest, depth);
        projected.expandByPoint(corner.applyMatrix4(helperCam.projectionMatrix));
      }
    }
  }
  if (closest > cam.far) return '—';
  const { width, height } = getCameraViewport(helperCam.aspect, overlaySize.width, overlaySize.height);
  const pixels = (min, max, length) => Math.round(Math.max(0, Math.min(1, max) - Math.max(-1, min)) * length / 2);
  const w = pixels(projected.min.x, projected.max.x, width);
  const h = pixels(projected.min.y, projected.max.y, height);
  return w && h ? `${w} × ${h} px` : '—';
}

function objectInspector(box, o) {
  if (o.type === 'camera') return cameraInspector(box, o);
  box.appendChild(el('h3', null, o.type === 'model' ? 'Инспектор — модель' : 'Инспектор — группа'));
  const cur = () => objectOf(sel.id);

  const nameRow = el('div', 'row one');
  nameRow.appendChild(el('label', null, 'Имя'));
  const nameIn = el('input');
  nameIn.type = 'text';
  nameIn.value = o.name;
  nameIn.addEventListener('change', () => { const v = nameIn.value.trim(); if (v) sceneOp({ op: 'update', id: o.id, patch: { name: v } }); });
  nameRow.appendChild(nameIn);
  box.appendChild(nameRow);
  syncers.push(() => { if (document.activeElement !== nameIn && cur()) nameIn.value = cur().name; });

  const actRow = el('div', 'row one');
  actRow.appendChild(el('label', null, 'Активен'));
  const act = el('input');
  act.type = 'checkbox';
  act.checked = o.visible;
  act.addEventListener('change', () => sceneOp({ op: 'update', id: o.id, patch: { visible: act.checked } }));
  actRow.appendChild(act);
  box.appendChild(actRow);
  syncers.push(() => { if (cur()) act.checked = cur().visible; });

  const parent = o.parent != null ? objectOf(o.parent) : null;
  const pRow = el('div', 'row one');
  pRow.appendChild(el('label', null, 'Родитель'));
  pRow.appendChild(el('span', 'muted', parent ? parent.name : 'Сцена'));
  box.appendChild(pRow);

  box.appendChild(el('h4', null, 'Трансформация'));
  vec3Row(box, 'Позиция', 'position', 0.05);
  vec3Row(box, 'Поворот°', 'rotation', 5);
  vec3Row(box, o.type === 'model' ? 'Масштаб в сцене' : 'Масштаб', 'scale', 0.05);

  if (o.type === 'model') {
    const sizeRow = el('div', 'row one');
    sizeRow.appendChild(el('label', null, 'В оверлее'));
    const size = el('span', null);
    size.title = 'Примерный размер модели в пикселях при текущей позе и кадре камеры';
    const syncSize = () => { size.textContent = modelScreenSize(o.id); };
    syncSize();
    syncers.push(syncSize);
    sizeRow.appendChild(size);
    box.appendChild(sizeRow);

    box.appendChild(el('h4', null, 'Модель'));
    const modelOpts = [['', '(нет)'], ...setup.models.map((p) => [base(p), base(p)])];
    selectRow(box, 'Файл', modelOpts, o.file ?? '', (v) => sceneOp({ op: 'update', id: o.id, patch: { file: v || null } }));

    box.appendChild(el('h4', null, 'Анимация'));
    const animOpts = [['', '(нет — поза покоя)'], ...setup.animations.map((p) => [base(p), base(p)])];
    const animSel = selectRow(box, 'Базовая', animOpts, o.animation ?? '', (v) => sceneOp({ op: 'update', id: o.id, patch: { animation: v || null } }));
    const status = el('div', 'status');
    syncAnimationStatus = () => {
      const current = cur();
      if (!current) return;
      const text = animStatus(current);
      if (text !== status.textContent) status.textContent = text;
    };
    syncAnimationStatus();
    box.appendChild(status);
    syncers.push(() => {
      const c = cur();
      if (!c) return;
      if (document.activeElement !== animSel) animSel.value = c.animation ?? '';
      syncAnimationStatus();
    });

    box.appendChild(el('h4', null, 'Информация'));
    const kv = el('div', 'kv');
    box.appendChild(kv);
    fillInfo(kv, o);
    syncers.push(() => { if (cur()) fillInfo(kv, cur()); });
  }

  const b = el('div', 'block');
  const dup = el('button', null, 'Дублировать');
  dup.addEventListener('click', () => duplicateObject(o.id));
  const del = el('button', null, 'Удалить');
  del.style.marginLeft = '6px';
  del.addEventListener('click', () => removeObject(o.id));
  b.append(dup, del);
  box.appendChild(b);
}

// Эффекты — часть настроек камеры (как компоненты камеры в Unity): включатель и параметры каждого
const expandedFx = new Set();
function effectsSection(box) {
  box.appendChild(el('h4', null, 'Эффекты'));
  for (const fx of setup.availableEffects) {
    const meta = effectsMeta.get(fx.name);
    const open = expandedFx.has(fx.name);
    const head = el('div', 'fxhead');
    head.appendChild(el('span', 'fold', open ? '▾' : '▸'));
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = config.effects.includes(fx.name);
    cb.addEventListener('click', (e) => e.stopPropagation());
    cb.addEventListener('change', () => api.effectToggle(fx.name, cb.checked));
    head.appendChild(cb);
    head.appendChild(el('span', null, fx.name));
    head.addEventListener('click', () => { open ? expandedFx.delete(fx.name) : expandedFx.add(fx.name); renderInspector(); });
    box.appendChild(head);
    syncers.push(() => { cb.checked = config.effects.includes(fx.name); });
    if (open) {
      const body = el('div', 'fxbody');
      paramsBlock(body, 'effects', fx.name, meta, fx.file, 'effect', { noToggle: true });
      box.appendChild(body);
    }
  }
}

function cameraInspector(box, o) {
  box.appendChild(el('h3', null, 'Инспектор — камера'));
  const cur = () => objectOf(sel.id);

  const nameRow = el('div', 'row one');
  nameRow.appendChild(el('label', null, 'Имя'));
  const nameIn = el('input');
  nameIn.type = 'text';
  nameIn.value = o.name;
  nameIn.addEventListener('change', () => { const v = nameIn.value.trim(); if (v) sceneOp({ op: 'update', id: o.id, patch: { name: v } }); });
  nameRow.appendChild(nameIn);
  box.appendChild(nameRow);
  syncers.push(() => { if (document.activeElement !== nameIn && cur()) nameIn.value = cur().name; });

  box.appendChild(el('h4', null, 'Трансформация'));
  vec3Row(box, 'Позиция', 'position', 0.05);
  vec3Row(box, 'Поворот°', 'rotation', 1);

  box.appendChild(el('h4', null, 'Камера'));
  const field = (label, key, step, min, axis) => {
    const row = el('div', 'row one');
    row.appendChild(el('label', null, label));
    const i = numberInput(o[key], step, (v, group) => sceneOp({ op: 'update', id: o.id, patch: { [key]: v } }, group), min);
    row.appendChild(i);
    const sync = () => {
      if (!cur()) return;
      const live = axis && dragging && gizmo.object === cameraFrameHandle;
      syncInput(i, live ? cameraFrameHandle.scale[axis] : cur()[key], live);
    };
    i.addEventListener('blur', sync);
    syncers.push(sync);
    box.appendChild(row);
  };
  field('Угол обзора (fov)', 'fov', 1, 5);
  field('Ширина кадра ×', 'frameWidth', 0.05, 0.05, 'x');
  field('Высота кадра ×', 'frameHeight', 0.05, 0.05, 'y');
  field('Ближняя плоскость', 'near', 0.01, 0.001);
  field('Дальняя плоскость', 'far', 1, 0.1);
  field('Отступ кадра', 'margin', 0.05, 1);

  const b = el('div', 'block');
  const frame = el('button', null, 'Подогнать под модели');
  frame.addEventListener('click', frameCameraToModels);
  b.appendChild(frame);
  box.appendChild(b);

  effectsSection(box);
}

function sceneInspector(box) {
  box.appendChild(el('h3', null, 'Инспектор — сцена'));
  box.appendChild(el('div', 'block muted', `Объектов: ${S.objects.length}`));
  const b = el('div', 'block');
  const cam = el('button', null, 'Выбрать камеру');
  cam.addEventListener('click', () => { const c = runtime.getCameraData(); if (c) select({ kind: 'object', id: c.id }); });
  b.appendChild(cam);
  box.appendChild(b);
}

function assetInspector(box) {
  const titles = { model: 'Файл — модель', anim: 'Файл — анимация', file: 'Файл' };
  box.appendChild(el('h3', null, titles[sel.type] || 'Файл'));
  const kv = el('div', 'kv');
  kv.append(el('span', null, 'Имя'), el('span', null, base(sel.id)), el('span', null, 'Путь'), el('span', null, sel.id));
  if (sel.size != null) kv.append(el('span', null, 'Размер'), el('span', null, fmtSize(sel.size)));
  box.appendChild(kv);
  const b = el('div', 'block');
  const btn = (label, fn) => { const x = el('button', null, label); x.style.marginRight = '6px'; x.addEventListener('click', fn); b.appendChild(x); };
  if (sel.type === 'model') btn('Добавить в сцену', () => addModel(base(sel.id)));
  btn('Открыть', () => api.openPath(sel.id));
  btn('Показать в папке', () => api.revealPath(sel.id));
  box.appendChild(b);
}

function renderInspector() {
  if (!S) return;
  const box = $('#insp');
  box.innerHTML = '';
  syncers = [];
  syncAnimationStatus = null;
  if (sel.kind === 'object') {
    const o = objectOf(sel.id);
    if (!o) { sel = { kind: 'scene' }; return renderInspector(); }
    objectInspector(box, o);
  } else if (sel.kind === 'effect') {
    const fx = setup.availableEffects.find((x) => x.name === sel.id);
    if (!fx) { sel = { kind: 'scene' }; return renderInspector(); }
    box.appendChild(el('h3', null, `Эффект — ${sel.id}`));
    paramsBlock(box, 'effects', sel.id, effectsMeta.get(sel.id), fx.file, 'effect');
  } else if (sel.kind === 'mod') {
    const m = setup.availableMods.find((x) => x.id === sel.id);
    if (!m) { sel = { kind: 'scene' }; return renderInspector(); }
    const meta = modsMeta.get(sel.id);
    box.appendChild(el('h3', null, `Мод — ${meta?.name || sel.id}`));
    paramsBlock(box, 'mods', sel.id, meta, m.file, 'mod');
  } else if (sel.kind === 'asset') {
    assetInspector(box);
  } else if (sel.kind === 'all') {
    box.appendChild(el('h3', null, `Выбрано объектов: ${S.objects.length}`));
  } else if (tool !== 'clean') {
    sceneInspector(box);
  }
}

// Не пересобираем инспектор, пока пользователь что-то вводит
function softRefreshInspector() {
  if (!S) return;
  const a = document.activeElement;
  if (a && $('#insp').contains(a) && (a.tagName === 'INPUT' || a.tagName === 'SELECT')) { syncers.forEach((f) => f()); return; }
  renderInspector();
}

// ---------------- запуск ----------------
async function init() {
  setup = await api.getSetup();
  S = setup.scene;
  config = setup.config;
  overlaySize = setup.overlaySize;
  restoreEditorState();
  api.onOverlaySize((size) => {
    overlaySize = size;
    const camData = runtime.getCameraData();
    if (camData) applyHelperCamera(camData, helperCam);
    syncers.forEach((f) => f());
  });

  effects.register(setup.availableEffects);
  for (const fx of setup.availableEffects) {
    try {
      const mod = await import(/* @vite-ignore */ fx.url);
      effectsMeta.set(fx.name, { params: mod.default.params || {} });
    } catch (e) { console.error('[effect meta]', fx.name, e); }
  }
  for (const m of setup.availableMods) {
    try {
      const mod = await import(/* @vite-ignore */ m.url);
      const d = mod.default || {};
      modsMeta.set(m.id, { name: d.name, version: d.version, params: d.params || {} });
    } catch (e) { console.error('[mod meta]', m.id, e); }
  }

  // сглаживание: как в оверлее — выключено, только если включённый эффект просит жёсткие пиксели
  const enabledHere = setup.enabledEffects;
  currentAA = !(await effects.needsHardPixels(enabledHere));
  renderer = new THREE.WebGLRenderer({ antialias: currentAA });
  ctx.renderer = renderer;
  ctx.canvas = renderer.domElement;
  viewport.appendChild(renderer.domElement);

  orbit = new OrbitControls(camera, renderer.domElement);
  orbit.enableDamping = true;
  orbit.target.set(0, 1, 0);

  gizmo = new TransformControls(camera, renderer.domElement);
  gizmo.setSize(0.9);
  world.add(gizmo.getHelper());
  gizmo.addEventListener('dragging-changed', (e) => {
    orbit.enabled = !e.value;
    if (e.value) gizmoHistoryGroup = historyGroup();
    else {
      sendGizmoTransform();
      gizmoHistoryGroup = null;
    }
    dragging = e.value;
  });
  gizmo.addEventListener('objectChange', sendGizmoTransform);

  // клик по модели во вьюпорте = выбрать её (инспектор справа показывает её настройки)
  const raycaster = new THREE.Raycaster();
  let down = null;
  renderer.domElement.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, button: e.button }; });
  renderer.domElement.addEventListener('pointerup', (e) => {
    const d = down; down = null;
    if (!d || d.button !== 0 || e.button !== 0 || tool === 'clean') return;
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4 || dragging || gizmo.axis) return;   // это было вращение камеры или гизмо
    const r = renderer.domElement.getBoundingClientRect();
    raycaster.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
    const hit = raycaster.intersectObject(runtime.root, true).find((h) => h.object.isMesh && isShown(h.object));
    const id = hit ? runtime.objectIdOf(hit.object) : null;
    if (id) select({ kind: 'object', id });
  });

  new ResizeObserver(applySize).observe(viewport);
  setupAssetDrop();

  // кнопки
  for (const t of tools) $('#t-' + t).addEventListener('click', () => setTool(t));
  $('#b-focus').addEventListener('click', () => focusObject(sel.kind === 'object' ? sel.id : null));
  $('#h-add').addEventListener('click', (e) => { const r = e.target.getBoundingClientRect(); showMenu(r.left, r.bottom, addMenuItems(null)); });
  $('#tree').addEventListener('contextmenu', (e) => {
    if (e.target.closest('.hrow')) return;
    e.preventDefault();
    showMenu(e.clientX, e.clientY, addMenuItems(null));
  });
  $('#tree').addEventListener('dragover', (e) => { if ((dragId || dragFile) && !e.target.closest('.hrow')) e.preventDefault(); });
  $('#tree').addEventListener('drop', (e) => {
    if (e.target.closest('.hrow')) return;
    if (dragFile) { e.preventDefault(); addModel(dragFile, null); dragFile = null; return; }
    if (dragId) { e.preventDefault(); clearDropMarks(); handleDrop(null); dragId = null; }
  });

  // Клавиши по физическим кодам: работают в любой раскладке
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyZ') {
      e.preventDefault();
      if (!dragging && !e.repeat) {
        document.activeElement?.blur();
        api.sceneHistory(e.altKey);
      }
      return;
    }
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
    if (e.ctrlKey && !e.altKey && !e.metaKey && e.code === 'KeyA') {
      if (!dragging) select({ kind: 'all' });
      e.preventDefault();
      return;
    }
    if (e.ctrlKey && e.code === 'KeyD') { if (sel.kind === 'object') duplicateObject(sel.id); e.preventDefault(); return; }
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const map = {
      KeyQ: () => setTool('none'), KeyW: () => setTool('translate'), KeyE: () => setTool('rotate'), KeyR: () => setTool('scale'),
      KeyF: () => focusObject(sel.kind === 'object' ? sel.id : null),
      Escape: () => { if (!dragging) setTool('clean'); },
      Delete: () => { if (sel.kind === 'object') removeObject(sel.id); },
      F2: () => { if (sel.kind === 'object') startRename(sel.id, document.querySelector('.hrow.sel .name')); }
    };
    map[e.code]?.();
  });

  // события от главного процесса
  api.onSceneChanged((s) => {
    S = s;
    if (sel.kind === 'object' && !objectOf(sel.id)) { sel = { kind: 'scene' }; renderInspector(); refreshGizmo(); }
    if (!dragging) {
      runtime.applyState(S);
      if (gizmo.object === cameraFrameHandle) refreshGizmo();
    }
    effects.updateParams();
    if (treeSignature() !== lastTreeSig) renderTree();
    if (dragging) syncers.forEach((f) => f());
    else softRefreshInspector();
  });
  api.onSelectObject((id) => select({ kind: 'object', id }));   // после «создать» и «дублировать» выделяется новый объект
  api.onProjectChanged(loadProject);
  api.onProjectFileError(showProjectFileError);
  api.onProjectFileMoved(async ({ file, target }) => {
    await loadProject();
    if (sel.kind === 'asset' && sel.id === file) select({ ...sel, id: target });
  });
  api.onAssetsChanged((a) => {
    setup.models = a.models;
    setup.animations = a.animations;
    runtime.setAssets(a);
    softRefreshInspector();
  });
  api.onConfigChanged((c) => {
    config = c;
    runtime.setAnimOptions(animOptions(c));
    syncers.forEach((f) => f());
  });
  api.onToggleEffect(async ({ name, on }) => {
    const names = new Set(effects.loadedNames());
    on ? names.add(name) : names.delete(name);
    if (!(await effects.needsHardPixels([...names])) !== currentAA) { reloadEditor(); return; }
    on ? await effects.enable(name) : effects.disable(name);
  });

  runtime.setAnimOptions(animOptions(config));
  runtime.setAssets(setup);
  for (const name of enabledHere) await effects.enable(name);
  runtime.applyState(S);

  setTool(tool);
  renderTree();
  loadProject();
  renderInspector();
  updateSelectionOutline();
  applySize();

  const clock = new THREE.Clock();
  let previewFrame = null;
  let previewRequest = null;
  let previewSequence = 0;
  let nextPreviewRequestAt = 0;
  let lastPreviewAt = -Infinity;
  const previewTimeout = 500;
  api.onPreviewFrame(({ id, samples }) => {
    if (id !== previewRequest) return;
    previewRequest = null;
    previewFrame = new Map(samples);
    lastPreviewAt = performance.now();
  });
  (function loop() {
    requestAnimationFrame(loop);
    const dt = Math.min(clock.getDelta(), 0.1);
    const now = performance.now();
    runtime.update(dt, undefined, now - lastPreviewAt < previewTimeout ? previewFrame : null);
    syncAnimationStatus?.();
    effects.update(dt);
    orbit.update();
    updateSelectionOutline();
    renderer.render(world, camera);
    // Следующий кадр запрашиваем после рендера, чтобы не копить очередь поз.
    if (!previewRequest || now >= nextPreviewRequestAt) {
      previewRequest = `${performance.timeOrigin}/${++previewSequence}`;
      nextPreviewRequestAt = now + previewTimeout;
      api.requestPreview(previewRequest);
    }
  })();
}

init().catch(console.error);
