// Модель сцены (чистая логика, без Electron и three.js): объекты, родитель → потомок, операции над ними.
// Используется главным процессом; формат хранится в scene.json (version 2).
//
// Объект: { id, name, type: 'model' | 'group' | 'camera', file, parent, visible, position, rotation (градусы), scale, animation }
// Камера (ровно одна) — как в Unity: обычный объект сцены со своим положением и полем зрения:
//   { fov, near, far, frameWidth, frameHeight, margin, framed }
// Порядок в массиве objects = порядок среди «братьев» (объектов с одним родителем).

const vec = (v, def) => (Array.isArray(v) && v.length === 3 && v.every(Number.isFinite) ? v.slice() : def.slice());

const num = (v, def) => (Number.isFinite(v) ? v : def);

function normalizeObject(o, fallbackId) {
  if (o.type === 'camera') {
    const near = Math.max(0.001, num(o.near, 0.05));
    return {
      id: String(o.id ?? fallbackId), name: String(o.name ?? 'Камера'), type: 'camera', file: null,
      parent: o.parent ?? null, visible: o.visible !== false,
      position: vec(o.position, [0, 1, 3.2]), rotation: vec(o.rotation, [0, 0, 0]), scale: [1, 1, 1], animation: null,
      fov: Math.min(120, Math.max(5, num(o.fov, 30))), near, far: Math.max(near + 0.01, num(o.far, 100)),
      frameWidth: Math.min(20, Math.max(0.05, num(o.frameWidth, 1))),
      frameHeight: Math.min(20, Math.max(0.05, num(o.frameHeight, 1))),
      margin: Math.max(1, num(o.margin, 1.15)), framed: o.framed === true
    };
  }
  const isModel = o.type === 'model';
  return {
    id: String(o.id ?? fallbackId),
    name: String(o.name ?? (isModel ? 'Модель' : 'Группа')),
    type: isModel ? 'model' : 'group',
    file: isModel ? (o.file ?? null) : null,
    parent: o.parent ?? null,
    visible: o.visible !== false,
    position: vec(o.position, [0, 0, 0]),
    rotation: vec(o.rotation, [0, 0, 0]),
    scale: vec(o.scale, [1, 1, 1]),
    animation: isModel ? (o.animation ?? null) : null
  };
}

// уникальные id, существующие родители, без циклов
function fixHierarchy(objects) {
  const seen = new Set();
  objects.forEach((o, i) => {
    while (seen.has(o.id)) o.id = `${o.id}_${i}`;
    seen.add(o.id);
  });
  const byId = new Map(objects.map((o) => [o.id, o]));
  for (const o of objects) if (o.parent != null && (!byId.has(o.parent) || o.parent === o.id)) o.parent = null;
  for (const o of objects) {
    const path = new Set([o.id]);
    for (let p = o.parent; p != null; p = byId.get(p)?.parent) {
      if (path.has(p)) { o.parent = null; break; }
      path.add(p);
    }
  }
  return objects;
}

// raw — содержимое scene.json (любой версии); fallbackModel — имя .vrm, если сцена пустая и модель есть в assets
function normalizeScene(raw = {}, { fallbackModel = null, cameraDefaults = {} } = {}) {
  let objects;
  if (Array.isArray(raw.objects)) {
    objects = raw.objects.map((o, i) => normalizeObject(o, `o${i + 1}`));
  } else {
    // версия 1: одна модель
    const file = raw.modelFile ?? fallbackModel ?? null;
    const m = raw.model || {};
    const rotation = Array.isArray(m.rotation) ? m.rotation : [0, typeof m.rotationY === 'number' ? m.rotationY : 0, 0];
    const scale = Array.isArray(m.scale) ? m.scale : (typeof m.scale === 'number' ? [m.scale, m.scale, m.scale] : [1, 1, 1]);
    objects = file ? [normalizeObject({
      id: 'model1', name: String(file).replace(/\.vrm$/i, ''), type: 'model', file,
      position: m.position, rotation, scale, animation: raw.animation ?? null
    }, 'model1')] : [];
  }
  // ровно одна камера: если нет — создаём (из прежних настроек), лишние убираем
  const cams = objects.filter((o) => o.type === 'camera');
  if (cams.length === 0) {
    objects.unshift(normalizeObject({
      id: 'camera', type: 'camera', name: 'Камера', framed: false,
      position: [0, num(cameraDefaults.height, 1), num(cameraDefaults.distance, 3.2)], fov: num(cameraDefaults.fov, 30)
    }, 'camera'));
  } else if (cams.length > 1) {
    objects = objects.filter((o) => o.type !== 'camera' || o === cams[0]);
  }
  return { version: 3, objects: fixHierarchy(objects), effects: raw.effects || {}, mods: raw.mods || {} };
}

const childrenOf = (state, parentId) => state.objects.filter((o) => (o.parent ?? null) === (parentId ?? null));

function subtreeIds(state, id) {
  const out = [id];
  for (const c of childrenOf(state, id)) out.push(...subtreeIds(state, c.id));
  return out;
}
const isDescendant = (state, ancestorId, id) => subtreeIds(state, ancestorId).includes(id);

const UPDATABLE = ['name', 'visible', 'position', 'rotation', 'scale', 'animation', 'file'];
const CAMERA_FIELDS = ['fov', 'near', 'far', 'frameWidth', 'frameHeight', 'margin', 'framed'];
const hasCamera = (state, ids) => state.objects.some((o) => o.type === 'camera' && ids.includes(o.id));

// Применяет операцию к состоянию (изменяет его). Возвращает { changed, id? }.
function applyOp(state, op, genId) {
  const find = (id) => state.objects.find((o) => o.id === id);
  switch (op.op) {
    case 'add': {
      const src = op.object || {};
      if (src.type === 'camera') return { changed: false };               // камера в сцене одна
      const o = normalizeObject({ ...src, id: genId() }, genId());
      if (o.parent != null && !find(o.parent)) o.parent = null;
      if (o.type === 'model' && src.name == null && o.file) o.name = String(o.file).replace(/\.vrm$/i, '');
      state.objects.push(o);
      return { changed: true, id: o.id };
    }
    case 'update': {
      const o = find(op.id);
      if (!o) return { changed: false };
      for (const k of UPDATABLE) {
        if (!(k in (op.patch || {}))) continue;
        if ((k === 'animation' || k === 'file') && o.type !== 'model') continue;
        o[k] = ['position', 'rotation', 'scale'].includes(k) ? vec(op.patch[k], o[k]) : op.patch[k];
      }
      if (o.type === 'camera') {
        const patch = {};
        for (const k of CAMERA_FIELDS) if (k in (op.patch || {})) patch[k] = op.patch[k];
        Object.assign(o, normalizeObject({ ...o, ...patch }, o.id), { id: o.id, parent: o.parent, name: o.name, visible: o.visible,
          position: o.position, rotation: o.rotation });
      }
      return { changed: true, id: o.id };
    }
    case 'remove': {
      if (!find(op.id)) return { changed: false };
      if (hasCamera(state, subtreeIds(state, op.id))) return { changed: false };   // камеру удалить нельзя (её сначала выносят из поддерева)
      const ids = new Set(subtreeIds(state, op.id));
      state.objects = state.objects.filter((o) => !ids.has(o.id));
      return { changed: true };
    }
    case 'reparent': {
      const o = find(op.id);
      if (!o) return { changed: false };
      const parent = op.parent ?? null;
      if (parent != null && (!find(parent) || isDescendant(state, op.id, parent))) return { changed: false };   // нельзя в себя или в потомка
      o.parent = parent;
      for (const k of ['position', 'rotation', 'scale']) if (op.transform?.[k]) o[k] = vec(op.transform[k], o[k]);
      state.objects = state.objects.filter((x) => x.id !== o.id);
      const beforeIdx = op.before != null ? state.objects.findIndex((x) => x.id === op.before) : -1;
      if (beforeIdx >= 0) state.objects.splice(beforeIdx, 0, o); else state.objects.push(o);
      return { changed: true, id: o.id };
    }
    case 'duplicate': {
      const o = find(op.id);
      if (!o) return { changed: false };
      const ids = subtreeIds(state, op.id);
      if (hasCamera(state, ids)) return { changed: false };                           // камера не дублируется
      const map = new Map(ids.map((id) => [id, genId()]));
      const originals = state.objects.filter((x) => map.has(x.id));
      const copies = originals.map((x) => ({
        ...JSON.parse(JSON.stringify(x)),
        id: map.get(x.id),
        parent: x.id === o.id ? o.parent : map.get(x.parent),
        name: x.id === o.id ? `${x.name} (копия)` : x.name
      }));
      const last = Math.max(...originals.map((x) => state.objects.indexOf(x)));
      state.objects.splice(last + 1, 0, ...copies);
      return { changed: true, id: map.get(o.id) };
    }
    default:
      return { changed: false };
  }
}

module.exports = { normalizeScene, normalizeObject, applyOp, childrenOf, subtreeIds, isDescendant };
