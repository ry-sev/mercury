import { DEG, type Vec3, cross, normalize, smoothstep } from "@/math.ts";
import { mulberry32 } from "@/random.ts";

/** Film cadence. Everything in the scene advances in whole film frames. */
export const FPS = 24;

/** 1.85:1 flat widescreen, the film's projection ratio. */
export const ASPECT = 1.85;
export const FOV_Y = 40 * DEG;
/** Fraction of each frame interval the shutter stays open; sets the length of motion streaks. */
export const SHUTTER = 0.3 / FPS;

/**
 * One take: a single pass over the city, start to cut. Take 0 is the shot
 * from the original, as measured. Every later take is a different night over
 * a different part of town: its own streets, its own line of flight, the
 * helicopter somewhere else or not there at all.
 *
 * The original was shot undercranked from a helicopter, so ground speed on
 * screen is about four times real. Speeds here are in screen time.
 */
export interface FlightTake {
  piece: "flight";
  index: number;
  /** Seeds the city that this take flies over. */
  seed: number;
  /** Length in film frames, and in seconds. */
  frames: number;
  seconds: number;
  /** 1 drifts right to left across the avenue, as the original does; -1 the other way. */
  side: number;
  altitude: number;
  forwardSpeed: number;
  lateralSpeed: number;
  /** Moment the camera passes directly over the avenue (x = 0). */
  crossingTime: number;
  /** Heading off the avenue's line at the start, and how far it swings by the end, in degrees. */
  yaw: number;
  yawDrift: number;
  /** Downward tilt, in degrees. */
  pitch: number;
  /** Shifts the mount's sway so no two takes move alike. */
  sway: number;
  helicopter: {
    present: boolean;
    /** When it is abreast of where the original's was at five seconds in. */
    time: number;
    /** How far off to the side it runs, and how fast, relative to the original's. */
    reach: number;
    pace: number;
  };
}

/**
 * Which way a take drifts across the avenue. Usually the same way as the take
 * before it, so each cut lands on a fresh framing (one ends with the avenue
 * low on one side, the next opens with it low on the other). Now and then it turns.
 */
function sideOf(index: number): { side: number; turned: boolean } {
  let side = 1;
  let turned = false;
  for (let k = 1; k <= index; k++) {
    turned = mulberry32(977 + k * 5381)() < 0.3;
    if (turned) side = -side;
  }
  return { side, turned };
}

export function makeFlightTake(index: number): FlightTake {
  if (index === 0) {
    return {
      piece: "flight",
      index,
      seed: 1982,
      frames: 16 * FPS,
      seconds: 16,
      side: 1,
      altitude: 300,
      forwardSpeed: 195,
      lateralSpeed: 41,
      crossingTime: 8,
      yaw: 8.5,
      yawDrift: 3.5,
      pitch: 9.9,
      sway: 0,
      helicopter: { present: true, time: 5, reach: 1, pace: 1 },
    };
  }
  const rng = mulberry32(1982 + index * 7919);
  const frames = Math.round((13 + 5 * rng()) * FPS);
  const seconds = frames / FPS;
  const { side, turned } = sideOf(index);
  return {
    piece: "flight",
    index,
    seed: 1982 + index * 104729,
    frames,
    seconds,
    side,
    altitude: 270 + 80 * rng(),
    forwardSpeed: 175 + 40 * rng(),
    lateralSpeed: 30 + 22 * rng(),
    // A take that turns opens with the avenue already near the middle of frame
    // and lets it slide away, so it does not open on the last take's closing view.
    crossingTime: seconds * (turned ? 0.12 + 0.18 * rng() : 0.35 + 0.3 * rng()),
    yaw: 6.5 + 3.5 * rng(),
    yawDrift: 2 + 3 * rng(),
    pitch: 9.2 + 1.6 * rng(),
    sway: rng() * 40,
    helicopter: {
      present: rng() < 0.7,
      time: 3.5 + (seconds - 8.5) * rng(),
      reach: 0.6 + 0.9 * rng(),
      pace: 0.85 + 0.3 * rng(),
    },
  };
}

export interface Camera {
  pos: Vec3;
  right: Vec3;
  up: Vec3;
  fwd: Vec3;
  /** Vertical field of view, in radians. */
  fovY: number;
  /** Distance the lens is focused at, in metres. */
  focus: number;
  /** Width of the lens opening, in metres: how fast things blur away from the focus. 0 keeps everything sharp. */
  aperture: number;
}

export const TAU = Math.PI * 2;

/** Turn a heading (left of grid north), a downward tilt and a roll, all in radians, into the camera's axes. */
export function aim(
  yaw: number,
  pitch: number,
  roll: number,
): Pick<Camera, "right" | "up" | "fwd"> {
  // Grid north is -Z.
  const fwd: Vec3 = [
    -Math.sin(yaw) * Math.cos(pitch),
    -Math.sin(pitch),
    -Math.cos(yaw) * Math.cos(pitch),
  ];
  const levelRight: Vec3 = [Math.cos(yaw), 0, -Math.sin(yaw)];
  const levelUp = cross(levelRight, fwd);
  const cr = Math.cos(roll);
  const sr = Math.sin(roll);
  const right = normalize([
    levelRight[0] * cr + levelUp[0] * sr,
    levelRight[1] * cr + levelUp[1] * sr,
    levelRight[2] * cr + levelUp[2] * sr,
  ]);
  return { right, up: cross(right, fwd), fwd };
}

export function flightCameraAt(take: FlightTake, t: number): Camera {
  // Slow drift of the mount plus the faster shudder of the airframe.
  const w = t + take.sway;
  const yaw =
    take.side *
    (take.yaw +
      take.yawDrift * (t / take.seconds) +
      0.2 * Math.sin(TAU * 0.31 * w + 1.0) +
      0.09 * Math.sin(TAU * 0.83 * w + 2.1) +
      0.022 * Math.sin(TAU * 2.9 * w + 0.3)) *
    DEG;
  const pitch =
    (take.pitch +
      0.15 * Math.sin(TAU * 0.27 * w + 0.4) +
      0.07 * Math.sin(TAU * 1.07 * w + 1.7) +
      0.018 * Math.sin(TAU * 3.7 * w)) *
    DEG;
  const roll =
    (0.45 * Math.sin(TAU * 0.19 * w + 0.7) + 0.14 * Math.sin(TAU * 0.71 * w + 2.9)) * DEG;

  const pos: Vec3 = [
    take.side * take.lateralSpeed * (take.crossingTime - t) + 3 * Math.sin(TAU * 0.21 * w),
    take.altitude + 2.5 * Math.sin(TAU * 0.17 * w + 1.3),
    -take.forwardSpeed * t,
  ];

  return { pos, ...aim(yaw, pitch, roll), fovY: FOV_Y, focus: Infinity, aperture: 0 };
}

export interface Helicopter {
  /** Position at t = 0 and constant velocity, so the GPU can extrapolate for motion blur. */
  origin: Vec3;
  velocity: Vec3;
  pos: Vec3;
  /** Where the searchlight's axis meets the ground: the far end of the beam. */
  spot: Vec3;
  /** Searchlight power as seen from the camera: 0 until it comes on, then brighter the more it faces the lens. */
  lamp: number;
  /** Red anti-collision beacon, 0 or 1. */
  beacon: number;
}

/**
 * Searchlight bearing, in degrees right of the flight path, at moments through
 * the pass. Traced from the original, where the beam is thrown from one side
 * to the other roughly twice a second.
 */
const SWEEP_KEYS: readonly (readonly [number, number])[] = [
  [2.6, 20],
  [3.1, 38],
  [3.6, 52],
  [4.08, 48],
  [4.33, 0],
  [4.54, -30],
  [4.7, 0],
  [4.8, 15],
  [4.95, -34],
  [5.2, -14],
  [5.4, -31],
  [5.65, -40],
  [5.98, -4],
  [6.2, 13],
  [6.5, 21],
  [6.85, 4],
  [7.3, -24],
];

function sweepAt(t: number): number {
  const keys = SWEEP_KEYS;
  const last = keys.length - 1;
  if (t <= keys[0]![0]) return keys[0]![1];
  if (t >= keys[last]![0]) return keys[last]![1];
  let i = 0;
  while (t > keys[i + 1]![0]) i++;
  const [t1, v1] = keys[i]!;
  const [t2, v2] = keys[i + 1]!;
  const [t0, v0] = keys[Math.max(0, i - 1)]!;
  const [t3, v3] = keys[Math.min(last, i + 2)]!;
  // Cubic Hermite through the keys, so the light eases into and out of each swing.
  const m1 = i > 0 ? (v2 - v0) / (t2 - t0) : 0;
  const m2 = i + 2 <= last ? (v3 - v1) / (t3 - t1) : 0;
  const h = t2 - t1;
  const u = (t - t1) / h;
  const u2 = u * u;
  const u3 = u2 * u;
  return (
    (2 * u3 - 3 * u2 + 1) * v1 +
    (u3 - 2 * u2 + u) * h * m1 +
    (-2 * u3 + 3 * u2) * v2 +
    (u3 - u2) * h * m2
  );
}

/**
 * A police helicopter running south under the camera, searchlight sweeping
 * the blocks ahead of it. In the original it crosses the lower-left of frame
 * mid-shot; other takes place it by the same rule relative to their own camera.
 */
export function helicopterAt(take: FlightTake, t: number): Helicopter {
  const { side, helicopter: plan } = take;
  // Its own clock: 5 is the moment it stood where the original's did at five seconds.
  const own = t - (plan.time - 5);
  const velocity: Vec3 = [16.3 * side, 0, 147.8 * plan.pace];
  // Placed off the camera's track at that moment: ahead, to one side and below.
  const pos: Vec3 = [
    side * take.lateralSpeed * (take.crossingTime - plan.time) -
      169.7 * side * plan.reach +
      velocity[0] * (t - plan.time),
    take.altitude - 130,
    -take.forwardSpeed * plan.time - 592.3 + velocity[2] * (t - plan.time),
  ];
  const origin: Vec3 = [pos[0] - velocity[0] * t, pos[1], pos[2] - velocity[2] * t];

  // The operator's hand on the light: wide, quick swings either side of the flight path.
  const heading = Math.atan2(velocity[0], velocity[2]);
  const sweep = heading + side * (sweepAt(own) + 2 * Math.sin(23 * own)) * DEG;
  const depression = (40 + 5 * Math.sin(TAU * 0.7 * own + 2.0)) * DEG;
  const dir: Vec3 = [
    Math.sin(sweep) * Math.cos(depression),
    -Math.sin(depression),
    Math.cos(sweep) * Math.cos(depression),
  ];
  const reach = pos[1] / -dir[1];
  const spot: Vec3 = [pos[0] + dir[0] * reach, 0, pos[2] + dir[2] * reach];
  if (!plan.present) return { origin, velocity, pos, spot, lamp: 0, beacon: 0 };

  // The lamp flares as the beam swings toward the lens and dims as it swings away.
  const cam = flightCameraAt(take, t).pos;
  const away: Vec3 = [cam[0] - pos[0], cam[1] - pos[1], cam[2] - pos[2]];
  const toCam = normalize(away);
  // It is aimed at the ground ahead, so less of it reaches the lens as it passes beneath.
  const offAxis = Math.min(1.3, (Math.hypot(away[0], away[1], away[2]) / 650) ** 0.9);
  const facing = Math.max(0, dir[0] * toCam[0] + dir[1] * toCam[1] + dir[2] * toCam[2]);
  const lamp = smoothstep(3.0, 3.9, own) * (0.7 + 0.9 * facing * facing) * offAxis;
  // One red flash every 13 frames.
  const beacon = ((Math.round(own * FPS) % 13) + 13) % 13 === 1 ? 1 : 0;
  return { origin, velocity, pos, spot, lamp, beacon };
}
