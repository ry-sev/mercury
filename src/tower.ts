import { DEG, type Vec3, smoothstep } from "@/math.ts";
import { mulberry32 } from "@/random.ts";
import { type Camera, FPS, TAU, aim } from "@/shot.ts";

/** The avenue's kerb-to-building width either side of its centre line, in metres. */
const FRONTAGE = 24;
/** Where the first main street crosses the avenue in every city (see city.ts). The tower stands on this corner. */
export const CROSSING = -340;

/** The five set-ups of docs/tower-foreground.md. */
export type SetUp = "locked" | "drift" | "rack" | "down" | "lapse";
const ORDER: readonly SetUp[] = ["locked", "drift", "rack", "down", "lapse"];

/** The building in front. A plain upright box on the ground, square to the avenue. */
export interface Tower {
  x: number;
  z: number;
  halfX: number;
  halfZ: number;
  height: number;
  /** Floor to floor, and one window to the next, in metres. */
  floor: number;
  bay: number;
  /** Share of its offices with a light on. */
  lit: number;
}

interface Pose {
  pos: Vec3;
  /** Heading left of the avenue's line, and downward tilt, in degrees. */
  yaw: number;
  pitch: number;
}

/**
 * One take of the companion piece. The camera goes from one pose to another in
 * a straight line (or holds still), and the focus goes from one distance to
 * another between two moments.
 */
export interface TowerTake {
  piece: "tower";
  setUp: SetUp;
  index: number;
  /** Seeds the city, and which of the tower's windows are lit. */
  seed: number;
  frames: number;
  seconds: number;
  /** 1 puts the tower on the left of the avenue, -1 on the right. */
  side: number;
  tower: Tower;
  from: Pose;
  to: Pose;
  /** Vertical field of view, in degrees. */
  fov: number;
  /** How much the mount moves: 0 a tripod, 1 a crane or a hovering helicopter. */
  shake: number;
  focus: { from: number; to: number; start: number; end: number };
  aperture: number;
  /** Exposure and the brightness of lit ground, relative to the piece's usual. */
  exposure: number;
  ground: number;
}

export function makeTowerTake(index: number): TowerTake {
  const setUp = ORDER[index % ORDER.length]!;
  const round = Math.floor(index / ORDER.length);
  const rng = mulberry32(3030 + index * 7919);
  // The first round is set by hand; later rounds wander a little from it.
  const vary = (amount: number): number => (round === 0 ? 0 : (rng() - 0.5) * 2 * amount);
  // Alternate rounds put the tower on the other side of the avenue.
  const side = round % 2 === 0 ? 1 : -1;

  const halfX = 31 + vary(4);
  const halfZ = 24 + vary(4);
  const tower: Tower = {
    x: -side * (FRONTAGE + halfX),
    // Its north wall stands back from the cross street.
    z: CROSSING + 18 + halfZ,
    halfX,
    halfZ,
    height: 176 + vary(16),
    floor: 3.9,
    bay: 1.55,
    lit: { locked: 0.2, drift: 0.22, rack: 0.4, down: 0.26, lapse: 0.4 }[setUp],
  };
  const southWall = tower.z + halfZ;
  const pose = (x: number, y: number, back: number, yaw: number, pitch: number): Pose => ({
    pos: [side * x, y, southWall + back],
    yaw: side * yaw,
    pitch,
  });

  const base = {
    piece: "tower" as const,
    setUp,
    index,
    seed: 30 + index * 104729,
    side,
    tower,
  };
  const length = (seconds: number): { frames: number; seconds: number } => {
    const frames = Math.round((seconds + vary(1.5)) * FPS);
    return { frames, seconds: frames / FPS };
  };
  const sharp = { from: Infinity, to: Infinity, start: 0, end: 1 };

  switch (setUp) {
    // Locked-off telephoto: the corner on the left, the avenue compressed behind it.
    case "locked": {
      const at = pose(11 + vary(3), 112 + vary(8), 215 + vary(20), 4 + vary(0.5), 3.4 + vary(0.4));
      return {
        ...base,
        ...length(17),
        from: at,
        to: at,
        fov: 17,
        shake: 0,
        focus: sharp,
        aperture: 0,
        exposure: 1,
        ground: 1,
      };
    }
    // A crane or helicopter moves sideways and the building's edge wipes across the city.
    case "drift":
      return {
        ...base,
        ...length(16),
        from: pose(-57 + vary(3), 106 + vary(8), 80 + vary(6), 0, 4),
        to: pose(6 + vary(3), 111 + vary(8), 74 + vary(6), 4, 5),
        fov: 30,
        shake: 1,
        focus: sharp,
        aperture: 0,
        exposure: 1,
        ground: 1,
      };
    // Focused on the facade with the city as discs of light, then pulled to the city.
    case "rack": {
      const at = pose(-13 + vary(3), 108 + vary(8), 52 + vary(5), 6 + vary(1), 3 + vary(0.5));
      return {
        ...base,
        ...length(15),
        from: at,
        to: at,
        fov: 21,
        shake: 0.12,
        focus: { from: 56, to: 1400, start: 5.5, end: 8.5 },
        aperture: 0.85,
        exposure: 1.25,
        ground: 1,
      };
    }
    // Straight down the wall to the street and the traffic.
    case "down":
      return {
        ...base,
        ...length(15),
        from: pose(-FRONTAGE + 7, 128 + vary(8), -20, 0, 66),
        to: pose(-FRONTAGE + 8, 124 + vary(8), -26, 0, 68),
        fov: 44,
        shake: 0.5,
        focus: sharp,
        aperture: 0,
        exposure: 1,
        ground: 3,
      };
    // The night in a few seconds: floors go dark and the cleaners climb.
    case "lapse": {
      const at = pose(20 + vary(4), 92 + vary(6), 165 + vary(10), 8 + vary(1), 1.5);
      return {
        ...base,
        ...length(18),
        from: at,
        to: at,
        fov: 34,
        shake: 0,
        focus: sharp,
        aperture: 0,
        exposure: 1,
        ground: 1,
      };
    }
  }
}

export function towerCameraAt(take: TowerTake, t: number): Camera {
  const { from, to, shake, focus } = take;
  const k = Math.min(1.1, Math.max(-0.1, t / take.seconds));
  const mix = (a: number, b: number): number => a + (b - a) * k;
  const w = t + take.index * 13.7;
  const yaw =
    mix(from.yaw, to.yaw) +
    shake * (0.16 * Math.sin(TAU * 0.23 * w + 1) + 0.05 * Math.sin(TAU * 0.71 * w + 2.1));
  const pitch =
    mix(from.pitch, to.pitch) +
    shake * (0.12 * Math.sin(TAU * 0.19 * w + 0.4) + 0.04 * Math.sin(TAU * 0.93 * w + 1.7));
  const roll = shake * 0.3 * Math.sin(TAU * 0.13 * w + 0.7);
  const pull = smoothstep(focus.start, focus.end, t);
  return {
    pos: [
      mix(from.pos[0], to.pos[0]) + shake * 0.5 * Math.sin(TAU * 0.17 * w),
      mix(from.pos[1], to.pos[1]) + shake * 0.5 * Math.sin(TAU * 0.13 * w + 1.3),
      mix(from.pos[2], to.pos[2]),
    ],
    ...aim(yaw * DEG, pitch * DEG, roll * DEG),
    fovY: take.fov * DEG,
    // Focus rings are marked in steps of 1 / distance, so that is what the pull moves evenly through.
    focus: 1 / (1 / focus.from + (1 / focus.to - 1 / focus.from) * pull),
    aperture: take.aperture,
  };
}

/**
 * How far the night has got in a time-lapse take, 0 to 1, and which floor the
 * cleaners have reached, counting up fractionally as they work along it.
 * In every other take the night stands still and there are no cleaners.
 */
export function nightAt(take: TowerTake, t: number): { progress: number; crew: number } {
  if (take.setUp !== "lapse") return { progress: 1, crew: -10 };
  const progress = Math.min(1, t / take.seconds);
  return { progress, crew: 8 + 34 * progress };
}

/** One wall of the tower as a mirror: the camera as the wall reflects it, and the wall's plane (n · p + d = 0, n outward). */
export interface Mirror {
  camera: Camera;
  plane: readonly [number, number, number, number];
}

/**
 * The walls of the tower that a camera can see, as mirrors, always the
 * avenue-side wall (or the one opposite) first and the south wall (or north) second.
 */
export function reflectedIn(tower: Tower, camera: Camera): [Mirror, Mirror] {
  const wall = (axis: 0 | 2, centre: number, half: number): Mirror => {
    const out = camera.pos[axis] >= centre ? 1 : -1;
    const at = centre + out * half;
    const flip = (v: Vec3, about = 0): Vec3 => {
      const m: Vec3 = [v[0], v[1], v[2]];
      m[axis] = 2 * about - m[axis];
      return m;
    };
    return {
      camera: {
        ...camera,
        pos: flip(camera.pos, at),
        right: flip(camera.right),
        up: flip(camera.up),
        fwd: flip(camera.fwd),
      },
      plane: axis === 0 ? [out, 0, 0, -out * at] : [0, 0, out, -out * at],
    };
  };
  return [wall(0, tower.x, tower.halfX), wall(2, tower.z, tower.halfZ)];
}
