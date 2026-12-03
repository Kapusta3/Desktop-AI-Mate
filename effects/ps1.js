// Эффект PS1: низкое разрешение, vertex snapping, affine-текстуры, gouraud-свет,
// квантование цвета и дизеринг. Подменяет материалы модели на свой шейдер.

const OPTIONS = {
  renderScale: 1,     // доля от размера окна (0.25 = очень пикселько, 1 = без пикселизации)
  snapGrid: 150,        // сетка привязки вершин по экрану (меньше = сильнее «дрожание»)
  affine: 0.6,          // 0 = нормальные UV, 1 = полный PS1-affine (текстуры «плывут»)
  colorBits: 6,         // бит на канал (у PS1 5)
  dither: 1.0,          // сила дизеринга
  textureSize: 256,     // ужать текстуры до этого размера (0 = не трогать)
  ambient: 0.55,
  diffuse: 0.55,
  useVertexColors: false, // включай только если модель красится вершинами
  debug: true,          // печатать данные о материалах (идут в терминал, где запущен npm start)
  view: 'final'         // диагностика: 'final' | 'albedo' | 'uv' | 'light' | 'vcolor' | 'flat'
};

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
  const tex = base ? shrinkTexture(THREE, base, OPTIONS.textureSize) : null;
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
  if (OPTIONS.debug) {
    console.log('[ps1] material', orig.name, JSON.stringify({
      type: orig.type, hasMap: !!base, hasUV, vertexColors: hasVC,
      color: color.getHexString(), alphaTest: orig.alphaTest, transparent: orig.transparent
    }));
  }
  const mat = new THREE.ShaderMaterial({
    vertexColors: hasVC && OPTIONS.useVertexColors,
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms: {
      uMap: { value: tex ?? white },
      uColor: { value: new THREE.Vector3(color.r, color.g, color.b) },
      uAlphaTest: { value: orig.alphaTest || (orig.transparent ? 0.5 : 0) },
      uSnapGrid: { value: OPTIONS.snapGrid },
      uAffine: { value: OPTIONS.affine },
      uLightDir: { value: lightDir },
      uAmbient: { value: OPTIONS.ambient },
      uDiffuse: { value: OPTIONS.diffuse },
      uBits: { value: OPTIONS.colorBits },
      uDither: { value: OPTIONS.dither },
      uView: { value: VIEW_IDS[OPTIONS.view] ?? 0 }
    },
    side: orig.side === THREE.BackSide ? THREE.BackSide : (orig.side ?? THREE.FrontSide),
    transparent: false
  });
  return mat;
}

export default {
  name: 'ps1',

  init(ctx) {
    const { THREE, vrm, light } = ctx;
    state = { swaps: [], prevScale: ctx.getRenderScale(), lightDir: new THREE.Vector3() };
    ctx.setRenderScale(OPTIONS.renderScale);

    const cache = new Map();
    vrm?.scene.traverse((obj) => {
      if (!obj.isMesh) return;
      const original = obj.material;
      const list = Array.isArray(original) ? original : [original];
      const replaced = list.map((m) => {
        if (m.isOutline) { m.visible = false; return m; }   // обводку MToon прячем
        if (!cache.has(m)) cache.set(m, makeMaterial(THREE, m, state.lightDir, obj));
        return cache.get(m);
      });
      obj.material = Array.isArray(original) ? replaced : replaced[0];
      state.swaps.push({ obj, original, list });
    });
  },

  update(_dt, ctx) {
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
    ctx.setRenderScale(state.prevScale);
    state = null;
  }
};
