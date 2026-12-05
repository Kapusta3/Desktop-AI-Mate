// Редактор сцены: тот же «мир», что и в оверлее (общий runtime и эффекты), плюс интерфейс в духе Unity:
// иерархия (родитель → потомок), проект (ассеты, эффекты, моды), инспектор, вьюпорт с гизмо.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { loadVRMFromBuffer, loadAnimationClip, animOptions, disposeVRM, relaxedPose } from './vrmLoader.js';
import { Bus } from './mods.js';
import { createRuntime, visibleBounds, localTransformUnder } from './runtime.js';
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
let setup = null, S = null, config = null;
let sel = { kind: 'scene' };           // scene | object | effect | mod | asset
let projTab = 'models';
let tool = 'none';
let dragging = false;                  // тянут гизмо
let syncers = [];
let lastTreeSig = '';
const collapsed = new Set();           // свёрнутые узлы иерархии
const fxPreview = localStorage.getItem('editorFx') !== '0';   // показывать эффекты во вьюпорте

const objectOf = (id) => S.objects.find((o) => o.id === id) || null;
const childrenOf = (parentId) => S.objects.filter((o) => (o.parent ?? null) === (parentId ?? null));
function subtree(id) { const out = [id]; for (const c of childrenOf(id)) out.push(...subtree(c.id)); return out; }
const sceneOp = (op) => api.sceneOp(op);

// ---------------- 3D: мир, камера, рендерер ----------------
const viewport = $('#viewport');
const world = new THREE.Scene();
world.background = new THREE.Color(0x232323);
world.add(new THREE.GridHelper(10, 20, 0x666666, 0x3a3a3a));
world.add(new THREE.AxesHelper(0.6));
const sun = new THREE.DirectionalLight(0xffffff, Math.PI);
sun.position.set(0.5, 1, 1);
world.add(sun, new THREE.AmbientLight(0xffffff, 0.6));

const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 200);
camera.position.set(2.5, 1.8, 4);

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
  loaders: { loadVRM: loadVRMFromBuffer, loadClip: loadAnimationClip, disposeVRM, relaxedPose },
  decorate: (entry) => { if (entry.data.type === 'group') entry.group.add(new THREE.AxesHelper(0.25)); },   // у пустой группы нет геометрии — рисуем оси
  onModelsChanged: async () => {
    await effects.reinitAll();
    if (!didFocus && runtime.getModels().length) { didFocus = true; focusObject(null); }
    refreshGizmo(); updateSelBox(); softRefreshInspector();
  },
  onClipsChanged: () => softRefreshInspector()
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
let selBox = null;
function updateSelBox() {
  boxedId = sel.kind === 'object' ? sel.id : null;
  if (selBox) { world.remove(selBox); selBox.geometry.dispose(); selBox = null; }
  if (sel.kind !== 'object') return;
  const e = runtime.getEntry(sel.id);
  if (!e) return;
  selBox = new THREE.BoxHelper(e.group, 0x4da3ff);
  world.add(selBox);
}

function setTool(next) {
  tool = next;
  for (const t of ['none', 'translate', 'rotate', 'scale']) $('#t-' + t).classList.toggle('on', t === next);
  refreshGizmo();
}
function refreshGizmo() {
  if (!gizmo) return;
  const e = sel.kind === 'object' ? runtime.getEntry(sel.id) : null;
  if (tool === 'none' || !e) { gizmo.detach(); return; }
  gizmo.setMode(tool);
  gizmo.attach(e.group);
}
function sendGizmoTransform() {
  if (sel.kind !== 'object') return;
  const g = runtime.getEntry(sel.id)?.group;
  if (!g) return;
  sceneOp({ op: 'update', id: sel.id, patch: {
    position: g.position.toArray(),
    rotation: [g.rotation.x, g.rotation.y, g.rotation.z].map(toDeg),
    scale: g.scale.toArray()
  } });
}

// ---------------- действия над объектами ----------------
function reparent(id, parentId, beforeId) {
  const e = runtime.getEntry(id);
  if (!e || parentId === id || (parentId && subtree(id).includes(parentId))) return;
  const parentGroup = parentId ? runtime.getEntry(parentId)?.group : runtime.root;
  if (!parentGroup) return;
  sceneOp({ op: 'reparent', id, parent: parentId ?? null, before: beforeId ?? null,
            transform: localTransformUnder(THREE, e.group, parentGroup) });   // остаётся на месте в мире
}
const addGroup = (parent = null) => sceneOp({ op: 'add', object: { type: 'group', name: 'Группа', parent } });
const addModel = (file, parent = null) => sceneOp({ op: 'add', object: { type: 'model', file, parent } });
const removeObject = (id) => sceneOp({ op: 'remove', id });
const duplicateObject = (id) => sceneOp({ op: 'duplicate', id });

function select(next) {
  sel = next;
  renderTree();
  renderProject();
  renderInspector();
  updateSelBox();
  refreshGizmo();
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
      : [{ label: '(в assets нет моделей — загрузи через «Загрузить модель…»)', disabled: true }])
  ];
}
function numberInput(value, step, onInput, min) {
  const i = el('input');
  i.type = 'number';
  i.step = step;
  if (min != null) i.min = min;
  i.value = +Number(value).toFixed(3);
  i.addEventListener('input', () => { if (i.value !== '' && !isNaN(parseFloat(i.value))) onInput(parseFloat(i.value)); });
  return i;
}
function syncInput(i, v) { if (document.activeElement !== i) i.value = +Number(v).toFixed(3); }


// Строка из трёх чисел (позиция / поворот / масштаб) выбранного объекта
function vec3Row(box, label, key, step) {
  const row = el('div', 'row');
  row.appendChild(el('label', null, label));
  const cur = () => objectOf(sel.id)?.[key] ?? [0, 0, 0];
  const inputs = [0, 1, 2].map((idx) => {
    const i = numberInput(cur()[idx], step, () => {
      sceneOp({ op: 'update', id: sel.id, patch: { [key]: inputs.map((x) => parseFloat(x.value) || 0) } });
    });
    row.appendChild(i);
    return i;
  });
  syncers.push(() => inputs.forEach((i, idx) => syncInput(i, cur()[idx])));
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
  const set = (v) => api.patchScene({ [scope]: { [id]: { [key]: v } } });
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
    t.addEventListener('input', () => set(t.value));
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
    const n = numberInput(get(), p.step, (v) => { r.value = v; set(v); });
    r.addEventListener('input', () => { n.value = +parseFloat(r.value).toFixed(3); set(parseFloat(r.value)); });
    row.appendChild(n);
    row.appendChild(r);
    r.style.gridColumn = '1 / -1';
    syncers.push(() => { if (document.activeElement !== r) r.value = get(); syncInput(n, get()); });
  }
  box.appendChild(row);
}

// Блок параметров + кнопки (общий для эффектов и модов)
function paramsBlock(box, scope, id, meta, file, kindForMenu) {
  const head = el('div', 'row one');
  head.appendChild(el('label', null, 'Включён'));
  const cb = el('input');
  cb.type = 'checkbox';
  const isOn = () => (scope === 'effects' ? config.effects.includes(id) : !config.disabledMods.includes(id));
  cb.checked = isOn();
  cb.addEventListener('change', () => (scope === 'effects' ? api.effectToggle(id, cb.checked) : api.modToggle(id, cb.checked)));
  head.appendChild(cb);
  syncers.push(() => { cb.checked = isOn(); });
  box.appendChild(head);

  if (meta?.version) box.appendChild(el('div', 'block muted', `Версия ${meta.version}`));
  if (meta?.description) box.appendChild(el('div', 'block muted', meta.description));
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
  } else {
    box.appendChild(el('div', 'block muted', 'Настраиваемых параметров нет (поле params).'));
  }
  const b2 = el('div', 'block');
  const open = el('button', null, 'Открыть файл…');
  open.addEventListener('click', () => api.ctxMenu({ kind: kindForMenu, path: file }));
  b2.appendChild(open);
  b2.appendChild(el('div', 'muted', file));
  box.appendChild(b2);
}


// ---------------- иерархия ----------------
let dragId = null;
const effectsMeta = new Map();
const modsMeta = new Map();

function treeSignature() {
  return JSON.stringify([S.objects.map((o) => [o.id, o.name, o.parent, o.visible, o.type]), [...collapsed], sel.kind === 'object' ? sel.id : null]);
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
  const row = el('div', 'hrow' + (sel.kind === 'object' && sel.id === o.id ? ' sel' : '') + (hiddenByParent || !o.visible ? ' hidden' : ''));
  for (let i = 0; i < depth; i++) row.appendChild(el('span', 'guide'));
  const kids = childrenOf(o.id);
  const fold = el('span', 'fold', kids.length ? (collapsed.has(o.id) ? '▸' : '▾') : '');
  fold.addEventListener('click', (e) => { e.stopPropagation(); collapsed.has(o.id) ? collapsed.delete(o.id) : collapsed.add(o.id); renderTree(); });
  const eye = el('span', 'eye' + (o.visible ? '' : ' off'), o.visible ? '◉' : '○');
  eye.title = 'Показать / скрыть (вместе с потомками)';
  eye.addEventListener('click', (e) => { e.stopPropagation(); sceneOp({ op: 'update', id: o.id, patch: { visible: !o.visible } }); });
  const icon = el('span', 'icon ' + o.type, o.type === 'model' ? '◆' : '▢');
  const name = el('span', 'name', o.name);
  row.append(fold, eye, icon, name);

  row.draggable = true;
  row.addEventListener('click', () => select({ kind: 'object', id: o.id }));
  row.addEventListener('dblclick', () => startRename(o.id, row.querySelector('.name')));
  row.addEventListener('contextmenu', (e) => {
    e.preventDefault(); e.stopPropagation();
    if (!(sel.kind === 'object' && sel.id === o.id)) select({ kind: 'object', id: o.id });
    showMenu(e.clientX, e.clientY, [
      { label: 'Переименовать (F2)', onClick: () => startRename(o.id, document.querySelector('.hrow.sel .name')) },
      { label: 'Дублировать (Ctrl+D)', onClick: () => duplicateObject(o.id) },
      { label: 'Удалить (Del)', onClick: () => removeObject(o.id) },
      '-',
      { label: 'Добавить дочерний: пустая группа', onClick: () => addGroup(o.id) },
      ...setup.models.map((p) => ({ label: `Добавить дочернюю модель: ${base(p)}`, onClick: () => addModel(base(p), o.id) }))
    ]);
  });
  row.addEventListener('dragstart', (e) => { dragId = o.id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', o.id); });
  row.addEventListener('dragend', () => { dragId = null; clearDropMarks(); });
  row.addEventListener('dragover', (e) => {
    if (!dragId || dragId === o.id || subtree(dragId).includes(o.id)) return;   // нельзя в себя и в своих потомков
    e.preventDefault();
    clearDropMarks();
    row.classList.add('drop-' + zoneOf(e, row));
  });
  row.addEventListener('dragleave', () => row.classList.remove('drop-before', 'drop-after', 'drop-inside'));
  row.addEventListener('drop', (e) => { e.preventDefault(); const z = zoneOf(e, row); clearDropMarks(); handleDrop(o.id, z); dragId = null; });
  return row;
}

function renderTree() {
  const t = $('#tree');
  t.innerHTML = '';
  lastTreeSig = treeSignature();

  const root = el('div', 'hrow root' + (sel.kind === 'scene' ? ' sel' : ''));
  const rootFold = el('span', 'fold', S.objects.length ? (collapsed.has('__root') ? '▸' : '▾') : '');
  rootFold.addEventListener('click', (e) => { e.stopPropagation(); collapsed.has('__root') ? collapsed.delete('__root') : collapsed.add('__root'); renderTree(); });
  root.append(rootFold, el('span', 'icon', '◈'), el('span', 'name', 'Сцена'));
  root.addEventListener('click', () => select({ kind: 'scene' }));
  root.addEventListener('dragover', (e) => { if (!dragId) return; e.preventDefault(); clearDropMarks(); root.classList.add('drop-inside'); });
  root.addEventListener('dragleave', () => root.classList.remove('drop-inside'));
  root.addEventListener('drop', (e) => { e.preventDefault(); clearDropMarks(); handleDrop(null); dragId = null; });
  t.appendChild(root);

  const walk = (parentId, depth, hidden) => {
    for (const o of childrenOf(parentId)) {
      t.appendChild(hierRow(o, depth, hidden));
      if (!collapsed.has(o.id)) walk(o.id, depth + 1, hidden || !o.visible);
    }
  };
  if (!collapsed.has('__root')) walk(null, 1, false);

  if (!S.objects.length) {
    const hint = el('div', 'block muted', 'Сцена пуста. Нажми «+» или перетащи сюда модель из панели «Проект» (двойной клик по модели добавляет её в сцену).');
    t.appendChild(hint);
  }
}

// ---------------- проект: ассеты, эффекты, моды ----------------
const PROJ_TABS = [['models', 'Модели'], ['anims', 'Анимации'], ['effects', 'Эффекты'], ['mods', 'Моды']];

function renderProject() {
  const tabs = $('#tabs');
  tabs.innerHTML = '';
  for (const [id, label] of PROJ_TABS) {
    const t = el('div', 'tab' + (projTab === id ? ' on' : ''), label);
    t.addEventListener('click', () => { projTab = id; renderProject(); });
    tabs.appendChild(t);
  }
  const list = $('#projlist');
  list.innerHTML = '';

  const row = (label, o = {}) => {
    const r = el('div', 'prow' + (o.selected ? ' sel' : ''));
    if (o.check !== undefined) {
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = o.check;
      cb.addEventListener('click', (e) => e.stopPropagation());
      cb.addEventListener('change', () => o.onCheck(cb.checked));
      r.appendChild(cb);
    }
    r.appendChild(el('span', null, label));
    if (o.dim) r.appendChild(el('span', 'dim', o.dim));
    r.addEventListener('click', o.onClick || (() => {}));
    if (o.onDouble) r.addEventListener('dblclick', o.onDouble);
    if (o.onMenu) r.addEventListener('contextmenu', (e) => { e.preventDefault(); o.onClick?.(); o.onMenu(e); });
    list.appendChild(r);
  };
  const tools = (...buttons) => {
    const d = el('div', 'ptools');
    for (const [label, fn] of buttons) { const b = el('button', null, label); b.addEventListener('click', fn); d.appendChild(b); }
    list.appendChild(d);
  };

  if (projTab === 'models') {
    tools(['Загрузить модель…', () => api.pickModel()]);
    for (const p of setup.models) {
      const name = base(p);
      row(name, {
        selected: sel.kind === 'asset' && sel.id === p, dim: `в сцене: ${S.objects.filter((o) => o.file === name).length}`,
        onClick: () => select({ kind: 'asset', id: p, type: 'model' }), onDouble: () => addModel(name),
        onMenu: (e) => showMenu(e.clientX, e.clientY, [
          { label: 'Добавить в сцену', onClick: () => addModel(name) },
          { label: 'Показать в папке…', onClick: () => api.ctxMenu({ kind: 'asset', path: p }) }
        ])
      });
    }
    if (!setup.models.length) list.appendChild(el('div', 'block muted', 'В assets нет моделей .vrm.'));
  }
  if (projTab === 'anims') {
    tools(['Добавить анимации…', () => api.pickAnimations()]);
    for (const p of setup.animations) {
      row(base(p), { selected: sel.kind === 'asset' && sel.id === p, dim: base(p).split('.').pop(),
        onClick: () => select({ kind: 'asset', id: p, type: 'anim' }),
        onMenu: (e) => api.ctxMenu({ kind: 'asset', path: p }) });
    }
    if (!setup.animations.length) list.appendChild(el('div', 'block muted', 'Анимаций нет. Нужны .fbx (Mixamo) или .anim (Unity).'));
    list.appendChild(el('div', 'block muted', 'Какую анимацию играет модель, выбирается в инспекторе самой модели.'));
  }
  if (projTab === 'effects') {
    for (const fx of setup.availableEffects) {
      row(fx.name, { selected: sel.kind === 'effect' && sel.id === fx.name, check: config.effects.includes(fx.name), dim: fx.name + '.js',
        onCheck: (on) => api.effectToggle(fx.name, on), onClick: () => select({ kind: 'effect', id: fx.name }),
        onMenu: () => api.ctxMenu({ kind: 'effect', path: fx.file }) });
    }
    if (!setup.availableEffects.length) list.appendChild(el('div', 'block muted', 'Эффектов нет (папка effects/).'));
  }
  if (projTab === 'mods') {
    for (const m of setup.availableMods) {
      const meta = modsMeta.get(m.id);
      row(meta?.name || m.id, { selected: sel.kind === 'mod' && sel.id === m.id, check: !config.disabledMods.includes(m.id), dim: m.id,
        onCheck: (on) => api.modToggle(m.id, on), onClick: () => select({ kind: 'mod', id: m.id }),
        onMenu: () => api.ctxMenu({ kind: 'mod', path: m.file }) });
    }
    if (!setup.availableMods.length) list.appendChild(el('div', 'block muted', 'Модов нет (папка mods/).'));
  }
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
  if (!o.animation) return 'Ничего не играет: модель в позе покоя.';
  if (!m) return 'Модель загружается…';
  if (m.failed.has(o.animation)) return 'Не удалось загрузить эту анимацию для модели (подробности в терминале, строки [anim]).';
  if (!m.clips.some((c) => c.name === o.animation)) return 'Анимация загружается…';
  return `Играет: ${o.animation}`;
}

function fillInfo(container, o) {
  container.innerHTML = '';
  const m = runtime.getEntry(o.id)?.model;
  const add = (k, v) => { container.appendChild(el('span', null, k)); container.appendChild(el('span', null, String(v))); };
  add('Файл', o.file || '—');
  if (!m) { add('Состояние', o.file ? 'загружается…' : 'нет файла'); return; }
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

function objectInspector(box, o) {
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

  box.appendChild(el('h4', null, 'Transform (относительно родителя)'));
  vec3Row(box, 'Позиция', 'position', 0.05);
  vec3Row(box, 'Поворот°', 'rotation', 5);
  vec3Row(box, 'Масштаб', 'scale', 0.05);

  if (o.type === 'model') {
    box.appendChild(el('h4', null, 'Модель'));
    const modelOpts = [['', '(нет)'], ...setup.models.map((p) => [base(p), base(p)])];
    selectRow(box, 'Файл', modelOpts, o.file ?? '', (v) => sceneOp({ op: 'update', id: o.id, patch: { file: v || null } }));

    box.appendChild(el('h4', null, 'Анимация'));
    const animOpts = [['', '(нет — поза покоя)'], ...setup.animations.map((p) => [base(p), base(p)])];
    const animSel = selectRow(box, 'Сейчас', animOpts, o.animation ?? '', (v) => sceneOp({ op: 'update', id: o.id, patch: { animation: v || null } }));
    const status = el('div', 'warn');
    status.textContent = animStatus(o);
    box.appendChild(status);
    box.appendChild(el('div', 'block muted', 'Эта анимация играет и здесь, и в оверлее. Моды (например, перетаскивание) могут временно её перебивать.'));
    syncers.push(() => {
      const c = cur();
      if (!c) return;
      if (document.activeElement !== animSel) animSel.value = c.animation ?? '';
      status.textContent = animStatus(c);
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

function sceneInspector(box) {
  box.appendChild(el('h3', null, 'Инспектор — сцена'));
  box.appendChild(el('div', 'block muted', `Объектов: ${S.objects.length}. Выбери объект в иерархии или кликни по модели во вьюпорте.`));
  box.appendChild(el('h4', null, 'Камера оверлея'));
  const camRow = (label, key, step, min) => {
    const row = el('div', 'row one');
    row.appendChild(el('label', null, label));
    const i = numberInput(config.camera[key], step, (v) => api.patchConfig({ camera: { [key]: v } }), min);
    row.appendChild(i);
    syncers.push(() => syncInput(i, config.camera[key]));
    box.appendChild(row);
  };
  camRow('Угол обзора (fov)', 'fov', 1, 10);
  camRow('Отступ кадра', 'fitMargin', 0.05, 0.5);
  const auto = el('div', 'row one');
  auto.appendChild(el('label', null, 'Автоподбор'));
  const cb = el('input');
  cb.type = 'checkbox';
  cb.checked = config.camera.autoFit !== false;
  cb.addEventListener('change', () => api.patchConfig({ camera: { autoFit: cb.checked } }));
  auto.appendChild(cb);
  syncers.push(() => { cb.checked = config.camera.autoFit !== false; });
  box.appendChild(auto);
  box.appendChild(el('div', 'block muted', 'Камера оверлея сама подбирается под все видимые модели. Размер окна оверлея меняется мышью за уголки в режиме редактирования (Ctrl+Alt+E).'));
}

function assetInspector(box) {
  const isModel = sel.type === 'model';
  box.appendChild(el('h3', null, isModel ? 'Ассет — модель' : 'Ассет — анимация'));
  const kv = el('div', 'kv');
  kv.append(el('span', null, 'Файл'), el('span', null, base(sel.id)), el('span', null, 'Путь'), el('span', null, sel.id));
  box.appendChild(kv);
  const b = el('div', 'block');
  if (isModel) {
    const add = el('button', null, 'Добавить в сцену');
    add.addEventListener('click', () => addModel(base(sel.id)));
    b.appendChild(add);
  }
  const show = el('button', null, 'Показать в папке…');
  show.style.marginLeft = isModel ? '6px' : '0';
  show.addEventListener('click', () => api.ctxMenu({ kind: 'asset', path: sel.id }));
  b.appendChild(show);
  box.appendChild(b);
  if (!isModel) box.appendChild(el('div', 'block muted', 'Чтобы модель играла эту анимацию, выбери модель в иерархии и укажи анимацию в её инспекторе.'));
}

function renderInspector() {
  if (!S) return;
  const box = $('#insp');
  box.innerHTML = '';
  syncers = [];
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
  } else {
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

  effects.register(setup.availableEffects);
  for (const fx of setup.availableEffects) {
    try {
      const mod = await import(/* @vite-ignore */ fx.url);
      effectsMeta.set(fx.name, { params: mod.default.params || {}, description: mod.default.description || '' });
    } catch (e) { console.error('[effect meta]', fx.name, e); }
  }
  for (const m of setup.availableMods) {
    try {
      const mod = await import(/* @vite-ignore */ m.url);
      const d = mod.default || {};
      modsMeta.set(m.id, { name: d.name, version: d.version, description: d.description || '', params: d.params || {} });
    } catch (e) { console.error('[mod meta]', m.id, e); }
  }

  // сглаживание: как в оверлее — выключено, только если включённый эффект просит жёсткие пиксели
  const enabledHere = fxPreview ? setup.enabledEffects : [];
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
    dragging = e.value;
    if (!e.value) sendGizmoTransform();
  });
  gizmo.addEventListener('objectChange', sendGizmoTransform);

  // клик по модели во вьюпорте = выбрать её (инспектор справа показывает её настройки)
  const raycaster = new THREE.Raycaster();
  let down = null;
  renderer.domElement.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, button: e.button }; });
  renderer.domElement.addEventListener('pointerup', (e) => {
    const d = down; down = null;
    if (!d || d.button !== 0 || e.button !== 0) return;
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4 || dragging || gizmo.axis) return;   // это было вращение камеры или гизмо
    const r = renderer.domElement.getBoundingClientRect();
    raycaster.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
    const hit = raycaster.intersectObject(runtime.root, true).find((h) => h.object.isMesh && isShown(h.object));
    const id = hit ? runtime.objectIdOf(hit.object) : null;
    if (id) select({ kind: 'object', id });
  });

  new ResizeObserver(applySize).observe(viewport);

  // кнопки
  for (const t of ['none', 'translate', 'rotate', 'scale']) $('#t-' + t).addEventListener('click', () => setTool(t));
  $('#b-model').addEventListener('click', () => api.pickModel());
  $('#b-anim').addEventListener('click', () => api.pickAnimations());
  $('#b-focus').addEventListener('click', () => focusObject(sel.kind === 'object' ? sel.id : null));
  $('#b-fx').classList.toggle('on', fxPreview);
  $('#b-fx').addEventListener('click', () => { localStorage.setItem('editorFx', fxPreview ? '0' : '1'); location.reload(); });
  $('#h-add').addEventListener('click', (e) => { const r = e.target.getBoundingClientRect(); showMenu(r.left, r.bottom, addMenuItems(null)); });
  $('#tree').addEventListener('contextmenu', (e) => {
    if (e.target.closest('.hrow')) return;
    e.preventDefault();
    showMenu(e.clientX, e.clientY, addMenuItems(null));
  });
  $('#tree').addEventListener('dragover', (e) => { if (dragId && !e.target.closest('.hrow')) e.preventDefault(); });
  $('#tree').addEventListener('drop', (e) => { if (dragId && !e.target.closest('.hrow')) { e.preventDefault(); clearDropMarks(); handleDrop(null); dragId = null; } });

  // Клавиши по физическим кодам: работают в любой раскладке
  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
    if (e.ctrlKey && e.code === 'KeyD') { if (sel.kind === 'object') duplicateObject(sel.id); e.preventDefault(); return; }
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const map = {
      KeyQ: () => setTool('none'), KeyW: () => setTool('translate'), KeyE: () => setTool('rotate'), KeyR: () => setTool('scale'),
      KeyF: () => focusObject(sel.kind === 'object' ? sel.id : null),
      Delete: () => { if (sel.kind === 'object') removeObject(sel.id); },
      F2: () => { if (sel.kind === 'object') startRename(sel.id, document.querySelector('.hrow.sel .name')); }
    };
    map[e.code]?.();
  });

  // события от главного процесса
  api.onSceneChanged((s) => {
    S = s;
    if (sel.kind === 'object' && !objectOf(sel.id)) { sel = { kind: 'scene' }; renderInspector(); updateSelBox(); refreshGizmo(); }
    if (!dragging) runtime.applyState(S);          // пока тянут гизмо, мир уже актуален
    effects.updateParams();
    if (treeSignature() !== lastTreeSig) renderTree();
    renderProject();
    softRefreshInspector();
    updateSelBoxIfNeeded();
  });
  api.onAssetsChanged((a) => {
    setup.models = a.models;
    setup.animations = a.animations;
    runtime.setAssets(a);
    renderProject();
    softRefreshInspector();
  });
  api.onConfigChanged((c) => {
    config = c;
    runtime.setAnimOptions(animOptions(c));
    renderProject();
    syncers.forEach((f) => f());
  });
  api.onToggleEffect(async ({ name, on }) => {
    if (!fxPreview) return;
    const names = new Set(effects.loadedNames());
    on ? names.add(name) : names.delete(name);
    if (!(await effects.needsHardPixels([...names])) !== currentAA) { location.reload(); return; }
    on ? await effects.enable(name) : effects.disable(name);
  });

  runtime.setAnimOptions(animOptions(config));
  runtime.setAssets(setup);
  for (const name of enabledHere) await effects.enable(name);
  runtime.applyState(S);

  setTool('none');
  renderTree();
  renderProject();
  renderInspector();
  applySize();

  const clock = new THREE.Clock();
  (function loop() {
    requestAnimationFrame(loop);
    const dt = Math.min(clock.getDelta(), 0.1);
    runtime.update(dt);
    effects.update(dt);
    orbit.update();
    selBox?.update();
    renderer.render(world, camera);
  })();
}

// после смены структуры рамка выделения должна пересоздаваться
let boxedId = null;
function updateSelBoxIfNeeded() {
  const id = sel.kind === 'object' ? sel.id : null;
  if (id !== boxedId || (id && !selBox)) { boxedId = id; updateSelBox(); }
}

init().catch(console.error);
