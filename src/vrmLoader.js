// Общая загрузка VRM и анимаций — используется и оверлеем, и редактором.
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';

import { loadMixamoClip } from './mixamo.js';
import { loadUnityAnimClip } from './unityAnim.js';
import { alignStandingClip } from './animation-ground.js';
export { loadMixamoClip, loadUnityAnimClip };

// Загружает анимацию по расширению файла: .fbx (Mixamo) или .anim (Unity, текстовый YAML)
export function loadAnimationClip(path, buffer, vrm, name, opts = {}) {
  const clip = path.toLowerCase().endsWith('.anim')
    ? loadUnityAnimClip(new TextDecoder('utf-8').decode(buffer), vrm, name, {
      axis: opts.unityAxis || 'auto',
      muscleFlip: opts.muscleFlip,
      muscleScale: opts.muscleScale,
      rootMotionXZ: opts.rootMotionXZ
    })
    : loadMixamoClip(buffer, vrm, name);
  return alignStandingClip(clip, vrm.humanoid);
}

export function disposeVRM(vrm) {
  try { VRMUtils.deepDispose(vrm.scene); } catch { /* уже освобождено */ }
}

// Поза покоя: руки опущены из T-позы. К ней возвращаются кости, когда анимация не играет
export function relaxedPose(vrm) {
  const h = vrm.humanoid;
  h.getNormalizedBoneNode('leftUpperArm').rotation.z = -1.2;
  h.getNormalizedBoneNode('rightUpperArm').rotation.z = 1.2;
}

export async function loadVRMFromBuffer(buffer) {
  const loader = new GLTFLoader();
  loader.register((p) => new VRMLoaderPlugin(p));
  const gltf = await loader.parseAsync(buffer, '');
  const vrm = gltf.userData.vrm;
  VRMUtils.removeUnnecessaryVertices(gltf.scene);
  VRMUtils.combineSkeletons(gltf.scene);
  VRMUtils.rotateVRM0(vrm);
  vrm.scene.traverse((o) => { o.frustumCulled = false; });
  return vrm;
}

// Опции анимаций из config.json
export const animOptions = (cfg) => ({
  unityAxis: cfg.unityAxis,
  muscleFlip: cfg.muscleFlip,
  muscleScale: cfg.muscleScale,
  rootMotionXZ: cfg.rootMotionXZ
});
