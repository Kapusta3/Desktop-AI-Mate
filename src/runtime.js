// Общий «мир» для оверлея и редактора: объекты сцены (модели и группы), иерархия, анимации.
// Оба окна строят мир из одного и того же состояния сцены, поэтому показывают одно и то же.
import { createAnimationController } from './animation.js';

const base = (p) => p.split(/[\\/]/).pop();
const DEG = Math.PI / 180;

// Границы только видимых объектов (скрытые родители скрывают всё поддерево)
export function visibleBounds(THREE, object, box = new THREE.Box3()) {
  if (!object.visible) return box;
  if (object.isMesh) {
    object.updateWorldMatrix(true, false);
    if (!object.geometry.boundingBox) object.geometry.computeBoundingBox();
    box.union(object.geometry.boundingBox.clone().applyMatrix4(object.matrixWorld));
  }
  for (const c of object.children) visibleBounds(THREE, c, box);
  return box;
}

// Локальное преобразование узла, чтобы при переносе под нового родителя он остался на месте в мире (как в Unity)
export function localTransformUnder(THREE, node, newParent) {
  node.updateWorldMatrix(true, false);
  newParent.updateWorldMatrix(true, false);
  const m = new THREE.Matrix4().copy(newParent.matrixWorld).invert().multiply(node.matrixWorld);
  const p = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3();
  m.decompose(p, q, sc);
  const e = new THREE.Euler().setFromQuaternion(q, 'XYZ');
  const toDeg = 180 / Math.PI;
  return { position: p.toArray(), rotation: [e.x * toDeg, e.y * toDeg, e.z * toDeg], scale: sc.toArray() };
}

/**
 * loaders: { loadVRM(buffer) → vrm, loadClip(path, buffer, vrm, name, opts) → clip, disposeVRM(vrm), relaxedPose(vrm) }
 * onModelsChanged — загрузилась/удалилась/сменилась модель (эффектам нужно переинициализироваться, камере — подогнаться)
 * onClipsChanged — догрузились клипы анимаций
 * onReady — первая загрузка всех моделей завершена
 * decorate(entry) — редактор добавляет свои подсказки к новым объектам
 */
export function createRuntime({ THREE, api, bus, loaders, onModelsChanged = () => {}, onClipsChanged = () => {}, onReady = () => {}, decorate = null }) {
  const root = new THREE.Group();
  root.name = 'SceneRoot';
  const entries = new Map();
  let state = { objects: [] };
  let assets = { models: [], animations: [] };
  let animOpts = {};
  let pendingInitial = 0;
  let readyFired = false;
  let dirty = false;

  const checkReady = () => { if (!readyFired && pendingInitial === 0) { readyFired = true; onReady(); } };

  function createEntry(o) {
    const group = new THREE.Group();
    group.userData.objectId = o.id;
    const entry = { id: o.id, data: o, group, model: null, token: 0, removed: false, loadingFile: null };
    entries.set(o.id, entry);
    decorate?.(entry);
    return entry;
  }

  function makeHandle(e) {
    const m = e.model, c = m.controller;
    return {
      id: e.id,
      get name() { return e.data.name; },
      vrm: m.vrm,
      group: e.group,
      animation: { list: c.list, current: c.current, base: c.base, play: c.play, playOnce: c.playOnce, restore: c.restore },
      expression: {
        list: () => Object.keys(m.vrm.expressionManager?.expressionMap ?? {}),
        set: (name, value) => m.vrm.expressionManager?.setValue(name, value)
      }
    };
  }

  function applyBase(e) {
    const m = e.model;
    if (!m) return;
    const name = e.data.animation;
    m.controller.setBase(name && m.clips.some((c) => c.name === name) ? name : null);   // нет клипа — поза покоя, ничего не подставляется
  }

  function unloadModel(e) {
    const m = e.model;
    if (!m) return;
    m.mixer.stopAllAction();
    m.vrm.scene.removeFromParent();
    loaders.disposeVRM?.(m.vrm);
    e.model = null;
    dirty = true;
  }

  function removeEntry(e) {
    e.removed = true;
    e.token++;
    unloadModel(e);
    e.group.removeFromParent();
    entries.delete(e.id);
  }

  async function loadClips(e) {
    const m = e.model;
    if (!m) return;
    if (m.loadingClips) { m.rescan = true; return; }
    m.loadingClips = true;
    try {
      for (const path of assets.animations) {
        if (e.removed || e.model !== m) return;
        const name = base(path);
        if (m.clips.some((c) => c.name === name) || m.failed.has(name)) continue;
        try {
          const buf = await api.readFile(path);
          if (e.removed || e.model !== m) return;
          m.clips.push(loaders.loadClip(path, buf, m.vrm, name, animOpts));
          if (e.data.animation === name) applyBase(e);
          onClipsChanged();
        } catch (err) {
          m.failed.add(name);
          console.error('[anim] не удалось загрузить', name, err);
          onClipsChanged();
        }
      }
    } finally {
      m.loadingClips = false;
      if (m.rescan) { m.rescan = false; loadClips(e); }
    }
  }

  async function loadModel(e, file) {
    e.loadingFile = file;
    const token = ++e.token;
    if (!readyFired) pendingInitial++;
    try {
      const path = assets.models.find((p) => base(p) === file);
      if (!path) throw new Error(`файл модели не найден: ${file}`);
      const vrm = await loaders.loadVRM(await api.readFile(path));
      if (e.removed || token !== e.token) { loaders.disposeVRM?.(vrm); return; }
      unloadModel(e);
      loaders.relaxedPose(vrm);            // поза покоя: к ней возвращаются кости, когда анимация не играет
      e.group.add(vrm.scene);
      const mixer = new THREE.AnimationMixer(vrm.scene);
      const controller = createAnimationController({ THREE, bus: { emit: (ev, d) => bus.emit(ev, { ...d, model: e.id }) } });
      const clips = [];
      controller.attach(mixer, clips);
      mixer.addEventListener('finished', (ev) => controller.handleFinished(ev));
      e.model = { file, vrm, mixer, controller, clips, failed: new Set(), blink: 2, handle: null, loadingClips: false, rescan: false };
      e.model.handle = makeHandle(e);
      e.loadingFile = null;
      onModelsChanged();
      loadClips(e);
    } catch (err) {
      if (token === e.token) e.loadingFile = null;
      console.error('[model] не удалось загрузить', file, err);
    } finally {
      if (!readyFired) { pendingInitial--; checkReady(); }
    }
  }

  function ensureModel(e) {
    const file = e.data.file;
    if (!file) { if (e.model) { unloadModel(e); } return; }
    if (e.loadingFile === file) return;
    if (e.model?.file === file) { applyBase(e); return; }
    loadModel(e, file);
  }

  return {
    root,
    setAssets(next) {
      assets = { models: next.models || [], animations: next.animations || [] };
      for (const e of entries.values()) {
        if (e.model) loadClips(e);
        else if (e.data.type === 'model' && e.data.file && !e.loadingFile) ensureModel(e);   // файл мог появиться позже
      }
    },
    setAnimOptions(o) { animOpts = o || {}; },

    applyState(next) {
      state = next;
      dirty = false;
      const ids = new Set(next.objects.map((o) => o.id));
      for (const e of [...entries.values()]) if (!ids.has(e.id)) removeEntry(e);

      for (const o of next.objects) {
        const e = entries.get(o.id) || createEntry(o);
        e.data = o;
        e.group.name = o.name;
        e.group.position.set(...o.position);
        e.group.rotation.set(o.rotation[0] * DEG, o.rotation[1] * DEG, o.rotation[2] * DEG);
        e.group.scale.set(...o.scale);
        e.group.visible = o.visible !== false;
      }
      for (const o of next.objects) {          // родитель → потомок: преобразования потомка относительны родителя
        const e = entries.get(o.id);
        const parentGroup = (o.parent != null && entries.get(o.parent)?.group) || root;
        if (e.group.parent !== parentGroup) parentGroup.add(e.group);
      }
      for (const o of next.objects) if (o.type === 'model') ensureModel(entries.get(o.id));
      for (const e of entries.values()) if (e.model) applyBase(e);
      if (dirty) { dirty = false; onModelsChanged(); }
      checkReady();
    },

    // afterAnimation вызывается между обновлением анимаций и физики (сюда встают моды)
    update(dt, afterAnimation) {
      for (const e of entries.values()) e.model?.mixer.update(dt);
      afterAnimation?.();
      for (const e of entries.values()) {
        const m = e.model;
        if (!m) continue;
        m.vrm.update(dt);
        const em = m.vrm.expressionManager;
        if (!em) continue;
        m.blink -= dt;
        const t = -m.blink;
        em.setValue('blink', m.blink < 0 ? Math.max(0, 1 - Math.abs(t - 0.07) / 0.07) : 0);
        if (t > 0.14) m.blink = 2 + Math.random() * 4;
      }
    },

    getEntry: (id) => entries.get(id) || null,
    getModels: () => state.objects.filter((o) => o.type === 'model').map((o) => entries.get(o.id)?.model?.handle).filter(Boolean),
    getPrimary() { return this.getModels()[0] || null; },
    // id объекта сцены, которому принадлежит меш (для выбора кликом)
    objectIdOf(object3d) {
      for (let o = object3d; o; o = o.parent) if (o.userData?.objectId) return o.userData.objectId;
      return null;
    }
  };
}
