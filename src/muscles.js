// Таблица humanoid-мышц Unity → повороты нормализованных костей VRM.
//
// Система координат — как у нормализованных костей three-vrm для VRM 1.0:
//   +X = левая сторона персонажа, +Y = вверх, +Z = вперёд; поза покоя = T-поза, повороты в осях мира.
// Для каждой мышцы:  угол = значение × (max, если значение ≥ 0, иначе −min), градусы;
// поворот = вокруг axis на этот угол. Знак «+» всегда в сторону второго слова названия
// («Front-Back»: + это Back, «Down-Up»: + это Up, «In-Out»: + это Out).
//
// ВНИМАНИЕ: диапазоны взяты из значений Unity по умолчанию, оси и знаки выведены анатомически
// и пока не проверены на реальных клипах. Подстраиваются через config.json: muscleFlip / muscleScale.

const X = [1, 0, 0], nX = [-1, 0, 0];
const Y = [0, 1, 0], nY = [0, -1, 0];
const Z = [0, 0, 1], nZ = [0, 0, -1];

export const MUSCLES = {};
// order: 0 — «размах» (swing), 2 — скручивание вдоль кости (применяется последним)
function add(name, bone, axis, min, max, extra = {}) {
  MUSCLES[name] = { name, bone, axis, min, max, order: 0, ...extra };
}
// Сгибатели (локоть, колено): направление «сгиба» определяется по данным клипа
function addBend(name, bone, axis, flexMax, extMax) {
  MUSCLES[name] = { name, bone, axis, flexMax, extMax, bend: true, order: 0 };
}

// --- позвоночник, шея, голова (кость направлена вверх) ---
for (const [unity, bone, lim] of [
  ['Spine', 'spine', 40], ['Chest', 'chest', 40], ['UpperChest', 'upperChest', 20]
]) {
  add(`${unity} Front-Back`, bone, nX, -lim, lim);
  add(`${unity} Left-Right`, bone, Z, -lim, lim, { order: 1 });
  add(`${unity} Twist Left-Right`, bone, nY, -lim, lim, { order: 2 });
}
for (const [unity, bone] of [['Neck', 'neck'], ['Head', 'head']]) {
  add(`${unity} Nod Down-Up`, bone, nX, -40, 40);
  add(`${unity} Tilt Left-Right`, bone, Z, -40, 40, { order: 1 });
  add(`${unity} Turn Left-Right`, bone, nY, -40, 40, { order: 2 });
}

// --- руки ---
// «Left» = +X (кость направлена вдоль +X), «Right» = −X; оси Y и Z зеркалятся, ось X — нет
for (const [side, sgn] of [['Left', 1], ['Right', -1]]) {
  const s = side.toLowerCase();
  const fz = sgn === 1 ? Z : nZ;   // вокруг Z: подъём руки вверх
  const fy = sgn === 1 ? Y : nY;   // вокруг Y: отведение назад
  const iy = sgn === 1 ? nY : Y;   // вокруг Y: сгиб вперёд (локоть, кисть)

  add(`${side} Shoulder Down-Up`, `${s}Shoulder`, fz, -15, 30);
  add(`${side} Shoulder Front-Back`, `${s}Shoulder`, fy, -15, 15, { order: 1 });

  add(`${side} Arm Down-Up`, `${s}UpperArm`, fz, -60, 100);
  add(`${side} Arm Front-Back`, `${s}UpperArm`, fy, -100, 100, { order: 1 });
  add(`${side} Arm Twist In-Out`, `${s}UpperArm`, nX, -90, 90, { order: 2 });

  addBend(`${side} Forearm Stretch`, `${s}LowerArm`, iy, 80, 5);
  add(`${side} Forearm Twist In-Out`, `${s}LowerArm`, nX, -90, 90, { order: 2 });

  add(`${side} Hand Down-Up`, `${s}Hand`, fz, -80, 80);
  add(`${side} Hand In-Out`, `${s}Hand`, iy, -40, 40, { order: 1 });

  // --- ноги (кость направлена вниз) ---
  const legOut = sgn === 1 ? Z : nZ;   // отведение: левая нога уходит к +X
  const legTwist = sgn === 1 ? Y : nY; // наружная ротация
  add(`${side} Upper Leg Front-Back`, `${s}UpperLeg`, X, -90, 50);
  add(`${side} Upper Leg In-Out`, `${s}UpperLeg`, legOut, -60, 60, { order: 1 });
  add(`${side} Upper Leg Twist In-Out`, `${s}UpperLeg`, legTwist, -60, 60, { order: 2 });
  addBend(`${side} Lower Leg Stretch`, `${s}LowerLeg`, X, 80, 5);
  add(`${side} Lower Leg Twist In-Out`, `${s}LowerLeg`, legTwist, -90, 90, { order: 2 });
  add(`${side} Foot Up-Down`, `${s}Foot`, X, -50, 50);
  add(`${side} Foot Twist In-Out`, `${s}Foot`, sgn === 1 ? Z : nZ, -30, 30, { order: 1 });
  add(`${side} Toes Up-Down`, `${s}Toes`, X, -50, 50);

  // --- пальцы: «1/2/3 Stretched» (+ = разгибание), «Spread» ---
  const ext = sgn === 1 ? Z : nZ;   // разгибание пальцев (кисть ладонью вниз: вверх)
  const hand = `${side}Hand`;
  const fingers = [
    ['Index', 'Index', +1], ['Middle', 'Middle', +1], ['Ring', 'Ring', -1], ['Little', 'Little', -1]
  ];
  for (const [uName, vName, spreadDir] of fingers) {
    const parts = ['Proximal', 'Intermediate', 'Distal'];
    parts.forEach((part, i) => {
      add(`${hand}.${uName}.${i + 1} Stretched`, `${s}${vName}${part}`, ext, i === 0 ? -50 : -45, i === 0 ? 50 : 45);
    });
    // Spread: указательный к большому пальцу (+Z), безымянный и мизинец к −Z
    const sp = (spreadDir * sgn === 1) ? nY : Y;
    add(`${hand}.${uName}.Spread`, `${s}${vName}Proximal`, sp, -20, 20, { order: 1 });
  }
  const thumb = [['Metacarpal', 1, -20, 20], ['Proximal', 2, -40, 35], ['Distal', 3, -40, 35]];
  for (const [part, i, mn, mx] of thumb) {
    add(`${hand}.Thumb.${i} Stretched`, `${s}Thumb${part}`, nX, mn, mx);
  }
  add(`${hand}.Thumb.Spread`, `${s}ThumbMetacarpal`, sgn === 1 ? Y : nY, -25, 25, { order: 1 });
}

export const ROOT_ATTR = /^Root[TQ]\.[xyzw]$/;

// Похож ли набор float-кривых на humanoid-клип
export function looksHumanoid(attributes) {
  return attributes.some((a) => MUSCLES[a] || ROOT_ATTR.test(a));
}
