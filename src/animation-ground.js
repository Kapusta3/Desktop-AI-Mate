import * as THREE from 'three';

// Сдвиг общий для всего клипа. Отрыв стоп от пола и движение таза сохраняются.
export function alignStandingClip(clip, humanoid) {
  const rig = humanoid.normalizedHumanBonesRoot.clone(true);
  const nodes = {};
  for (const [name, pose] of Object.entries(humanoid.normalizedRestPose)) {
    const node = rig.getObjectByName(humanoid.getNormalizedBoneNode(name).name);
    if (pose.position) node.position.fromArray(pose.position);
    if (pose.rotation) node.quaternion.fromArray(pose.rotation);
    nodes[name] = node;
  }
  const { hips, head, leftFoot, rightFoot, leftToes, rightToes } = nodes;
  if (!hips || !head || !leftFoot || !rightFoot) return clip;

  const feet = [leftFoot, rightFoot, leftToes, rightToes].filter(Boolean);
  const y = (node) => node.matrixWorld.elements[13];
  const lowestFoot = () => Math.min(...feet.map(y));
  rig.updateMatrixWorld(true);
  const ground = lowestFoot();
  const legHeight = y(hips) - Math.min(y(leftFoot), y(rightFoot));
  const torsoHeight = y(head) - y(hips);
  if (legHeight <= 0 || torsoHeight <= 0) return clip;

  const mixer = new THREE.AnimationMixer(rig);
  const action = mixer.clipAction(clip).setLoop(THREE.LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();
  const steps = Math.max(1, Math.min(240, Math.ceil(clip.duration * 30)));
  let lowestStance = Infinity;
  for (let i = 0; i <= steps; i++) {
    mixer.setTime((clip.duration * i) / steps);
    rig.updateMatrixWorld(true);
    if (y(head) - y(hips) < torsoHeight * 0.8) continue;
    if (y(hips) - Math.min(y(leftFoot), y(rightFoot)) < legHeight * 0.75) continue;
    lowestStance = Math.min(lowestStance, lowestFoot());
  }

  if (!Number.isFinite(lowestStance)) return clip;
  const correction = ground - lowestStance;
  if (Math.abs(correction) < 1e-5) return clip;
  const trackName = `${hips.name}.position`;
  const track = clip.tracks.find(({ name }) => name === trackName);
  if (track) {
    for (let i = 1; i < track.values.length; i += 3) track.values[i] += correction;
  } else {
    const position = humanoid.normalizedRestPose.hips.position.slice();
    position[1] += correction;
    clip.tracks.push(new THREE.VectorKeyframeTrack(trackName, [0], position));
  }
  return clip;
}
