// Ретаргет анимаций Mixamo (FBX) на humanoid-кости VRM.
// Основан на подходе из примеров three-vrm (humanoidAnimation).
import * as THREE from 'three';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';

const sides = ['Left', 'Right'];
const fingers = {
  Thumb: ['Metacarpal', 'Proximal', 'Distal'],
  Index: ['Proximal', 'Intermediate', 'Distal'],
  Middle: ['Proximal', 'Intermediate', 'Distal'],
  Ring: ['Proximal', 'Intermediate', 'Distal'],
  Pinky: ['Proximal', 'Intermediate', 'Distal']
};

const MAP = {
  mixamorigHips: 'hips', mixamorigSpine: 'spine', mixamorigSpine1: 'chest', mixamorigSpine2: 'upperChest',
  mixamorigNeck: 'neck', mixamorigHead: 'head'
};
for (const S of sides) {
  const s = S.toLowerCase();
  MAP[`mixamorig${S}Shoulder`] = `${s}Shoulder`;
  MAP[`mixamorig${S}Arm`] = `${s}UpperArm`;
  MAP[`mixamorig${S}ForeArm`] = `${s}LowerArm`;
  MAP[`mixamorig${S}Hand`] = `${s}Hand`;
  MAP[`mixamorig${S}UpLeg`] = `${s}UpperLeg`;
  MAP[`mixamorig${S}Leg`] = `${s}LowerLeg`;
  MAP[`mixamorig${S}Foot`] = `${s}Foot`;
  MAP[`mixamorig${S}ToeBase`] = `${s}Toes`;
  for (const [mxFinger, parts] of Object.entries(fingers)) {
    const vrmFinger = mxFinger === 'Pinky' ? 'Little' : mxFinger;
    parts.forEach((part, i) => {
      MAP[`mixamorig${S}Hand${mxFinger}${i + 1}`] = `${s}${vrmFinger}${part}`;
    });
  }
}

const _q = new THREE.Quaternion();
const _restInv = new THREE.Quaternion();
const _parentRest = new THREE.Quaternion();

/** Парсит FBX из ArrayBuffer и возвращает THREE.AnimationClip под нормализованные кости VRM. */
export function loadMixamoClip(buffer, vrm, name = 'mixamo') {
  const asset = new FBXLoader().parse(buffer, '');
  const clip = THREE.AnimationClip.findByName(asset.animations, 'mixamo.com') || asset.animations[0];
  if (!clip) throw new Error('В FBX нет анимации');

  const hips = asset.getObjectByName('mixamorigHips');
  if (!hips) throw new Error('Не найдена кость mixamorigHips (это FBX с Mixamo?)');
  const motionHipsHeight = hips.position.y;
  if (!Number.isFinite(motionHipsHeight) || motionHipsHeight === 0) throw new Error('В FBX отсутствует исходная высота таза');
  const vrmHipsHeight = vrm.humanoid.normalizedRestPose.hips.position[1];
  const hipsScale = Math.abs(vrmHipsHeight / motionHipsHeight);

  const isVrm0 = vrm.meta?.metaVersion === '0';
  const tracks = [];

  for (const track of clip.tracks) {
    const [rigName, prop] = track.name.split('.');
    const vrmBone = MAP[rigName];
    const node = vrmBone && vrm.humanoid.getNormalizedBoneNode(vrmBone);
    const rigNode = asset.getObjectByName(rigName);
    if (!node || !rigNode) continue;

    rigNode.getWorldQuaternion(_restInv).invert();
    rigNode.parent.getWorldQuaternion(_parentRest);

    if (track instanceof THREE.QuaternionKeyframeTrack) {
      const values = Float32Array.from(track.values);
      for (let i = 0; i < values.length; i += 4) {
        _q.fromArray(values, i).premultiply(_parentRest).multiply(_restInv).toArray(values, i);
        if (isVrm0) { values[i] *= -1; values[i + 2] *= -1; }
      }
      tracks.push(new THREE.QuaternionKeyframeTrack(`${node.name}.${prop}`, track.times, values));
    } else if (track instanceof THREE.VectorKeyframeTrack && prop === 'position') {
      const values = Float32Array.from(track.values, (v, i) => (isVrm0 && i % 3 !== 1 ? -v : v) * hipsScale);
      tracks.push(new THREE.VectorKeyframeTrack(`${node.name}.${prop}`, track.times, values));
    }
  }
  return new THREE.AnimationClip(name, clip.duration, tracks);
}
