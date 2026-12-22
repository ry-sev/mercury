import { Soundtrack } from "@/audio.ts";
import type { City } from "@/city.ts";
import { initWebGPU } from "@/gpu.ts";
import { smoothstep } from "@/math.ts";
import { Renderer } from "@/renderer.ts";
import { ASPECT, FPS } from "@/shot.ts";
import { type Piece, type Take, makeTake } from "@/take.ts";

// Which piece this page shows: the flight (flight.html) or the tower (tower.html).
const piece: Piece = document.documentElement.dataset.piece === "tower" ? "tower" : "flight";
const touchScreen = window.matchMedia("(pointer: coarse)").matches;

/**
 * Widest frame we will render; beyond this the picture is scaled up by the
 * browser. The tower costs far more per pixel, and the lens is too soft for a
 * wider frame to show anything more.
 */
const MAX_WIDTH = piece === "flight" ? 3840 : touchScreen ? 1600 : 2560;

function fail(message: string): never {
  const note = document.querySelector<HTMLElement>("#note");
  if (note) {
    note.textContent = message;
    note.hidden = false;
  }
  throw new Error(message);
}

const found = document.querySelector<HTMLCanvasElement>("#gpu-canvas");
if (!found) fail("Canvas element #gpu-canvas not found.");
const canvas: HTMLCanvasElement = found;

const gpu = await initWebGPU(canvas).catch((error: unknown) =>
  fail(error instanceof Error ? error.message : String(error)),
);
const renderer = new Renderer(gpu);

// Each take's city is built on a background thread, so the picture never waits
// on it mid-take. The worker answers one request at a time, so requests queue.
const builder = new Worker(new URL("./city.worker.ts", import.meta.url), { type: "module" });
let building: Promise<unknown> = Promise.resolve();
function build(take: Take): Promise<City> {
  const result = building.then(
    () =>
      new Promise<City>((resolve, reject) => {
        builder.onmessage = (event: MessageEvent<City>) => resolve(event.data);
        builder.onerror = (event) => reject(new Error(event.message || "The city builder failed."));
        builder.postMessage(take);
      }),
  );
  // A failed build must not block the ones queued behind it.
  building = result.catch(() => undefined);
  return result;
}

// `?t=5.5` holds the picture on a single moment, for looking closely at a
// frame; `?take=3` starts from (or holds on) a later take.
const params = new URLSearchParams(location.search);
const held = params.get("t");
const heldFrame = held === null ? null : Math.round(Number(held) * FPS);
const firstTake = Math.max(0, Math.floor(Number(params.get("take") ?? 0)) || 0);

// The take on screen, and the one waiting to be cut to.
let take = makeTake(piece, firstTake);
renderer.setCity(await build(take).catch((error: unknown) => fail(String(error))));
let takeStart = 0;
let upcoming: { take: Take; city: City } | null = null;
function prepareNext(): void {
  const next = makeTake(piece, take.index + 1);
  build(next).then(
    (city) => {
      upcoming = { take: next, city };
    },
    // Without a next take the current one simply keeps running; say why.
    (error: unknown) => console.error(error),
  );
}
if (heldFrame === null) prepareNext();

let dirty = true;

// On an HDR screen the lamps are allowed to burn brighter than ordinary white.
// `?hdr=0` or `?hdr=1` overrides what the screen reports; H switches it live.
const hdrScreen = window.matchMedia("(dynamic-range: high)");
const hdrParam = params.get("hdr");
let hdrWanted = hdrParam === null ? null : hdrParam !== "0";

function applyHdr(): void {
  renderer.hdr = gpu.extended && (hdrWanted ?? hdrScreen.matches);
  dirty = true;
}
hdrScreen.addEventListener("change", applyHdr);
applyHdr();

/**
 * Fit a 1.85:1 frame inside the window, letterboxed or pillarboxed as needed,
 * within the safe area the body's padding leaves clear of notches.
 */
function layout(): void {
  const inset = getComputedStyle(document.body);
  const availableWidth =
    window.innerWidth - parseFloat(inset.paddingLeft) - parseFloat(inset.paddingRight);
  const availableHeight =
    window.innerHeight - parseFloat(inset.paddingTop) - parseFloat(inset.paddingBottom);
  const cssWidth = Math.max(1, Math.min(availableWidth, availableHeight * ASPECT));
  const cssHeight = cssWidth / ASPECT;
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${cssHeight}px`;

  const limit = Math.min(MAX_WIDTH, gpu.device.limits.maxTextureDimension2D);
  const scale = Math.min(window.devicePixelRatio || 1, limit / cssWidth);
  const width = Math.max(2, Math.round(cssWidth * scale));
  const height = Math.max(2, Math.round(cssHeight * scale));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  renderer.resize(width, height);
  dirty = true;
}

window.addEventListener("resize", layout);
layout();

// Browsers hold sound back until the page has been clicked or a key pressed.
const sound = new Soundtrack(piece);
const hint = document.querySelector<HTMLElement>("#hint");
if (hint && heldFrame === null) {
  if (touchScreen) hint.textContent = "Tap for sound";
  hint.hidden = false;
}

function startSound(): void {
  if (heldFrame !== null || sound.started) return;
  sound.start();
  hint?.classList.add("gone");
}

let paused = false;
let clock = 0;
let last = performance.now();
let shown = -1;

function syncSound(): void {
  sound.setRunning(!paused && !document.hidden);
}

function togglePause(): void {
  paused = !paused;
  syncSound();
}

/** Go fullscreen and, on a phone or tablet, hold the screen in landscape where the browser allows it. */
function enterFullscreen(): void {
  if (!document.fullscreenEnabled || document.fullscreenElement) return;
  document.documentElement
    .requestFullscreen({ navigationUI: "hide" })
    .then(() => {
      if (!touchScreen) return;
      // Not in every browser's type definitions, and refused outside fullscreen or on desktop.
      const orientation = screen.orientation as ScreenOrientation & {
        lock?: (orientation: "landscape") => Promise<void>;
      };
      return orientation.lock?.("landscape");
    })
    .catch(() => undefined);
}

/**
 * A tap stands in for the keyboard. The first starts the sound and goes
 * fullscreen. After that a tap goes back to fullscreen if it was left, and
 * otherwise pauses and resumes. iPhone Safari has no fullscreen for pages, so
 * there every tap after the first pauses and resumes.
 */
function tap(): void {
  const first = heldFrame === null && !sound.started;
  startSound();
  if (first || (document.fullscreenEnabled && !document.fullscreenElement)) enterFullscreen();
  else togglePause();
}

// A mouse starts the sound on press. A touch counts once the finger lifts
// without having moved, since browsers only allow sound and fullscreen from
// a completed tap, and a swipe or pinch should do nothing.
let touchStart: { x: number; y: number } | null = null;
window.addEventListener("pointerdown", (event) => {
  if (event.pointerType === "mouse") startSound();
  else if (event.isPrimary) touchStart = { x: event.clientX, y: event.clientY };
  else touchStart = null;
});
window.addEventListener("pointerup", (event) => {
  if (event.pointerType === "mouse" || !event.isPrimary || !touchStart) return;
  const moved = Math.hypot(event.clientX - touchStart.x, event.clientY - touchStart.y);
  touchStart = null;
  if (moved < 12) tap();
});
window.addEventListener("pointercancel", () => {
  touchStart = null;
});
document.addEventListener("visibilitychange", syncSound);

window.addEventListener("keydown", (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.code === "Escape") {
    // In fullscreen the browser keeps this key for leaving it.
    if (!document.fullscreenElement) location.href = "/";
    return;
  }
  startSound();
  if (event.code === "Space") {
    togglePause();
    event.preventDefault();
  } else if (event.code === "KeyM") {
    sound.toggleMute();
  } else if (event.code === "KeyH") {
    hdrWanted = !renderer.hdr;
    applyHdr();
  } else if (event.code === "KeyF") {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void document.documentElement.requestFullscreen();
  }
});

function tick(now: number): void {
  if (!paused) clock += Math.min(0.25, (now - last) / 1000);
  last = now;
  // The picture only changes 24 times a second; refreshes in between show the same frame.
  const frame = heldFrame ?? Math.floor(clock * FPS);
  if (frame !== shown || dirty) {
    // A take runs its length and then cuts straight to the next, as soon as
    // that one is ready. If it is not, this one simply runs on a little.
    if (heldFrame === null && upcoming && frame - takeStart >= take.frames) {
      take = upcoming.take;
      renderer.setCity(upcoming.city);
      upcoming = null;
      takeStart = frame;
      prepareNext();
    }
    const t = (frame - takeStart) / FPS;
    // The film opens with a fade up from black. After that it is all hard cuts.
    const fade = heldFrame === null && take.index === firstTake ? smoothstep(0, 0.7, t) : 1;
    renderer.render(take, t, frame, fade);
    shown = frame;
    dirty = false;
  }
  sound.follow(clock);
  requestAnimationFrame(tick);
}

requestAnimationFrame(tick);
