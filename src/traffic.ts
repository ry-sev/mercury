import type { RGB } from "@/city.ts";

// The tower's traffic, seen from near enough to tell a bus from a taxi. Each
// vehicle is worked out whole, here, and only then turned into the lamps and
// bodies that are drawn. Most of them only ever go straight on. Some change
// lanes or turn off, and those are tried out first against all the rest, so
// that nobody drives through anybody.

/** Matches the kinds in src/shaders/vehicles.wgsl. From `van` up they are drawn as solid boxes. */
export const KIND = { car: 0, taxi: 1, van: 2, truck: 3, bus: 4 } as const;
export type Kind = keyof typeof KIND;

interface Size {
  halfWidth: number;
  length: number;
  height: number;
  /** Lamps either side of the middle, and how high those at the back are. */
  lamps: number;
  tail: number;
}
const SIZES: Record<Kind, Size> = {
  car: { halfWidth: 0.9, length: 4.6, height: 1.4, lamps: 0.75, tail: 0.9 },
  taxi: { halfWidth: 0.9, length: 4.9, height: 1.45, lamps: 0.75, tail: 0.9 },
  van: { halfWidth: 1, length: 5.2, height: 2.1, lamps: 0.85, tail: 1 },
  truck: { halfWidth: 1.2, length: 8.4, height: 3.4, lamps: 1, tail: 0.9 },
  bus: { halfWidth: 1.28, length: 12.2, height: 3.1, lamps: 1.1, tail: 1 },
};
/** The length that gaps between vehicles are measured for. */
const CAR_LENGTH = SIZES.car.length;

/** What there is on each sort of road, as shares; the rest are cars. */
export type Road = "kerb" | "middle" | "crossing" | "street" | "freeway";
const MIX: Record<Road, Partial<Record<Kind, number>>> = {
  // Buses keep to the lane they stop in.
  kerb: { taxi: 0.13, van: 0.08, truck: 0.07, bus: 0.07 },
  middle: { taxi: 0.15, van: 0.08, truck: 0.06, bus: 0.015 },
  // Where a side street meets the avenue, and a bus shows its whole lit side.
  crossing: { taxi: 0.12, van: 0.1, truck: 0.08, bus: 0.13 },
  // Loose traffic on other streets keeps no measured gaps, so nothing long.
  street: { taxi: 0.08, van: 0.1 },
  freeway: { taxi: 0.03, van: 0.1, truck: 0.15 },
};

/** The way through a manoeuvre: see placed() in src/shaders/common.wgsl. */
interface Path {
  /** Metres from where the vehicle starts to where its front begins to turn. */
  begin: number;
  /** Up to TURN_FROM, metres it moves over to the right. Beyond, the radius of a right-angled turn. Negative is left. */
  amount: number;
}

/** Where a vehicle meets a signal it might turn at. */
export interface Meeting {
  /** Metres from where it starts to the stop line. */
  toLine: number;
  /** Which of the two roads it is on, and how far out its lane is. */
  onAvenue: boolean;
  lane: number;
  /** Whether the other road is wide enough to turn into. */
  open: boolean;
}

export interface Vehicle {
  kind: Kind;
  /** The middle of its front bumper, when the take begins. */
  x: number;
  z: number;
  vx: number;
  vz: number;
  stopAt: number;
  goAt: number;
  dim: number;
  meets: Meeting | null;
  path: Path | null;
}

export function pickKind(road: Road, rng: () => number): Kind {
  let r = rng();
  for (const [kind, share] of Object.entries(MIX[road])) {
    r -= share;
    if (r < 0) return kind as Kind;
  }
  return "car";
}
/** How much more road one takes up than a car. */
export const extraLength = (kind: Kind): number => SIZES[kind].length - CAR_LENGTH;

// --- Where a vehicle has got to. This is placed() in src/shaders/common.wgsl
// over again, and the two have to agree.
const TURN_FROM = 4.5;
const SHIFT_LENGTH = 55;
const SLOW = 0.4;
const SLOW_BEFORE = 10;
const SLOW_AFTER = 4;

const softly = (x: number, ease: number): number => 0.5 * (x + Math.sqrt(x * x + ease));

interface Spot {
  x: number;
  z: number;
  /** Heading. */
  ux: number;
  uz: number;
}

/** The point of a vehicle `behind` metres back along its middle, `t` seconds in. */
function placed(v: Vehicle, behind: number, t: number, ease: number): Spot {
  const speed = Math.hypot(v.vx, v.vz);
  const ux = v.vx / speed;
  const uz = v.vz / speed;
  const s = (x: number): number => softly(x, ease);
  let run = speed * (t - s(t - v.stopAt) + s(t - v.goAt) + s(-v.stopAt) - s(-v.goAt));
  const x0 = v.x - ux * behind;
  const z0 = v.z - uz * behind;
  if (!v.path) return { x: x0 + ux * run, z: z0 + uz * run, ux, uz };
  const { begin, amount } = v.path;
  // Its right-hand side is (-uz, ux).
  if (Math.abs(amount) < TURN_FROM) {
    const q = Math.min(1, Math.max(0, (run - behind - begin) / SHIFT_LENGTH));
    const over = amount * q * q * (3 - 2 * q);
    const lean = (6 * q * (1 - q) * amount) / SHIFT_LENGTH;
    const l = Math.hypot(1, lean);
    return {
      x: x0 + ux * run - uz * over,
      z: z0 + uz * run + ux * over,
      ux: (ux - uz * lean) / l,
      uz: (uz + ux * lean) / l,
    };
  }
  const radius = Math.abs(amount);
  const hand = Math.sign(amount);
  const arc = (radius * Math.PI) / 2;
  const from = begin - SLOW_BEFORE;
  const to = from + (SLOW_BEFORE + arc + SLOW_AFTER) / SLOW;
  run -= (1 - SLOW) * (softly(run - from, 9) - softly(run - to, 9));
  const u = run - behind - begin;
  if (u <= 0) return { x: x0 + ux * run, z: z0 + uz * run, ux, uz };
  const a = Math.min(u / radius, Math.PI / 2);
  const hx = ux * Math.cos(a) - uz * hand * Math.sin(a);
  const hz = uz * Math.cos(a) + ux * hand * Math.sin(a);
  const past = Math.max(0, u - arc);
  const across = hand * radius * (1 - Math.cos(a));
  const along = begin + radius * Math.sin(a);
  return {
    x: v.x + ux * along - uz * across + hx * past,
    z: v.z + uz * along + ux * across + hz * past,
    ux: hx,
    uz: hz,
  };
}

/** Whether a point comes within `margin` of a vehicle at some moment. */
function covers(
  v: Vehicle,
  t: number,
  ease: number,
  x: number,
  z: number,
  margin: number,
): boolean {
  const { halfWidth, length } = SIZES[v.kind];
  const f = placed(v, 0, t, ease);
  const b = placed(v, length, t, ease);
  const l = Math.hypot(f.x - b.x, f.z - b.z);
  const ux = (f.x - b.x) / l;
  const uz = (f.z - b.z) / l;
  const dx = x - (f.x + b.x) / 2;
  const dz = z - (f.z + b.z) / 2;
  return (
    Math.abs(dx * ux + dz * uz) < length / 2 + margin &&
    Math.abs(dz * ux - dx * uz) < halfWidth + margin
  );
}

/** Seconds between the moments at which traffic is tried out. */
export const STEP = 0.2;
/** Points along each vehicle that are kept clear of the others. */
const RIBS = 6;

/**
 * Send some vehicles off their straight lines. `near` is the ground worth
 * bothering with. Each manoeuvre is played through to the end of the take, and
 * dropped if it would touch anyone or crowd them. Returns the vehicles, less any
 * that would have run into another even going straight, as one stream can where
 * it catches up with the next.
 */
export function manoeuvre(
  vehicles: readonly Vehicle[],
  seconds: number,
  ease: number,
  near: (x: number, z: number) => boolean,
  rng: () => number,
): Vehicle[] {
  const steps = Math.ceil((seconds + 0.5) / STEP);
  const nearby = vehicles.filter((v) => near(v.x, v.z));
  /** x, z of every rib of every nearby vehicle at every step. */
  const ribs = new Float32Array(nearby.length * steps * RIBS * 2);
  const trace = (n: number): void => {
    const v = nearby[n]!;
    const { length } = SIZES[v.kind];
    let o = n * steps * RIBS * 2;
    for (let k = 0; k < steps; k++)
      for (let r = 0; r < RIBS; r++) {
        const p = placed(v, (length * r) / (RIBS - 1), k * STEP, ease);
        ribs[o++] = p.x;
        ribs[o++] = p.z;
      }
  };
  for (let n = 0; n < nearby.length; n++) trace(n);

  const gone = new Set<Vehicle>();
  const clash = (n: number, gap: number): boolean => {
    const v = nearby[n]!;
    const { halfWidth, length } = SIZES[v.kind];
    for (let k = 0; k < steps; k++) {
      const f = placed(v, 0, k * STEP, ease);
      const b = placed(v, length, k * STEP, ease);
      const l = Math.hypot(f.x - b.x, f.z - b.z);
      const ux = (f.x - b.x) / l;
      const uz = (f.z - b.z) / l;
      const cx = (f.x + b.x) / 2;
      const cz = (f.z + b.z) / 2;
      for (let m = 0; m < nearby.length; m++) {
        if (m === n || gone.has(nearby[m]!)) continue;
        let o = (m * steps + k) * RIBS * 2;
        if (Math.abs(ribs[o]! - cx) > 30 || Math.abs(ribs[o + 1]! - cz) > 30) continue;
        const other = SIZES[nearby[m]!.kind];
        const wide = halfWidth + other.halfWidth;
        // Side-on to this one, its flank is nearer than the middle of it.
        const last = o + (RIBS - 1) * 2;
        const askew =
          Math.abs((ribs[o]! - ribs[last]!) * uz - (ribs[o + 1]! - ribs[last + 1]!) * ux) /
          other.length;
        const reach = length / 2 + gap + askew * other.halfWidth;
        for (let r = 0; r < RIBS; r++, o += 2) {
          const dx = ribs[o]! - cx;
          const dz = ribs[o + 1]! - cz;
          if (Math.abs(dx * ux + dz * uz) < reach && Math.abs(dz * ux - dx * uz) < wide)
            return true;
        }
      }
    }
    return false;
  };
  const attempt = (n: number, path: Path): boolean => {
    const v = nearby[n]!;
    v.path = path;
    if (clash(n, 1.2)) {
      v.path = null;
      return false;
    }
    trace(n);
    return true;
  };

  // The long ones stay, and whatever is in their way goes.
  const order = nearby.map((_, n) => n);
  order.sort((a, b) => SIZES[nearby[a]!.kind].length - SIZES[nearby[b]!.kind].length);
  for (const n of order) if (clash(n, 0)) gone.add(nearby[n]!);

  nearby.forEach((v, n) => {
    const { meets } = v;
    if (!meets || gone.has(v)) return;
    const long = v.kind === "truck" || v.kind === "bus";
    const speed = Math.hypot(v.vx, v.vz);
    if (meets.open && rng() < 0.6) {
      // Right from the lane by the kerb, left from the one by the middle; a side street has only one.
      const right = meets.onAvenue ? meets.lane > 6 : rng() < 0.6;
      const radius = right ? (long ? 9 : 6) : 12;
      const across = meets.onAvenue ? (right ? 10.5 : 21.5) : right ? 16.5 : 28;
      const begin = meets.toLine + across - radius;
      if (begin < speed * seconds && attempt(n, { begin, amount: right ? radius : -radius }))
        return;
    }
    if (!meets.onAvenue || rng() > (long ? 0.15 : 0.45)) return;
    for (let k = 0; k < 4; k++) {
      const begin = speed * seconds * 0.85 * rng();
      // Not over a crossing, nor while drawing up to the line.
      if (begin + SHIFT_LENGTH > meets.toLine - 25 && begin < meets.toLine + 45) continue;
      if (attempt(n, { begin, amount: meets.lane > 6 ? -3.5 : 3.5 })) return;
    }
  });
  return vehicles.filter((v) => !gone.has(v));
}

/** A driver who is this many seconds out with a light has not jumped it. */
const GRACE = 1;

/**
 * Leave out anyone who would run a red light. Each light's own queue and platoon
 * keep to it, but cars that set off from one junction know nothing of the next.
 * `box` is the ground inside the stop lines, and `red` says whether the avenue,
 * or else the cross street, is held at a given time.
 */
export function obeySignal(
  vehicles: readonly Vehicle[],
  box: Area,
  red: (avenue: boolean, t: number) => boolean,
  seconds: number,
  ease: number,
): Vehicle[] {
  const inside = (p: Spot): boolean =>
    Math.abs(p.x - box.x) < box.halfX && Math.abs(p.z - box.z) < box.halfZ;
  return vehicles.filter((v) => {
    let before = inside(placed(v, 0, 0, ease));
    for (let t = STEP; t < seconds + 0.5; t += STEP) {
      const p = placed(v, 0, t, ease);
      const now = inside(p);
      if (now && !before) {
        const avenue = Math.abs(p.uz) > Math.abs(p.ux);
        return !(red(avenue, t - GRACE) && red(avenue, t + GRACE));
      }
      before = now;
    }
    return true;
  });
}

/** A patch of road, square to the avenue. */
export interface Area {
  x: number;
  z: number;
  halfX: number;
  halfZ: number;
}

/** Whether there is a vehicle on a patch of road, at every STEP seconds of the take. */
export function busyTimes(
  vehicles: readonly Vehicle[],
  { x, z, halfX, halfZ }: Area,
  seconds: number,
  ease: number,
): boolean[] {
  const times: boolean[] = Array.from({ length: Math.ceil((seconds + 0.5) / STEP) }, () => false);
  for (const v of vehicles) {
    // Nothing gets further than this in a take.
    const reach = Math.hypot(v.vx, v.vz) * (seconds + 1) + 40;
    if (Math.abs(v.x - x) > reach || Math.abs(v.z - z) > reach) continue;
    const { halfWidth, length } = SIZES[v.kind];
    for (let k = 0; k < times.length; k++)
      for (let r = 0; r < RIBS && !times[k]; r++) {
        const p = placed(v, (length * r) / (RIBS - 1), k * STEP, ease);
        times[k] = Math.abs(p.x - x) < halfX + halfWidth && Math.abs(p.z - z) < halfZ + halfWidth;
      }
  }
  return times;
}

/** Leave out of a crowd anyone a turning vehicle would run into. */
export function stepAside(
  people: Float32Array<ArrayBuffer>,
  stride: number,
  vehicles: readonly Vehicle[],
  seconds: number,
  ease: number,
): Float32Array<ArrayBuffer> {
  const turning = vehicles.filter((v) => v.path && Math.abs(v.path.amount) > TURN_FROM);
  const kept: number[] = [];
  for (let o = 0; o < people.length; o += stride) {
    const p = people.subarray(o, o + stride);
    const s = (x: number): number => softly(x, ease);
    let hit = false;
    for (let t = 0; !hit && t < seconds + 0.5; t += STEP) {
      const walked = t - s(t - p[12]!) + s(t - p[13]!) + s(-p[12]!) - s(-p[13]!);
      const x = p[0]! + p[8]! * walked;
      const z = p[1]! + p[9]! * walked;
      hit = turning.some((v) => covers(v, t, ease, x, z, 0.5));
    }
    if (!hit) kept.push(...p);
  }
  return new Float32Array(kept);
}

// --- What gets drawn.
const HEADLIGHT: RGB = [1.0, 0.9, 0.72];
const TAIL: RGB = [1.0, 0.07, 0.03];
const AMBER: RGB = [1.0, 0.47, 0.04];
/** The sign on the roof of a taxi that is free. */
const FOR_HIRE: RGB = [1.0, 0.78, 0.36];
/** Seconds between one blink of an indicator and the next. */
const BLINK = 0.72;

/** One light of a vehicle, in the terms of an instance: see src/city.ts. */
export interface VehicleLamp {
  x: number;
  z: number;
  height: number;
  rgb: RGB;
  gain: number;
  /** Radius of the light it throws on the road. */
  pool: number;
  clear: number;
  /** For a lamp, which way it faces: 1 ahead, -1 back, 0 all round. For light on the road, its strength. */
  aux: number;
  brake: number;
  blink: number;
  /** begin, amount, metres to the right of the vehicle's middle, metres behind its front. */
  path: readonly [number, number, number, number];
}

/**
 * The lights of one vehicle. Those at the end that faces the camera are enough,
 * unless it is seen from above or turns to show the other. (x, z) is its front,
 * so that is what stops at a line.
 */
export function lampsOf(
  v: Vehicle,
  receding: boolean,
  overhead: boolean,
  rng: () => number,
): VehicleLamp[] {
  const { lamps, tail, length, height } = SIZES[v.kind];
  const speed = Math.hypot(v.vx, v.vz);
  const ux = v.vx / speed;
  const uz = v.vz / speed;
  const begin = v.path?.begin ?? 0;
  const amount = v.path?.amount ?? 0;
  const both = overhead || Math.abs(amount) > TURN_FROM;
  const at = (
    right: number,
    behind: number,
    lamp: Omit<VehicleLamp, "x" | "z" | "path">,
  ): VehicleLamp => ({
    x: v.x - uz * right - ux * behind,
    z: v.z + ux * right - uz * behind,
    path: [begin, amount, right, behind],
    ...lamp,
  });
  const front = (0.4 + 0.4 * rng()) * v.dim;
  const back = (0.3 + 0.15 * rng()) * v.dim;
  const list: VehicleLamp[] = [];
  const steady = { pool: 0, clear: 1, blink: 0 };
  for (const side of [-lamps, lamps]) {
    if (receding || both)
      list.push(
        at(side, length, { ...steady, height: tail, rgb: TAIL, gain: back, aux: -1, brake: 1.8 }),
      );
    if (!receding || both)
      list.push(
        at(side, 0, { ...steady, height: 0.7, rgb: HEADLIGHT, gain: front, aux: 1, brake: -0.4 }),
      );
  }
  // The road ahead, lit by the pair of them, which shows even when the lamps
  // themselves face away. A `clear` of 2 is light with no lamp to be seen.
  list.push(
    at(0, 0, {
      height: 0.7,
      rgb: HEADLIGHT,
      gain: front,
      pool: 4,
      clear: 2,
      aux: receding && !overhead ? 4.4 : 6,
      brake: -0.4,
      blink: 0,
    }),
  );
  if (amount !== 0) {
    const side = Math.sign(amount) * (lamps + 0.1);
    for (const behind of receding || both ? (receding && !both ? [length] : [0, length]) : [0])
      list.push(
        at(side, behind, {
          height: 0.85,
          rgb: AMBER,
          gain: 0.55,
          pool: 0,
          clear: 1,
          aux: behind > 0 ? -1 : 1,
          brake: 0,
          blink: BLINK,
        }),
      );
  }
  if (v.kind === "taxi" && rng() < 0.65)
    list.push(
      at(0, length * 0.52, {
        ...steady,
        height: height + 0.15,
        rgb: FOR_HIRE,
        gain: 0.2,
        aux: 0,
        brake: 0,
      }),
    );
  return list;
}

/** Floats per vehicle body: laid out as a light is. See src/shaders/vehicles.wgsl. */
export const BODY_FLOATS = 20;

/** The bodies, solid ones first. */
export function bodies(vehicles: readonly Vehicle[], rng: () => number): Float32Array<ArrayBuffer> {
  const list: number[] = [];
  const add = (v: Vehicle): void => {
    const { halfWidth, length, height } = SIZES[v.kind];
    list.push(v.x, v.z, KIND[v.kind], rng(), halfWidth, length, height, 0);
    list.push(v.vx, v.vz, 0, 0, v.stopAt, v.goAt, 0, 0);
    list.push(v.path?.begin ?? 0, v.path?.amount ?? 0, 0, 0);
  };
  for (const v of vehicles) if (KIND[v.kind] >= KIND.van) add(v);
  for (const v of vehicles) if (KIND[v.kind] < KIND.van) add(v);
  return new Float32Array(list);
}
