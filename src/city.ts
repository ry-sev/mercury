import { type Building, type GlowMap, glowMap, layDowntown, nearestFirst } from "@/downtown.ts";
import { raiseHouses } from "@/houses.ts";
import { type Junction, PERSON_FLOATS, type Roads, openShops } from "@/shops.ts";
import { smoothstep } from "@/math.ts";
import { mulberry32 } from "@/random.ts";
import { ASPECT } from "@/shot.ts";
import { type Take, cameraAt } from "@/take.ts";
import { CROSSING, type Tower, reflectedIn } from "@/tower.ts";
import {
  type Meeting,
  type Road,
  type Vehicle,
  bodies,
  busyTimes,
  extraLength,
  lampsOf,
  manoeuvre,
  obeySignal,
  pickKind,
  stepAside,
} from "@/traffic.ts";

/**
 * Every light in the scene is one instance of 20 floats:
 *   a = x, z, height above sea level, seed
 *   b = r, g, b (scaled by intensity), pool radius in metres (0 = no pool)
 *   c = velocity x, velocity z, clear (1 or more = no roof or tree ever stands in front of it, 2 = no lamp to be seen at all), aux
 *   d = stop time, go time, change in brightness while standing, blink period in seconds (0 = steady)
 *   e = the path of a vehicle that changes lanes or turns, all 0 for everything else: see placed() in src/shaders/common.wgsl
 * Each is a lamp: a point of light plus a pool on the ground beneath it, which
 * aux scales.
 * A negative seed marks an aircraft light: it does not twinkle, and aux instead
 * scales how widely it spreads in the lens.
 * A moving light travels at its velocity until the stop time, stands, and sets
 * off again at the go time. FREE in both means it never stops. For a moving
 * lamp with no pool, aux says which way it faces: 1 ahead, -1 back, 0 all round.
 * One that blinks is an indicator, and does so only around its manoeuvre.
 */
export const INSTANCE_FLOATS = 20;
export const FREE = 1e6;

/**
 * A plan of the ground near the flight path, two bytes per cell: how paved the
 * cell is (roadway, lots, forecourts), and how close it is to paving. The
 * ground shader reads it so that roofs stand back from the kerb and nothing is
 * built in the street.
 */
export interface StreetMap {
  data: Uint8Array;
  width: number;
  height: number;
  /** World position of the first cell, and the size of the whole map, in metres. */
  x0: number;
  z0: number;
  spanX: number;
  spanZ: number;
}

export interface City {
  instances: Float32Array;
  count: number;
  streets: StreetMap;
  /** Only in takes with a tower: the buildings that stand up out of the city, and the light in the streets around them. */
  buildings: Building[];
  glow: GlowMap | null;
  /** The people on the pavements, in the same form as the lights. */
  people: Float32Array<ArrayBuffer>;
  /** The bodies of the vehicles near enough to have one: see src/traffic.ts. */
  vehicles: Float32Array<ArrayBuffer>;
  /** Only in the flight: the low buildings near its path. */
  houses: Float32Array<ArrayBuffer>;
}

export type RGB = readonly [number, number, number];

const X_MIN = -72000;
const X_MAX = 40000;
const Z_MIN = -60000;
const FAR = 50000;

/** Beyond this distance lights are thinned out and the survivors brightened to match. */
const THIN_START = 7500;
/** Beyond this one, vehicles are only ever lamps. */
const BODY_REACH = 3000;

interface Town {
  cx: number;
  cz: number;
  rx: number;
  rz: number;
  angle: number;
}

/**
 * The big features of one take's city: where the avenue changes lamps, the
 * freeway, the old districts, and so on. Take 0's are set by hand to suit the
 * original shot; every other take draws its own.
 */
interface Layout {
  /** The avenue runs on mercury lamps near the start, sodium through the middle, mercury far out. */
  sodiumFrom: number;
  sodiumTo: number;
  /**
   * A freeway cutting diagonally across the grid: it passes over the avenue at
   * `z` and climbs away at `slope`. Unlit except at its interchanges; what
   * shows is the traffic and the dark strip of its right-of-way.
   */
  freeway: { z: number; slope: number } | null;
  /**
   * Districts laid out before the city squared itself to the compass. Inside
   * each ellipse the streets run on their own grid, turned `angle` degrees.
   */
  oldTowns: Town[];
  /** A bank of amber yard lights near the avenue, and a far downtown of lit towers. */
  bank: readonly [number, number];
  downtown: readonly [number, number];
  /** The stretch of ground the camera sees in any detail, which the street map covers. */
  map: { x0: number; z0: number; spanX: number; spanZ: number; cell: number };
  /** How far the camera travels. */
  travel: number;
  side: number;
  /** How far the city runs on behind the starting point (south is +Z). */
  south: number;
  /** Lights nearer than this, in metres ahead of the camera, are never in frame. */
  nearest: number;
  traffic: Traffic;
  /** The building the camera stands beside, if there is one. Nothing else is put on its lot. */
  tower: Tower | null;
}

interface Traffic {
  /** Metres a second, in screen time. */
  speed: number;
  /**
   * How fast the freeway runs, and the streets other than the avenue, as
   * multiples of that. The avenue recedes from the camera, which hides most of
   * its speed; whatever crosses the frame shows all of it.
   */
  freeway: number;
  streets: number;
  /** Softness of a vehicle's braking and pulling away, in seconds squared. */
  ease: number;
  /** Seconds between one car pulling away from a light and the car behind it following. */
  startWave: number;
  /** Seen close enough that a car's two lamps show separately, and signals can be read. */
  close: boolean;
  /** Seen from above, where a car shows its lamps at both ends whichever way it is going. */
  overhead: boolean;
  /** Time-lapse: no stopping, just unbroken streams along the avenue. */
  streams: boolean;
}

/** Undercranked, like everything else in the flight: about four times real speed. */
export const FLIGHT_TRAFFIC: Traffic = {
  speed: 56,
  freeway: 2,
  streets: 1,
  ease: 0.06,
  startWave: 0.28,
  close: false,
  overhead: false,
  streams: false,
};
/** Nearer the ground the same speed looks frantic, so the tower's traffic runs at about twice real speed. */
const TOWER_TRAFFIC: Traffic = {
  speed: 27,
  freeway: 1.4,
  streets: 1,
  ease: 0.5,
  startWave: 0.5,
  close: true,
  overhead: false,
  streams: false,
};

export function trafficFor(take: Take): Traffic {
  if (take.piece === "flight") return FLIGHT_TRAFFIC;
  if (take.setUp === "lapse")
    return { ...TOWER_TRAFFIC, speed: 210, freeway: 0.4, streets: 0.3, streams: true };
  return take.setUp === "down" ? { ...TOWER_TRAFFIC, overhead: true } : TOWER_TRAFFIC;
}

function layoutFor(take: Take): Layout {
  if (take.piece === "tower") {
    const map = { x0: -3500, z0: -6500, spanX: 7000, spanZ: 8500, cell: 5 };
    return {
      ...drawLayout(take.seed, take.side, 0, map),
      // Orange from end to end: here the avenue is the one warm thing in the picture.
      sodiumFrom: Infinity,
      sodiumTo: -15000,
      south: 7000,
      nearest: 40,
      traffic: trafficFor(take),
      tower: take.tower,
    };
  }
  const travel = take.forwardSpeed * take.seconds;
  const map = {
    x0: take.side > 0 ? -7000 : -6000,
    z0: -(travel + 7380),
    spanX: 13000,
    spanZ: Math.ceil((travel + 7680) / 5) * 5,
    cell: 5,
  };
  if (take.index === 0) {
    return {
      sodiumFrom: -1300,
      sodiumTo: -12500,
      freeway: { z: -7000, slope: 1.1 },
      oldTowns: [
        { cx: -4600, cz: -8600, rx: 2300, rz: 3000, angle: 34 },
        { cx: 8800, cz: -15500, rx: 4200, rz: 5200, angle: -27 },
        { cx: -15000, cz: -21000, rx: 5000, rz: 6000, angle: 41 },
        { cx: 2500, cz: -31000, rx: 6000, rz: 7000, angle: -35 },
        { cx: -30000, cz: -34000, rx: 7000, rz: 8000, angle: 24 },
      ],
      bank: [350, -5150],
      downtown: [5600, -23500],
      map,
      travel,
      side: 1,
      ...FLIGHT_GROUND,
    };
  }
  return drawLayout(take.seed, take.side, travel, map);
}

/** What the flight needs to know about the ground under it, the same in every take. */
const FLIGHT_GROUND = {
  south: 400,
  nearest: 300,
  traffic: FLIGHT_TRAFFIC,
  tower: null,
} as const;

function drawLayout(seed: number, s: number, travel: number, map: Layout["map"]): Layout {
  const r = mulberry32(seed ^ 0x51ed);
  const flip = (): number => (r() < 0.5 ? 1 : -1);
  const turn = (): number => (22 + 22 * r()) * flip();
  return {
    sodiumFrom: -(500 + 2200 * r()),
    sodiumTo: -(9000 + 6000 * r()),
    freeway:
      r() < 0.75 ? { z: -(travel + 2400 + 4500 * r()), slope: (0.6 + 0.8 * r()) * flip() } : null,
    oldTowns: [
      {
        cx: -s * (3600 + 2600 * r()),
        cz: -(travel + 4500 + 3000 * r()),
        rx: 1800 + 1200 * r(),
        rz: 2300 + 1500 * r(),
        angle: turn(),
      },
      {
        cx: s * (6500 + 5000 * r()),
        cz: -(13000 + 5000 * r()),
        rx: 3500 + 1500 * r(),
        rz: 4200 + 2000 * r(),
        angle: turn(),
      },
      {
        cx: -s * (12000 + 6000 * r()),
        cz: -(18000 + 6000 * r()),
        rx: 5000,
        rz: 6000,
        angle: turn(),
      },
      { cx: (r() - 0.5) * 10000, cz: -(28000 + 6000 * r()), rx: 6000, rz: 7000, angle: turn() },
      {
        cx: -s * (26000 + 8000 * r()),
        cz: -(30000 + 8000 * r()),
        rx: 7000,
        rz: 8000,
        angle: turn(),
      },
    ],
    bank: [flip() * (250 + 450 * r()), -(travel + 1100 + 2500 * r())],
    downtown: [flip() * (3500 + 5000 * r()), -(19000 + 8000 * r())],
    map,
    travel,
    side: s,
    ...FLIGHT_GROUND,
  };
}

/**
 * The city is built one take at a time, so the take being built keeps its
 * layout here, where the noise and placement helpers below can read it.
 */
let layout: Layout;
/** Stirred into every hash so each take's streets, densities and dark patches differ. */
let salt = 0;

function ihash(a: number, b: number, c: number): number {
  let h =
    (Math.imul(a | 0, 0x27d4eb2d) ^
      Math.imul(b | 0, 0x165667b1) ^
      Math.imul((c ^ salt) | 0, 0x9e3779b1)) >>>
    0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

function vnoise(x: number, y: number, seed: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const fx = x - xi;
  const fy = y - yi;
  const u = fx * fx * (3 - 2 * fx);
  const v = fy * fy * (3 - 2 * fy);
  const a = ihash(xi, yi, seed);
  const b = ihash(xi + 1, yi, seed);
  const c = ihash(xi, yi + 1, seed);
  const d = ihash(xi + 1, yi + 1, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

/**
 * Height of the ground. The basin under the shot is flat; far out it climbs
 * into foothills and ridges, so distant districts sit at different heights and
 * the city's far edge is not a ruled line.
 */
function terrain(x: number, z: number): number {
  const rise = smoothstep(20000, 45000, Math.hypot(x, z + 1500));
  if (rise === 0) return 0;
  // The avenue runs up a broad valley: the ground stays level along its line
  // and only lifts to either side, so no hill stands at the end of the street.
  const valley = smoothstep(0.06, 0.4, Math.abs(Math.atan2(x, -z)));
  const massif = vnoise(x / 9000 + 2.7, z / 9000 + 5.1, 21);
  const fold = vnoise(x / 2600, z / 2600, 22);
  return rise * valley * (280 * smoothstep(0.3, 0.85, massif) + 80 * fold * massif);
}

/** How far the built-up area reaches in a given direction before it gives out. */
function cityEdge(x: number, z: number): number {
  const bearing = Math.atan2(x, -z);
  return 29000 + 17000 * vnoise(bearing * 2.4 + 10, 0.5, 23);
}

/**
 * Neighbourhood density: some districts are packed with light, others thin.
 * Near the camera the city is continuous. Further out it breaks into separate
 * towns with dark country between them, thins on high ground, and ends.
 */
function density(x: number, z: number): number {
  const n = 0.6 * vnoise(x / 3100, z / 3100, 3) + 0.4 * vnoise(x / 1100, z / 1100, 4);
  const d = Math.hypot(x, z);
  const town = smoothstep(
    0.5,
    0.63,
    0.6 * vnoise(x / 8200 + 9, z / 8200 + 4, 8) + 0.4 * vnoise(x / 3300, z / 3300, 24),
  );
  const reach = smoothstep(7000, 22000, d);
  const edge = cityEdge(x, z);
  const slope = 1 - smoothstep(130, 280, terrain(x, z));
  // Around a downtown the streets are lit whatever the neighbourhood.
  const central = layout.tower ? 0.5 * (1 - smoothstep(2500, 7000, d)) : 0;
  return (
    (0.3 + central + 1.0 * smoothstep(0.25, 0.75, n)) *
    (1 - reach * (1 - town) * 0.95) *
    (1 - smoothstep(edge - 5000, edge, d)) *
    slope
  );
}

/**
 * Hills, big parks, reservoirs: irregular ground with nothing built on it.
 * 0 where the city is continuous, 1 in the middle of a dark patch. Kept off the avenue.
 */
function voidAmount(x: number, z: number): number {
  if (layout.tower && Math.hypot(x, z) < 2200) return 0;
  const n = 0.65 * vnoise(x / 2400 + 3.3, z / 2400 + 7.1, 9) + 0.35 * vnoise(x / 850, z / 850, 10);
  return smoothstep(0.66, 0.73, n) * smoothstep(150, 500, Math.abs(x));
}

/** Perpendicular distance from the freeway's centre line, in metres. */
function freewayOffset(x: number, z: number): number {
  const f = layout.freeway;
  if (!f) return 1e9;
  return (x * f.slope + (z - f.z)) / Math.hypot(1, f.slope);
}

/** Whether a point lies in one of the rotated districts. Their edges are ragged, not drawn with a compass. */
function inOldTown(x: number, z: number): boolean {
  for (const t of layout.oldTowns) {
    const dx = (x - t.cx) / t.rx;
    const dz = (z - t.cz) / t.rz;
    const e = dx * dx + dz * dz;
    if (e < 1.5 && e + 0.5 * (vnoise(x / 700, z / 700, 17) - 0.5) < 1) return true;
  }
  return false;
}

/** Chance that a street lamp here is sodium rather than mercury vapour. */
function sodiumChance(x: number, z: number): number {
  const d = Math.hypot(x, z + 1500);
  const district = smoothstep(0.6, 0.72, vnoise(x / 4700 + 50, z / 4700 + 80, 6)) * 0.92;
  // Far towns each lean one way: most have gone over to sodium, some have not.
  const town = smoothstep(0.38, 0.5, vnoise(x / 6100 + 4, z / 6100 + 31, 25));
  const far = smoothstep(13000, 30000, d) * (0.12 + 0.6 * town);
  return Math.min(1, district * smoothstep(5000, 11000, d) + far);
}

const WARM: RGB = [1.0, 0.6, 0.26];
const WHITE: RGB = [0.9, 0.96, 1.0];
const COOL_WHITE: RGB = [0.72, 0.97, 1.0];
const RED: RGB = [1.0, 0.07, 0.03];
const BLUE: RGB = [0.32, 0.42, 1.0];
const GREEN: RGB = [0.1, 1.0, 0.32];
const YELLOW: RGB = [1.0, 0.72, 0.1];
const AMBER: RGB = [1.0, 0.6, 0.17];
const HEADLIGHT: RGB = [1.0, 0.9, 0.72];

export function buildCity(take: Take): City {
  layout = layoutFor(take);
  salt = take.piece === "flight" && take.index === 0 ? 0 : take.seed;
  const rng = mulberry32(take.seed);

  // The camera's ground footprint at a handful of moments in the take. A light
  // is kept only if it falls inside one of them.
  const tanX = Math.tan(cameraAt(take, 0).fovY / 2) * ASPECT;
  const views: { x: number; z: number; fx: number; fz: number }[] = [];
  for (let t = 0; t <= take.seconds + 1; t += 2) {
    const cam = cameraAt(take, t);
    // What the tower's glass reflects has to be there too.
    const eyes = layout.tower
      ? [cam, ...reflectedIn(layout.tower, cam).map((m) => m.camera)]
      : [cam];
    for (const { pos, fwd } of eyes) {
      const l = Math.hypot(fwd[0], fwd[2]);
      views.push({ x: pos[0], z: pos[2], fx: fwd[0] / l, fz: fwd[2] / l });
    }
  }
  /** Close under a tower the camera may be looking any way at all, so everything within this distance is kept. */
  const around = layout.tower ? 700 : 0;

  /** Closest the camera ever gets to this point while it is in frame, or -1 if never seen. */
  function nearest(x: number, z: number): number {
    let best = -1;
    for (const v of views) {
      const dx = x - v.x;
      const dz = z - v.z;
      const d = Math.hypot(dx, dz);
      if (d >= around) {
        const ahead = dx * v.fx + dz * v.fz;
        if (ahead < layout.nearest || ahead > FAR) continue;
        const side = dx * -v.fz + dz * v.fx;
        if (Math.abs(side) > ahead * tanX * 1.12 + 260) continue;
      }
      if (best < 0 || d < best) best = d;
    }
    return best;
  }

  let data = new Float32Array(INSTANCE_FLOATS * 400_000);
  let count = 0;

  const mapW = Math.round(layout.map.spanX / layout.map.cell);
  const mapH = Math.round(layout.map.spanZ / layout.map.cell);
  const paved = new Uint8Array(mapW * mapH);

  /** The tower's own lot, its forecourt included. */
  function onLot(x: number, z: number): boolean {
    const t = layout.tower;
    return t !== null && Math.abs(x - t.x) < t.halfX + 5 && Math.abs(z - t.z) < t.halfZ + 5;
  }

  /** Mark a disc of ground as paved. */
  function pave(x: number, z: number, radius: number): void {
    if (onLot(x, z)) return;
    const cx = (x - layout.map.x0) / layout.map.cell;
    const cz = (z - layout.map.z0) / layout.map.cell;
    const r = Math.max(radius / layout.map.cell, 0.75);
    if (cx < -r || cz < -r || cx > mapW + r || cz > mapH + r) return;
    const i0 = Math.max(0, Math.floor(cx - r));
    const i1 = Math.min(mapW - 1, Math.ceil(cx + r));
    const j0 = Math.max(0, Math.floor(cz - r));
    const j1 = Math.min(mapH - 1, Math.ceil(cz + r));
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        if ((i + 0.5 - cx) ** 2 + (j + 0.5 - cz) ** 2 <= r * r) paved[j * mapW + i] = 255;
      }
    }
  }

  /** Pave a street. `keep` can veto stretches of it (a park, another district's ground). */
  function paveLine(
    xa: number,
    za: number,
    xb: number,
    zb: number,
    halfWidth: number,
    keep?: (x: number, z: number) => boolean,
  ): void {
    const pad = halfWidth + layout.map.cell;
    if (
      Math.max(xa, xb) < layout.map.x0 - pad ||
      Math.min(xa, xb) > layout.map.x0 + layout.map.spanX + pad
    )
      return;
    if (
      Math.max(za, zb) < layout.map.z0 - pad ||
      Math.min(za, zb) > layout.map.z0 + layout.map.spanZ + pad
    )
      return;
    const len = Math.hypot(xb - xa, zb - za);
    for (let s = 0; s <= len; s += layout.map.cell * 0.8) {
      const x = xa + ((xb - xa) * s) / len;
      const z = za + ((zb - za) * s) / len;
      if (keep && !keep(x, z)) continue;
      pave(x, z, halfWidth);
    }
  }

  function push(
    x: number,
    z: number,
    height: number,
    col: RGB,
    intensity: number,
    pool: number,
    vx = 0,
    vz = 0,
    clear = 0,
    aux = 1,
    stopAt = FREE,
    goAt = FREE,
    brake = 0,
    blink = 0,
  ): void {
    const d = nearest(x, z);
    if (d < 0) return;
    if (vx === 0 && vz === 0 && onLot(x, z)) return;
    let gain = intensity;
    if (d > THIN_START) {
      const keep = (THIN_START / d) ** 2;
      if (rng() > keep) return;
      gain /= keep;
    }
    if (count * INSTANCE_FLOATS >= data.length) {
      const grown = new Float32Array(data.length * 2);
      grown.set(data);
      data = grown;
    }
    // Lots, yards and forecourts are open paving under their lamps.
    if (vx === 0 && vz === 0 && pool > 0) {
      if (pool >= 12 && aux >= 1.5) pave(x, z, 17);
      else if (aux >= 2.5) pave(x, z, 9);
    }
    const o = count * INSTANCE_FLOATS;
    data[o] = x;
    data[o + 1] = z;
    data[o + 2] = height + terrain(x, z);
    data[o + 3] = rng();
    data[o + 4] = col[0] * gain;
    data[o + 5] = col[1] * gain;
    data[o + 6] = col[2] * gain;
    data[o + 7] = pool;
    data[o + 8] = vx;
    data[o + 9] = vz;
    data[o + 10] = clear;
    data[o + 11] = aux;
    data[o + 12] = stopAt;
    data[o + 13] = goAt;
    data[o + 14] = brake;
    data[o + 15] = blink;
    count++;
  }

  function vary(c: RGB, amount: number): RGB {
    return [
      c[0] * (1 + (rng() - 0.5) * amount),
      c[1] * (1 + (rng() - 0.5) * amount),
      c[2] * (1 + (rng() - 0.5) * amount),
    ];
  }

  /**
   * Mercury-vapour street lamp: teal through cyan to blue-white. `hue` leans a whole street one way.
   * Haze strips blue with distance, so the same lamps read greener toward the horizon.
   */
  function mercury(hue: number): RGB {
    const k = rng() * 0.6 + hue * 0.55;
    if (k < 0.5) return vary([0.36, 0.98, 0.92], 0.16);
    if (k < 0.9) return vary([0.5, 0.96, 1.0], 0.14);
    return vary([0.72, 0.9, 1.0], 0.1);
  }

  function sodium(): RGB {
    return [1.0, 0.25 + 0.09 * rng(), 0.03 + 0.03 * rng()];
  }

  function streetLamp(x: number, z: number, hue: number): RGB {
    if (rng() >= sodiumChance(x, z)) return mercury(hue);
    // Seen across the whole basin, the far towns' lamps wash out toward pale amber.
    const far = smoothstep(12000, 26000, Math.hypot(x, z));
    return rng() < far * 0.7 ? vary([1.0, 0.74, 0.38], 0.2) : sodium();
  }

  /**
   * Whether something may stand here. `level` 0 is a side street or a house,
   * 1 a main street, 2 the avenue's own frontage. `rotated` says which street
   * grid is asking: the compass one, or an old district's turned one.
   */
  function allowed(x: number, z: number, level: number, rotated = false): boolean {
    if (Math.abs(freewayOffset(x, z)) < (level === 0 ? 75 : 30)) return false;
    if (level === 2) return true;
    if (inOldTown(x, z) !== rotated) return false;
    const empty = voidAmount(x, z);
    return empty === 0 || rng() >= empty * (level === 0 ? 1 : 0.6);
  }

  function houseLight(x: number, z: number): void {
    const k = rng();
    const col =
      k < 0.3
        ? vary(WARM, 0.2)
        : k < 0.8
          ? mercury(rng())
          : k < 0.965
            ? WHITE
            : k < 0.98
              ? RED
              : BLUE;
    push(x, z, 3, col, 0.1 + 0.5 * rng() ** 2, rng() < 0.25 ? 5 : 0);
  }

  interface Run {
    /** Typical gap between lamps, and how evenly they keep to it (1 = like clockwork). */
    step: number;
    regular: number;
    gain: number;
    hue: number;
    presence: number;
    pool: number;
    poolGain: number;
    /** Distance of the lamps from the street's centre line, and how far they stray from that. */
    side: number;
    wobble: number;
    /** Lamps on both kerbs, staggered. */
    alternate: boolean;
    level: number;
    rotated: boolean;
  }

  /** String lamps along a street from one point to another. */
  function lampLine(xa: number, za: number, xb: number, zb: number, run: Run): void {
    const len = Math.hypot(xb - xa, zb - za);
    if (len < 1) return;
    const ux = (xb - xa) / len;
    const uz = (zb - za) / len;
    paveLine(
      xa,
      za,
      xb,
      zb,
      run.level === 0 ? 6.5 : run.alternate ? 11 : 8,
      (x, z) =>
        inOldTown(x, z) === run.rotated &&
        Math.abs(freewayOffset(x, z)) > 30 &&
        (run.level > 0 || voidAmount(x, z) < 0.5),
    );
    let n = 0;
    for (let s = run.step * rng(); s < len; n++) {
      const x = xa + ux * s;
      const z = za + uz * s;
      s += run.step * (run.regular + (1 - run.regular) * 2 * rng());
      if (rng() > run.presence * density(x, z)) continue;
      if (!allowed(x, z, run.level, run.rotated)) continue;
      const off = (run.alternate ? (n & 1 ? 1 : -1) : 1) * run.side + (rng() - 0.5) * run.wobble;
      push(
        x - uz * off + ux * (rng() - 0.5) * run.wobble,
        z + ux * off + uz * (rng() - 0.5) * run.wobble,
        9,
        streetLamp(x, z, run.hue),
        run.gain * (0.7 + 0.6 * rng()),
        run.pool,
        0,
        0,
        0,
        run.poolGain,
      );
    }
  }

  /** Porch lights, yard lights and windows down both sides of a street. */
  function houseLine(
    xa: number,
    za: number,
    xb: number,
    zb: number,
    perMetre: number,
    rotated = false,
  ): void {
    const len = Math.hypot(xb - xa, zb - za);
    if (len < 1) return;
    const ux = (xb - xa) / len;
    const uz = (zb - za) / len;
    const count = Math.round(len * perMetre * (0.6 + 0.8 * rng()));
    for (let n = 0; n < count; n++) {
      const s = rng() * len;
      const off = (rng() < 0.5 ? -1 : 1) * (12 + 32 * rng());
      const x = xa + ux * s - uz * off;
      const z = za + uz * s + ux * off;
      if (rng() > density(x, z) * 0.85 || !allowed(x, z, 0, rotated)) continue;
      houseLight(x, z);
    }
  }

  const sideStreet = (gain: number, hue: number, rotated = false): Run => ({
    step: 46,
    regular: 0.5,
    gain,
    hue,
    presence: 0.72,
    pool: 8,
    poolGain: 1,
    side: rng() < 0.5 ? 5 : -5,
    wobble: 4.5,
    alternate: false,
    level: 0,
    rotated,
  });

  const mainStreet = (cls: number, gain: number, hue: number, rotated = false): Run => ({
    step: [46, 40, 33, 28][cls]!,
    regular: 0.8,
    gain,
    hue,
    presence: [0.66, 0.86, 0.96, 0.98][cls]!,
    pool: [8, 9, 10, 11][cls]!,
    poolGain: cls >= 2 ? 1.3 : 1,
    side: cls >= 2 ? 9 : 5,
    wobble: 3,
    alternate: cls >= 2,
    level: 1,
    rotated,
  });

  // --- Main streets. They still run with the compass, as the original's do,
  // but nothing about them is even: the gaps between them vary, some are grand
  // and some modest, stretches go dark, and a few simply stop.
  interface Major {
    pos: number;
    /** 2 a main street, 3 an arterial. */
    cls: number;
    gain: number;
    hue: number;
    /** A main street that only exists between these two cross streets. */
    from: number;
    to: number;
  }

  function layoutMajors(start: number, lo: number, hi: number, salt: number): Major[] {
    const list: Major[] = [];
    const add = (pos: number): void => {
      const n = list.length;
      const cls = rng() < 0.42 ? 3 : 2;
      list.push({
        pos,
        cls,
        gain: (cls === 3 ? 4.0 : 2.8) * (0.5 + ihash(n, salt, 3)),
        hue: ihash(n, salt, 4),
        from: -Infinity,
        to: Infinity,
      });
    };
    add(start);
    for (let p = start + 720 + 430 * rng(); p < hi; p += 720 + 430 * rng()) add(p);
    for (let p = start - 720 - 430 * rng(); p > lo; p -= 720 + 430 * rng()) add(p);
    return list.sort((a, b) => a.pos - b.pos);
  }

  const nsMajors = layoutMajors(0, X_MIN, X_MAX, 11);
  const ewMajors = layoutMajors(-340, Z_MIN, layout.south + 900, 12);
  for (const m of nsMajors) {
    if (m.pos === 0 || m.cls === 3 || rng() > 0.14) continue;
    const cut = ewMajors[Math.floor(rng() * ewMajors.length)]!.pos;
    if (rng() < 0.5) m.from = cut;
    else m.to = cut;
  }

  for (let a = 0; a < nsMajors.length; a++) {
    const m = nsMajors[a]!;
    if (m.pos === 0) continue;
    for (let b = 0; b + 1 < ewMajors.length; b++) {
      const z1 = ewMajors[b]!.pos;
      const z0 = ewMajors[b + 1]!.pos;
      if (z1 < m.from || z0 > m.to) continue;
      const h = ihash(a, b, 41);
      const run = mainStreet(m.cls, m.gain * (0.8 + 0.4 * ihash(a, b, 42)), m.hue);
      if (m.cls === 2 && h < 0.1) run.presence = 0.1;
      lampLine(m.pos, z0, m.pos, z1, run);
    }
  }
  for (let b = 0; b < ewMajors.length; b++) {
    const m = ewMajors[b]!;
    for (let a = 0; a + 1 < nsMajors.length; a++) {
      const h = ihash(a, b, 43);
      // East-west streets stay the quieter set, so the north-south lines carry the picture.
      const run = mainStreet(m.cls, m.gain * 0.55 * (0.8 + 0.4 * ihash(a, b, 44)), m.hue);
      run.poolGain = 1.2;
      if (m.cls === 2 && h < 0.14) run.presence = 0.1;
      lampLine(nsMajors[a]!.pos, m.pos, nsMajors[a + 1]!.pos, m.pos, run);
    }
  }

  // --- Neighbourhoods. Each block of land between four main streets was built
  // at one time to one plan, and the plans differ: block size, which way the
  // long blocks run, curving streets, yards and plants, or nothing at all.
  function tractVisible(x0: number, x1: number, z0: number, z1: number): boolean {
    for (let i = 0; i <= 2; i++) {
      for (let j = 0; j <= 2; j++) {
        if (nearest(x0 + ((x1 - x0) * i) / 2, z0 + ((z1 - z0) * j) / 2) >= 0) return true;
      }
    }
    return false;
  }

  /** Long blocks running along `z` when `turned` is false, along `x` when true. */
  function gridTract(
    x0: number,
    x1: number,
    z0: number,
    z1: number,
    pitch: number,
    turned: boolean,
    houses: number,
  ): void {
    // Work in (across, along): streets are spaced across and run along.
    const a0 = turned ? z0 : x0;
    const a1 = turned ? z1 : x1;
    const l0 = turned ? x0 : z0;
    const l1 = turned ? x1 : z1;
    const line = (ac: number, la: number, lb: number, run: Run): void => {
      if (turned) lampLine(la, ac, lb, ac, run);
      else lampLine(ac, la, ac, lb, run);
    };
    const across = a1 - a0;
    const along = l1 - l0;
    const n = Math.max(2, Math.round(across / pitch));
    const through = across > 700 ? Math.round(n / 2) : -1;
    for (let k = 1; k < n; k++) {
      const ac = a0 + ((k + (rng() - 0.5) * 0.3) * across) / n;
      let la = l0 + 14;
      let lb = l1 - 14;
      if (k === through) {
        line(ac, la, lb, mainStreet(1, 1.3 * (0.6 + 0.8 * rng()), rng()));
      } else {
        const r = rng();
        if (r < 0.06) continue;
        // Dead ends and T-junctions: the street gives out part-way through.
        if (r < 0.24) {
          const cut = along * (0.3 + 0.4 * rng());
          if (rng() < 0.5) la += cut;
          else lb -= cut;
        }
        line(ac, la, lb, sideStreet(0.75 * (0.5 + rng()), rng()));
      }
      if (turned) houseLine(la, ac, lb, ac, houses);
      else houseLine(ac, la, ac, lb, houses);
    }
    // Cross streets, fewer and dimmer.
    const m = Math.max(1, Math.round(along / (pitch * 2.1)));
    for (let k = 1; k < m; k++) {
      if (rng() < 0.2) continue;
      const la = l0 + ((k + (rng() - 0.5) * 0.3) * along) / m;
      const run = sideStreet(0.8 * (0.5 + rng()), rng());
      run.presence = 0.42;
      run.step = 56;
      if (turned) lampLine(la, a0 + 14, la, a1 - 14, run);
      else lampLine(a0 + 14, la, a1 - 14, la, run);
    }
  }

  /** A later subdivision: streets that wind together instead of running straight. */
  function windingTract(x0: number, x1: number, z0: number, z1: number): void {
    const n = Math.max(2, Math.round((x1 - x0) / 130));
    const sway = 30 + 45 * rng();
    const wave = 380 + 320 * rng();
    const phase = rng() * 6.28;
    const hue = rng();
    for (let k = 1; k < n; k++) {
      const base = x0 + ((x1 - x0) * k) / n;
      const gain = 0.75 * (0.5 + rng());
      for (let z = z0 + 20; z < z1 - 20; z += layout.map.cell * 0.8) {
        pave(base + sway * Math.sin((z / wave) * 6.28 + phase), z, 6.5);
      }
      for (let z = z0 + 20 + 46 * rng(); z < z1 - 20; z += 46 * (0.4 + 1.2 * rng())) {
        const x = base + sway * Math.sin((z / wave) * 6.28 + phase);
        if (rng() < 0.66 * density(x, z) && allowed(x, z, 0)) {
          push(x + (rng() - 0.5) * 10, z, 9, streetLamp(x, z, hue), gain * (0.7 + 0.6 * rng()), 8);
        }
        if (rng() < 0.5 * density(x, z)) {
          const hx = x + (rng() < 0.5 ? -1 : 1) * (12 + 30 * rng());
          if (allowed(hx, z, 0)) houseLight(hx, z + (rng() - 0.5) * 30);
        }
      }
    }
  }

  /** Warehouses, plants and yards: big dark roofs with islands of hard light between them. */
  function yardTract(x0: number, x1: number, z0: number, z1: number): void {
    const lots = 3 + Math.floor(rng() * 6);
    for (let n = 0; n < lots; n++) {
      const cx = x0 + 60 + rng() * Math.max(1, x1 - x0 - 120);
      const cz = z0 + 60 + rng() * Math.max(1, z1 - z0 - 120);
      if (!allowed(cx, cz, 0)) continue;
      const k = rng();
      const lamp: RGB = k < 0.45 ? sodium() : k < 0.8 ? COOL_WHITE : [0.45, 1.0, 0.85];
      const step = 28 + 14 * rng();
      const cols = 2 + Math.floor(rng() * 3);
      const rows = 1 + Math.floor(rng() * 4);
      for (let i = 0; i < cols; i++) {
        for (let j = 0; j < rows; j++) {
          if (rng() < 0.25) continue;
          push(
            cx + i * step + (rng() - 0.5) * 8,
            cz + j * step + (rng() - 0.5) * 8,
            11,
            vary(lamp, 0.1),
            1.2 + 1.4 * rng(),
            14,
            0,
            0,
            0,
            1.6,
          );
        }
      }
    }
    for (let n = 0; n < 4; n++) {
      const x = x0 + rng() * (x1 - x0);
      const z = z0 + rng() * (z1 - z0);
      if (allowed(x, z, 0)) push(x, z, 12, rng() < 0.5 ? COOL_WHITE : sodium(), 2 + 2.5 * rng(), 0);
    }
  }

  /**
   * A park, a golf course, a cemetery: dark, with at most a lit ballfield and a
   * few path lights. It takes one end of the land; houses fill the rest.
   */
  function openTract(ax0: number, ax1: number, az0: number, az1: number, pitch: number): void {
    let [x0, x1, z0, z1] = [ax0, ax1, az0, az1];
    const share = 0.4 + 0.3 * rng();
    const lowEnd = rng() < 0.5;
    if (rng() < 0.5) {
      const split = x0 + (x1 - x0) * (lowEnd ? share : 1 - share);
      if (lowEnd) {
        gridTract(split, x1, z0, z1, pitch, false, 0.0105);
        x1 = split;
      } else {
        gridTract(x0, split, z0, z1, pitch, false, 0.0105);
        x0 = split;
      }
    } else {
      const split = z0 + (z1 - z0) * (lowEnd ? share : 1 - share);
      if (lowEnd) {
        gridTract(x0, x1, split, z1, pitch, false, 0.0105);
        z1 = split;
      } else {
        gridTract(x0, x1, z0, split, pitch, false, 0.0105);
        z0 = split;
      }
    }
    if (rng() < 0.35) {
      const cx = x0 + (x1 - x0) * (0.25 + 0.5 * rng());
      const cz = z0 + (z1 - z0) * (0.25 + 0.5 * rng());
      for (let n = 0; n < 6; n++) {
        if (rng() < 0.3 || !allowed(cx, cz, 0)) continue;
        push(
          cx + (n % 3) * 42,
          cz + Math.floor(n / 3) * 70,
          16,
          COOL_WHITE,
          3 + 2 * rng(),
          18,
          0,
          0,
          0,
          2,
        );
      }
    }
    for (let n = 0; n < 5; n++) {
      const x = x0 + rng() * (x1 - x0);
      const z = z0 + rng() * (z1 - z0);
      if (allowed(x, z, 0)) push(x, z, 4, mercury(rng()), 0.15 + 0.3 * rng(), 0);
    }
  }

  for (let a = 0; a + 1 < nsMajors.length; a++) {
    for (let b = 0; b + 1 < ewMajors.length; b++) {
      const x0 = nsMajors[a]!.pos;
      const x1 = nsMajors[a + 1]!.pos;
      const z0 = ewMajors[b]!.pos;
      const z1 = ewMajors[b + 1]!.pos;
      if (!tractVisible(x0, x1, z0, z1)) continue;
      const plan = ihash(a, b, 51);
      const pitch = 92 + 75 * ihash(a, b, 52) ** 1.5;
      // Along the avenue the first miles stay residential, as they are in the shot.
      const frontage = (x0 === 0 || x1 === 0) && z1 > -(layout.travel + 2080);
      if (plan < (frontage ? 0.74 : 0.56)) gridTract(x0, x1, z0, z1, pitch, false, 0.0105);
      else if (plan < (frontage ? 0.86 : 0.66))
        gridTract(x0, x1, z0, z1, 88 + 10 * rng(), false, 0.02);
      else if (plan < (frontage ? 0.94 : 0.76)) gridTract(x0, x1, z0, z1, pitch, true, 0.0105);
      else if (frontage || plan < 0.83) openTract(x0, x1, z0, z1, pitch);
      else if (plan < 0.91) windingTract(x0, x1, z0, z1);
      else yardTract(x0, x1, z0, z1);
    }
  }

  // --- Old districts, on their own turned grids.
  for (let n = 0; n < layout.oldTowns.length; n++) {
    const town = layout.oldTowns[n]!;
    const cos = Math.cos((town.angle * Math.PI) / 180);
    const sin = Math.sin((town.angle * Math.PI) / 180);
    const reach = Math.max(town.rx, town.rz) * 1.25;
    const at = (u: number, v: number): [number, number] => [
      town.cx + u * cos - v * sin,
      town.cz + u * sin + v * cos,
    ];
    const pitch = 100 + 30 * ihash(n, 1, 61);
    let k = 0;
    for (let u = -reach; u <= reach; u += pitch * (0.85 + 0.3 * rng()), k++) {
      const [xa, za] = at(u, -reach);
      const [xb, zb] = at(u, reach);
      if (k % 6 === 0)
        lampLine(xa, za, xb, zb, mainStreet(2, 2.6 * (0.6 + 0.8 * rng()), rng(), true));
      else lampLine(xa, za, xb, zb, sideStreet(0.8 * (0.5 + rng()), rng(), true));
      houseLine(xa, za, xb, zb, 0.011, true);
    }
    k = 0;
    for (let v = -reach; v <= reach; v += pitch * 2.1 * (0.85 + 0.3 * rng()), k++) {
      const [xa, za] = at(-reach, v);
      const [xb, zb] = at(reach, v);
      if (k % 4 === 0)
        lampLine(xa, za, xb, zb, mainStreet(2, 2.0 * (0.6 + 0.8 * rng()), rng(), true));
      else {
        const run = sideStreet(0.8 * (0.5 + rng()), rng(), true);
        run.presence = 0.42;
        lampLine(xa, za, xb, zb, run);
      }
    }
  }

  // --- The avenue: twin rows of lamps down the middle of the shot.
  const clearFrontage = (z: number): boolean => Math.abs(freewayOffset(0, z)) > 110;
  // It thins out over its last ten kilometres and is gone where the city is.
  const AVENUE_END = -24000;
  paveLine(0, layout.south + 200, 0, AVENUE_END, 17);
  for (let z = layout.south + 200; z > AVENUE_END; z -= 30) {
    const taper = smoothstep(AVENUE_END + 11000, AVENUE_END, z);
    if (rng() < taper) continue;
    const orange = z < layout.sodiumFrom && z > layout.sodiumTo;
    for (const side of [-1, 1]) {
      const col = orange
        ? sodium()
        : z > layout.sodiumFrom
          ? vary([0.5, 0.92, 1.0], 0.12)
          : mercury(0.8);
      const lz = z + (side > 0 ? 15 : 0) + (rng() - 0.5) * 3;
      push(
        side * 14,
        lz,
        10,
        col,
        (orange ? 2.5 : z > layout.sodiumFrom ? 2.4 : 1.5) *
          (0.8 + 0.4 * rng()) *
          (1 - 0.6 * taper),
        13,
        0,
        0,
        0,
        orange ? 1.0 : 1.3,
      );
    }
    // Shopfronts and signs strung along both kerbs.
    for (const side of [-1, 1]) {
      if (z < -20000 || rng() > 0.55 || !clearFrontage(z)) continue;
      const k = rng();
      const col =
        k < 0.38
          ? WHITE
          : k < 0.6
            ? WARM
            : k < 0.76
              ? mercury(0.5)
              : k < 0.87
                ? RED
                : k < 0.94
                  ? YELLOW
                  : BLUE;
      push(
        side * (24 + rng() * 26),
        z + rng() * 30,
        5,
        col,
        0.3 + rng() * 1.1,
        rng() < 0.4 ? 6 : 0,
      );
    }
  }

  // --- Commercial corners: lit lots, filling-station canopies, signage.
  function corner(cx: number, cz: number, size: number): void {
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        if (rng() > 0.4 + 0.55 * size) continue;
        const w = 30 + rng() * (30 + 60 * size);
        const d = 26 + rng() * (24 + 40 * size);
        const lx = cx + sx * (20 + w / 2);
        const lz = cz + sz * (17 + d / 2);
        const k = rng();
        const lamp: RGB =
          k < 0.5 ? COOL_WHITE : k < 0.8 ? [0.45, 1.0, 0.85] : k < 0.92 ? [1.0, 0.85, 0.6] : AMBER;
        const step = 22 + rng() * 9;
        for (let gx = -w / 2 + step / 2; gx < w / 2; gx += step) {
          for (let gz = -d / 2 + step / 2; gz < d / 2; gz += step) {
            if (rng() < 0.5) continue;
            push(
              lx + gx + (rng() - 0.5) * 9,
              lz + gz + (rng() - 0.5) * 9,
              10,
              vary(lamp, 0.1),
              0.9 + 1.4 * rng(),
              13,
              0,
              0,
              0,
              1.5,
            );
          }
        }
        if (size > 0.3 && rng() < 0.4 + 0.45 * size) {
          // A filling station or car lot: a tight, uneven knot of hard white
          // lamps, bright enough to wash out the concrete under them.
          const px = cx + sx * (22 + rng() * 14);
          const pz = cz + sz * (20 + rng() * 14);
          const turn = rng() * Math.PI;
          const lamps = 3 + Math.floor(rng() * 5);
          for (let n = 0; n < lamps; n++) {
            const along = ((n >> 1) - lamps / 4) * (5.5 + 2.5 * rng());
            const across = (n & 1 ? 1 : -1) * (2 + 1.5 * rng());
            push(
              px + along * Math.cos(turn) - across * Math.sin(turn) + (rng() - 0.5) * 2.5,
              pz + along * Math.sin(turn) + across * Math.cos(turn) + (rng() - 0.5) * 2.5,
              6,
              vary([0.88, 1.0, 0.96], 0.14),
              0.8 + 1.3 * rng(),
              6,
              0,
              0,
              0,
              3,
            );
          }
        }
        const signs = 1 + Math.floor(rng() * (2 + 4 * size));
        for (let s = 0; s < signs; s++) {
          const q = rng();
          const col = q < 0.2 ? RED : q < 0.38 ? YELLOW : q < 0.5 ? BLUE : q < 0.6 ? GREEN : WHITE;
          push(lx + (rng() - 0.5) * w, lz + (rng() - 0.5) * d, 8, col, 0.5 + rng() * 0.9, 0);
        }
      }
    }
    // Signals over the junction. Close to, the avenue's work properly: see signals().
    if (layout.traffic.close && cx === 0) return;
    push(cx + 6, cz + 6, 6, rng() < 0.5 ? RED : GREEN, 0.3, 0);
  }

  // Where the avenue meets a cross street: every main one, and a lesser street
  // somewhere between each pair, run out a few blocks either side.
  const avenueAt = nsMajors.findIndex((m) => m.pos === 0);
  const junctions: { z: number; cls: number }[] = [];
  for (let b = 0; b < ewMajors.length; b++) {
    const m = ewMajors[b]!;
    junctions.push({ z: m.pos, cls: m.cls });
    const next = ewMajors[b + 1];
    if (!next) continue;
    const z = m.pos + (next.pos - m.pos) * (0.4 + 0.2 * rng());
    junctions.push({ z, cls: 1 });
    const west = nsMajors[avenueAt - 1]!.pos;
    const east = nsMajors[avenueAt + 1]!.pos;
    lampLine(
      west * (0.5 + 0.5 * rng()),
      z,
      east * (0.5 + 0.5 * rng()),
      z,
      mainStreet(1, 1.1, rng()),
    );
  }
  const clearOfFreeway = (x: number, z: number): boolean => Math.abs(freewayOffset(x, z)) > 160;

  for (const { z, cls } of junctions) {
    if (z < -22000 || !clearOfFreeway(0, z)) continue;
    corner(0, z, cls === 3 ? 1 : cls === 2 ? 0.65 : 0.25);
  }
  for (let a = 0; a < nsMajors.length; a++) {
    if (a === avenueAt) continue;
    for (let b = 0; b < ewMajors.length; b++) {
      const x = nsMajors[a]!.pos;
      const z = ewMajors[b]!.pos;
      const d = nearest(x, z);
      if (d < 0 || !clearOfFreeway(x, z) || inOldTown(x, z) || voidAmount(x, z) > 0.4) continue;
      if (d < 13000) corner(x, z, 0.15 + 0.4 * ihash(a, b, 31));
      else push(x, z, 10, COOL_WHITE, 3 + 3 * rng(), 0);
    }
  }

  // --- Yard and stadium lighting: tight banks of amber lamps.
  function bank(cx: number, cz: number, cols: number, rows: number): void {
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        push(
          cx + (c - (cols - 1) / 2) * 46,
          cz + r * 62,
          14,
          vary(AMBER, 0.1),
          5 + rng() * 2.5,
          16,
          0,
          0,
          0,
          2,
        );
      }
    }
  }
  bank(layout.bank[0], layout.bank[1], 7, 2);
  for (let n = 0; n < 60; n++) {
    bank(
      X_MIN + rng() * (X_MAX - X_MIN),
      -3000 + rng() * (Z_MIN + 3000),
      3 + Math.floor(rng() * 5),
      1 + Math.floor(rng() * 2),
    );
  }

  // --- Things that stand up out of the carpet. Broadcast masts with red
  // warning lights, on the flat and along the ridges; and one far downtown,
  // a knot of lit towers.
  function mast(x: number, z: number, height: number): void {
    const period = 0.5 + 0.25 * rng();
    push(x, z, height, RED, 3 + 2 * rng(), 0, 0, 0, 1, 1, FREE, FREE, 0, period);
    for (let h = height * 0.33; h < height * 0.9; h += height * 0.33)
      push(x, z, h, RED, 1.2, 0, 0, 0, 1);
  }
  for (let n = 0; n < 26; n++) {
    const bearing = (rng() - 0.6) * 2.2 * layout.side;
    const d = 5000 + 30000 * rng();
    mast(Math.sin(bearing) * d, -Math.cos(bearing) * d - 1500, 150 + 260 * rng());
  }
  for (let n = 0, placed = 0; n < 4000 && placed < 9; n++) {
    const x = X_MIN + rng() * (X_MAX - X_MIN);
    const z = Z_MIN + rng() * (layout.south - Z_MIN);
    if (terrain(x, z) < 240 || nearest(x, z) < 0) continue;
    placed++;
    const masts = 2 + Math.floor(rng() * 5);
    for (let k = 0; k < masts; k++)
      mast(x + (rng() - 0.5) * 500, z + (rng() - 0.5) * 500, 60 + 120 * rng());
  }
  for (let n = 0; n < 34; n++) {
    const x = layout.downtown[0] + (rng() - 0.5) * 900 * (0.4 + rng());
    const z = layout.downtown[1] + (rng() - 0.5) * 1100 * (0.4 + rng());
    const height = 50 + 230 * rng() ** 2;
    const k = rng();
    const glass: RGB = k < 0.5 ? WHITE : k < 0.8 ? [1.0, 0.82, 0.55] : COOL_WHITE;
    for (let h = 12; h < height; h += 13 + 8 * rng()) {
      if (rng() < 0.7)
        push(x + (rng() - 0.5) * 30, z, h, vary(glass, 0.15), 0.5 + 0.9 * rng(), 0, 0, 0, 1);
    }
    if (height > 120) push(x, z, height + 6, RED, 1.4, 0, 0, 0, 1);
  }

  // --- Isolated bright lamps: ballfields, rooftops, towers.
  const singles = Math.round(((X_MAX - X_MIN) * (layout.south - Z_MIN) * 3) / 1e6);
  for (let n = 0; n < singles; n++) {
    const x = X_MIN + rng() * (X_MAX - X_MIN);
    const z = Z_MIN + rng() * (layout.south - Z_MIN);
    const k = rng();
    const col = k < 0.5 ? COOL_WHITE : k < 0.75 ? WHITE : k < 0.9 ? BLUE : RED;
    push(x, z, 12, col, 2.5 + rng() * 3, rng() < 0.5 ? 12 : 0, 0, 0, 0, 0.8);
  }

  // --- Traffic. Tail-lights recede up the right-hand lanes, headlights come
  // down the left.
  const CAR_SPEED = layout.traffic.speed;
  const STREET_SPEED = CAR_SPEED * layout.traffic.streets;
  const START_WAVE = layout.traffic.startWave;
  /** Signals run a cycle of half green, half red (screen time). */
  const SIGNAL_HALF = 9;
  /** By the tower people are seen to cross, at a walk, so there the lights hold this long once they change. */
  const CROSSING_HOLD = 24;

  /** Matches the shader: a smooth max(x, 0), used to work out where a braking car comes to rest. */
  const since = (x: number): number => 0.5 * (x + Math.sqrt(x * x + layout.traffic.ease));

  // Which way the camera faces, on the ground, taken at the middle of the take.
  const gaze = cameraAt(take, take.seconds / 2).fwd;

  // Close to, vehicles are of all sorts and some of them turn off, so they are
  // only noted down at first. Their variety is drawn from numbers of its own.
  let vehicles: Vehicle[] = [];
  const wheels = mulberry32(take.seed ^ 0x3a7c);

  /**
   * One vehicle. Which lights it shows depends only on which way it is going:
   * everything travelling with the camera's gaze is seen from behind (red
   * tail-lights, which flare when it brakes) and everything coming against it
   * is seen from ahead (headlights and their throw on the road). So every
   * vehicle in a stream shows the same light. (x, z) is its front. Returns how
   * much longer it is than a car.
   */
  const receding = (vx: number, vz: number): boolean => vx * gaze[0] + vz * gaze[2] > 0;
  function car(
    road: Road,
    x: number,
    z: number,
    vx: number,
    vz: number,
    stopAt = FREE,
    goAt = FREE,
    dim = 1,
    meets: Meeting | null = null,
  ): number {
    if (layout.traffic.close) {
      const kind = pickKind(road, wheels);
      vehicles.push({ kind, x, z, vx, vz, stopAt, goAt, dim, meets, path: null });
      return extraLength(kind);
    }
    if (receding(vx, vz)) {
      push(x, z, 1, RED, (0.32 + 0.2 * rng()) * dim, 0, vx, vz, 1, 1, stopAt, goAt, 1.5);
    } else {
      // Standing nose to tail, most of a car's beam is lost on the one in front.
      const gain = (0.55 + 0.75 * rng()) * dim;
      push(x, z, 1, HEADLIGHT, gain, 6, vx, vz, 1, 2.2, stopAt, goAt, -0.5);
    }
    return 0;
  }

  /** Light the vehicles noted down, once it is settled where each of them goes. */
  function lightVehicles(): void {
    const { overhead, streams, ease } = layout.traffic;
    if (!streams) {
      vehicles = manoeuvre(
        vehicles,
        take.seconds,
        ease,
        (x, z) => Math.abs(x) < 900 && z < 900 && z > -2400,
        wheels,
      );
      const { avenueRed, change } = junction;
      vehicles = obeySignal(
        vehicles,
        { x: 0, z: CROSSING, halfX: 23, halfZ: 15 },
        (avenue, t) =>
          avenue === avenueRed ? t < change : t > change && t < change + CROSSING_HOLD,
        take.seconds,
        ease,
      );
    }
    for (const v of vehicles) {
      // An indicator's lamps blink together, so all of a vehicle's share a number.
      const own = wheels();
      for (const l of lampsOf(v, receding(v.vx, v.vz), overhead, wheels)) {
        const before = count;
        push(
          l.x,
          l.z,
          l.height,
          l.rgb,
          l.gain,
          l.pool,
          v.vx,
          v.vz,
          l.clear,
          l.aux,
          v.stopAt,
          v.goAt,
          l.brake,
          l.blink,
        );
        if (count === before) continue;
        const o = before * INSTANCE_FLOATS;
        if (l.blink > 0) data[o + 3] = own;
        data.set(l.path, o + 16);
      }
    }
  }

  /**
   * Traffic on one approach to a signal. `line` is where the first car stops,
   * `(ux, uz)` the direction of travel, and the lanes sit `side` metres across
   * it. If the light is red at the start a queue is waiting and pulls away in a
   * wave at `change`; otherwise a platoon runs through until then, and the cars
   * behind it brake into a queue that is released when the light changes `back`.
   */
  function approach(
    lineX: number,
    lineZ: number,
    ux: number,
    uz: number,
    lanes: readonly number[],
    redAtStart: boolean,
    change: number,
    back: number,
    dim: number,
    open: boolean,
  ): void {
    const onAvenue = ux === 0;
    for (const side of lanes) {
      const road: Road = !onAvenue ? "crossing" : side > 6 ? "kerb" : "middle";
      const meets = (toLine: number): Meeting => ({ toLine, onAvenue, lane: side, open });
      const speed = CAR_SPEED * (0.88 + 0.24 * rng());
      const vx = ux * speed;
      const vz = uz * speed;
      // Lanes are offset to the right of travel. No two drivers stop in quite
      // the same place across the lane, or leave the same gap to the car ahead.
      const at = (back: number): [number, number] => {
        const across = side + (rng() - 0.5) * 1.6;
        return [lineX - ux * back - uz * across, lineZ - uz * back + ux * across];
      };
      const gap = (): number => 5.5 + 7 * rng() ** 2 + (rng() < 0.12 ? 7 : 0);
      // Most queues are a few cars; now and then a long one.
      const length = (): number => 1 + Math.floor(9 * rng() ** 2);
      let behind = 2 * rng();
      // Whatever a long vehicle takes up beyond a car's length, on top of the gap behind it.
      let extra = 0;
      if (redAtStart) {
        const waiting = length();
        let k = 0;
        for (; k < waiting; k++, behind += gap() + extra) {
          const [x, z] = at(behind);
          const go = change + 0.5 + k * START_WAVE + 0.15 * rng();
          extra = car(road, x, z, vx, vz, -100, go, dim, meets(behind));
        }
        // Latecomers that roll up and join the back of the queue before it moves.
        let arrive = 0.8 + 2 * rng();
        for (
          const last = k + 3;
          arrive < change - 0.5 && k < last;
          k++, behind += gap() + extra, arrive += 0.9 + 1.6 * rng()
        ) {
          const off = behind + speed * (arrive + since(-arrive));
          const [x, z] = at(off);
          const go = change + 0.5 + k * START_WAVE;
          extra = car(road, x, z, vx, vz, arrive, go, dim, meets(off));
        }
      } else {
        // The platoon that makes the light.
        for (
          let pass = 0.2 + rng();
          pass < change - 0.4;
          pass += 0.25 + 0.9 * rng() ** 2 + extra / speed
        ) {
          const [x, z] = at(speed * pass);
          extra = car(road, x, z, vx, vz, FREE, FREE, dim, meets(speed * pass));
        }
        // And the ones that do not.
        const caught = length();
        let arrive = change + 0.4;
        for (let k = 0; k < caught; k++, behind += gap() + extra, arrive += 0.35 + 0.6 * rng()) {
          const off = behind + speed * (arrive + since(-arrive));
          const [x, z] = at(off);
          const go = back + 0.5 + k * START_WAVE;
          extra = car(road, x, z, vx, vz, arrive, go, dim, meets(off));
        }
      }
    }
  }

  /**
   * The lamps of one junction's signals that face the camera: red, amber and
   * green on the far side, on the same clock as the traffic they stop.
   * A standing lamp with a stop and a go time changes brightness between them.
   */
  function signals(z: number, avenueRed: boolean, change: number, back: number): void {
    const show = (x: number, y: number, col: RGB, from: number, to: number, lit: boolean): void => {
      // `lit` lamps burn except between the two times; the others only between them.
      const K = 400;
      push(x, z - 15, y, col, lit ? 1.1 : 1.1 / (1 + K), 0, 0, 0, 1, 1, from, to, lit ? -1 : K);
    };
    for (const x of [6, 13]) {
      const y = x === 6 ? 6.4 : 3.6;
      show(x, y + 0.7, RED, change, back, avenueRed);
      show(x, y - 0.7, GREEN, change, avenueRed ? back - 0.9 : back, !avenueRed);
      const amber = avenueRed ? back : change;
      show(x, y, YELLOW, amber - 0.9, amber, false);
    }
  }

  let junction: Junction = { avenueRed: false, change: 0 };
  // Every signal along the avenue, with the cross street running on the opposite phase.
  for (let j = 0; j < junctions.length; j++) {
    const { z, cls } = junctions[j]!;
    if (z < -17000 || !clearOfFreeway(0, z)) continue;
    const phase = ihash(j, 7, 77) * SIGNAL_HALF * 2;
    const avenueRed = phase >= SIGNAL_HALF;
    const change = Math.max(0.6, (avenueRed ? SIGNAL_HALF * 2 : SIGNAL_HALF) - phase);
    const byTower = layout.traffic.close && z === CROSSING;
    const back = change + (byTower ? CROSSING_HOLD : SIGNAL_HALF);
    if (z === CROSSING) junction = { avenueRed, change };
    if (layout.traffic.streams) continue;
    if (layout.traffic.close) signals(z, avenueRed, change, back);
    // Northbound traffic stops on the near side of the junction, southbound on the far side.
    approach(0, z + 16, 0, -1, [4, 7.5], avenueRed, change, back, 1, cls >= 2);
    approach(0, z - 16, 0, 1, [4, 7.5], avenueRed, change, back, 1, cls >= 2);
    if (cls >= 2) {
      approach(-24, z, 1, 0, [5.5], !avenueRed, change, back, 0.6, true);
      approach(24, z, -1, 0, [5.5], !avenueRed, change, back, 0.6, true);
    }
  }

  // Time-lapse runs the signals together into bunches, one after another, that never stop.
  if (layout.traffic.streams) {
    const run = CAR_SPEED * take.seconds;
    for (const lane of [-7.5, -4, 4, 7.5]) {
      const north = lane > 0;
      const speed = CAR_SPEED * (0.92 + 0.16 * rng());
      const from = north ? 1500 + run : 1500;
      const to = north ? -14000 : -14000 - run;
      for (let z = from; z > to;) {
        const bunch = vnoise(z / 260, lane, 91);
        z -= 7 + 24 * rng() + 90 * smoothstep(0.6, 0.3, bunch) * rng();
        const road = Math.abs(lane) > 6 ? "kerb" : "middle";
        const extra = car(road, lane + (rng() - 0.5), z, 0, north ? -speed : speed);
        // A long one going north would reach back into the one before it.
        if (north) vehicles.at(-1)!.z -= extra;
        z -= extra;
      }
    }
  }

  // Elsewhere, loose platoons on the bigger streets.
  function platoonsNS(x0: number, zFrom: number, zTo: number, gap: number): void {
    for (const lane of [-4, 4]) {
      const away = lane > 0;
      for (let z = zFrom - gap * rng(); z > zTo; z -= gap * (0.5 + rng())) {
        const speed = STREET_SPEED * (0.8 + 0.4 * rng()) * (away ? -1 : 1);
        const cars = 2 + Math.floor(rng() * 7);
        for (let k = 0; k < cars; k++)
          car("street", x0 + lane, z - k * (10 + 14 * rng()), 0, speed, FREE, FREE, 0.8);
      }
    }
  }
  function platoonsEW(z0: number, xFrom: number, xTo: number, gap: number): void {
    for (const lane of [-5.5, 5.5]) {
      for (let x = xFrom + gap * rng(); x < xTo; x += gap * (0.5 + rng())) {
        // The avenue's own junctions are handled above.
        if (Math.abs(x) < 500) continue;
        const speed = STREET_SPEED * (0.8 + 0.4 * rng()) * (lane > 0 ? 1 : -1);
        const cars = 2 + Math.floor(rng() * 5);
        for (let k = 0; k < cars; k++)
          car("street", x - k * (10 + 14 * rng()), z0 + lane, speed, 0, FREE, FREE, 0.5);
      }
    }
  }
  for (const m of nsMajors) {
    if (m.pos === 0 || Math.abs(m.pos) > 9000) continue;
    platoonsNS(
      m.pos,
      Math.min(layout.south + 900, m.to),
      Math.max(-13000, m.from),
      m.cls === 3 ? 420 : 700,
    );
  }
  for (const m of ewMajors) {
    if (m.pos < -13000) continue;
    platoonsEW(m.pos, -9000, 9000, m.cls === 3 ? 450 : 750);
  }

  // --- The freeway. No lamps along it, just the two streams of traffic: white
  // coming down toward the camera, red climbing away, both at a steady run.
  const freeway = layout.freeway;
  if (freeway) {
    const run = Math.hypot(1, freeway.slope);
    const fx = 1 / run;
    const fz = -freeway.slope / run;
    const FREEWAY_SPEED = CAR_SPEED * layout.traffic.freeway;
    paveLine(-42000 * fx, freeway.z - 42000 * fz, 34000 * fx, freeway.z + 34000 * fz, 24);
    for (const lane of [-17, -13.5, -10, 10, 13.5, 17]) {
      const outbound = lane > 0;
      const speed = FREEWAY_SPEED * (0.92 + 0.16 * rng()) * (outbound ? 1 : -1);
      for (let s = -42000; s < 34000; s += 9 + 85 * rng() ** 2) {
        // Lanes sit to the right of travel.
        const x = s * fx - fz * lane;
        const z = freeway.z + s * fz + fx * lane;
        s += car("freeway", x, z, fx * speed, fz * speed, FREE, FREE, 0.85);
      }
    }
    // Interchanges: a knot of tall sodium masts wherever a main street passes under.
    for (const m of nsMajors) {
      const cz = freeway.z - freeway.slope * m.pos;
      if (nearest(m.pos, cz) < 0) continue;
      const masts = m.pos === 0 ? 6 : 3 + Math.floor(rng() * 3);
      for (let n = 0; n < masts; n++) {
        const along = (rng() - 0.5) * 260;
        const out = (rng() < 0.5 ? -1 : 1) * (40 + 60 * rng());
        push(
          m.pos + along * fx - fz * out,
          cz + along * fz + fx * out,
          30,
          sodium(),
          3.5 + 2.5 * rng(),
          20,
          0,
          0,
          0,
          1.6,
        );
      }
    }
  }

  if (vehicles.length > 0) lightVehicles();

  // --- Buildings tall enough to stand in front of the city, and the lights on their roofs.
  let buildings: Building[] = [];
  let glow: GlowMap | null = null;
  let people = new Float32Array(0);
  if (take.piece === "tower") {
    const map = { ...layout.map, width: mapW, height: mapH };
    const downtown = layDowntown(take, map, paved, (x, z) => !inOldTown(x, z));
    buildings = downtown.buildings;
    count = clearInside(data, count, buildings);
    for (const l of downtown.lights)
      push(l.x, l.z, l.y, l.rgb, l.gain, 0, 0, 0, 1, 1, FREE, FREE, 0, l.blink);
    glow = glowMap(map, data, count, INSTANCE_FLOATS);
    const roads: Roads = {
      junction,
      crossStreets: junctions.filter((j) => j.cls >= 2).map((j) => j.z),
      busy: (area) => busyTimes(vehicles, area, take.seconds, layout.traffic.ease),
    };
    const street = openShops(take, buildings, roads, (x, z) => {
      const i = Math.floor((x - map.x0) / map.cell);
      const j = Math.floor((z - map.z0) / map.cell);
      return i >= 0 && j >= 0 && i < mapW && j < mapH && paved[j * mapW + i] !== 0;
    });
    buildings = nearestFirst(take, [...buildings, ...street.parts]);
    people = stepAside(street.people, PERSON_FLOATS, vehicles, take.seconds, layout.traffic.ease);
    // Light with no lamp to be seen, as ahead of a car. Its stop time is when the shop shuts.
    for (const s of street.spills)
      push(s.x, s.z, 0, s.rgb, s.gain, s.radius, 0, 0, 2, 1.1, s.closes, FREE);
  }

  // Second channel of the street map: the paving spread outward by a couple of
  // house-depths, which is how far the roofs stand back from it.
  const near = new Float32Array(paved);
  const pass = new Float32Array(paved.length);
  const REACH = 3;
  for (let round = 0; round < 2; round++) {
    for (let j = 0; j < mapH; j++) {
      let sum = 0;
      for (let i = -REACH; i < mapW; i++) {
        if (i + REACH < mapW) sum += near[j * mapW + i + REACH]!;
        if (i - REACH - 1 >= 0) sum -= near[j * mapW + i - REACH - 1]!;
        if (i >= 0) pass[j * mapW + i] = sum / (2 * REACH + 1);
      }
    }
    for (let i = 0; i < mapW; i++) {
      let sum = 0;
      for (let j = -REACH; j < mapH; j++) {
        if (j + REACH < mapH) sum += pass[(j + REACH) * mapW + i]!;
        if (j - REACH - 1 >= 0) sum -= pass[(j - REACH - 1) * mapW + i]!;
        if (j >= 0) near[j * mapW + i] = sum / (2 * REACH + 1);
      }
    }
  }
  const plan = new Uint8Array(mapW * mapH * 2);
  for (let n = 0; n < paved.length; n++) {
    plan[n * 2] = paved[n]!;
    plan[n * 2 + 1] = near[n]!;
  }

  const instances = data.subarray(0, count * INSTANCE_FLOATS);
  const streets: StreetMap = {
    data: plan,
    width: mapW,
    height: mapH,
    x0: layout.map.x0,
    z0: layout.map.z0,
    spanX: layout.map.spanX,
    spanZ: layout.map.spanZ,
  };
  const houses =
    take.piece === "flight"
      ? raiseHouses(instances, count, INSTANCE_FLOATS, streets, -(layout.travel + 2000), nearest)
      : new Float32Array(0);
  const within = vehicles.filter((v) => {
    const d = nearest(v.x, v.z);
    return d >= 0 && d < BODY_REACH;
  });
  return {
    instances,
    count,
    streets,
    buildings,
    glow,
    people,
    vehicles: bodies(within, wheels),
    houses,
  };
}

/** Drop the standing lamps that a building has been put on top of. Returns how many lights are left. */
function clearInside(data: Float32Array, count: number, buildings: readonly Building[]): number {
  let kept = 0;
  for (let n = 0; n < count; n++) {
    const o = n * INSTANCE_FLOATS;
    const x = data[o]!;
    const z = data[o + 1]!;
    const moving = data[o + 8] !== 0 || data[o + 9] !== 0;
    if (
      !moving &&
      buildings.some((b) => Math.abs(x - b.x) < b.halfX + 1 && Math.abs(z - b.z) < b.halfZ + 1)
    )
      continue;
    if (kept !== n) data.copyWithin(kept * INSTANCE_FLOATS, o, o + INSTANCE_FLOATS);
    kept++;
  }
  return kept;
}
