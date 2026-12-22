import { type Player, playArpeggios } from "@/arpeggio.ts";
import { smoothstep } from "@/math.ts";
import { mulberry32 } from "@/random.ts";
import type { Piece } from "@/take.ts";

/**
 * The sound under the picture: a held organ chord over a pedal note, generated live. Nothing is
 * played back from a recording; the numbers below describe the texture of
 * the original (pitches, balance, how the tones waver) and the graph
 * synthesizes it from oscillators.
 *
 * The chord is an open fifth, A-D-A, sitting about 30 cents above concert
 * pitch. Levels are relative to the top note; pan runs from -1 (left) to 1;
 * drift is how far, in cents, the note wanders in pitch on its own.
 *
 * The chord never changes notes, but its balance does. Each tone rides two
 * very slow tides (period in seconds, depth as a fraction of its level; a
 * negative depth ebbs first), none of them in step, so over a minute or two
 * the weight moves from the top of the chord to the bottom and back without
 * ever repeating. All tides start at zero, so the chord opens in the
 * original's balance.
 */
const VOICES = [
  {
    hz: 224.44,
    level: 0.6,
    pan: -0.75,
    drift: 2,
    tides: [
      [41, 0.36],
      [67, 0.22],
    ],
  },
  {
    hz: 300.32,
    level: 0.3,
    pan: -0.3,
    drift: 5,
    tides: [
      [53, 0.42],
      [29, 0.2],
    ],
  },
  {
    hz: 447.0,
    level: 1.0,
    pan: 0.25,
    drift: 2,
    tides: [
      [47, -0.32],
      [73, 0.2],
    ],
  },
] as const;

/**
 * A pedal note: the chord's root, D, two octaves below the middle tone. One
 * held pitch with a reedier voice than the flutes above it (harmonics listed
 * from the fundamental up), so it still reads on small speakers. It is nearly
 * absent at the start, swells in over half its period, and withdraws again.
 */
const PEDAL = {
  hz: 75.08,
  level: 0.7,
  floor: 0.1,
  period: 57,
  harmonics: [1, 0.42, 0.2, 0.08, 0.035, 0.015],
  /** Two pipes this far apart, in hertz, for a slow throb. */
  spread: 0.11,
} as const;

/** Flute-stop tone for the chord: a strong fundamental with only a trace of harmonics above it. */
const HARMONICS = [1, 0.03, 0.005];
/**
 * Each note is one strong pipe and two fainter ones a hertz or so off it. They
 * beat against each other, which gives the chord its slow pulse.
 */
const UNISON = [
  { offset: 0, weight: 0.72 },
  { offset: 1.46, weight: 0.19 },
  { offset: -0.73, weight: 0.09 },
] as const;

/**
 * Pitch is never quite still. The whole chord wavers together by a few cents,
 * as a recording does when its transport speed wanders (rate in Hz, depth in
 * cents), and each note drifts a little further on its own.
 */
const WOW = [
  [1.37, 4.5],
  [0.63, 3.0],
  [2.6, 1.5],
] as const;

const MASTER = 0.2;
const DRY = 0.55;
const WET = 0.4;
/** Low rumble and hiss of an optical soundtrack, well under the chord. */
const BED = 0.14;
/** Hiss above the rumble, as a fraction of it. */
const HISS = 0.018;

export interface SoundGraph {
  /** Overall loudness, 0..1. */
  level: AudioParam;
  start(when: number): void;
  /** Line up every note that begins before this moment on the audio clock. */
  schedule(until: number): void;
}

/** Impulse response of a large stone room: decaying noise that loses its top end as it dies. */
function roomResponse(ctx: BaseAudioContext, seconds: number, seed: number): AudioBuffer {
  const length = Math.round(seconds * ctx.sampleRate);
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  const rng = mulberry32(seed);
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    let low = 0;
    let energy = 0;
    for (let i = 0; i < length; i++) {
      const t = i / ctx.sampleRate;
      const white = rng() * 2 - 1;
      const keep = Math.exp(-t * 1.6) * 0.5 + 0.06;
      low += (white - low) * keep;
      const v = low * Math.exp(-t / 0.85) * smoothstep(0, 0.012, t);
      data[i] = v;
      energy += v * v;
    }
    const norm = 1 / Math.sqrt(energy);
    for (let i = 0; i < length; i++) data[i]! *= norm;
  }
  // Both ears hear much of the same room: blend the channels so the reverb
  // widens the chord without pulling notes away from where they sit.
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);
  for (let i = 0; i < length; i++) {
    const l = left[i]!;
    const r = right[i]!;
    left[i] = 0.86 * l + 0.5 * r;
    right[i] = 0.86 * r + 0.5 * l;
  }
  return buffer;
}

function noiseLoop(ctx: BaseAudioContext, seconds: number, seed: number): AudioBuffer {
  const length = Math.round(seconds * ctx.sampleRate);
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  const rng = mulberry32(seed);
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < length; i++) data[i] = rng() * 2 - 1;
  }
  return buffer;
}

/**
 * Wire the whole instrument into `ctx`. Works on a live context or an offline
 * one. Both pieces play the same organ in the same room; the tower's figures
 * bring a moving bass with them in place of Mercury's one pedal note.
 */
export function buildSound(ctx: BaseAudioContext, piece: Piece): SoundGraph {
  const rng = mulberry32(447);
  const sources: AudioScheduledSourceNode[] = [];

  // Wow is applied to the finished sound, room and all, the way a transport
  // does it: a delay that keeps changing length, which bends pitch as it moves.
  const wow = ctx.createDelay(0.05);
  wow.delayTime.value = 0.01;
  for (const [hz, cents] of WOW) {
    const lfo = ctx.createOscillator();
    lfo.frequency.value = hz;
    const depth = ctx.createGain();
    depth.gain.value = cents / (1731.2 * 2 * Math.PI * hz);
    lfo.connect(depth).connect(wow.delayTime);
    sources.push(lfo);
  }
  wow.connect(ctx.destination);

  const master = ctx.createGain();
  master.gain.value = 0;
  master.connect(wow);

  // Everything passes through the room; the dry path keeps the notes present.
  const bus = ctx.createGain();
  const dry = ctx.createGain();
  dry.gain.value = DRY;
  const room = ctx.createConvolver();
  room.normalize = false;
  room.buffer = roomResponse(ctx, 3.6, 1982);
  const wet = ctx.createGain();
  wet.gain.value = WET;
  bus.connect(dry).connect(master);
  bus.connect(room).connect(wet).connect(master);

  const held = ctx.createGain();
  held.connect(bus);

  // Harmonic lists run from the fundamental up; the wave table wants a leading slot for DC.
  const wave = ctx.createPeriodicWave(
    new Float32Array(HARMONICS.length + 1),
    new Float32Array([0, ...HARMONICS]),
    {
      disableNormalization: true,
    },
  );

  /** A control signal that starts at zero and swings once per `period` seconds. */
  const tide = (period: number, depth: number, target: AudioParam): void => {
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 1 / period;
    const swing = ctx.createGain();
    swing.gain.value = depth;
    lfo.connect(swing).connect(target);
    sources.push(lfo);
  };

  for (const voice of VOICES) {
    // The slow tides act on the whole note, after its pipes are mixed.
    const balance = ctx.createGain();
    balance.connect(held);
    for (const [period, depth] of voice.tides) tide(period, depth, balance.gain);

    const drift = ctx.createOscillator();
    drift.frequency.value = 0.3 + 0.8 * rng();
    const driftDepth = ctx.createGain();
    driftDepth.gain.value = voice.drift;
    drift.connect(driftDepth);
    sources.push(drift);

    for (const { offset, weight } of UNISON) {
      const osc = ctx.createOscillator();
      osc.setPeriodicWave(wave);
      osc.frequency.value = voice.hz + offset;
      driftDepth.connect(osc.detune);
      const amount = voice.level * weight * (0.85 + 0.3 * rng());
      const gain = ctx.createGain();
      gain.gain.value = amount;

      // Wind pressure and the room keep each pipe's loudness drifting: a slow
      // swell and a quicker waver, at rates that never line up between pipes.
      for (const [lo, hi, depth] of [
        [0.11, 0.6, 0.3],
        [1.1, 2.9, 0.16],
      ] as const) {
        const lfo = ctx.createOscillator();
        lfo.frequency.value = lo + (hi - lo) * rng();
        const swing = ctx.createGain();
        swing.gain.value = amount * depth;
        lfo.connect(swing).connect(gain.gain);
        sources.push(lfo);
      }

      const pan = ctx.createStereoPanner();
      pan.pan.value = Math.max(-1, Math.min(1, voice.pan + (rng() - 0.5) * 0.3));
      osc.connect(gain).connect(pan).connect(balance);
      sources.push(osc);
    }
  }

  if (piece === "flight") {
    // The pedal. Its loudness follows an inverted cosine, so it begins at its
    // floor, is fullest half a period in, and has withdrawn again by the end.
    const reed = ctx.createPeriodicWave(
      new Float32Array(PEDAL.harmonics.length + 1),
      new Float32Array([0, ...PEDAL.harmonics]),
      { disableNormalization: true },
    );
    const pedal = ctx.createGain();
    const swell = (PEDAL.level * (1 - PEDAL.floor)) / 2;
    pedal.gain.value = PEDAL.level * PEDAL.floor + swell;
    const fromLow = ctx.createPeriodicWave(new Float32Array([0, -1]), new Float32Array(2), {
      disableNormalization: true,
    });
    const breath = ctx.createOscillator();
    breath.setPeriodicWave(fromLow);
    breath.frequency.value = 1 / PEDAL.period;
    const breathDepth = ctx.createGain();
    breathDepth.gain.value = swell;
    breath.connect(breathDepth).connect(pedal.gain);
    sources.push(breath);
    pedal.connect(bus);
    for (const offset of [-PEDAL.spread / 2, PEDAL.spread / 2]) {
      const osc = ctx.createOscillator();
      osc.setPeriodicWave(reed);
      osc.frequency.value = PEDAL.hz + offset;
      const half = ctx.createGain();
      half.gain.value = 0.5;
      osc.connect(half).connect(pedal);
      sources.push(osc);
    }
  }

  const noise = ctx.createBufferSource();
  noise.buffer = noiseLoop(ctx, 5, 24);
  noise.loop = true;
  const rumble = ctx.createBiquadFilter();
  rumble.type = "lowpass";
  rumble.frequency.value = 540;
  rumble.Q.value = 0.7;
  const steep = ctx.createBiquadFilter();
  steep.type = "lowpass";
  steep.frequency.value = 620;
  steep.Q.value = 0.9;
  const bed = ctx.createGain();
  bed.gain.value = BED;
  const hiss = ctx.createGain();
  hiss.gain.value = HISS;
  noise.connect(rumble).connect(steep).connect(bed).connect(master);
  noise.connect(hiss).connect(bed);
  sources.push(noise);

  let figures: Player | null = null;
  return {
    level: master.gain,
    start(when: number): void {
      for (const source of sources) source.start(when);
      if (piece !== "tower") return;
      figures = playArpeggios(ctx, bus, held.gain, PEDAL.hz, when);
    },
    schedule(until: number): void {
      figures?.schedule(until);
    },
  };
}

/**
 * How loud the chord should be `t` seconds after it starts. It rises out of
 * silence and then holds straight through the cuts, as music does under a
 * film, breathing slowly rather than sitting at one level.
 */
export function soundLevelAt(t: number): number {
  return MASTER * smoothstep(0, 3, t) * (0.8 + 0.2 * Math.sin((t / 27) * 2 * Math.PI - 1.2));
}

/** The live soundtrack. Browsers only allow sound after a click or key press, so it starts on request. */
export class Soundtrack {
  private readonly piece: Piece;
  private ctx: AudioContext | null = null;
  private graph: SoundGraph | null = null;
  private muted = false;
  /** Film time at which the sound first came on. */
  private since: number | null = null;
  private running = true;

  constructor(piece: Piece) {
    this.piece = piece;
  }

  get started(): boolean {
    return this.ctx !== null;
  }

  /** Must be called from a user gesture. */
  start(): void {
    if (this.ctx) return;
    // iOS treats web audio as incidental and silences it with the ring/silent
    // switch. Declaring it as playback, as a music or video player would, keeps
    // it audible. Safari 17+ only, and not in every browser's type definitions.
    const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
    if (session) session.type = "playback";
    this.ctx = new AudioContext({ latencyHint: "playback" });
    this.graph = buildSound(this.ctx, this.piece);
    this.graph.start(this.ctx.currentTime);
    this.apply();
  }

  /** Set the chord's loudness for this moment; `seconds` is the film's running time. */
  follow(seconds: number): void {
    if (!this.ctx || !this.graph) return;
    this.since ??= seconds;
    const target = this.muted ? 0 : soundLevelAt(seconds - this.since);
    this.graph.level.setTargetAtTime(target, this.ctx.currentTime, 0.12);
    // Far enough ahead that a slow frame, or a new city arriving, never drops a note.
    this.graph.schedule(this.ctx.currentTime + 1.5);
  }

  toggleMute(): void {
    this.muted = !this.muted;
  }

  /** Stop the clock on the sound when the picture is paused or the tab is hidden. */
  setRunning(running: boolean): void {
    this.running = running;
    this.apply();
  }

  private apply(): void {
    if (!this.ctx) return;
    if (this.running && this.ctx.state === "suspended") void this.ctx.resume();
    else if (!this.running && this.ctx.state === "running") void this.ctx.suspend();
  }
}
