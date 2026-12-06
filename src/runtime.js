// Общий «мир» для оверлея и редактора: объекты сцены (модели и группы), иерархия, анимации.
// Оба окна строят мир из одного состояния сцены. Редактор дополнительно получает живые позы из оверлея.
import { createAnimationController } from './animation.js';
import { createModelPose } from './model-pose.js';

const base = (p) => p.split(/[\\/]/).pop();
const DEG = Math.PI / 180;

// Границы только видимых объектов (скрытые родители скрывают всё поддерево)
export function visibleBounds(THREE, object, box = new THREE.Box3()) {
  object.updateWorldMatrix(true, false);
  object.updateMatrixWorld(true);
  const meshBox = new THREE.Box3();
  const vertex = new THREE.Vector3();
  function expand(node) {
    if (!node.visible) return;
    if (node.isSkinnedMesh) {
      const positions = node.geometry.getAttribute('position');
      for (let i = 0; i < positions.count; i++) {
        node.getVertexPosition(i, vertex);
        box.expandByPoint(vertex.applyMatrix4(node.matrixWorld));
      }
    } else if (node.isMesh) {
      if (!node.geometry.boundingBox) node.geometry.computeBoundingBox();
      box.union(meshBox.copy(node.geometry.boundingBox).applyMatrix4(node.matrixWorld));
    }
    for (const child of node.children) expand(child);
  }
  expand(object);
  return box;
}

export function applyPerspectiveCamera(data, camera, aspect, far = data.far) {
  camera.fov = data.fov;
  camera.near = data.near;
  camera.far = far;
  camera.aspect = aspect * data.frameWidth / data.frameHeight;
  camera.zoom = 1 / data.frameHeight;
  camera.updateProjectionMatrix();
}

export function getCameraViewport(aspect, width, height) {
  const frameWidth = Math.min(width, height * aspect);
  const frameHeight = Math.min(height, width / aspect);
  return {
    x: (width - frameWidth) / 2,
    y: (height - frameHeight) / 2,
    width: frameWidth,
    height: frameHeight
  };
}

// Положение камеры, при котором в кадр помещается box. Камера смотрит вдоль −Z, поэтому отодвигаем её по +Z.
export function computeFrame(THREE, box, {
  fov = 30, aspect = 1, margin = 1.15, near = 0.05, far = 100, frameWidth = 1, frameHeight = 1
} = {}) {
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const tanHalf = Math.tan(THREE.MathUtils.degToRad(fov / 2));
  const depth = Math.max(near * margin, size.y * margin / (2 * tanHalf * frameHeight),
    size.x * margin / (2 * tanHalf * aspect * frameWidth));
  return {
    position: [center.x, center.y, box.max.z + depth],
    far: Math.max(far, (depth + size.z) * margin)
  };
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
 * onModelError — выбранный файл модели недоступен
 * onReady — первая загрузка всех моделей завершена
 * decorate(entry) — редактор добавляет свои подсказки к новым объектам
 * cameraObject — THREE-камера, которая «живёт» в объекте-камере сцены (его положение = положение камеры)
 * applyCamera(data, cameraObject) — как применить fov/near/far к этой камере
 */
export function createRuntime({ THREE, api, bus, loaders, onModelsChanged = () => {}, onClipsChanged = () => {}, onModelError = () => {}, onReady = () => {}, decorate = null,
  cameraObject = null, applyCamera = () => {}, preview = false }) {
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
    const entry = { id: o.id, data: o, group, model: null, token: 0, removed: false, loadingFile: null, loadingPath: null, loadError: null };
    entries.set(o.id, entry);
    if (o.type === 'camera' && cameraObject) group.add(cameraObject);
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
    m.previewMount?.removeFromParent();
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

  async function loadClips(e, paths = assets.animations) {
    const m = e.model;
    if (!m) return;
    if (m.loadingClips) { m.rescan = true; return; }
    m.loadingClips = true;
    try {
      for (const path of paths) {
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

  function cancelModelLoad(e) {
    if (!e.loadingPath) return;
    e.token++;
    e.loadingFile = null;
    e.loadingPath = null;
  }

  function reportModelError(e, message) {
    if (e.loadError === message) return;
    e.loadError = message;
    onModelError();
  }

  async function loadModel(e, file, path) {
    e.loadingFile = file;
    e.loadingPath = path;
    e.loadError = null;
    const token = ++e.token;
    const initial = !readyFired;
    if (initial) pendingInitial++;
    try {
      const vrm = await loaders.loadVRM(await api.readFile(path));
      if (e.removed || token !== e.token) { loaders.disposeVRM?.(vrm); return; }
      unloadModel(e);
      loaders.relaxedPose(vrm);            // поза покоя: к ней возвращаются кости, когда анимация не играет
      const previewMount = preview ? new THREE.Group() : null;
      if (previewMount) {
        previewMount.matrixAutoUpdate = false;
        e.group.add(previewMount);
        previewMount.add(vrm.scene);
      } else {
        e.group.add(vrm.scene);
      }
      const mixer = new THREE.AnimationMixer(vrm.scene);
      const controller = createAnimationController({ THREE, bus: { emit: (ev, d) => bus.emit(ev, { ...d, model: e.id }) } });
      const clips = [];
      controller.attach(mixer, clips);
      mixer.addEventListener('finished', (ev) => controller.handleFinished(ev));
      e.model = { file, path, vrm, mixer, controller, clips, failed: new Set(), blink: 2, handle: null, loadingClips: false, rescan: false };
      e.model.pose = createModelPose(vrm);
      e.model.previewMount = previewMount;
      e.model.handle = makeHandle(e);
      e.loadingFile = null;
      e.loadingPath = null;
      onModelsChanged();
      if (!readyFired && e.data.animation) {
        await loadClips(e, assets.animations.filter((path) => base(path) === e.data.animation));
      }
      loadClips(e);
    } catch (err) {
      if (token === e.token && !e.removed) {
        e.loadingFile = null;
        e.loadingPath = null;
        reportModelError(e, err.code === 'ENOENT' ? 'Файл модели не найден' : 'Ошибка загрузки модели');
        console.error('[model] не удалось загрузить', path, err);
      }
    } finally {
      if (initial) { pendingInitial--; checkReady(); }
    }
  }

  function ensureModel(e) {
    const file = e.data.file;
    if (!file) {
      cancelModelLoad(e);
      e.loadError = null;
      unloadModel(e);
      return;
    }
    const path = assets.models.find((p) => base(p) === file)
      ?? assets.models.find((p) => base(p).toLowerCase() === file.toLowerCase());
    if (e.model?.file === file && (!path || e.model.path === path)) {
      cancelModelLoad(e);
      e.loadError = null;
      applyBase(e);
    } else if (!path) {
      cancelModelLoad(e);
      reportModelError(e, 'Файл модели не найден');
    } else if (e.loadingFile !== file || e.loadingPath !== path) {
      loadModel(e, file, path);
    }
  }

  // Дополнительное смещение от модов применяется к изображению модели. Гизмо редактирует исходный узел сцены.
  function updateAuthoredMatrices() {
    const worldMatrices = new Map();
    function authoredWorld(e) {
      if (worldMatrices.has(e.id)) return worldMatrices.get(e.id);
      const world = new THREE.Matrix4().compose(e.group.position, e.group.quaternion, e.group.scale);
      const parent = entries.get(e.data.parent);
      if (parent) world.premultiply(authoredWorld(parent));
      worldMatrices.set(e.id, world);
      return world;
    }
    for (const e of entries.values()) {
      if (e.data.type === 'model') {
        e.authoredWorld = authoredWorld(e);
        e.authoredInverse = e.authoredWorld.clone().invert();
      }
    }
  }

  function applyPreview(m, sample) {
    if (m.previewSample === sample) return true;
    if (!m.pose.apply(sample.pose)) return false;
    m.previewSample = sample;
    if (sample.offset) m.previewMount.matrix.fromArray(sample.offset);
    else m.previewMount.matrix.identity();
    m.previewMount.matrixWorldNeedsUpdate = true;
    m.previewMount.visible = sample.visible;
    return true;
  }

  return {
    root,
    setAssets(next) {
      assets = { models: next.models || [], animations: next.animations || [] };
      for (const e of entries.values()) {
        if (e.data.type === 'model') ensureModel(e);
        if (e.model) loadClips(e);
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
        if (o.type === 'camera' && cameraObject) applyCamera(o, cameraObject);
      }
      for (const o of next.objects) {          // родитель → потомок: преобразования потомка относительны родителя
        const e = entries.get(o.id);
        const parentGroup = (o.parent != null && entries.get(o.parent)?.group) || root;
        if (e.group.parent !== parentGroup) parentGroup.add(e.group);
      }
      if (!preview) updateAuthoredMatrices();
      for (const o of next.objects) if (o.type === 'model') ensureModel(entries.get(o.id));
      for (const e of entries.values()) if (e.model) applyBase(e);
      if (dirty) { dirty = false; onModelsChanged(); }
      checkReady();
    },

    // afterAnimation вызывается между обновлением анимаций и физики (сюда встают моды)
    update(dt, afterAnimation, previewFrame) {
      for (const e of entries.values()) {
        const m = e.model;
        if (!m) continue;
        const sample = previewFrame?.get(e.id);
        if (m.previewMount && sample?.file === m.file && applyPreview(m, sample)) continue;
        if (m.previewSample) {
          m.previewSample = null;
          m.previewMount.matrix.identity();
          m.previewMount.matrixWorldNeedsUpdate = true;
          m.previewMount.visible = true;
        }
        m.mixer.update(dt);
      }
      afterAnimation?.();
      for (const e of entries.values()) {
        const m = e.model;
        if (!m) continue;
        if (m.previewSample) {
          for (const material of m.vrm.materials ?? []) material.update?.(dt);
          continue;
        }
        const em = m.vrm.expressionManager;
        if (em) {
          m.blink -= dt;
          const t = -m.blink;
          em.setValue('blink', m.blink < 0 ? Math.max(0, 1 - Math.abs(t - 0.07) / 0.07) : 0);
          if (t > 0.14) m.blink = 2 + Math.random() * 4;
        }
        m.vrm.update(dt);
      }
    },

    capturePreview() {
      const frame = [];
      for (const e of entries.values()) {
        const m = e.model;
        if (!m || e.data.file !== m.file) continue;
        e.group.updateWorldMatrix(true, false);
        const offset = e.group.matrixWorld.equals(e.authoredWorld) || e.authoredInverse.determinant() === 0
          ? null : e.authoredInverse.clone().multiply(e.group.matrixWorld).toArray();
        let visible = true;
        for (let group = e.group; group && visible; group = group.parent) visible = group.visible;
        frame.push([e.id, { file: m.file, animation: m.controller.current(), pose: m.pose.capture(), offset, visible }]);
      }
      return frame;
    },

    getEntry: (id) => entries.get(id) || null,
    getCameraData: () => state.objects.find((o) => o.type === 'camera') || null,
    getModels: () => state.objects.filter((o) => o.type === 'model').map((o) => entries.get(o.id)?.model?.handle).filter(Boolean),
    getPrimary() { return this.getModels()[0] || null; },
    // id объекта сцены, которому принадлежит меш (для выбора кликом)
    objectIdOf(object3d) {
      for (let o = object3d; o; o = o.parent) if (o.userData?.objectId) return o.userData.objectId;
      return null;
    }
  };
}
