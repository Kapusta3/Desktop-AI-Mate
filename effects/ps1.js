// Эффект PS1: низкое разрешение, vertex snapping, affine-текстуры, gouraud-свет,
// квантование цвета и дизеринг. Подменяет материалы модели на свой шейдер.
//
// Параметры описаны в PARAMS: редактор сцены (Ctrl+Alt+S) строит по ним ползунки,
// значения хранятся в scene.json и применяются на лету через setParams().

const PARAMS = {
  renderScale:      { label: 'Разрешение рендера', min: 0.1, max: 1,   step: 0.01, default: 0.4 },
  snapGrid:         { label: 'Сетка вершин',       min: 20,  max: 400, step: 1,    default: 120 },
  affine:           { label: 'Affine-текстуры',    min: 0,   max: 1,   step: 0.01, default: 1 },
  colorBits:        { label: 'Бит на канал',       min: 1,   max: 8,   step: 1,    default: 5 },
  dither:           { label: 'Дизеринг',           min: 0,   max: 3,   step: 0.05, default: 1 },
  textureSize:      { label: 'Размер текстур (0 = как есть)', min: 0, max: 1024, step: 16, default: 128 },
  ambient:          { label: 'Фоновый свет',       min: 0,   max: 1.5, step: 0.01, default: 0.55 },
  diffuse:          { label: 'Направленный свет',  min: 0,   max: 1.5, step: 0.01, default: 0.55 },
  useVertexColors:  { label: 'Цвета вершин', type: 'bool', default: false },
  view:             { label: 'Режим просмотра (диагностика)', type: 'select',
                      options: ['final', 'albedo', 'uv', 'light', 'vcolor', 'flat'], default: 'final' }
};

const DESCRIPTION = 'Стиль PlayStation 1: пиксели, дрожание вершин, плывущие текстуры, дизеринг.';
const VIEW_IDS = { final: 0, albedo: 1, uv: 2, light: 3, vcolor: 4, flat: 5 };

const VERT = /* glsl */`
  #include <common>
  #include <skinning_pars_vertex>
  uniform float uSnapGrid;
  uniform float uAffine;
  uniform vec3 uLightDir;
  uniform float uAmbient;
  uniform float uDiffuse;
  varying vec2 vUvA;
  varying float vW;
  varying float vLight;
  varying vec3 vVColor;
  void main() {
    #if defined(USE_COLOR) || defined(USE_COLOR_ALPHA)
      vVColor = color.rgb;
    #else
      vVColor = vec3(1.0);
    #endif
    #include <beginnormal_vertex>
    #include <skinbase_vertex>
    #include <skinnormal_vertex>
    #include <begin_vertex>
    #include <skinning_vertex>

    vec4 pos = projectionMatrix * modelViewMatrix * vec4(transformed, 1.0);

    // vertex snapping: округляем экранную позицию вершины
    vec2 ndc = pos.xy / pos.w;
    ndc = floor(ndc * uSnapGrid + 0.5) / uSnapGrid;
    pos.xy = ndc * pos.w;
    gl_Position = pos;

    // affine mapping: переносим UV умножив на w, во фрагментном делим обратно
    float w = mix(1.0, pos.w, uAffine);
    vUvA = uv * w;
    vW = w;

    // gouraud-освещение на вершину
    vec3 n = normalMatrix * objectNormal;
    float nl = length(n);
    vLight = nl > 0.001
      ? uAmbient + uDiffuse * max(dot(n / nl, normalize(uLightDir)), 0.0)
      : uAmbient + uDiffuse * 0.6;
  }
`;

const FRAG = /* glsl */`
  uniform sampler2D uMap;
  uniform vec3 uColor;
  uniform float uAlphaTest;
  uniform float uBits;
  uniform float uDither;
  uniform int uView;
  varying vec2 vUvA;
  varying float vW;
  varying float vLight;
  varying vec3 vVColor;

  const mat4 BAYER = mat4(
     0.0,  8.0,  2.0, 10.0,
    12.0,  4.0, 14.0,  6.0,
     3.0, 11.0,  1.0,  9.0,
    15.0,  7.0, 13.0,  5.0) / 16.0;

  void main() {
    vec4 tex = texture2D(uMap, vUvA / vW);
    if (uView == 1) { gl_FragColor = vec4(tex.rgb, 1.0); return; }
    if (uView == 2) { gl_FragColor = vec4(fract(vUvA / vW), 0.0, 1.0); return; }
    if (uView == 3) { gl_FragColor = vec4(vec3(vLight), 1.0); return; }
    if (uView == 4) { gl_FragColor = vec4(vVColor, 1.0); return; }
    if (uView == 5) { gl_FragColor = vec4(1.0); return; }
    if (tex.a < max(uAlphaTest, 0.01)) discard;

    vec3 col = tex.rgb * uColor * vVColor * vLight;

    ivec2 p = ivec2(mod(gl_FragCoord.xy, 4.0));
    float b = BAYER[p.x][p.y] - 0.5;
    float levels = exp2(uBits) - 1.0;
    col = floor(col * levels + 0.5 + b * uDither) / levels;

    gl_FragColor = vec4(col, 1.0);
    #include <colorspace_fragment>
  }
`;

let state = null;
let P = {};   // текущие значения параметров

function shrinkTexture(THREE, tex, size) {
  if (!size || !tex?.image) return tex;
  const img = tex.image;
  const w = img.width || img.videoWidth;
  if (!w || w <= size) return tex;
  const c = document.createElement('canvas');
  const k = size / Math.max(img.width, img.height);
  c.width = Math.max(1, Math.round(img.width * k));
  c.height = Math.max(1, Math.round(img.height * k));
  const g = c.getContext('2d');
  g.imageSmoothingEnabled = true;
  g.drawImage(img, 0, 0, c.width, c.height);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = tex.colorSpace;
  t.flipY = tex.flipY;
  t.wrapS = tex.wrapS; t.wrapT = tex.wrapT;
  return t;
}

function makeMaterial(THREE, orig, lightDir, mesh) {
  const base = orig.map ?? orig.uniforms?.map?.value ?? null;
  const tex = base ? shrinkTexture(THREE, base, P.textureSize) : null;
  if (tex) {
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
  }
  const white = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  white.needsUpdate = true;
  let color = orig.color ?? new THREE.Color(1, 1, 1);
  if (color.r + color.g + color.b < 0.03) color = new THREE.Color(1, 1, 1);
  const hasVC = !!mesh?.geometry?.hasAttribute?.('color');
  const hasUV = !!mesh?.geometry?.hasAttribute?.('uv');
  if (false) {
    console.log('[ps1] material', orig.name, JSON.stringify({
      type: orig.type, hasMap: !!base, hasUV, vertexColors: hasVC,
      color: color.getHexString(), alphaTest: orig.alphaTest, transparent: orig.transparent
    }));
  }
  const mat = new THREE.ShaderMaterial({
    vertexColors: hasVC && P.useVertexColors,
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms: {
      uMap: { value: tex ?? white },
      uColor: { value: new THREE.Vector3(color.r, color.g, color.b) },
      uAlphaTest: { value: orig.alphaTest || (orig.transparent ? 0.5 : 0) },
      uSnapGrid: { value: P.snapGrid },
      uAffine: { value: P.affine },
      uLightDir: { value: lightDir },
      uAmbient: { value: P.ambient },
      uDiffuse: { value: P.diffuse },
      uBits: { value: P.colorBits },
      uDither: { value: P.dither },
      uView: { value: VIEW_IDS[P.view] ?? 0 }
    },
    side: orig.side === THREE.BackSide ? THREE.BackSide : (orig.side ?? THREE.FrontSide),
    transparent: false
  });
  return mat;
}

export default {
  name: 'ps1',
  description: DESCRIPTION,
  params: PARAMS,
  antialias: false,   // PS1 нужны жёсткие пиксели: оверлей отключит сглаживание, пока эффект включён

  init(ctx, values) {
    const { THREE, modelRoot } = ctx;
    P = { ...values };
    state = { swaps: [], mats: [], prevScale: ctx.getRenderScale(), lightDir: new THREE.Vector3() };
    ctx.setRenderScale(P.renderScale);

    const cache = new Map();
    modelRoot.traverse((obj) => {
      if (!obj.isMesh) return;
      const original = obj.material;
      const list = Array.isArray(original) ? original : [original];
      const replaced = list.map((m) => {
        if (m.isOutline) { m.visible = false; return m; }   // обводку MToon прячем
        if (!cache.has(m)) {
          const mat = makeMaterial(THREE, m, state.lightDir, obj);
          cache.set(m, mat);
          state.mats.push(mat);
        }
        return cache.get(m);
      });
      obj.material = Array.isArray(original) ? replaced : replaced[0];
      state.swaps.push({ obj, original, list });
    });
  },

  // вызывается при изменении параметров в редакторе
  setParams(values, ctx) {
    if (!state) return;
    const rebuild = values.textureSize !== P.textureSize || values.useVertexColors !== P.useVertexColors;
    P = { ...values };
    if (rebuild) {            // эти параметры требуют пересоздания материалов
      this.dispose(ctx);
      this.init(ctx, values);
      return;
    }
    ctx.setRenderScale(P.renderScale);
    for (const m of state.mats) {
      const u = m.uniforms;
      u.uSnapGrid.value = P.snapGrid;
      u.uAffine.value = P.affine;
      u.uAmbient.value = P.ambient;
      u.uDiffuse.value = P.diffuse;
      u.uBits.value = P.colorBits;
      u.uDither.value = P.dither;
      u.uView.value = VIEW_IDS[P.view] ?? 0;
    }
  },

  update(_dt, ctx) {
    if (!state) return;
    // направление света из сцены (в view-space, как ожидает шейдер)
    const { light, camera } = ctx;
    state.lightDir.copy(light.position).normalize().transformDirection(camera.matrixWorldInverse);
  },

  dispose(ctx) {
    if (!state) return;
    for (const { obj, original, list } of state.swaps) {
      obj.material = original;
      list.forEach((m) => { if (m.isOutline) m.visible = true; });
    }
    for (const m of state.mats) m.dispose();
    ctx.setRenderScale(state.prevScale);
    state = null;
  }
};
