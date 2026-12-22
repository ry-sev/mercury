import type { RGB } from "@/city.ts";
import { type Building, FACADE } from "@/downtown.ts";
import { mulberry32 } from "@/random.ts";
import { CROSSING, type TowerTake } from "@/tower.ts";

/** Light from a shop or a sign that lands on the pavement. */
export interface Spill {
  x: number;
  z: number;
  rgb: RGB;
  gain: number;
  radius: number;
  /** How far through a time-lapse night it is switched off, 0 to 1. */
  closes: number;
}

/** The signals at the crossing by the tower: which way they stand as the take begins, and when they change. */
export interface Junction {
  avenueRed: boolean;
  change: number;
}

export interface StreetLife {
  parts: Building[];
  spills: Spill[];
  /** One person per 16 floats, laid out as the lamps are: see src/shaders/people.wgsl. */
  people: Float32Array<ArrayBuffer>;
}

export const PERSON_FLOATS = 16;

/** Kerb to building, either side of the avenue's centre line. */
const KERB = 14.4;
const WALKED = 21;
/** Nobody nearer than this to the horizon can be made out, so nobody is put there. */
const FURTHEST = -1500;

const NEON: readonly RGB[] = [
  [1.0, 0.07, 0.04], // the red of plain neon, commonest by far
  [1.0, 0.07, 0.04],
  [1.0, 0.24, 0.05],
  [1.0, 0.12, 0.42],
  [0.12, 0.42, 1.0],
  [0.1, 0.9, 0.38],
  [1.0, 0.66, 0.16],
  [0.75, 0.9, 1.0],
];
/** What shops are lit by: bulbs, tubes of several shades, a bar's low amber, the blue of televisions. */
const INSIDE: readonly RGB[] = [
  [1.0, 0.62, 0.25],
  [1.0, 0.72, 0.36],
  [1.0, 0.86, 0.58],
  [0.78, 1.0, 0.86],
  [0.82, 0.95, 1.0],
  [0.85, 0.36, 0.12],
  [1.0, 0.66, 0.3],
  [1.0, 0.8, 0.48],
  [0.55, 0.72, 1.0],
];
const CANVAS: readonly RGB[] = [
  [1.3, 0.14, 0.1],
  [0.14, 0.5, 0.24],
  [0.16, 0.26, 0.75],
  [1.4, 0.9, 0.3],
  [0.7, 0.32, 0.14],
];

/**
 * Open the shops along the avenue, and wherever else a building's wall gives on
 * to a street: a front of its own for each, and on some an awning, a sign along
 * the front or one hung out over the pavement. The camera looks down the avenue
 * almost edge-on to its walls, so it is what stands out from them that shows.
 *
 * Its own random numbers, so that adding a shop moves nothing else in the city.
 */
export function openShops(
  take: TowerTake,
  buildings: readonly Building[],
  junction: Junction,
  paved: (x: number, z: number) => boolean,
): StreetLife {
  const rng = mulberry32(take.seed ^ 0x5409);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rng() * list.length)]!;
  const parts: Building[] = [];
  const spills: Spill[] = [];
  /** Places on the pavement where someone might stop and look. */
  const windows: { x: number; z: number }[] = [];
  let cinema = false;

  for (const b of buildings) {
    if (b.front || b.base > 0 || b.facade === FACADE.blank || b.z < -2400) continue;
    const onAvenue = Math.abs(b.x) - b.halfX < 28;
    const inward = -Math.sign(b.x);
    const south = b.z + b.halfZ;
    if (onAvenue) front(b, 0, inward, true);
    // Seen square on, so these are the fronts that can be read.
    const street = paved(b.x, south + 7) || paved(b.x, south + 12);
    const neighbour = buildings.some(
      (o) =>
        o !== b &&
        o.base === 0 &&
        Math.abs(o.x - b.x) < o.halfX + b.halfX &&
        o.z - o.halfZ > south - 1 &&
        o.z - o.halfZ < south + 5,
    );
    if (!neighbour && (street || (onAvenue && rng() < 0.6))) front(b, 1, 1, street);
  }

  /** Fill the ground floor of one wall. `axis` is the way it faces: 0 east or west, 1 south. */
  function front(b: Building, axis: 0 | 1, out: number, busy: boolean): void {
    const wide = axis === 0 ? b.halfZ : b.halfX;
    const high = Math.min(b.floor, 4) - 0.05;
    const faces = axis === 1 ? 2 : out > 0 ? 0 : 1;
    /** A box on this wall: how far along it, how far out its near and far sides are, and its height. */
    const put = (
      along: number,
      half: number,
      near: number,
      far: number,
      base: number,
      top: number,
      facade: number,
      tint: RGB,
      closes: number,
      style = 0,
    ): void => {
      const mid = (near + far) / 2;
      const deep = (far - near) / 2;
      parts.push({
        x: axis === 0 ? b.x + out * (b.halfX + mid) : b.x + along,
        z: axis === 0 ? b.z + along : b.z + b.halfZ + mid,
        halfX: axis === 0 ? deep : half,
        halfZ: axis === 0 ? half : deep,
        base,
        top,
        seed: rng(),
        facade,
        floor: b.floor,
        bay: faces,
        lit: closes,
        front: false,
        tint,
        style,
      });
    };
    const spill = (
      along: number,
      off: number,
      rgb: RGB,
      gain: number,
      radius: number,
      closes: number,
    ): void => {
      spills.push({
        x: axis === 0 ? b.x + out * (b.halfX + off) : b.x + along,
        z: axis === 0 ? b.z + along : b.z + b.halfZ + off,
        rgb,
        gain,
        radius,
        closes,
      });
    };

    // One picture house, with its canopy out over the pavement.
    if (
      !cinema &&
      axis === 0 &&
      wide > 9 &&
      b.z < CROSSING - 60 &&
      b.z > CROSSING - 620 &&
      rng() < 0.6
    ) {
      cinema = true;
      const closes = 0.62;
      put(0, 5.5, 0.05, 3.4, 3.4, 5.2, FACADE.marquee, [1.0, 0.86, 0.58], closes);
      put(
        0,
        0.25,
        0.4,
        2.3,
        5.8,
        Math.min(Math.max(b.top + 3, 14), 21),
        FACADE.sign,
        [1.0, 0.07, 0.04],
        closes,
        1,
      );
      put(0, 5.2, 0, 0.2, 0, 3.3, FACADE.shop, [1.0, 0.8, 0.45], closes);
      for (const s of [-3.4, 0, 3.4]) spill(s, 2.4, [1.0, 0.84, 0.55], 9, 3, closes);
      for (let n = 0; n < 5; n++)
        windows.push({ x: b.x + out * (b.halfX + 1.5 + 2.5 * rng()), z: b.z + 9 * (rng() - 0.5) });
      return;
    }

    for (let s = -wide + 0.7; s < wide - 4;) {
      const w = Math.min(4.2 + 7 * rng() ** 1.4, wide - 0.7 - s);
      const mid = s + w / 2;
      s += w + 0.35 + (rng() < 0.2 ? 3 * rng() : 0);
      if (w < 3 || rng() < 0.1) continue;
      const open = rng() < (busy ? 0.62 : 0.4);
      const closes = open ? 0.12 + 0.8 * rng() ** 0.8 : 0;
      const inside = pick(INSIDE);
      const level = open ? 0.55 + 0.75 * rng() : 0;
      const glow: RGB = [inside[0] * level, inside[1] * level, inside[2] * level];
      put(mid, w / 2, 0, 0.2, 0, high, FACADE.shop, glow, closes);

      const awning = rng() < 0.42;
      if (awning)
        put(
          mid,
          w / 2 - 0.15,
          0.2,
          1.5,
          2.35,
          high - 0.35,
          FACADE.awning,
          pick(CANVAS),
          closes,
          level,
        );
      const neon = pick(NEON);
      if (!awning && rng() < (open ? 0.75 : 0.3))
        put(
          mid,
          w * (0.28 + 0.16 * rng()),
          0.2,
          0.42,
          high - 0.8,
          high - 0.08,
          FACADE.sign,
          neon,
          closes,
        );
      // Hung out over the pavement, where it faces the traffic and the camera.
      if (axis === 0 && open && rng() < 0.5) {
        const hotel = b.top > 14 && rng() < 0.28;
        const tall = hotel ? 5 + 4 * rng() : 1 + 1.9 * rng();
        const reach = hotel ? 1.5 : 1 + 0.7 * rng();
        const colour = pick(NEON);
        const base = high + 0.15 + (hotel ? 0.8 : 0);
        const upright = tall > reach * 1.3 ? 1 : 0;
        put(
          mid + (rng() - 0.5) * w * 0.6,
          0.14,
          0.35,
          0.35 + reach,
          base,
          base + tall,
          FACADE.sign,
          colour,
          closes,
          upright,
        );
        spill(mid, 1.6, colour, 3.5 + 2.5 * rng(), 2.4, closes);
      }
      if (!open) continue;
      // Long fronts light the pavement along the whole of their length.
      const pools = w > 7.5 ? 2 : 1;
      for (let n = 0; n < pools; n++)
        spill(
          mid + (pools > 1 ? (n - 0.5) * w * 0.5 : 0),
          awning ? 2.6 : 2.2,
          inside,
          11 * level,
          2.3 + 0.12 * w,
          closes,
        );
      if (onPavement(b, axis))
        windows.push({
          x: b.x + out * (b.halfX + 0.9 + rng()),
          z: b.z + mid + (rng() - 0.5) * w * 0.7,
        });
    }
  }

  function onPavement(b: Building, axis: number): boolean {
    return axis === 0 && b.z > FURTHEST;
  }

  // The tower's own lobby lights the pavement along its avenue side.
  const { tower, side } = take;
  for (let s = -tower.halfZ + 6; s < tower.halfZ; s += 9)
    spills.push({
      x: -side * 18.6,
      z: tower.z + s,
      rgb: [1.0, 0.86, 0.6],
      gain: 2.6,
      radius: 3,
      closes: 2,
    });

  // In a time-lapse nobody keeps still for long enough to be photographed.
  const people = take.setUp === "lapse" ? new Float32Array(0) : crowd(take, windows, junction, rng);
  return { parts, spills, people };
}

/** Coats and dresses, mostly dark: it is a night street. */
const CLOTHES: readonly RGB[] = [
  [0.12, 0.12, 0.14],
  [0.12, 0.12, 0.14],
  [0.2, 0.17, 0.14],
  [0.45, 0.33, 0.2],
  [0.14, 0.18, 0.32],
  [0.5, 0.12, 0.1],
  [1.3, 1.25, 1.1],
  [0.9, 0.7, 0.35],
];

/** Put people on the pavements: walking, looking in windows, and waiting to cross. */
function crowd(
  take: TowerTake,
  windows: readonly { x: number; z: number }[],
  junction: Junction,
  rng: () => number,
): Float32Array<ArrayBuffer> {
  const list: number[] = [];
  /** `go` is when someone waiting sets off. */
  const add = (x: number, z: number, vx: number, vz: number, go = 0): void => {
    const cloth = CLOTHES[Math.floor(rng() * CLOTHES.length)]!;
    const tone = 0.7 + 0.6 * rng();
    list.push(x, z, 1.55 + 0.3 * rng(), rng());
    list.push(cloth[0] * tone, cloth[1] * tone, cloth[2] * tone, 0);
    list.push(vx, vz, 0, 0);
    list.push(go > 0 ? -5 : 1e6, go > 0 ? go : 1e6, 0, 0);
  };
  const pace = (): number => 1.1 + 0.5 * rng();
  const { seconds } = take;

  /** Walking along the avenue, alone or in company, and never out into the cross street. */
  const stroll = (z: number): void => {
    const x = (rng() < 0.5 ? -1 : 1) * (KERB + 0.6 + (WALKED - KERB - 1) * rng());
    const v = pace() * (rng() < 0.5 ? -1 : 1);
    const end = z + v * seconds;
    if (Math.min(z, end) < CROSSING + 13 && Math.max(z, end) > CROSSING - 13) return;
    add(x, z, 0, v);
    if (rng() < 0.38) add(x + (rng() < 0.5 ? -0.65 : 0.65), z + 0.3 * (rng() - 0.5), 0, v);
  };
  // Thinning out with distance, where they are too small to count.
  for (let n = 0; n < 190; n++) stroll(-60 + (FURTHEST + 60) * rng() ** 1.5);
  for (let n = 0; n < 34; n++) stroll(CROSSING + 160 * (rng() - 0.5));
  for (const w of windows) {
    if (rng() < 0.5) continue;
    add(w.x, w.z, 0, 0);
    if (rng() < 0.35) add(w.x + 0.2, w.z + 0.7, 0, 0);
  }
  // Along the cross street.
  for (let n = 0; n < 26; n++) {
    const x = (rng() < 0.5 ? -1 : 1) * (42 + 110 * rng());
    const v = pace() * (rng() < 0.5 ? -1 : 1);
    add(x, CROSSING + (rng() < 0.5 ? -1 : 1) * (10.6 + 2.6 * rng()), v, 0);
  }

  // At the crossing. Whoever has the light is part way over and gets there before
  // it changes; everyone else is standing at the kerb until it does.
  const { avenueRed, change } = junction;
  for (let n = 0; n < 20; n++) {
    const overAvenue = n % 2 === 0;
    const v = 1.3 + 0.4 * rng();
    const dir = rng() < 0.5 ? -1 : 1;
    const half = overAvenue ? 13 : 9.5;
    const lane = (overAvenue ? 12.2 : 15.6) + 1.1 * (rng() * 2 - 1);
    const line = (rng() < 0.5 ? -1 : 1) * lane;
    const moving = overAvenue === avenueRed;
    let along: number;
    let go = 0;
    if (moving) {
      const left = v * change * (0.35 + 0.6 * rng());
      along = dir * (half - Math.min(left, 2 * half));
    } else {
      along = -dir * (half + 0.6 + 0.9 * rng());
      go = change + 0.5 + 1.2 * rng();
    }
    if (overAvenue) add(along, CROSSING + line, dir * v, 0, go);
    else add(line, CROSSING + along, 0, dir * v, go);
  }
  return new Float32Array(list);
}
