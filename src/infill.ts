import type { RGB } from "@/city.ts";
import { type Building, FACADE } from "@/downtown.ts";
import { mulberry32 } from "@/random.ts";
import { CROSSING, type TowerTake } from "@/tower.ts";

/** A small lamp on a roof. */
export interface RoofLamp {
  x: number;
  y: number;
  z: number;
  rgb: RGB;
  gain: number;
}

/** How far down the avenue the rows run, and how far roofs are seen well enough to furnish. */
const ROWS_END = -2000;
const FURNISHED = -1300;
/** Building line, either side of the avenue's centre line. */
const LINE = 22.2;

const BULB: RGB = [1.0, 0.68, 0.32];

/**
 * Fill in between the larger buildings: rows of two- to five-storey ones
 * standing wall to wall along the avenue, looser ones in the blocks behind, and
 * on their roofs the tanks, vents and stair heads that keep them from being
 * plain boxes. `free` says whether a plot is clear of streets, car parks and
 * everything already standing, allowing `gap` metres between neighbours.
 *
 * Its own random numbers, so that nothing already in the city moves.
 */
export function fillIn(
  take: TowerTake,
  buildings: Building[],
  free: (x: number, z: number, halfX: number, halfZ: number, gap: number) => boolean,
): RoofLamp[] {
  const rng = mulberry32(take.seed ^ 0x1f11);
  const lamps: RoofLamp[] = [];
  const standing = buildings.filter((b) => !b.front && b.base === 0);

  const build = (
    x: number,
    z: number,
    halfX: number,
    halfZ: number,
    floors: number,
    row: boolean,
  ): void => {
    const floor = 3.3 + 0.6 * rng();
    const facade = [FACADE.punched, FACADE.punched, FACADE.piers, FACADE.ribbon][
      Math.floor(rng() * 4)
    ]!;
    const made: Building = {
      x,
      z,
      halfX,
      halfZ,
      base: 0,
      top: floors * floor + 0.9,
      seed: rng(),
      facade,
      floor,
      bay: facade === FACADE.ribbon ? 2.1 : 2.6 + 0.6 * rng(),
      lit: 0.08 + 0.3 * rng() ** 2,
      front: false,
      // A wall meant to have a neighbour against it has no windows in it.
      style: row ? 1 : 0,
    };
    buildings.push(made);
    standing.push(made);
  };

  // --- Rows along the avenue, with a gap here and there.
  for (const side of [-1, 1]) {
    for (let z = 460; z > ROWS_END;) {
      if (rng() < 0.09) {
        z -= 8 + 14 * rng();
        continue;
      }
      const halfZ = 4.2 + 6.5 * rng();
      const halfX = 8 + 8 * rng();
      const x = side * (LINE + 0.8 * rng() + halfX);
      if (!free(x, z - halfZ, halfX, halfZ, 0.15)) {
        z -= 2.5;
        continue;
      }
      // Nothing on the camera's side of the crossing may stand up into its view.
      const floors = z < CROSSING - 24 ? 2 + 4.4 * rng() ** 1.5 : 1.6 + 2.6 * rng();
      build(x, z - halfZ, halfX, halfZ, Math.round(floors), true);
      z -= 2 * halfZ + (rng() < 0.75 ? 0.2 : 3 * rng());
    }
  }

  // --- The blocks behind.
  for (let n = 0, up = 0; n < 5000 && up < 300; n++) {
    const x = (rng() < 0.5 ? -1 : 1) * (42 + 300 * rng() ** 1.3);
    const z = 260 - 2100 * rng();
    const halfX = 5 + 9 * rng();
    const halfZ = 5 + 9 * rng();
    if (!free(x, z, halfX, halfZ, rng() < 0.5 ? 0.6 : 4)) continue;
    build(x, z, halfX, halfZ, Math.round(1 + 3 * rng() ** 1.4), false);
    up++;
  }

  // --- What stands on the roofs.
  for (const b of standing) {
    if (b.z < FURNISHED || Math.abs(b.x) > 260 || b.top > 62) continue;
    const add = (
      x: number,
      z: number,
      halfX: number,
      halfZ: number,
      high: number,
      facade: number,
    ): void => {
      buildings.push({
        x,
        z,
        halfX,
        halfZ,
        base: b.top,
        top: b.top + high,
        seed: rng(),
        facade,
        floor: b.floor,
        bay: b.bay,
        lit: 0,
        front: false,
      });
    };
    /** Somewhere on the roof, keeping `edge` metres in from its sides. */
    const spot = (edge: number): [number, number] => [
      b.x + (rng() * 2 - 1) * Math.max(0, b.halfX - edge),
      b.z + (rng() * 2 - 1) * Math.max(0, b.halfZ - edge),
    ];
    if (rng() < 0.6) {
      const [x, z] = spot(2.6);
      add(x, z, 1.3 + 0.4 * rng(), 1.6 + 0.8 * rng(), 2.5, FACADE.blank);
      // Some have a bulb over the door, which lights the roof around it.
      if (rng() < 0.4) {
        const lamp = { x: x + 1.2, z: z + 2.7 };
        lamps.push({ ...lamp, y: b.top + 2.3, rgb: BULB, gain: 0.1 });
        b.tint = [lamp.x - (b.x - b.halfX), lamp.z - (b.z - b.halfZ), 0.6 + 0.6 * rng()];
      }
    }
    for (let n = Math.floor(rng() * 4.5); n > 0; n--) {
      const [x, z] = spot(1.4);
      if (rng() < 0.45)
        add(x, z, 0.9 + 0.7 * rng(), 0.7 + 0.5 * rng(), 1 + 0.6 * rng(), FACADE.blank);
      else add(x, z, 0.28, 0.28, 0.9 + 0.8 * rng(), FACADE.blank);
    }
    if (b.top > 9 && rng() < 0.42) {
      const r = 1.6 + 0.7 * rng();
      const [x, z] = spot(r + 0.8);
      add(x, z, r, r, 6 + 1.8 * rng(), FACADE.tank);
    }
  }
  return lamps;
}
