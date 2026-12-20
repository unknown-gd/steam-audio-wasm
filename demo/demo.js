import * as THREE from 'three';
import { PointerLockControls } from 'three/addons/controls/PointerLockControls.js';
import {
  MaterialInfo,
  materialIdFromBands,
  formatMaterialBands,
  paramsOcclusion,
  PARAM_HEADER,
} from '../js/steam-audio.js';

const FRAME = 128; // AudioWorklet render quantum
const REFLECTION_DURATION = 2.0; // s — marble rooms ring longer than 1 s

/**
 * "Game feel" tuning for this large map. The library defaults are physically neutral;
 * these floors and boosts keep far / occluded sources audible.
 */
const TUNING = {
  normalizeDistance: true,
  reverbTimeMax: REFLECTION_DURATION,
  minDistance: 5, // gentler inverse-distance (room-scale reference)
  occlusionRadius: 0.4,
  distanceFloor: 0.18, // far wings stay audible
  airFloorLow: 0.55,
  airFloorMid: 0.4,
  airFloorHigh: 0.28,
  transmissionFloor: 1e-4, // don't floor transmission: sealed walls must be able to kill sound
  freqIndependentTransmission: true, // muffled, not silent, when occluded
  reflectionsFollowDistance: true,
  reflectionsDistanceFloor: 0.22,
  occludedWetBoost: 1.35, // bounced energy replaces the missing direct path
  reverbTimeFloor: 0.35,
};
const H = 6.2; // tall vaults
const T = 0.5; // massive wall thickness
const DOOR_W = 2.6;
const DOOR_H = 3.4;
const EYE_Y = 1.7;
const RISE = 3;
const RUN = 8;
const ramps = [13, 37];
function elevation(z) {
  return ramps.reduce((height, start) =>
    height + RISE * Math.min(1, Math.max(0, (Math.abs(z) - start) / RUN)), 0);
}

const statusEl = document.getElementById('status');
const statsEl = document.getElementById('stats');
const startBtn = document.getElementById('start');
const canvas = document.getElementById('view');

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x12141a);
scene.fog = new THREE.Fog(0x12141a, 38, 110);

const camera = new THREE.PerspectiveCamera(68, innerWidth / innerHeight, 0.08, 160);
camera.position.set(0, EYE_Y, 6);

const hemi = new THREE.HemisphereLight(0xc9d6e2, 0x3a3228, 2.1);
scene.add(hemi);
const sun = new THREE.DirectionalLight(0xfff2dd, 1.05);
sun.position.set(18, 28, 10);
scene.add(sun);

function boxMesh(min, max, color, opacity = 1, surface) {
  const size = new THREE.Vector3().subVectors(max, min);
  const center = new THREE.Vector3().addVectors(min, max).multiplyScalar(0.5);
  const geo = new THREE.BoxGeometry(size.x, size.y, size.z);
  const mat = surface ?? new THREE.MeshStandardMaterial({
    color,
    roughness: 0.85,
    metalness: 0.05,
    transparent: opacity < 1,
    opacity,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.copy(center);
  return mesh;
}

// Each occupied cell owns its floor, ceiling and emitter. Shared edges get
// one doorway, so collision, simulation and navigation use the same openings.
const layout = [
  [null, 'Relay', 'Terminal', 'Switchyard', null],
  ['Archive', 'Foundry', 'South court', 'Glasshouse', 'Observatory'],
  ['Studio', 'West vault', 'Grand hall', 'East wing', 'Ballroom'],
  ['Depot', 'Cloister', 'North nave', 'Forum', 'Chapel'],
  [null, 'Atrium', 'Club', 'Gallery', null],
];
const finishes = [
  ['carpet', 'plaster', 0x324952, 0x55ffcc],
  ['wood', 'plaster', 0x604639, 0xffab68],
  ['marble', 'marble', 0x69768d, 0x85bcff],
  ['glass', 'marble', 0x615572, 0xff8fbd],
];
const rooms = [];
const interiorWalls = [];
const perimeter = [];
for (const [row, cells] of layout.entries()) {
  for (const [col, name] of cells.entries()) {
    if (!name) continue;
    const x = (col - 2) * 24;
    const z = (row - 2) * 24;
    const style = ['Grand hall', 'West vault'].includes(name) ? 0 :
      ['North nave', 'East wing'].includes(name) ? 2 : (row + 2 * col + 2) % 4;
    const [floorMat, ceilMat, floor, accent] = finishes[style];
    rooms.push({ name, x, z, style, floorMat, ceilMat, floor, accent, reflective: style >= 2,
      min: [x - 12, z - 12], max: [x + 12, z + 12] });
    for (const [dx, dz] of [[1,0], [0,1], [-1,0], [0,-1]]) {
      const mx = x + dx * 12, mz = z + dz * 12;
      const a = [mx - Math.abs(dz) * 12, mz - Math.abs(dx) * 12];
      const b = [mx + Math.abs(dz) * 12, mz + Math.abs(dx) * 12];
      if (!layout[row + dz]?.[col + dx]) perimeter.push([...a, ...b]);
      else if (dx + dz > 0) interiorWalls.push({ a, b, axis: dx ? 'z' : 'x' });
    }
  }
}

/** Room AABB containing (x,z), or null if outside the complex. */
function roomAt(x, z) {
  return rooms.find(
    (r) => x >= r.min[0] && x <= r.max[0] && z >= r.min[1] && z <= r.max[1],
  ) ?? null;
}

const acousticBoxes = [];
/** Solid XZ AABBs the player cannot walk through (doors omitted; lintels ignored). */
const colliders = [];
const PLAYER_R = 0.38;

function resolveMaterial(materialOrId) {
  if (typeof materialOrId === 'string') {
    const info = MaterialInfo[materialOrId];
    if (!info) throw new Error(`Unknown material: ${materialOrId}`);
    return { id: materialOrId, bands: info.bands, info };
  }
  const id = materialIdFromBands(materialOrId) ?? 'custom';
  return {
    id,
    bands: materialOrId,
    info: MaterialInfo[id] ?? { name: 'Custom', bands: materialOrId, note: '' },
  };
}

function normalizeAABB(min, max) {
  return {
    min: [
      Math.min(min[0], max[0]),
      Math.min(min[1], max[1]),
      Math.min(min[2], max[2]),
    ],
    max: [
      Math.max(min[0], max[0]),
      Math.max(min[1], max[1]),
      Math.max(min[2], max[2]),
    ],
  };
}

/**
 * @param {number[]} min
 * @param {number[]} max
 * @param {number} color
 * @param {string|number[]} materialOrId
 * @param {boolean} inward
 * @param {number} [opacity]
 * @param {boolean} [collide]
 * @param {string} [kind]
 */
function addVisualAndAcoustic(
  min,
  max,
  color,
  materialOrId,
  inward,
  opacity = 1,
  collide = false,
  kind = 'surface',
  accent,
) {
  // Walls span both landings. Door openings and their lintels sit on flat ground.
  if (kind !== 'floor' && kind !== 'ramp') {
    const low = Math.min(elevation(min[2]), elevation(max[2]));
    const high = Math.max(elevation(min[2]), elevation(max[2]));
    min = [min[0], min[1] + (kind === 'ceiling' ? high : low), min[2]];
    max = [max[0], max[1] + high, max[2]];
  }
  const mat = resolveMaterial(materialOrId);
  const aabb = normalizeAABB(min, max);
  // Degenerate / paper-thin boxes break raytracing and Steam Audio meshes
  const eps = 1e-4;
  for (let i = 0; i < 3; i++) {
    if (aabb.max[i] - aabb.min[i] < eps) {
      aabb.max[i] = aabb.min[i] + eps;
    }
  }
  if (kind !== 'ramp') scene.add(boxMesh(
    new THREE.Vector3(...aabb.min),
    new THREE.Vector3(...aabb.max),
    color,
    opacity,
    accent ? panel(kind, color, accent) : undefined,
  ));
  acousticBoxes.push({
    min: aabb.min,
    max: aabb.max,
    material: mat.bands,
    materialId: mat.id,
    materialName: mat.info.name,
    inward,
    kind,
  });
  if (collide) {
    colliders.push({
      minX: aabb.min[0],
      maxX: aabb.max[0],
      minZ: aabb.min[2],
      maxZ: aabb.max[2],
    });
  }
}

/** @param {number} [extend] lengthen both ends (closes the notch at perimeter corners) */
function addWallSegment(x0, z0, x1, z1, color, materialOrId, extend = 0) {
  let min;
  let max;
  if (Math.abs(x1 - x0) < 1e-6) {
    min = [x0 - T / 2, 0, Math.min(z0, z1) - extend];
    max = [x0 + T / 2, H, Math.max(z0, z1) + extend];
  } else if (Math.abs(z1 - z0) < 1e-6) {
    min = [Math.min(x0, x1) - extend, 0, z0 - T / 2];
    max = [Math.max(x0, x1) + extend, H, z0 + T / 2];
  } else {
    // Diagonal segments not supported — axis-align by thickening both
    min = [Math.min(x0, x1) - T / 2, 0, Math.min(z0, z1) - T / 2];
    max = [Math.max(x0, x1) + T / 2, H, Math.max(z0, z1) + T / 2];
  }
  addVisualAndAcoustic(min, max, color, materialOrId, false, 1, true, 'wall');
}

/** Full-height or partial solid partition (blocks walking + audio). */
function addPartition(min, max, color, materialOrId, opacity = 1) {
  addVisualAndAcoustic(min, max, color, materialOrId, false, opacity, true, 'partition');
}

function addDoorWall(x0, z0, x1, z1, axis, color, materialOrId, doorAt = 0.5) {
  // Split wall into two segments leaving a doorway; lintel above (no collide).
  if (axis === 'z') {
    const x = x0;
    const zMin = Math.min(z0, z1);
    const zMax = Math.max(z0, z1);
    const mid = zMin + (zMax - zMin) * doorAt;
    const gap0 = mid - DOOR_W / 2;
    const gap1 = mid + DOOR_W / 2;
    if (gap0 > zMin + 0.05) addWallSegment(x, zMin, x, gap0, color, materialOrId);
    if (gap1 < zMax - 0.05) addWallSegment(x, gap1, x, zMax, color, materialOrId);
    addVisualAndAcoustic(
      [x - T / 2, DOOR_H, gap0],
      [x + T / 2, H, gap1],
      color,
      materialOrId,
      false,
      1,
      false,
      'lintel',
    );
  } else {
    const z = z0;
    const xMin = Math.min(x0, x1);
    const xMax = Math.max(x0, x1);
    const mid = xMin + (xMax - xMin) * doorAt;
    const gap0 = mid - DOOR_W / 2;
    const gap1 = mid + DOOR_W / 2;
    if (gap0 > xMin + 0.05) addWallSegment(xMin, z, gap0, z, color, materialOrId);
    if (gap1 < xMax - 0.05) addWallSegment(gap1, z, xMax, z, color, materialOrId);
    addVisualAndAcoustic(
      [gap0, DOOR_H, z - T / 2],
      [gap1, H, z + T / 2],
      color,
      materialOrId,
      false,
      1,
      false,
      'lintel',
    );
  }
}

/** Ray vs AABB (slab). Returns { t, normal } or null. */
function raycastBox(origin, dir, boxMin, boxMax) {
  let tmin = 0;
  let tmax = Infinity;
  let hitAxis = 0;
  let hitSign = 1;
  for (let i = 0; i < 3; i++) {
    const o = origin.getComponent(i);
    const d = dir.getComponent(i);
    const minB = boxMin[i];
    const maxB = boxMax[i];
    if (Math.abs(d) < 1e-8) {
      if (o < minB || o > maxB) return null;
      continue;
    }
    let t1 = (minB - o) / d;
    let t2 = (maxB - o) / d;
    let sign = -1;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
      sign = 1;
    } else {
      sign = -1;
    }
    if (t1 > tmin) {
      tmin = t1;
      hitAxis = i;
      hitSign = sign;
    }
    tmax = Math.min(tmax, t2);
    if (tmin > tmax) return null;
  }
  // Ignore hits at/behind the eye (inside-volume or grazing)
  if (!(tmin > 1e-3) || !Number.isFinite(tmin)) return null;
  const normal = [0, 0, 0];
  normal[hitAxis] = hitSign;
  return { t: tmin, normal };
}

function aimPick(origin, dir) {
  let best = null;
  for (const box of acousticBoxes) {
    const hit = raycastBox(origin, dir, box.min, box.max);
    if (!hit) continue;
    if (!best || hit.t < best.t) {
      best = { ...hit, box };
    }
  }
  if (!best) return null;
  const point = origin.clone().addScaledVector(dir, best.t);
  // Flip normal to face the ray (outward from surface toward viewer)
  const n = new THREE.Vector3(...best.normal);
  if (n.dot(dir) > 0) n.negate();
  return {
    distance: best.t,
    point,
    normal: n,
    materialId: best.box.materialId,
    materialName: best.box.materialName,
    bands: best.box.material,
    kind: best.box.kind,
    inward: best.box.inward,
  };
}

function hitsCollider(x, z) {
  const r2 = PLAYER_R * PLAYER_R;
  for (const c of colliders) {
    const cx = Math.max(c.minX, Math.min(x, c.maxX));
    const cz = Math.max(c.minZ, Math.min(z, c.maxZ));
    const dx = x - cx;
    const dz = z - cz;
    if (dx * dx + dz * dz < r2) return true;
  }
  return false;
}

let verticalSpeed = 0;
let grounded = true;
function moveListener(dx, dz, dt) {
  const p = controls.object.position;
  const nx = p.x + dx;
  const nz = p.z + dz;
  // Axis-separated so you can slide along walls
  if (!hitsCollider(nx, p.z)) p.x = nx;
  if (!hitsCollider(p.x, nz)) p.z = nz;
  verticalSpeed -= 20 * dt;
  const ground = EYE_Y + elevation(p.z);
  p.y = grounded ? ground : Math.max(ground, p.y + verticalSpeed * dt);
  grounded = p.y === ground;
  if (grounded) verticalSpeed = 0;
}

const CONCRETE_COLOR = 0x6e716c;
const WOOD_COLOR = 0x6b4f35;

function addColumn(x, z, half = 0.85, mat = 'concrete', color = CONCRETE_COLOR) {
  addPartition([x - half, 0, z - half], [x + half, H, z + half], color, mat);
}

function addButtress(min, max, mat = 'concrete', color = CONCRETE_COLOR) {
  addPartition(min, max, color, mat, 0.96);
}

// Bake the lighting strips and tile seams once per finish. A real-time
// light for every stage would also shade every room behind closed walls.
const panels = new Map();
function panel(kind, color, accent) {
  const key = [kind, color, accent].join();
  if (panels.has(key)) return panels.get(key);
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  const g = c.getContext('2d');
  const tint = '#' + accent.toString(16);
  g.fillStyle = '#' + color.toString(16).padStart(6, '0');
  g.fillRect(0, 0, 512, 512);
  const shade = g.createRadialGradient(256, 256, 25, 256, 256, 320);
  shade.addColorStop(0, tint + '28');
  shade.addColorStop(1, '#040812be');
  g.fillStyle = shade;
  g.fillRect(0, 0, 512, 512);
  g.fillStyle = '#070e1955';
  for (let i = 0; i < 512; i += 32) {
    g.fillRect(i, 0, 1, 512);
    g.fillRect(0, i, 512, 1);
  }
  g.shadowColor = tint;
  g.shadowBlur = 14;
  g.fillStyle = kind === 'ceiling' ? '#eaffff' : tint + '88';
  for (let i = 0; i < 4; i++) {
    if (kind === 'ceiling') {
      g.fillRect(110, 108, 292, 5);
      g.fillRect(220, 22, 72, 4);
    } else {
      g.fillRect(208, 0, 2, 208);
      g.fillRect(302, 0, 2, 208);
    }
    g.translate(512, 0);
    g.rotate(Math.PI / 2);
  }
  if (kind.startsWith('ramp')) {
    if (kind === 'ramp-south') {
      g.translate(512, 512);
      g.rotate(Math.PI);
    }
    g.strokeStyle = '#eaffff';
    g.lineWidth = 6;
    for (const x of [88, 256, 424]) {
      for (let y = 55; y < 475; y += 84) {
        g.beginPath();
        g.moveTo(x - 15, y + 22);
        g.lineTo(x, y);
        g.lineTo(x + 15, y + 22);
        g.stroke();
      }
    }
  }
  const map = new THREE.CanvasTexture(c);
  map.colorSpace = THREE.SRGBColorSpace;
  const material = new THREE.MeshBasicMaterial({ map });
  panels.set(key, material);
  return material;
}


const FLOOR_Y = 0.12;
const CEIL_T = 0.14;
function addFloor(r, from, to) {
  const y = elevation(from);
  const rise = elevation(to) - y;
  if (!rise) {
    addVisualAndAcoustic([r.min[0], y, from], [r.max[0], y + FLOOR_Y, to],
      r.floor, r.floorMat, true, 1, false, 'floor', r.accent);
    return;
  }
  // Smooth walking surface, with a stepped approximation for the box-only simulator.
  const length = Math.hypot(RUN, rise);
  const slope = new THREE.Mesh(new THREE.BoxGeometry(24, FLOOR_Y, length),
    panel(rise > 0 ? 'ramp-south' : 'ramp-north', r.floor, r.accent));
  slope.rotation.x = -Math.atan2(rise, RUN);
  // Align the top face exactly with the edges of the two flat landings.
  slope.position.set(r.x, y + rise / 2 + FLOOR_Y * (1 - RUN / (2 * length)),
    (from + to) / 2 + FLOOR_Y * rise / (2 * length));
  scene.add(slope);
  const steps = 16;
  for (let i = 0; i < steps; i++) {
    const z = from + i * RUN / steps;
    const top = elevation(z + RUN / steps / 2) + FLOOR_Y;
    addVisualAndAcoustic([r.min[0], Math.min(y, y + rise), z],
      [r.max[0], top, z + RUN / steps], r.floor, r.floorMat, true, 1, false, 'ramp');
  }
}

for (const r of rooms) {
  if (r.z === 0) addFloor(r, -12, 12);
  else {
    const start = ramps[Math.abs(r.z) / 24 - 1];
    const from = r.z > 0 ? start : -start - RUN;
    addFloor(r, r.min[1], from);
    addFloor(r, from, from + RUN);
    addFloor(r, from + RUN, r.max[1]);
  }
  addVisualAndAcoustic(
    [r.min[0], H - CEIL_T, r.min[1]],
    [r.max[0], H, r.max[1]],
    r.reflective ? 0x3a4250 : 0x2a2e38,
    r.ceilMat ?? 'plaster',
    true,
    1,
    false,
    'ceiling', r.accent,
  );
}

const SHELL_COLOR = 0x495568;
for (const [x0, z0, x1, z1] of perimeter) {
  addWallSegment(x0, z0, x1, z1, SHELL_COLOR, 'shell', T / 2);
}

for (const w of interiorWalls) {
  const x = (w.a[0] + w.b[0]) / 2;
  const z = (w.a[1] + w.b[1]) / 2;
  const width = w.axis === 'x' ? DOOR_W : T + 0.06;
  const depth = w.axis === 'z' ? DOOR_W : T + 0.06;
  const strip = new THREE.Mesh(new THREE.BoxGeometry(width, 0.11, depth),
    new THREE.MeshBasicMaterial({ color: 0xffdb99 }));
  strip.position.set(x, elevation(z) + DOOR_H + 0.12, z);
  scene.add(strip);
  addDoorWall(w.a[0], w.a[1], w.b[0], w.b[1], w.axis, SHELL_COLOR, 'shell', w.doorAt ?? 0.5);
}

// Hall / west structure
for (const [cx, cz] of [[-5, -5], [5, -5], [-5, 5], [5, 5]]) {
  addColumn(cx, cz, 1.0);
}
addColumn(-30, -7, 0.9);
addColumn(-30, 7, 0.9);
addButtress([-11.2, 0, 8], [-10.2, 4.5, 11.2], 'concrete', CONCRETE_COLOR);
addButtress([10.2, 0, -11.2], [11.2, 4.5, -8], 'concrete', CONCRETE_COLOR);

/**
 * Inner test walls — hide behind for occlusion, walk around for reflections.
 * Gaps left so rooms stay traversable; sources sit on the far side of each baffle.
 * Use `occluder` (not marble): marble tx≈0 made the east wing sound dead from the door.
 */
const OCC_H = 3.6; // tall enough to fully hide behind
const OCC_COLOR = 0x7a756c;

// West vault: baffle between hall door (x=-12) and music
addPartition([-21.2, 0, -6], [-20.5, OCC_H, 6], WOOD_COLOR, 'occluder');
addPartition([-32, 0, 3.5], [-22, 2.8, 4.1], WOOD_COLOR, 'wood'); // side reflector

// East wing: split baffle with a walk-around gap (z±) so door→piano isn't a solid mute wall
addPartition([20.5, 0, -9], [21.2, OCC_H, -2.2], OCC_COLOR, 'occluder');
addPartition([20.5, 0, 2.2], [21.2, OCC_H, 9], OCC_COLOR, 'occluder');
addPartition([26, 0, -8], [33, 3.2, -7.3], 0xb0c0d0, 'glass');

// North nave (reflective): cross baffle south of source — side gap to walk around
addPartition([-9, 0, 19.5], [-2.2, OCC_H, 20.2], OCC_COLOR, 'occluder');
addPartition([2.2, 0, 19.5], [9, OCC_H, 20.2], OCC_COLOR, 'occluder');
addPartition([-8, 0, 26], [-7.3, OCC_H, 33], OCC_COLOR, 'occluder');

// South court (reflective): cross baffle north of source
addPartition([-9, 0, -20.2], [-2.2, OCC_H, -19.5], 0xb0c0d0, 'glass');
addPartition([2.2, 0, -20.2], [9, OCC_H, -19.5], 0xb0c0d0, 'glass');
addPartition([7.3, 0, -28], [8, OCC_H, -21], OCC_COLOR, 'occluder');

const stages = {
  'Grand hall': [0, -4],
  'West vault': [-4, 0],
  'East wing': [6, 0],
  'North nave': [0, 6],
  'South court': [0, -2],
  Terminal: [3, -6],
  Club: [-3, 6],
};
const sourceDefs = rooms.map(({ name, x, z, style, accent }) => {
  if (Math.abs(x) + Math.abs(z) > 24) {
    // Alternate aisles, colonnades and wraparound paths.
    for (const side of [-1, 1]) {
      if (style === 0) {
        addPartition([x + side * 5, 0, z - 8], [x + side * 5 + 0.6, 4, z + 8], WOOD_COLOR, 'wood');
      } else if (style === 1) {
        for (const offset of [-7, -3, 3, 7]) addColumn(x + side * 6, z + offset, 0.8);
      } else if (style === 2) {
        addPartition([x - 9, 0, z + side * 4], [x - 2, 5, z + side * 4 + 0.5], OCC_COLOR, 'occluder');
        addColumn(x + 7, z + side * 5, 1.5);
      } else {
        addPartition([x - 8, 0, z + side * 3], [x + 8, 3, z + side * 3 + 0.4], 0x84bccc, 'glass', 0.45);
      }
    }
  }
  const [dx, dz] = stages[name] ?? [3, 7];
  return { name: '', pos: [x + dx, elevation(z + dz) + 1.5, z + dz], color: accent, room: name };
});

const movingId = sourceDefs.findIndex(s => s.room === 'Grand hall');
const trolley = new THREE.Group();
scene.add(trolley);
sourceDefs.forEach((s, i) => {
  const m = new THREE.Mesh(
    new THREE.SphereGeometry(0.28, 24, 16),
    new THREE.MeshStandardMaterial({ color: s.color, emissive: s.color, emissiveIntensity: 0.55 }),
  );
  m.position.set(...s.pos);
  const parent = i === movingId ? trolley : scene;
  parent.add(m);
  const stand = boxMesh(new THREE.Vector3(-0.45, 0.12, -0.45),
    new THREE.Vector3(0.45, 1.08, 0.45), 0x151925);
  stand.position.y += elevation(s.pos[2]);
  stand.position.x = s.pos[0];
  stand.position.z = s.pos[2];
  parent.add(stand);
});

// Room labels
for (const r of rooms) {
  const cx = (r.min[0] + r.max[0]) / 2;
  const cz = (r.min[1] + r.max[1]) / 2;
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 96;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, 512, 96);
  ctx.font = '42px IBM Plex Sans, sans-serif';
  ctx.fillStyle = '#c8c2b6';
  ctx.textAlign = 'center';
  ctx.fillText(r.reflective ? `${r.name} · reflective` : r.name, 256, 58);
  const tex = new THREE.CanvasTexture(c);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
  sprite.position.set(cx, elevation(cz) + 4.4, cz);
  sprite.scale.set(5, 0.94, 1);
  scene.add(sprite);
}

const controls = new PointerLockControls(camera, document.body);
scene.add(controls.object);

// Physical key codes, so WASD works on AZERTY / Dvorak etc.
const KEY_CODES = { ShiftLeft: 'shift', KeyW: 'w', KeyA: 'a', KeyS: 's', KeyD: 'd' };
const keys = { w: false, a: false, s: false, d: false };
addEventListener('keydown', (e) => {
  if (e.code === 'Space' && controls.isLocked && grounded && !e.repeat) {
    verticalSpeed = 7;
    grounded = false;
  }
  const k = KEY_CODES[e.code];
  if (k) keys[k] = true;
});
addEventListener('keyup', (e) => {
  const k = KEY_CODES[e.code];
  if (k) keys[k] = false;
});
addEventListener('blur', () => {
  for (const k in keys) keys[k] = false;
});
addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

startBtn.addEventListener('click', () => {
  // Create/resume the AudioContext inside the click (user activation), not in the
  // async pointer-lock event.
  startAudio().catch((e) => {
    console.error(e);
    statusEl.textContent = `Audio failed: ${e.message || e}`;
  });
  controls.lock();
});
controls.addEventListener('lock', () => {
  startBtn.hidden = true;
});
controls.addEventListener('unlock', () => {
  startBtn.hidden = false;
});

async function musicPool() {
  try {
    const response = await fetch('./pool.json');
    if (response.ok) return await response.json();
  } catch {
    // Static hosting without the demo server uses bundled samples.
  }
  return [];
}

function roomPlayer(source, index, song) {
  const fallback = ['piano.mp3', 'organ.mp3', 'metronome.mp3'][index % 3];
  const audio = new Audio();
  audio.preload = 'none';
  audio.loop = true;
  audioCtx.createMediaElementSource(audio).connect(rendererNode, 0, index);
  let active = false;
  let pauseTimer;
  function play() {
    audio.play().catch(error => {
      if (error.name !== 'AbortError') console.warn('Playback failed', source.name, error);
    });
  }
  function useSample() {
    audio.onerror = null;
    source.name = fallback;
    audio.src = './samples/' + fallback;
    if (active) play();
  }
  if (song) {
    source.name = song.name;
    audio.onerror = useSample;
    audio.src = song.url;
  } else useSample();

  return audible => {
    if (active === audible) return;
    active = audible;
    clearTimeout(pauseTimer);
    if (active) play();
    else pauseTimer = setTimeout(() => audio.pause(), 120); // let the worklet fade finish
  };
}

let players = [];

const WASM_URL = new URL('../dist/steam_audio.wasm', import.meta.url);
/** Compiled once on the main thread, then shared with the worker and the worklet. */
let wasmModulePromise = null;
function compileWasm() {
  wasmModulePromise ??= (async () => {
    try {
      return await WebAssembly.compileStreaming(fetch(WASM_URL));
    } catch {
      // Wrong MIME type from the dev server, etc.
      const res = await fetch(WASM_URL);
      if (!res.ok) throw new Error(`Failed to fetch steam_audio.wasm (${res.status})`);
      return WebAssembly.compile(await res.arrayBuffer());
    }
  })();
  wasmModulePromise.catch(() => {
    wasmModulePromise = null;
  });
  return wasmModulePromise;
}

let audioCtx = null;
let simWorker = null;
let rendererNode = null;
/** Latest exportParams() packet from the worker (HUD only). */
let lastParams = null;
let startPromise = null;
let lastActiveKey = '';
const listenerPose = { pos: [0, EYE_Y, 6], ahead: [0, 0, -1], up: [0, 1, 0] };

function validateGeometry() {
  const counts = {};
  let bad = 0;
  for (const b of acousticBoxes) {
    counts[b.materialId] = (counts[b.materialId] ?? 0) + 1;
    for (let i = 0; i < 3; i++) {
      if (!(b.max[i] > b.min[i])) bad++;
    }
    if (!b.material || b.material.length !== 7) bad++;
  }
  if (bad) console.warn(`geometry: ${bad} invalid box field(s)`);
  if (hitsCollider(0, 6)) console.warn('geometry: spawn point blocked by collider');
  for (const s of sourceDefs) {
    if (hitsCollider(s.pos[0], s.pos[2])) {
      console.warn(`geometry: source "${s.name}" inside collider at`, s.pos);
    }
  }
  console.info('geometry materials', counts, `surfaces=${acousticBoxes.length} colliders=${colliders.length}`);
  return counts;
}

function boot() {
  statusEl.textContent = 'Loading Steam Audio WASM…';
  const matCounts = validateGeometry();
  compileWasm().then(
    () => {
      statusEl.textContent =
        `Steam Audio WASM ready · ${acousticBoxes.length} surfaces · shell×${matCounts.shell ?? 0}`;
      startBtn.hidden = false;
    },
    (e) => {
      console.error(e);
      statusEl.textContent = `Failed: ${e.message || e}`;
    },
  );
}

function waitForReady(target, label) {
  return new Promise((resolve, reject) => {
    const onMessage = (ev) => {
      if (ev.data?.type === 'ready') resolve(ev.data);
      else if (ev.data?.type === 'error') reject(new Error(`${label}: ${ev.data.message}`));
    };
    target.addEventListener('message', onMessage);
    if (target.start) target.start();
  });
}

// Each room has one emitter. Blend only through a shared doorway, with
// equal levels at its center. Steam Audio still traces the actual baffles.
let levels = [];
function sendActiveSources() {
  const [x, , z] = listenerPose.pos;
  const room = roomAt(x, z);
  if (!room) return;
  const gains = rooms.map(other => {
    if (Math.abs(other.x - room.x) + Math.abs(other.z - room.z) !== 24) return 0;
    const distance = Math.hypot(x - (room.x + other.x) / 2, z - (room.z + other.z) / 2);
    return Math.max(0, 1 - distance / 8) * 0.5;
  });
  gains[rooms.indexOf(room)] = 1 - Math.max(...gains);
  if (gains.every((g, i) => g === levels[i])) return;
  levels = gains;
  const active = gains.map(Boolean);
  const key = active.join();
  if (key !== lastActiveKey) {
    lastActiveKey = key;
    players.forEach((setActive, i) => setActive(active[i]));
    simWorker.postMessage({ type: 'active', active });
  }
  rendererNode.port.postMessage({ type: 'levels', gains });
}

/** Idempotent: concurrent clicks share one start. */
function startAudio() {
  if (startPromise) return startPromise;
  if (typeof AudioWorkletNode !== 'function') {
    return Promise.reject(new Error('AudioWorklet unavailable (needs a secure context: https or localhost)'));
  }
  // Synchronous part runs inside the click handler → allowed to start audio.
  audioCtx ??= new AudioContext({ latencyHint: 'interactive' });
  const resumed = audioCtx.resume();

  startPromise = (async () => {
    await resumed;
    const sampleRate = audioCtx.sampleRate; // DSP runs at the device rate; no pitch shift
    statusEl.textContent = 'Loading music pool…';
    const [wasmModule, pool] = await Promise.all([compileWasm(), musicPool()]);

    await audioCtx.audioWorklet.addModule(new URL('./worklet.js', import.meta.url));
    rendererNode = new AudioWorkletNode(audioCtx, 'steam-audio-renderer', {
      numberOfInputs: sourceDefs.length,
      channelCount: 1,
      channelCountMode: 'explicit',
      outputChannelCount: [2],
      processorOptions: {
        wasmModule,
        frameSize: FRAME,
        numSources: sourceDefs.length,
        reflectionDuration: REFLECTION_DURATION,
        tuning: TUNING,
      },
    });
    const rendererReady = waitForReady(rendererNode.port, 'renderer');

    simWorker = new Worker(new URL('./sim-worker.js', import.meta.url), { type: 'module' });
    const simReady = waitForReady(simWorker, 'simulation');
    simWorker.addEventListener('message', (ev) => {
      if (ev.data.type === 'params') lastParams = ev.data.packet;
      else if (ev.data.type === 'error') statusEl.textContent = `Simulation error: ${ev.data.message}`;
    });
    simWorker.addEventListener('error', (ev) => {
      statusEl.textContent = `Simulation worker failed: ${ev.message}`;
    });

    // Worker → worklet parameter channel (bypasses the main thread entirely).
    const { port1, port2 } = new MessageChannel();
    rendererNode.port.postMessage({ type: 'paramsPort', port: port2 }, [port2]);
    simWorker.postMessage({
      type: 'init',
      wasmModule,
      port: port1,
      sampleRate,
      frameSize: FRAME,
      reflectionDuration: REFLECTION_DURATION,
      tuning: TUNING,
      boxes: acousticBoxes.map((b) => ({ min: b.min, max: b.max, material: b.material, inward: b.inward })),
      sources: sourceDefs.map((d) => d.pos),
    }, [port1]);

    players = sourceDefs.map((source, i) => roomPlayer(source, i, pool.length ? pool[i % pool.length] : null));
    levels = [];
    lastActiveKey = '';
    sendActiveSources();

    const [{ version }] = await Promise.all([rendererReady, simReady]);
    rendererNode.connect(audioCtx.destination);
    // Debug handle (console / automated browser checks).
    globalThis.steamAudioDemo = { audioCtx, rendererNode, simWorker, camera };
    statusEl.textContent = `Playing · Steam Audio ${version} · ${sampleRate} Hz · AudioWorklet + Worker`;
  })();
  startPromise.catch(() => {
    // Allow another click to retry from scratch.
    simWorker?.terminate();
    simWorker = null;
    players.forEach(setActive => setActive(false));
    players = [];
    rendererNode?.disconnect();
    rendererNode = null;
    startPromise = null;
  });
  return startPromise;
}

const clock = new THREE.Clock();
const aheadTmp = new THREE.Vector3();
const aimOrigin = new THREE.Vector3();
let hudTimer = 0;

function fmtVec(v, digits = 2) {
  return `(${v.x.toFixed(digits)}, ${v.y.toFixed(digits)}, ${v.z.toFixed(digits)})`;
}

const paths = document.getElementById('paths');
const lines = sourceDefs.map(source => {
  const line = document.createElementNS(paths.namespaceURI, 'line');
  line.setAttribute('stroke', '#' + source.color.toString(16));
  line.setAttribute('x1', '50%');
  line.setAttribute('y1', '96%');
  return line;
});
// Estimate first-order specular paths. The WASM packet contains listener
// decay times, but no individual rays. This overlay never drives the mixer.
function reflections(room, ear, source) {
  const boxes = acousticBoxes.filter(b => b.min[0] <= room.max[0] && b.max[0] >= room.min[0]
    && b.min[2] <= room.max[1] && b.max[2] >= room.min[1]);
  const candidates = [];
  const delta = new THREE.Vector3();
  function clear(from, point) {
    delta.subVectors(point, from); // parameter t = 1 at the reflecting surface
    return !boxes.some(b => raycastBox(from, delta, b.min, b.max)?.t < 0.9999);
  }
  for (const box of boxes) {
    if (box.kind === 'ramp') continue; // avoid reflections from artificial stair risers
    for (let axis = 0; axis < 3; axis++) {
      const a = ear.getComponent(axis), b = source.getComponent(axis);
      // Both endpoints must face the same side of this box.
      const plane = Math.max(a, b) < box.min[axis] ? box.min[axis] :
        Math.min(a, b) > box.max[axis] ? box.max[axis] : null;
      if (plane === null) continue;
      // Intersect the ear-to-mirrored-source segment with the finite face.
      const t = (plane - a) / (2 * plane - b - a);
      const point = ear.clone().addScaledVector(delta.subVectors(source, ear), t);
      point.setComponent(axis, plane);
      if (box.min.some((min, k) => point.getComponent(k) < min || point.getComponent(k) > box.max[k])) continue;
      if (!clear(ear, point) || !clear(source, point)) continue;
      const length = ear.distanceTo(point) + source.distanceTo(point);
      const strength = (1 - box.material[1]) * (1 - box.material[3]) / (length * length);
      candidates.push({ point, strength, length, material: box.materialName });
    }
  }
  return candidates.sort((a, b) => b.strength - a.strength).slice(0, 3);
}

let showReflections = true;
let bounces = [];
let reflectedSource = null;
const reflectionLines = Array.from({ length: 3 }, () => {
  const line = document.createElementNS(paths.namespaceURI, 'polyline');
  line.setAttribute('fill', 'none');
  line.setAttribute('stroke', '#ffc36a');
  line.setAttribute('stroke-dasharray', '9 4');
  line.setAttribute('marker-mid', 'url(#bounce)');
  return line;
});

function drawReflections() {
  const source = reflectedSource && projected.set(...reflectedSource.pos).project(camera);
  reflectionLines.forEach((line, i) => {
    const point = bounces[i]?.point.clone().project(camera);
    if (!showReflections || !point || Math.abs(point.z) > 1 || Math.abs(source.z) > 1) {
      if (line.isConnected) line.remove();
      return;
    }
    const pixel = p => `${(1 + p.x) * innerWidth / 2},${(1 - p.y) * innerHeight / 2}`;
    line.setAttribute('points', `${innerWidth / 2},${innerHeight * 0.96} ${pixel(point)} ${pixel(source)}`);
    line.setAttribute('opacity', 0.9 - i * 0.2);
    if (!line.isConnected) paths.prepend(line);
  });
}

let showPaths = true;
addEventListener('keydown', e => {
  if (e.code === 'KeyR' && !e.repeat) showReflections = !showReflections;
  if (e.code === 'KeyP' && !e.repeat) {
    showPaths = !showPaths;
    paths.style.display = showPaths ? '' : 'none';
  }
});

function obstructed(i) {
  return lastParams && paramsOcclusion(lastParams, i) < 0.95;
}

// Draw the direct bearing, including through walls. Sources behind the camera
// stay on the map only, since projecting them would mirror their direction.
const projected = new THREE.Vector3();
function drawPaths() {
  if (!showPaths) return;
  drawReflections();
  lines.forEach((line, i) => {
    if (levels[i]) projected.set(...sourceDefs[i].pos).project(camera);
    if (!levels[i] || Math.abs(projected.z) > 1) {
      if (line.isConnected) line.remove();
      return;
    }
    if (!line.isConnected) paths.append(line);
    line.setAttribute('x2', (1 + projected.x) * innerWidth / 2);
    line.setAttribute('y2', (1 - projected.y) * innerHeight / 2);
    line.setAttribute('opacity', 0.25 + 0.65 * levels[i]);
    line.setAttribute('stroke-dasharray', obstructed(i) ? '6 6' : 'none');
  });
}

const map = document.getElementById('map').getContext('2d');
function drawMap(pos, room) {
  map.setTransform(3, 0, 0, 3, 192, 192);
  map.clearRect(-64, -64, 128, 128);
  for (const r of rooms) {
    map.fillStyle = r === room ? '#345963' : '#1e2936';
    map.fillRect(...r.min, 24, 24);
  }
  map.fillStyle = '#447687';
  for (const r of rooms) {
    if (!r.z) continue;
    const start = ramps[Math.abs(r.z) / 24 - 1];
    map.fillRect(r.min[0], Math.sign(r.z) * start, 24, Math.sign(r.z) * RUN);
  }
  map.fillStyle = '#98a7b5';
  for (const c of colliders) {
    map.fillRect(c.minX, c.minZ, c.maxX - c.minX, c.maxZ - c.minZ);
  }
  for (const [i, s] of sourceDefs.entries()) {
    map.fillStyle = '#' + s.color.toString(16);
    if (showPaths && levels[i]) {
      map.strokeStyle = map.fillStyle;
      map.lineWidth = 0.95;
      map.setLineDash(obstructed(i) ? [1.5, 1] : []);
      map.beginPath();
      map.moveTo(pos.x, pos.z);
      map.lineTo(s.pos[0], s.pos[2]);
      map.stroke();
    }
    map.beginPath();
    map.arc(s.pos[0], s.pos[2], 1.4, 0, Math.PI * 2);
    map.fill();
  }
  if (showPaths && showReflections) {
    map.strokeStyle = '#ffc36a';
    map.setLineDash([1, 0.7]);
    for (const { point } of bounces) {
      map.beginPath();
      map.moveTo(pos.x, pos.z);
      map.lineTo(point.x, point.z);
      map.lineTo(reflectedSource.pos[0], reflectedSource.pos[2]);
      map.stroke();
    }
  }
  map.translate(pos.x, pos.z);
  map.rotate(Math.atan2(aheadTmp.x, -aheadTmp.z));
  map.fillStyle = '#fff';
  map.beginPath();
  map.moveTo(0, -4);
  map.lineTo(2.4, 2.5);
  map.lineTo(0, 1.5);
  map.lineTo(-2.4, 2.5);
  map.fill();
}

function updateHud(pos) {
  const room = roomAt(pos.x, pos.z);
  reflectedSource = sourceDefs[rooms.indexOf(room)];
  bounces = showPaths && showReflections && lastParams && reflectedSource
    ? reflections(room, pos, new THREE.Vector3(...reflectedSource.pos)) : [];
  drawMap(pos, room);
  const height = elevation(pos.z);
  const location = height % RISE ? 'Ramp' : 'Level ' + (1 + height / RISE);
  const roomName = `${room?.name ?? '—'} · ${location} · +${height.toFixed(1)} m`;

  aimOrigin.copy(pos);
  const aim = aimPick(aimOrigin, aheadTmp);
  const aimDir = `aim ${fmtVec(aheadTmp)}`;
  let aimBlock = `${aimDir}\nlook: (nothing in range)`;
  if (aim) {
    const info = MaterialInfo[aim.materialId];
    const note = info?.note ? `\n  ${info.note}` : '';
    aimBlock =
      `${aimDir}\n` +
      `look: ${aim.materialName} · ${aim.kind}` +
      ` · ${aim.distance.toFixed(2)} m` +
      `\n  hit ${fmtVec(aim.point)}  n ${fmtVec(aim.normal)}` +
      `\n  ${formatMaterialBands(aim.bands)}` +
      note;
  }

  const live = sourceDefs.flatMap((source, i) => {
    if (!lastParams || !levels[i]) return [];
    const visibility = paramsOcclusion(lastParams, i);
    return [source.room + ' · ' + source.name + ' · visibility ' + (Number.isFinite(visibility) ? visibility.toFixed(2) : '…')];
  });
  if (lastParams && showReflections && showPaths) {
    const times = lastParams.subarray(PARAM_HEADER - 3, PARAM_HEADER);
    live.push('RT60 low / mid / high · ' + Array.from(times, t => t.toFixed(2)).join(' / ') + ' s');
    if (bounces.length) {
      const { material, length } = bounces[0];
      const direct = pos.distanceTo(new THREE.Vector3(...reflectedSource.pos));
      live.push(`Estimated bounce · ${material} · +${((length - direct) * 1000 / 343).toFixed(1)} ms`);
    }
  }
  statsEl.textContent = [roomName, ...live, aimBlock].join('\n');
}

function tick() {
  requestAnimationFrame(tick);
  const dt = Math.min(clock.getDelta(), 0.05);
  if (controls.isLocked) {
    const speed = keys.shift ? 13 : 7;
    const forward = Number(keys.w) - Number(keys.s);
    const right = Number(keys.d) - Number(keys.a);
    // Compute intended delta without applying, then collide
    const before = controls.object.position.clone();
    controls.moveForward(forward * speed * dt);
    controls.moveRight(right * speed * dt);
    const after = controls.object.position;
    const dx = after.x - before.x;
    const dz = after.z - before.z;
    after.copy(before);
    moveListener(dx, dz, dt);
  }

  const pos = controls.object.position;
  camera.getWorldDirection(aheadTmp);
  listenerPose.pos = [pos.x, pos.y, pos.z];
  listenerPose.ahead = [aheadTmp.x, aheadTmp.y, aheadTmp.z];

  if (simWorker) {
    // The hall speaker travels between the two front columns.
    const moving = sourceDefs[movingId];
    const x = 3 * Math.sin(clock.elapsedTime * 0.85);
    trolley.position.x = x;
    moving.pos[0] = x;
    simWorker.postMessage({ type: 'listener', ...listenerPose, movingId, movingPos: moving.pos });
    sendActiveSources();
  }

  hudTimer += dt;
  if (hudTimer >= 0.08) {
    hudTimer = 0;
    updateHud(pos);
  }


  renderer.render(scene, camera);
  drawPaths();
}
tick();

boot();
