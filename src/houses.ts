import type { StreetMap } from "@/city.ts";
import { smoothstep } from "@/math.ts";

// The flight's ground has house lots painted on it: see groundTone() in
// src/shaders/common.wgsl. Near the camera, and where there is light to see
// them by, those roofs are raised into solid low buildings. The arithmetic
// here is the shader's own, so each stands exactly on its painted square and
// can sink back into it further off without anything seeming to change. Rows of
// others are added along the lit streets, where the painted ground is bare.

/** Floats per house: see src/shaders/houses.wgsl. */
export const HOUSE_FLOATS = 16;
/** The camera never comes near enough to anything beyond this to show it standing up. */
const REACH = 1900;
/** Less light than this on a roof, and it is lost in the dark whether flat or not. */
const DIM = 0.16;
const ROW_DIM = 0.45;

type V3 = [number, number, number];

function hash3(x: number, y: number, z: number): V3 {
  const lcg = (n: number): number => (Math.imul(n, 1664525) + 1013904223) | 0;
  let [a, b, c] = [lcg(x), lcg(y), lcg(z)];
  const stir = (): void => {
    a = (a + Math.imul(b, c)) | 0;
    b = (b + Math.imul(c, a)) | 0;
    c = (c + Math.imul(a, b)) | 0;
  };
  stir();
  a ^= a >>> 16;
  b ^= b >>> 16;
  c ^= c >>> 16;
  stir();
  return [(a >>> 0) / 4294967296, (b >>> 0) / 4294967296, (c >>> 0) / 4294967296];
}
const cell = (i: number, j: number, salt: number): V3 => hash3(i + (1 << 20), j + (1 << 20), salt);

function vnoise(x: number, y: number): number {
  const i = Math.floor(x);
  const j = Math.floor(y);
  const ease = (f: number): number => f * f * (3 - 2 * f);
  const u = ease(x - i);
  const v = ease(y - j);
  const at = (a: number, b: number): number => cell(a, b, 11)[0];
  const mix = (a: number, b: number, k: number): number => a + (b - a) * k;
  return mix(mix(at(i, j), at(i + 1, j), u), mix(at(i, j + 1), at(i + 1, j + 1), u), v);
}
/** How far lot lines have wandered at a point. */
const wander = (x: number, z: number): [number, number] => [
  (vnoise(x / 170, z / 170) - 0.5) * 46,
  (vnoise(x / 170 + 31.7, z / 170 + 31.7) - 0.5) * 46,
];
const fract = (x: number): number => x - Math.floor(x);

interface Lamp {
  x: number;
  z: number;
  height: number;
  radius: number;
  rgb: V3;
}

/**
 * Raise the houses. `lights` are the city's, `stride` floats each. `nearest`
 * gives how close the camera comes to a point while it is in frame, or -1.
 * No lamp is ever built over: a house with one standing in it stays flat.
 */
export function raiseHouses(
  lights: Float32Array,
  count: number,
  stride: number,
  streets: StreetMap,
  zFar: number,
  nearest: (x: number, z: number) => number,
): Float32Array<ArrayBuffer> {
  // --- Every standing lamp, sorted into squares of ground.
  const SQUARE = 50;
  const key = (i: number, j: number): number => (i + 2048) * 8192 + (j + 4096);
  const lit = new Map<number, Lamp[]>();
  const posts = new Map<number, Lamp[]>();
  for (let n = 0; n < count; n++) {
    const o = n * stride;
    const x = lights[o]!;
    const z = lights[o + 1]!;
    if (lights[o + 8] !== 0 || lights[o + 9] !== 0 || Math.abs(x) > 2600 || z < zFar - 100)
      continue;
    const gain = lights[o + 11]!;
    const lamp: Lamp = {
      x,
      z,
      height: lights[o + 2]!,
      radius: lights[o + 7]!,
      rgb: [lights[o + 4]! * gain, lights[o + 5]! * gain, lights[o + 6]! * gain],
    };
    for (const map of lamp.radius > 0 ? [lit, posts] : [posts]) {
      const k = key(Math.floor(x / SQUARE), Math.floor(z / SQUARE));
      const list = map.get(k);
      if (list) list.push(lamp);
      else map.set(k, [lamp]);
    }
  }
  const around = (map: Map<number, Lamp[]>, x: number, z: number): Lamp[] => {
    const found: Lamp[] = [];
    const i = Math.floor(x / SQUARE);
    const j = Math.floor(z / SQUARE);
    for (let dj = -1; dj <= 1; dj++)
      for (let di = -1; di <= 1; di++) found.push(...(map.get(key(i + di, j + dj)) ?? []));
    return found;
  };

  /** The second channel of the street map, smoothed as the GPU reads it: how near this is to paving. */
  const { width, height } = streets;
  const byStreet = (x: number, z: number): number => {
    const u = ((x - streets.x0) / streets.spanX) * width - 0.5;
    const v = ((z - streets.z0) / streets.spanZ) * height - 0.5;
    const i = Math.floor(u);
    const j = Math.floor(v);
    if (i < 0 || j < 0 || i + 1 >= width || j + 1 >= height) return 1;
    const at = (a: number, b: number): number => streets.data[(b * width + a) * 2 + 1]! / 255;
    const top = at(i, j) + (at(i + 1, j) - at(i, j)) * (u - i);
    const low = at(i, j + 1) + (at(i + 1, j + 1) - at(i, j + 1)) * (u - i);
    return top + (low - top) * (v - j);
  };

  interface Light {
    lamp: Lamp;
    power: number;
    /** What every other lamp adds. */
    rest: V3;
  }
  /** The lamp that does most to light a roof, and how much the others add. */
  const lightOn = (x: number, z: number, halfX: number, halfZ: number): Light | null => {
    let lamp: Lamp | null = null;
    let power = 0;
    let most: V3 = [0, 0, 0];
    const total: V3 = [0, 0, 0];
    for (const l of around(lit, x, z)) {
      // From the nearest point of the roof to the lamp.
      const dx = Math.max(0, Math.abs(l.x - x) - halfX);
      const dz = Math.max(0, Math.abs(l.z - z) - halfZ);
      const r2 = (dx * dx + dz * dz) / (l.radius * l.radius);
      const e = (1 + r2) ** -1.5 * (1 - smoothstep(7, 12.96, r2));
      const given: V3 = [l.rgb[0] * e, l.rgb[1] * e, l.rgb[2] * e];
      for (const c of [0, 1, 2] as const) total[c] += given[c];
      const bright = 0.3 * given[0] + 0.6 * given[1] + 0.1 * given[2];
      if (bright <= power) continue;
      power = bright;
      lamp = l;
      most = given;
    }
    if (!lamp) return null;
    const rest = [0, 1, 2].map((c) => 0.6 * Math.max(0, total[c]! - most[c]!)) as V3;
    return { lamp, power, rest };
  };
  /** Whether every lamp would be left standing in the open. */
  const clear = (x: number, z: number, halfX: number, halfZ: number): boolean =>
    !around(posts, x, z).some(
      (l) => Math.abs(l.x - x) < halfX + 1.5 && Math.abs(l.z - z) < halfZ + 1.5,
    );

  const list: number[] = [];
  /** Those standing, by the square their middle is in. */
  const standing = new Map<number, [number, number, number, number][]>();
  const add = (
    x: number,
    z: number,
    halfX: number,
    halfZ: number,
    top: number,
    tone: number,
    light: Light,
  ): void => {
    const { lamp, rest } = light;
    list.push(x, z, halfX, halfZ, top, tone, lamp.x - x, lamp.z - z);
    list.push(...lamp.rgb, lamp.radius, ...rest, lamp.height);
    const k = key(Math.floor(x / SQUARE), Math.floor(z / SQUARE));
    const here = standing.get(k);
    if (here) here.push([x, z, halfX, halfZ]);
    else standing.set(k, [[x, z, halfX, halfZ]]);
  };
  const crowded = (x: number, z: number, halfX: number, halfZ: number, gap: number): boolean => {
    const i = Math.floor(x / SQUARE);
    const j = Math.floor(z / SQUARE);
    for (let dj = -1; dj <= 1; dj++)
      for (let di = -1; di <= 1; di++)
        for (const [ox, oz, ohx, ohz] of standing.get(key(i + di, j + dj)) ?? [])
          if (Math.abs(x - ox) < halfX + ohx + gap && Math.abs(z - oz) < halfZ + ohz + gap)
            return true;
    return false;
  };
  const raise = (
    px: number,
    pz: number,
    halfX: number,
    halfZ: number,
    top: number,
    tone: number,
  ): void => {
    // (px, pz) is where the lot lines would put it if they had not wandered.
    let x = px;
    let z = pz;
    for (let k = 0; k < 5; k++) {
      const w = wander(x, z);
      x = px - w[0];
      z = pz - w[1];
    }
    const near = nearest(x, z);
    if (near < 0 || near > REACH) return;
    // Nothing is painted on a street or hard up against it.
    for (const sx of [-1, 0, 1])
      for (const sz of [-1, 0, 1])
        if (1 - smoothstep(0.1, 0.22, byStreet(x + sx * halfX, z + sz * halfZ)) < 0.6) return;

    const light = lightOn(x, z, halfX, halfZ);
    if (!light || light.power < DIM || !clear(x, z, halfX, halfZ)) return;
    add(x, z, halfX, halfZ, top, tone, light);
  };

  const X = 2100;
  const zNear = 400;
  // --- The larger buildings: a school, a market, a works.
  const PLOT = [86, 64] as const;
  const large = (i: number, j: number): V3 | null => {
    const h = cell(i, j, 9);
    return h[2] <= 0.11 ? h : null;
  };
  const inLarge = (px: number, pz: number): boolean => {
    const i = Math.floor(px / PLOT[0]);
    const j = Math.floor(pz / PLOT[1]);
    const h = large(i, j);
    if (!h) return false;
    const dx = px - (i + 0.5 + (h[1] - 0.5) * 0.2) * PLOT[0];
    const dz = pz - (j + 0.5 + (h[2] - 0.5) * 0.2) * PLOT[1];
    return (
      Math.abs(dx) < PLOT[0] * (0.16 + 0.24 * h[0]) && Math.abs(dz) < PLOT[1] * (0.18 + 0.24 * h[1])
    );
  };
  for (let j = Math.floor(zFar / PLOT[1]); j <= zNear / PLOT[1]; j++)
    for (let i = Math.floor(-X / PLOT[0]); i <= X / PLOT[0]; i++) {
      const h = large(i, j);
      if (h)
        raise(
          (i + 0.5 + (h[1] - 0.5) * 0.2) * PLOT[0],
          (j + 0.5 + (h[2] - 0.5) * 0.2) * PLOT[1],
          PLOT[0] * (0.12 + 0.24 * h[0]),
          PLOT[1] * (0.12 + 0.24 * h[1]),
          5 + 4.5 * fract(h[0] * 29),
          1.6 + 2 * h[0],
        );
    }

  // --- Houses, block by block: each block's lots are a size of their own.
  const BLOCK = [118, 212] as const;
  for (let bj = Math.floor(zFar / BLOCK[1]); bj <= zNear / BLOCK[1]; bj++)
    for (let bi = Math.floor(-X / BLOCK[0]); bi <= X / BLOCK[0]; bi++) {
      const block = cell(bi, bj, 3);
      const scale = 0.8 + 0.6 * block[0];
      const [lx, lz] = block[1] < 0.3 ? [28 * scale, 17 * scale] : [17 * scale, 28 * scale];
      const empty = 0.2 + 0.55 * block[2] * block[2];
      for (let j = Math.floor((bj * BLOCK[1]) / lz); j <= ((bj + 1) * BLOCK[1]) / lz; j++)
        for (let i = Math.floor((bi * BLOCK[0]) / lx); i <= ((bi + 1) * BLOCK[0]) / lx; i++) {
          const h = cell(i, j, 5);
          if (fract(h[2] * 7) < empty) continue;
          const px = (i + 0.5 + (h[2] - 0.5) * 0.3) * lx;
          const pz = (j + 0.5 + (h[0] - 0.5) * 0.3) * lz;
          if (Math.floor(px / BLOCK[0]) !== bi || Math.floor(pz / BLOCK[1]) !== bj) continue;
          if (inLarge(px, pz)) continue;
          const halfX = lx * (0.1 + 0.32 * h[0] * h[0]);
          const halfZ = lz * (0.09 + 0.34 * h[1] * h[1]);
          const shed = Math.min(halfX, halfZ) < 2.6;
          const top = shed ? 2.6 : 3.8 + 3.6 * fract(h[0] * 29);
          raise(px, pz, halfX, halfZ, top, 1.4 + 2 * fract(h[1] * 13));
        }
    }

  // --- Shops and workshops along the lit streets, which the painted ground does
  // not have. The brightest plots are built on first, so they line the kerbs.
  const paved = (x: number, z: number): boolean => {
    const i = Math.floor(((x - streets.x0) / streets.spanX) * width);
    const j = Math.floor(((z - streets.z0) / streets.spanZ) * height);
    return i < 0 || j < 0 || i >= width || j >= height || streets.data[(j * width + i) * 2]! !== 0;
  };
  const STEP = 5;
  const plots: { x: number; z: number; h: V3; power: number }[] = [];
  for (let j = Math.floor(zFar / STEP); j <= zNear / STEP; j++)
    for (let i = Math.floor(-X / STEP); i <= X / STEP; i++) {
      const x = (i + 0.5) * STEP;
      const z = (j + 0.5) * STEP;
      if (paved(x, z)) continue;
      const light = lightOn(x, z, 0, 0);
      if (light && light.power > ROW_DIM)
        plots.push({ x, z, h: cell(i, j, 61), power: light.power });
    }
  plots.sort((a, b) => b.power - a.power || a.x - b.x || a.z - b.z);
  for (const { x, z, h } of plots) {
    if (h[2] < 0.3) continue;
    const near = nearest(x, z);
    if (near < 0 || near > REACH) continue;
    const halfX = 3.6 + 5.5 * h[0];
    const halfZ = 3.6 + 5.5 * h[1];
    if (crowded(x, z, halfX, halfZ, h[2] < 0.7 ? 0.4 : 5)) continue;
    // All of it off the street.
    let off = true;
    for (let u = -1; off && u <= 1; u += 0.5)
      for (let v = -1; off && v <= 1; v += 0.5) off = !paved(x + u * halfX, z + v * halfZ);
    if (!off) continue;
    // One storey, sometimes two. Street lamps hang at nine metres, and stay above every roof.
    const top = 3.6 + 1.6 * fract(h[0] * 13) + (fract(h[1] * 17) < 0.5 ? 2.8 : 0);
    const light = lightOn(x, z, halfX, halfZ);
    if (!light || !clear(x, z, halfX, halfZ)) continue;
    // A tone below 0 says there is nothing painted beneath it to sink back into.
    add(x, z, halfX, halfZ, top, -(0.7 + 1.9 * fract(h[2] * 11) ** 2), light);
  }
  return new Float32Array(list);
}
