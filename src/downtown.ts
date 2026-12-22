import type { RGB } from "@/city.ts";
import { fillIn } from "@/infill.ts";
import { smoothstep } from "@/math.ts";
import { mulberry32 } from "@/random.ts";
import { CROSSING, type TowerTake } from "@/tower.ts";

/** How a facade is put together. The numbers are what src/shaders/facade.wgsl reads. */
export const FACADE = {
  curtain: 0,
  ribbon: 1,
  punched: 2,
  piers: 3,
  blank: 4,
  // What stands out from a wall at street level: see src/shops.ts.
  shop: 5,
  sign: 6,
  awning: 7,
  marquee: 8,
  /** A water tank on a roof: round, though it is placed as a box. */
  tank: 9,
} as const;

/** An upright box: a whole building, or one part of one. Distances in metres. */
export interface Building {
  x: number;
  z: number;
  halfX: number;
  halfZ: number;
  base: number;
  top: number;
  /** 0 to 1. Decides which windows are lit. */
  seed: number;
  facade: number;
  /** Floor to floor, and one window to the next. (On a shop, which way it faces: 0 east, 1 west, 2 south.) */
  floor: number;
  bay: number;
  /** Share of offices with a light on. (On a shop, how far through the night it closes.) */
  lit: number;
  /** The tower the camera stands beside, whose glass reflects the city. */
  front: boolean;
  /**
   * On shops and signs, the color of the light or the cloth, and a style of
   * lettering or strength of light. On a whole building, where on its roof a lamp
   * stands and how strong it is, and 1 if its south wall is blank.
   */
  tint?: RGB;
  style?: number;
}

export const BUILDING_FLOATS = 16;

/** Lay the buildings out for the GPU, in the same four-vectors-per-instance form as the lamps. */
export function packBuildings(buildings: readonly Building[]): Float32Array<ArrayBuffer> {
  const data = new Float32Array(buildings.length * BUILDING_FLOATS);
  buildings.forEach((b, n) => {
    data.set([b.x, b.z, b.halfX, b.halfZ, b.base, b.top, b.seed, b.facade], n * BUILDING_FLOATS);
    data.set([b.floor, b.bay, b.lit, b.front ? 1 : 0], n * BUILDING_FLOATS + 8);
    data.set([...(b.tint ?? [0, 0, 0]), b.style ?? 0], n * BUILDING_FLOATS + 12);
  });
  return data;
}

interface GroundMap {
  x0: number;
  z0: number;
  cell: number;
  width: number;
  height: number;
}

interface RoofLight {
  x: number;
  y: number;
  z: number;
  rgb: RGB;
  gain: number;
  blink: number;
}

const BEACON: RGB = [1.0, 0.07, 0.03];

/** Five by seven bulbs a letter, top row first. */
const SIGN = [
  ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
];

/**
 * Put up the buildings: the tower on its corner, a downtown beyond the crossing
 * whose heights build toward a core, and lower blocks along the avenue. They
 * go only on ground the street map leaves free, so no street is built over.
 */
export function layDowntown(
  take: TowerTake,
  map: GroundMap,
  paved: Uint8Array,
  square: (x: number, z: number) => boolean,
): { buildings: Building[]; lights: RoofLight[] } {
  const rng = mulberry32(take.seed ^ 0x70e4);
  const { tower, side } = take;
  const buildings: Building[] = [
    {
      ...tower,
      base: 0,
      top: tower.height,
      seed: rng(),
      facade: FACADE.curtain,
      front: true,
    },
  ];
  const lights: RoofLight[] = [];

  /** Free of paving, and clear of everything already standing. */
  const free = (x: number, z: number, halfX: number, halfZ: number, gap = 5): boolean => {
    for (const b of buildings) {
      if (Math.abs(x - b.x) < halfX + b.halfX + gap && Math.abs(z - b.z) < halfZ + b.halfZ + gap)
        return false;
    }
    const i0 = Math.floor((x - halfX - 3 - map.x0) / map.cell);
    const i1 = Math.floor((x + halfX + 3 - map.x0) / map.cell);
    const j0 = Math.floor((z - halfZ - 3 - map.z0) / map.cell);
    const j1 = Math.floor((z + halfZ + 3 - map.z0) / map.cell);
    if (i0 < 0 || j0 < 0 || i1 >= map.width || j1 >= map.height) return false;
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) if (paved[j * map.width + i] !== 0) return false;
    }
    return true;
  };

  // The core stands a little off the avenue, on the open side of the frame.
  const core = { x: side * 210, z: -1500 };
  const bell = (): number => (rng() + rng() + rng()) / 1.5 - 1;
  for (let n = 0, high = 0, low = 0; n < 4000 && low < 130; n++) {
    // Tall ones first, while the good corners are still free.
    const tall = n < 420 && high < 44;
    let x = core.x + bell() * (tall ? 620 : 1300);
    const z = tall ? core.z + bell() * 1100 : -1100 + bell() * 1900;
    const halfX = 8 + 13 * rng();
    const halfZ = 8 + 15 * rng();
    // A good part of downtown lines the avenue.
    if (rng() < 0.4) x = (x < 0 ? -1 : 1) * (22 + halfX + 3 * rng());
    const beyond = z < CROSSING - 24;
    const near = Math.exp(-(((x - core.x) / 420) ** 2) - ((z - core.z) / 650) ** 2);
    const floors = tall
      ? 9 + 34 * near * (0.35 + 0.65 * rng()) + 7 * rng()
      : 2 + 7 * rng() ** 2 * (0.5 + near);
    // Nothing on the camera's side of the crossing may stand up into its view.
    if (tall && (!beyond || rng() > 0.15 + near)) continue;
    if (!beyond && (z > 700 || floors > 8)) continue;
    if (!square(x, z) || !free(x, z, halfX, halfZ)) continue;

    if (tall) high++;
    else low++;

    const floor = 3.5 + 0.5 * rng();
    const top = Math.round(floors) * floor + 1.2;
    const k = rng();
    const facade =
      k < 0.2
        ? FACADE.curtain
        : k < 0.48
          ? FACADE.ribbon
          : k < 0.78
            ? FACADE.punched
            : FACADE.piers;
    const seed = rng();
    const lit = (tall ? 0.1 : 0.06) + 0.24 * rng() ** 2;
    const bay = [1.6, 2.1, 3.0, 2.4][facade]!;
    buildings.push({
      x,
      z,
      halfX,
      halfZ,
      base: 0,
      top,
      seed,
      facade,
      floor,
      bay,
      lit,
      front: false,
    });
    // Lift housing and plant on the roof.
    const house = 3 + 4 * rng();
    buildings.push({
      x: x + halfX * (rng() - 0.5) * 0.5,
      z: z + halfZ * (rng() - 0.5) * 0.5,
      halfX: halfX * (0.25 + 0.3 * rng()),
      halfZ: halfZ * (0.25 + 0.3 * rng()),
      base: top,
      top: top + house,
      seed,
      facade: FACADE.blank,
      floor,
      bay,
      lit: 0,
      front: false,
    });
    if (top > 82 || (tall && rng() < 0.16)) {
      const period = 1.1 + 0.7 * rng();
      lights.push({ x, y: top + house + 5, z, rgb: BEACON, gain: 1.1, blink: period });
      if (rng() < 0.5) {
        for (const sx of [-1, 1])
          lights.push({
            x: x + sx * halfX * 0.92,
            y: top + 1.5,
            z: z + halfZ * 0.92,
            rgb: BEACON,
            gain: 0.35,
            blink: 0,
          });
      }
    }
  }

  // One rooftop sign, on a middling building not too far off, facing the camera.
  const host = buildings.find(
    (b) =>
      !b.front &&
      b.facade !== FACADE.blank &&
      b.top > 24 &&
      b.top < 75 &&
      b.halfX > 12 &&
      b.x * side > 25 &&
      // All of it inside the narrowest frame, the telephoto's.
      b.x * side + b.halfX < -b.z * 0.17 &&
      b.z < CROSSING - 150 &&
      b.z > -1500,
  );
  if (host) {
    const cells = SIGN.length * 6 - 1;
    const pitch = Math.min(1, (host.halfX * 1.8) / cells);
    SIGN.forEach((rows, letter) =>
      rows.forEach((row, j) => {
        for (let i = 0; i < 5; i++) {
          if (row[i] !== "1") continue;
          lights.push({
            x: host.x + (letter * 6 + i - (cells - 1) / 2) * pitch,
            y: host.top + 3 + (6 - j) * pitch * 1.15,
            z: host.z + host.halfZ + 0.5,
            rgb: [1.0, 0.1, 0.05],
            gain: 0.12,
            blink: 0,
          });
        }
      }),
    );
  }
  const open = (x: number, z: number, halfX: number, halfZ: number, gap: number): boolean =>
    square(x, z) && free(x, z, halfX, halfZ, gap);
  for (const lamp of fillIn(take, buildings, open)) lights.push({ ...lamp, blink: 0 });
  return { buildings, lights };
}

/**
 * Sort nearest first, so that a wall hidden behind another is never worked out
 * only to be painted over. Tanks go last: they are drawn by a shader of their own.
 */
export function nearestFirst(take: TowerTake, buildings: Building[]): Building[] {
  const eye = take.to.pos;
  const away = (b: Building): number =>
    Math.hypot(
      Math.max(0, Math.abs(b.x - eye[0]) - b.halfX),
      Math.max(0, Math.abs(b.z - eye[2]) - b.halfZ),
    );
  const rank = (b: Building): number => (b.front ? 0 : b.facade === FACADE.tank ? 2 : 1);
  return buildings.sort((a, b) => rank(a) - rank(b) || away(a) - away(b));
}

/**
 * How much street light there is at each point on the ground, in colour, four
 * bytes a cell (the last unused). Bytes hold the square root of the light, as a
 * share of `GLOW_MAX`, which keeps the dim end smooth. The facade shader reads
 * it to light the foot of each wall.
 */
export interface GlowMap {
  data: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
}
/** Matches the same constant in src/shaders/facade.wgsl. */
const GLOW_MAX = 4;

export function glowMap(
  map: GroundMap,
  lights: Float32Array,
  count: number,
  stride: number,
): GlowMap {
  const { width, height, cell } = map;
  const sum = new Float32Array(width * height * 3);
  // Each lamp's light spread over the ground around it, in a round pool a few cells wide.
  const REACH = 4;
  for (let n = 0; n < count; n++) {
    const o = n * stride;
    // Only standing lamps that light the ground.
    if (lights[o + 7]! <= 0 || lights[o + 8] !== 0 || lights[o + 9] !== 0) continue;
    const cx = (lights[o]! - map.x0) / cell - 0.5;
    const cz = (lights[o + 1]! - map.z0) / cell - 0.5;
    const i0 = Math.max(0, Math.ceil(cx - REACH));
    const i1 = Math.min(width - 1, Math.floor(cx + REACH));
    const j0 = Math.max(0, Math.ceil(cz - REACH));
    const j1 = Math.min(height - 1, Math.floor(cz + REACH));
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const w = 1 - smoothstep(0, REACH, Math.hypot(i - cx, j - cz));
        const c = (j * width + i) * 3;
        for (let k = 0; k < 3; k++) sum[c + k]! += lights[o + 4 + k]! * w;
      }
    }
  }
  const data = new Uint8Array(width * height * 4);
  for (let c = 0; c < width * height; c++) {
    for (let k = 0; k < 3; k++)
      data[c * 4 + k] = 255 * Math.sqrt(Math.min(1, sum[c * 3 + k]! / GLOW_MAX));
  }
  return { data, width, height };
}
