// Импорт анимаций Unity (.anim, текстовый YAML) → THREE.AnimationClip под нормализованные кости VRM.
//
// Поддерживается: Generic-клипы с кривыми Transform (m_RotationCurves для костей, m_PositionCurves для hips),
// записанные на скелете той же модели. Кривые интерполируются как в Unity (кубический Эрмит) и
// пересэмплируются с частотой клипа.
// Humanoid-клипы (muscle-кривые «Spine Front-Back», RootT/RootQ) переводятся в повороты костей по таблице muscles.js
// (приближённо: диапазоны Unity по умолчанию). НЕ поддерживается: бинарный .anim.
import * as THREE from 'three';
import { loadAll } from 'js-yaml';
import { MUSCLES, ROOT_ATTR, looksHumanoid } from './muscles.js';

// Unity — левосторонняя система. UniVRM переводит glTF → Unity отражением оси:
// VRM 1.0 отражает X, VRM 0.x — Z. Здесь обратное преобразование (оно самообратимо).
function resolveAxis(axis, vrm) {
  if (axis === 'x' || axis === 'z') return axis;
  return vrm.meta?.metaVersion === '0' ? 'z' : 'x';
}
const convQuat = (q, axis) => (axis === 'z' ? [-q.x, -q.y, q.z, q.w] : [q.x, -q.y, -q.z, q.w]);
const convPos = (p, axis) => (axis === 'z' ? [p[0], p[1], -p[2]] : [-p[0], p[1], p[2]]);

const num = (v) => Number(v);   // Unity пишет бесконечные наклоны как Infinity (строка)

// Кубический Эрмит как в Unity; бесконечный наклон = ступенчатый ключ
function hermite(keys, t, get) {
  const n = keys.length;
  if (n === 0) return 0;
  if (t <= keys[0].time) return get(keys[0].value);
  if (t >= keys[n - 1].time) return get(keys[n - 1].value);
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (keys[mid].time <= t) lo = mid; else hi = mid; }
  const k0 = keys[lo], k1 = keys[hi];
  const dt = k1.time - k0.time;
  const v0 = get(k0.value), v1 = get(k1.value);
  const m0 = get(k0.outSlope), m1 = get(k1.inSlope);
  if (!isFinite(m0) || !isFinite(m1) || dt <= 0) return v0;
  const s = (t - k0.time) / dt, s2 = s * s, s3 = s2 * s;
  return (2 * s3 - 3 * s2 + 1) * v0 + (s3 - 2 * s2 + s) * dt * m0 + (-2 * s3 + 3 * s2) * v1 + (s3 - s2) * dt * m1;
}

const lastSegment = (path) => String(path || '').split('/').pop();

export function loadUnityAnimClip(text, vrm, name = 'unity', options = {}) {
  const { axis = 'auto' } = options;
  if (!/^(%YAML|---)/m.test(text.slice(0, 400))) {
    throw new Error('Это бинарный .anim. В Unity поставь Edit → Project Settings → Editor → Asset Serialization = Force Text и пересохрани анимацию');
  }
  // Unity пишет свои теги: «%TAG !u! …» и «--- !u!74 &7400000»
  const cleaned = text.replace(/^%.*$/gm, '').replace(/^--- !u!\d+ &\d+.*$/gm, '---');
  const doc = loadAll(cleaned).find((d) => d && d.AnimationClip);
  const clip = doc?.AnimationClip;
  if (!clip) throw new Error('В файле нет AnimationClip');

  const settings = clip.m_AnimationClipSettings || {};
  const rotCurves = clip.m_RotationCurves || [];
  const posCurves = clip.m_PositionCurves || [];
  const floatCurves = clip.m_FloatCurves || [];

  // --- сопоставление костей ---
  const nodeByName = new Map();
  vrm.scene.traverse((o) => {
    for (const key of [o.name, THREE.PropertyBinding.sanitizeNodeName(o.name)]) {
      if (!nodeByName.has(key)) nodeByName.set(key, o);
    }
  });
  const boneOfNode = new Map();
  for (const [boneName, hb] of Object.entries(vrm.humanoid.humanBones)) if (hb?.node) boneOfNode.set(hb.node, boneName);

  const rig = vrm.humanoid._normalizedHumanBones;
  if (!rig?._parentWorldRotations || !rig?._boneRotations) {
    throw new Error('Несовместимая версия three-vrm: нет данных rest-позы');
  }

  const mode = resolveAxis(axis, vrm);
  const keyOf = (c) => (c.curve?.m_Curve || []).map((k) => ({
    time: num(k.time), value: k.value, inSlope: k.inSlope, outSlope: k.outSlope
  }));

  // --- длительность и частота ---
  const start = num(settings.m_StartTime ?? 0) || 0;
  let stop = num(settings.m_StopTime ?? 0) || 0;
  if (!(stop > start)) {
    for (const c of [...rotCurves, ...posCurves]) for (const k of keyOf(c)) stop = Math.max(stop, k.time);
  }
  const duration = Math.max(stop - start, 1 / 60);
  const rate = Math.min(Math.max(num(clip.m_SampleRate) || 30, 10), 60);
  const steps = Math.max(2, Math.ceil(duration * rate) + 1);
  const times = Float32Array.from({ length: steps }, (_, i) => Math.min(i / rate, duration));

  const tracks = [];
  let skipped = 0;
  const _q = new THREE.Quaternion();
  const _raw = new THREE.Quaternion();
  const _restInv = new THREE.Quaternion();
  const _parent = new THREE.Quaternion();
  const _parentInv = new THREE.Quaternion();

  // --- повороты костей ---
  for (const rc of rotCurves) {
    const node = nodeByName.get(lastSegment(rc.path)) || nodeByName.get(THREE.PropertyBinding.sanitizeNodeName(lastSegment(rc.path)));
    const boneName = node && boneOfNode.get(node);
    if (!boneName) { skipped++; continue; }                     // не humanoid-кость (волосы, юбка…) — ими занимается физика
    const parentWorld = rig._parentWorldRotations[boneName];
    const restLocal = rig._boneRotations[boneName];
    const normNode = vrm.humanoid.getNormalizedBoneNode(boneName);
    if (!parentWorld || !restLocal || !normNode) { skipped++; continue; }

    const keys = keyOf(rc);
    _restInv.copy(restLocal).invert();
    _parent.copy(parentWorld);
    _parentInv.copy(parentWorld).invert();

    const values = new Float32Array(steps * 4);
    for (let i = 0; i < steps; i++) {
      const t = start + times[i];
      const q = {
        x: hermite(keys, t, (v) => num(v.x)), y: hermite(keys, t, (v) => num(v.y)),
        z: hermite(keys, t, (v) => num(v.z)), w: hermite(keys, t, (v) => num(v.w))
      };
      const c = convQuat(q, mode);
      _raw.set(c[0], c[1], c[2], c[3]).normalize();
      // сырой локальный поворот → нормализованный: parentWorld · raw · rest⁻¹ · parentWorld⁻¹
      _q.copy(_parent).multiply(_raw).multiply(_restInv).multiply(_parentInv).normalize();
      _q.toArray(values, i * 4);
    }
    tracks.push(new THREE.QuaternionKeyframeTrack(`${normNode.name}.quaternion`, times, values));
  }

  // --- положение hips ---
  vrm.scene.updateWorldMatrix(true, true);
  for (const pc of posCurves) {
    const node = nodeByName.get(lastSegment(pc.path)) || nodeByName.get(THREE.PropertyBinding.sanitizeNodeName(lastSegment(pc.path)));
    if (!node || boneOfNode.get(node) !== 'hips') continue;
    const normNode = vrm.humanoid.getNormalizedBoneNode('hips');
    const keys = keyOf(pc);
    // родитель hips в системе координат сцены модели
    const rel = new THREE.Matrix4().copy(vrm.scene.matrixWorld).invert().multiply(node.parent.matrixWorld);
    const values = new Float32Array(steps * 3);
    const v = new THREE.Vector3();
    for (let i = 0; i < steps; i++) {
      const t = start + times[i];
      const p = convPos([hermite(keys, t, (x) => num(x.x)), hermite(keys, t, (x) => num(x.y)), hermite(keys, t, (x) => num(x.z))], mode);
      v.set(p[0], p[1], p[2]).applyMatrix4(rel);
      v.toArray(values, i * 3);
    }
    tracks.push(new THREE.VectorKeyframeTrack(`${normNode.name}.position`, times, values));
  }

  if (!tracks.length) {
    const attrs = floatCurves.map((c) => String(c.attribute || ''));
    if (looksHumanoid(attrs)) {
      const clipH = buildMuscleClip(floatCurves, vrm, name, options, { start, duration, steps, times, keyOf });
      console.log(`[anim] ${name}: humanoid (muscle), треков ${clipH.tracks.length}`);
      return clipH;
    }
    throw new Error('В клипе нет кривых поворота для humanoid-костей этой модели (имена костей не совпали?)');
  }
  console.log(`[anim] ${name}: треков ${tracks.length}, пропущено негуманоидных костей ${skipped}, ось ${mode}`);
  return new THREE.AnimationClip(name, duration, tracks);
}


// ---------------------------------------------------------------------------
// Humanoid-клипы: muscle-кривые → повороты нормализованных костей
// ---------------------------------------------------------------------------
function sampleScalar(keys, t) {
  return hermite(keys, t, (v) => num(v));
}

function buildMuscleClip(floatCurves, vrm, name, options, { start, duration, steps, times }) {
  const flip = new Set(options.muscleFlip || []);
  const scale = options.muscleScale || {};
  const rootXZ = options.rootMotionXZ !== false;
  const vrm0 = vrm.meta?.metaVersion === '0';
  const toRad = THREE.MathUtils.degToRad;

  // кривые по имени атрибута
  const curves = new Map();
  for (const c of floatCurves) {
    const attr = String(c.attribute || '');
    const keys = (c.curve?.m_Curve || []).map((k) => ({ time: num(k.time), value: k.value, inSlope: k.inSlope, outSlope: k.outSlope }));
    if (keys.length && (MUSCLES[attr] || ROOT_ATTR.test(attr))) curves.set(attr, keys);
  }

  // мышцы, сгруппированные по костям
  const byBone = new Map();
  const unknown = [];
  for (const [attr, keys] of curves) {
    const def = MUSCLES[attr];
    if (!def) continue;
    if (!vrm.humanoid.getNormalizedBoneNode(def.bone)) { unknown.push(def.bone); continue; }   // у модели нет такой кости
    const values = new Float32Array(steps);
    for (let i = 0; i < steps; i++) values[i] = sampleScalar(keys, start + times[i]);
    if (!byBone.has(def.bone)) byBone.set(def.bone, []);
    byBone.get(def.bone).push({ def, values });
  }

  const tracks = [];
  const q = new THREE.Quaternion(), part = new THREE.Quaternion();
  const axisV = new THREE.Vector3();

  for (const [boneName, list] of byBone) {
    list.sort((a, b) => a.def.order - b.def.order);

    // направление «сгиба» для локтей и коленей определяем по данным: самое большое отклонение = сгиб
    for (const m of list) {
      if (!m.def.bend) continue;
      let ext = 0;
      for (const v of m.values) if (Math.abs(v) > Math.abs(ext)) ext = v;
      m.bendSign = ext === 0 ? -1 : Math.sign(ext);
      if (flip.has(m.def.name)) m.bendSign *= -1;
    }

    const out = new Float32Array(steps * 4);
    for (let i = 0; i < steps; i++) {
      q.identity();
      for (const m of list) {
        const d = m.def;
        let angle;
        if (d.bend) {
          const f = m.values[i] * m.bendSign;                       // + = сгиб
          angle = f * (f > 0 ? d.flexMax : d.extMax);
        } else {
          let v = m.values[i];
          if (flip.has(d.name)) v = -v;
          angle = v * (v >= 0 ? d.max : -d.min);
        }
        angle *= scale[d.name] ?? 1;
        axisV.set(...d.axis);
        part.setFromAxisAngle(axisV, toRad(angle));
        q.multiply(part);
      }
      if (vrm0) { q.x = -q.x; q.z = -q.z; }     // нормализованные кости VRM 0.x смотрят в −Z
      q.toArray(out, i * 4);
    }
    const node = vrm.humanoid.getNormalizedBoneNode(boneName);
    tracks.push(new THREE.QuaternionKeyframeTrack(`${node.name}.quaternion`, times, out));
  }

  // --- корень: RootQ → поворот hips, RootT → положение hips ---
  const hipsNode = vrm.humanoid.getNormalizedBoneNode('hips');
  if (hipsNode) {
    const rq = ['x', 'y', 'z', 'w'].map((c) => curves.get(`RootQ.${c}`));
    if (rq.every(Boolean)) {
      const out = new Float32Array(steps * 4);
      for (let i = 0; i < steps; i++) {
        const t = start + times[i];
        const u = { x: sampleScalar(rq[0], t), y: sampleScalar(rq[1], t), z: sampleScalar(rq[2], t), w: sampleScalar(rq[3], t) };
        // Unity (левосторонняя) → VRM: x-отражение; для VRM 0.x ещё разворот на 180° вокруг Y
        const c = vrm0 ? [-u.x, -u.y, u.z, u.w] : [u.x, -u.y, -u.z, u.w];
        q.set(c[0], c[1], c[2], c[3]).normalize().toArray(out, i * 4);
      }
      tracks.push(new THREE.QuaternionKeyframeTrack(`${hipsNode.name}.quaternion`, times, out));
    }
    const rt = ['x', 'y', 'z'].map((c) => curves.get(`RootT.${c}`));
    if (rt.some(Boolean)) {
      // RootT нормирован на «человеческий масштаб» (≈ высота бёдер)
      vrm.scene.updateWorldMatrix(true, true);
      const hipsRaw = vrm.humanoid.getRawBoneNode('hips');
      const rel = new THREE.Matrix4().copy(vrm.scene.matrixWorld).invert().multiply(hipsRaw.matrixWorld);
      const restHeight = new THREE.Vector3().setFromMatrixPosition(rel).y || 1;
      const out = new Float32Array(steps * 3);
      for (let i = 0; i < steps; i++) {
        const t = start + times[i];
        const u = [rt[0] ? sampleScalar(rt[0], t) : 0, rt[1] ? sampleScalar(rt[1], t) : 1, rt[2] ? sampleScalar(rt[2], t) : 0];
        let p = vrm0 ? [u[0], u[1], -u[2]] : [-u[0], u[1], u[2]];
        if (!rootXZ) { p[0] = 0; p[2] = 0; }
        out[i * 3] = p[0] * restHeight; out[i * 3 + 1] = p[1] * restHeight; out[i * 3 + 2] = p[2] * restHeight;
      }
      tracks.push(new THREE.VectorKeyframeTrack(`${hipsNode.name}.position`, times, out));
    }
  }

  if (unknown.length) console.warn('[anim] у модели нет костей:', [...new Set(unknown)].join(', '));
  if (!tracks.length) throw new Error('Humanoid-клип распознан, но подходящих кривых для костей этой модели нет');
  return new THREE.AnimationClip(name, duration, tracks);
}
