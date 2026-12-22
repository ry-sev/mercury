import { mulberry32 } from "@/random.ts";
import { FPS } from "@/shot.ts";

/**
 * What the tower adds to Mercury's organ: broken chords, turning over and over
 * under the same held A-D-A. Every chord here has both an A and a D in it, so
 * the held notes never have to move; the figures change what they mean.
 *
 * The music opens on the held chord alone, just as Mercury sounds, gathers one
 * line at a time, thins out, and returns to the chord before it gathers again.
 */

/** Pitches are semitones above the pedal's low D. */
interface Chord {
  bass: number;
  /** Five notes for the slow figure and four for the quick one, low to high. */
  low: readonly number[];
  high: readonly number[];
  /** A long note sung over the top. */
  song: number;
  /** Length of each bar in beats. Sixes and eights, unevenly mixed, keep the wheel from settling. */
  bars: readonly number[];
}

const CHORDS: readonly Chord[] = [
  // D minor, with the ninth in the quick figure.
  {
    bass: 0,
    low: [12, 19, 24, 27, 31],
    high: [31, 36, 38, 39],
    song: 43,
    bars: [6, 6, 6, 6],
  },
  // B flat major seventh.
  { bass: -4, low: [8, 15, 19, 24, 27], high: [32, 36, 39, 43], song: 41, bars: [6, 6, 8] },
  // F with an added sixth, over its fifth.
  { bass: -2, low: [10, 15, 19, 24, 29], high: [31, 34, 36, 39], song: 39, bars: [6, 6, 8] },
  // G minor with a ninth.
  { bass: 5, low: [5, 12, 20, 24, 31], high: [32, 36, 41, 43], song: 44, bars: [8, 8] },
  // A, its third withheld, so it leans back toward D without ever quite resolving.
  { bass: -5, low: [7, 14, 19, 24, 28], high: [31, 36, 38, 43], song: 38, bars: [6, 6, 8] },
];

/** Orders in which the slow figure takes its five notes. A bar of eight runs on into the tail. */
const FIGURES = [
  [0, 1, 2, 3, 2, 1],
  [0, 2, 1, 3, 2, 4],
  [0, 1, 3, 2, 4, 2],
  [0, 2, 3, 4, 3, 1],
] as const;
const TAIL = [3, 2] as const;
/** The quick figure rocks up and down its four notes, three to every two beats of the slow one. */
const ROCK = [0, 1, 2, 3, 2, 1] as const;

/** One beat is a whole number of film frames, so the figures and the picture share a clock. */
const BEAT = 8 / FPS;
/** Seconds of the held chord alone before the figures begin. */
const OPENING = 8;

export type Line = "low" | "high" | "bass" | "song";
export interface Note {
  line: Line;
  /** Seconds from the start of the music. */
  time: number;
  length: number;
  pitch: number;
  /** Loudness, 0 to 1, within its line. */
  force: number;
}

/**
 * How present each line is at the start of each time round the chords, and the
 * held chord with them, which steps back to let them through. Between one time
 * round and the next each moves evenly.
 */
const ARC: readonly Record<Line | "held", number>[] = [
  { held: 1, low: 0.95, bass: 0.6, high: 0, song: 0 },
  { held: 0.35, low: 1, bass: 0.8, high: 0.35, song: 0 },
  { held: 0.35, low: 0.9, bass: 1, high: 0.5, song: 0 },
  { held: 0.35, low: 1, bass: 0.8, high: 1, song: 0.5 },
  { held: 0.35, low: 0.9, bass: 1, high: 1, song: 1 },
  { held: 0.4, low: 0.45, bass: 0.5, high: 0.9, song: 0.7 },
  { held: 0.5, low: 0.9, bass: 0.7, high: 0.2, song: 0.4 },
  // All but gone: the held chord is left nearly alone, as strong as it began.
  { held: 1, low: 0.1, bass: 0, high: 0, song: 0 },
];

const beatsIn = (chord: Chord): number => chord.bars.reduce((sum, n) => sum + n, 0);
const ROUND = CHORDS.reduce((sum, chord) => sum + beatsIn(chord), 0);

/** Every note of the piece in the order they sound, without end. */
export function* score(): Generator<Note, never> {
  let beat = 0;
  for (let round = 0; ; round++) {
    const rng = mulberry32(1983 + round * 7919);
    const from = ARC[round % ARC.length]!;
    const to = ARC[(round + 1) % ARC.length]!;
    const figure = FIGURES[Math.floor(rng() * FIGURES.length)]!;
    for (const chord of CHORDS) {
      const present = (line: Line, at: number): number => {
        const k = (at - round * ROUND) / ROUND;
        return from[line] + (to[line] - from[line]) * k;
      };
      const notes: Note[] = [];
      const add = (line: Line, at: number, beats: number, pitch: number, force: number): void => {
        const loud = force * present(line, at);
        if (loud < 0.02) return;
        const time = OPENING + at * BEAT;
        notes.push({ line, time, length: beats * BEAT, pitch, force: loud });
      };
      const whole = beatsIn(chord);
      add("bass", beat, whole, chord.bass, 1);
      add("song", beat, whole, chord.song, 1);
      let bar = beat;
      for (const beats of chord.bars) {
        for (let n = 0; n < beats; n++) {
          const step = n < 6 ? figure[n]! : TAIL[n - 6]!;
          const force = (n === 0 ? 1 : 0.74) * (0.94 + 0.12 * rng());
          add("low", bar + n, 1, chord.low[step]!, force);
        }
        const quick = (beats * 3) / 2;
        for (let n = 0; n < quick; n++) {
          const force = (n % 3 === 0 ? 1 : 0.78) * (0.92 + 0.16 * rng());
          add("high", bar + (n * 2) / 3, 2 / 3, chord.high[ROCK[n % 6]!]!, force);
        }
        bar += beats;
      }
      notes.sort((a, b) => a.time - b.time);
      yield* notes;
      beat += whole;
    }
  }
}

/** The stops each line is played on: harmonics from the fundamental up, loudness, place, and speech. */
const STOPS: Record<
  Line,
  { harmonics: readonly number[]; level: number; pan: number; attack: number; release: number }
> = {
  // A stopped flute with a little quint in it, on the held chord's own side of the room.
  low: {
    harmonics: [1, 0.2, 0.13, 0.05, 0.02],
    level: 1.6,
    pan: -0.35,
    attack: 0.014,
    release: 0.09,
  },
  // A smaller, brighter pipe answering from the right.
  high: { harmonics: [1, 0.3, 0.07, 0.06], level: 0.88, pan: 0.45, attack: 0.009, release: 0.07 },
  // Mercury's pedal reed, given somewhere to go.
  bass: {
    harmonics: [1, 0.42, 0.2, 0.08, 0.035, 0.015],
    level: 1.1,
    pan: 0,
    attack: 0.5,
    release: 0.7,
  },
  song: { harmonics: [1, 0.05, 0.01], level: 0.44, pan: 0.1, attack: 1.1, release: 1.4 },
};
/** Each pipe has a fainter partner this far off it, in hertz: the same slow beating as the held chord. */
const PARTNER = { offset: 0.9, weight: 0.24 } as const;

export interface Player {
  /** Hand the audio clock every note that begins before `until`, in its own time. */
  schedule(until: number): void;
}

/**
 * Plays the score into `out`, and moves the level of the held chord, `held`,
 * around it. `origin` is the moment on the audio clock at which the music starts.
 */
export function playArpeggios(
  ctx: BaseAudioContext,
  out: AudioNode,
  held: AudioParam,
  root: number,
  origin: number,
): Player {
  const lines = {} as Record<Line, { wave: PeriodicWave; bus: AudioNode }>;
  for (const line of Object.keys(STOPS) as Line[]) {
    const { harmonics, level, pan } = STOPS[line];
    const wave = ctx.createPeriodicWave(
      new Float32Array(harmonics.length + 1),
      new Float32Array([0, ...harmonics]),
      { disableNormalization: true },
    );
    const gain = ctx.createGain();
    gain.gain.value = level;
    const place = ctx.createStereoPanner();
    place.pan.value = pan;
    gain.connect(place).connect(out);
    lines[line] = { wave, bus: gain };
  }

  /** The held chord's As sit a shade under where equal steps from its D would put them. Meet them there. */
  const hertz = (pitch: number): number => {
    const isA = (((pitch - 7) % 12) + 12) % 12 === 0;
    return root * 2 ** ((pitch - (isA ? 0.08 : 0)) / 12);
  };

  const strike = (note: Note): void => {
    const at = origin + note.time;
    // The page was held up and the moment has gone; a late note is worse than a missing one.
    if (at < ctx.currentTime) return;
    const { attack, release } = STOPS[note.line];
    const { wave, bus } = lines[note.line];
    const end = at + note.length;
    const pipe = ctx.createGain();
    pipe.gain.setValueAtTime(0, at);
    pipe.gain.linearRampToValueAtTime(note.force, at + attack);
    // Organ notes hold level until the key comes up, then the pipe runs out of wind.
    pipe.gain.setValueAtTime(note.force, Math.max(at + attack, end - release * 0.3));
    pipe.gain.setTargetAtTime(0, Math.max(at + attack, end - release * 0.3), release / 3);
    pipe.connect(bus);
    for (const [offset, weight] of [
      [0, 1 - PARTNER.weight],
      [PARTNER.offset, PARTNER.weight],
    ] as const) {
      const osc = ctx.createOscillator();
      osc.setPeriodicWave(wave);
      osc.frequency.value = hertz(note.pitch) + offset;
      const share = ctx.createGain();
      share.gain.value = weight;
      osc.connect(share).connect(pipe);
      osc.start(at);
      osc.stop(end + release * 2);
      if (offset === 0) osc.addEventListener("ended", () => pipe.disconnect());
    }
  };

  /** When a given time round the chords begins. */
  const begins = (round: number): number => origin + OPENING + round * ROUND * BEAT;
  held.setValueAtTime(ARC[0]!.held, begins(0));
  let round = 0;

  const notes = score();
  let next = notes.next().value;
  return {
    schedule(until: number): void {
      for (; begins(round) < until; round++)
        held.linearRampToValueAtTime(ARC[(round + 1) % ARC.length]!.held, begins(round + 1));
      while (origin + next.time < until) {
        strike(next);
        next = notes.next().value;
      }
    },
  };
}
