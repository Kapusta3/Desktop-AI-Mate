// Оба окна загружают один ассет. Порядок обхода фиксируем до запуска модов.
export function createModelPose(vrm) {
  const nodes = [];
  vrm.scene.traverse((node) => nodes.push(node));
  const expressions = vrm.expressionManager?.expressions ?? [];
  const morphs = nodes.flatMap((node) => node.morphTargetInfluences ? [node.morphTargetInfluences] : []);
  const size = expressions.length + nodes.length * 11 + morphs.reduce((sum, weights) => sum + weights.length, 0);

  return {
    capture() {
      const pose = new Float64Array(size);
      let offset = 0;
      for (const expression of expressions) pose[offset++] = expression.weight;
      for (const node of nodes) {
        node.position.toArray(pose, offset);
        node.quaternion.toArray(pose, offset + 3);
        node.scale.toArray(pose, offset + 7);
        pose[offset + 10] = node.visible ? 1 : 0;
        offset += 11;
      }
      for (const weights of morphs) {
        pose.set(weights, offset);
        offset += weights.length;
      }
      return pose;
    },

    apply(pose) {
      if (pose.length !== size) return false;
      let offset = 0;
      for (const expression of expressions) expression.weight = pose[offset++];
      vrm.expressionManager?.update();
      for (const node of nodes) {
        node.position.fromArray(pose, offset);
        node.quaternion.fromArray(pose, offset + 3);
        node.scale.fromArray(pose, offset + 7);
        node.visible = pose[offset + 10] === 1;
        offset += 11;
      }
      for (const weights of morphs) {
        for (let i = 0; i < weights.length; i++) weights[i] = pose[offset++];
      }
      return true;
    }
  };
}
