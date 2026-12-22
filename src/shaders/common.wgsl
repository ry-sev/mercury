struct Globals {
  viewProj: mat4x4f,
  prevViewProj: mat4x4f,
  camPos: vec4f,     // xyz, scene time
  prevCamPos: vec4f, // xyz, scene time at shutter open
  res: vec4f,        // width, height, height / 1040, film frame number
  optics: vec4f,     // focal length in px, point-spread sigma (reference px), falloff exponent, reference distance
  atmos: vec4f,      // extinction per metre (r, g, b), pool gain
  camRight: vec4f,   // xyz, tan(fovY / 2)
  camUp: vec4f,      // xyz, aspect
  camFwd: vec4f,     // xyz, fade (0 black .. 1 full picture)
  film: vec4f,       // gate weave x, y (reference px), exposure for this frame (flicker included), grain amount
  beamA: vec4f,      // searchlight origin, radius there
  beamB: vec4f,      // far end of the searchlight beam, where its axis meets the ground, radius there
  beamColor: vec4f,  // rgb, already scaled by how brightly the lamp is burning
  display: vec4f,    // brightest white the screen is asked for, relative to ordinary white (1 unless HDR); 1 if low buildings stand along the flight
  streets: vec4f,    // street map: world x, z of its first cell, then 1 / its size in metres
  focus: vec4f,      // blur in px per unit of (1 / distance), 1 / focused distance, near plane, far plane
  scene: vec4f,      // 1 if buildings stand in the city, softness of a vehicle's stop (s^2), reach of its headlights (m), how far roofs and trees hide lamps (1 = as from the air)
  mirror: vec4f,     // plane: only lamps on its positive side are drawn. (0, 0, 0, 1) draws them all
  front: vec4f,      // the tower in front: distance to it, distance beyond which a surface is not it, unused, z of the crossing beside it
  night: vec4f,      // how far the night has got (0..1), floor the cleaners are on, 1 in a time-lapse, glow of the sky over the city
};

@group(0) @binding(0) var<uniform> g: Globals;
// Plan of the ground near the flight path: r = paved, g = close to paving.
@group(0) @binding(1) var streetSamp: sampler;
@group(0) @binding(2) var streetTex: texture_2d<f32>;
// The buildings as the camera sees them: their depth, and their light as the
// lens draws it (alpha = how much of the pixel they cover).
@group(0) @binding(3) var depthTex: texture_depth_2d;
@group(0) @binding(4) var facadeTex: texture_2d<f32>;

// Earth radius stretched by 7/6 for standard atmospheric refraction.
const INV_2R = 1.0 / (2.0 * 7.43e6);

/// Drop a world position below the tangent plane so the city curves away to a real horizon.
fn curved(w: vec3f, cam: vec3f) -> vec3f {
  let d = w.xz - cam.xz;
  return vec3f(w.x, w.y - dot(d, d) * INV_2R, w.z);
}

/// Smooth max(x, 0): eases a vehicle into and out of a stop over about a quarter of a second.
fn since(x: f32) -> f32 {
  // Written two ways because a vehicle that never stops has its stop a million
  // seconds off, and there the plain form is all rounding error.
  let r = sqrt(x * x + g.scene.y);
  return select(0.5 * g.scene.y / (r - x), 0.5 * (x + r), x > 0.0);
}

/// Seconds of travel a vehicle has put in by time `t`. Its timing rides in the
/// instance: it runs until d.x, waits, and sets off again at d.y.
fn drive(t: f32, d: vec4f) -> f32 {
  return t - since(t - d.x) + since(t - d.y) + since(-d.x) - since(-d.y);
}

/// 0 while the vehicle is moving, 1 while it stands.
fn halted(t: f32, d: vec4f) -> f32 {
  let a = t - d.x;
  let b = t - d.y;
  return 0.5 * (a / sqrt(a * a + g.scene.y) - b / sqrt(b * b + g.scene.y));
}

// How a vehicle changes lanes or turns. Matches placed() in src/traffic.ts.
const TURN_FROM = 4.5;     // an amount up to this is metres across, beyond it the radius of a turn
const SHIFT_LENGTH = 55.0; // metres of road it takes to change lanes
const SLOW = 0.4;          // speed through a turn, of its ordinary speed
const SLOW_BEFORE = 10.0;
const SLOW_AFTER = 4.0;

struct Placed {
  at: vec2f,
  way: vec2f,  // heading (zero for something that never moves)
  done: f32,   // metres the front is past the start of its manoeuvre
};

fn softly(x: f32) -> f32 {
  return 0.5 * (x + sqrt(x * x + 9.0));
}

/// Where something is at time t: part of a vehicle, or anything else. `a`, `c`
/// and `d` are its instance's, and so is `e`: where along the road the vehicle's
/// front begins its manoeuvre, how far that takes it (to the right if positive),
/// and how far this part of it is to the right of its middle and behind its front.
/// Each part follows the front along the same line, as a train does.
fn placed(t: f32, a: vec4f, c: vec4f, d: vec4f, e: vec4f) -> Placed {
  let m = drive(t, d);
  var p: Placed;
  p.at = vec2f(a.x + c.x * m, a.y + c.y * m);
  p.way = c.xy;
  p.done = -1e6;
  let speed = length(c.xy);
  if (speed == 0.0) {
    return p;
  }
  let way = c.xy / speed;
  p.way = way;
  if (e.y == 0.0) {
    return p;
  }
  let right = vec2f(-way.y, way.x);
  var run = speed * m;
  if (abs(e.y) < TURN_FROM) {
    p.done = run - e.x;
    let q = clamp((p.done - e.w) / SHIFT_LENGTH, 0.0, 1.0);
    p.at += right * (e.y * q * q * (3.0 - 2.0 * q));
    p.way = normalize(way + right * (6.0 * q * (1.0 - q) * e.y / SHIFT_LENGTH));
    return p;
  }
  let radius = abs(e.y);
  let hand = sign(e.y);
  let arc = radius * 1.5708;
  let from_ = e.x - SLOW_BEFORE;
  let to = from_ + (SLOW_BEFORE + arc + SLOW_AFTER) / SLOW;
  run -= (1.0 - SLOW) * (softly(run - from_) - softly(run - to));
  p.done = run - e.x;
  let u = p.done - e.w;
  if (u <= 0.0) {
    p.at = a.xy + way * run;
    return p;
  }
  let turned = min(u / radius, 1.5708);
  p.way = way * cos(turned) + right * (hand * sin(turned));
  let pivot = a.xy + way * (e.w + e.x) + right * (e.y - e.z);
  let out = radius - hand * e.z;
  p.at = pivot + (way * sin(turned) - right * (hand * cos(turned))) * out + p.way * max(u - arc, 0.0);
  return p;
}

/// 1 while a vehicle's indicators are going: from well before its manoeuvre until it is done.
fn indicating(done: f32, e: vec4f) -> f32 {
  let end = select(abs(e.y) * 1.5708, SHIFT_LENGTH * 0.8, abs(e.y) < TURN_FROM);
  return step(-75.0, done) * step(done, end);
}

/// Radius, in pixels, of the disc that a point at this distance spreads into on
/// the film. Negative beyond the focus, where the image forms the other way up.
fn blurAt(dist: f32) -> f32 {
  return g.focus.x * (1.0 / dist - g.focus.y);
}

/// Distance along the lens axis to whatever building covers a point of the
/// frame (px from its centre, y up); the far plane where there is none.
fn buildingAt(p: vec2f) -> f32 {
  let q = clamp(vec2f(p.x, -p.y) + g.res.xy * 0.5, vec2f(0.0), g.res.xy - 1.0);
  let z = textureLoad(depthTex, vec2i(q), 0);
  return g.focus.z * g.focus.w / (g.focus.w - z * (g.focus.w - g.focus.z));
}

fn pcg3d(p: vec3u) -> vec3u {
  var v = p * 1664525u + 1013904223u;
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  v ^= v >> vec3u(16u);
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  return v;
}

fn hash3(p: vec3u) -> vec3f {
  return vec3f(pcg3d(p)) * (1.0 / 4294967296.0);
}

fn lattice(c: vec2f) -> f32 {
  return hash3(vec3u(vec2u(vec2i(c) + vec2i(1 << 20)), 11u)).x;
}

fn vnoise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(lattice(i), lattice(i + vec2f(1.0, 0.0)), u.x),
    mix(lattice(i + vec2f(0.0, 1.0)), lattice(i + vec2f(1.0, 1.0)), u.x),
    u.y,
  );
}

fn box(e: vec2f, soft: vec2f) -> f32 {
  return (1.0 - smoothstep(-soft.x, soft.x, e.x)) * (1.0 - smoothstep(-soft.y, soft.y, e.y));
}

fn stripe(x: f32, centre: f32, half: f32, soft: f32) -> f32 {
  return 1.0 - smoothstep(half - soft, half + soft, abs(x - centre));
}

/// The avenue seen along its length from further off, when only what runs with
/// it can still be made out: lane lines, and the paler bands that tyres polish.
/// `px` is the size of a pixel across the road.
fn laneTone(at: vec2f, px: f32) -> f32 {
  let x = abs(at.x);
  let soft = max(px, 0.06);
  // A line thinner than a pixel is as much fainter as it is thinner.
  let line = min(0.09 / soft, 1.0);
  let tyres = 0.5 + 0.5 * cos((x - 4.0) * 3.4) * (1.0 - smoothstep(0.9, 1.8, px));
  var tone = 0.36 + 0.14 * tyres + 0.16 * vnoise(at * vec2f(0.5, 0.035));
  tone += line * (1.1 * stripe(x, 0.0, 0.25, soft) + 0.5 * stripe(x, 5.75, 0.1, soft) + 0.8 * stripe(x, 9.6, 0.1, soft));
  // Pavement beyond the kerb.
  return mix(tone, 0.95 + 0.2 * vnoise(at / 3.0), smoothstep(13.0 - soft, 13.0 + soft, x));
}

// What cars were painted around 1980, commoner colors listed more than once.
// On the same scale as the ground: 0.5 is plain asphalt, 2.2 as white as paint gets.
const PAINTS = array<vec3f, 24>(
  vec3f(2.2, 2.15, 2.0), vec3f(2.2, 2.15, 2.0), vec3f(2.0, 1.95, 1.85), // white
  vec3f(1.9, 1.55, 1.0), vec3f(1.8, 1.4, 0.85),                         // cream
  vec3f(1.3, 0.9, 0.48), vec3f(1.1, 0.78, 0.42),                        // tan
  vec3f(0.55, 0.26, 0.1), vec3f(0.42, 0.2, 0.08), vec3f(0.75, 0.38, 0.14), // brown
  vec3f(1.2, 1.22, 1.25), vec3f(0.6, 0.6, 0.62),                        // silver, grey
  vec3f(0.16, 0.16, 0.17), vec3f(0.16, 0.16, 0.17),                     // black
  vec3f(0.6, 0.07, 0.07), vec3f(0.45, 0.05, 0.06),                      // maroon
  vec3f(1.35, 0.12, 0.07),                                              // red
  vec3f(1.45, 0.5, 0.08),                                               // burnt orange
  vec3f(1.35, 0.88, 0.16),                                              // harvest gold
  vec3f(2.1, 1.25, 0.08),                                               // taxi yellow
  vec3f(0.12, 0.4, 0.2), vec3f(0.55, 0.65, 0.2),                        // forest green, avocado
  vec3f(0.12, 0.2, 0.62), vec3f(0.55, 0.95, 1.4),                       // navy, powder blue
);

/// The paint on a car, given a number from 0 to 1 that is its own.
fn carPaint(own: f32) -> vec3f {
  return PAINTS[min(u32(own * 24.0), 23u)];
}

/// The avenue and its crossing by the tower, as seen from a window above: worn
/// asphalt, lane lines, crossings, kerbs, flagged pavements and parked cars.
/// Returns the color, and how much of this point is street at all.
fn streetPaint(at: vec2f, px: f32) -> vec4f {
  let soft = max(px, 0.05);
  let x = abs(at.x);
  let z = abs(at.y - g.front.w);
  let avenue = 1.0 - smoothstep(22.0, 23.0, x);
  let cross_ = 1.0 - smoothstep(14.0, 15.0, z);
  let roadA = stripe(x, 0.0, 13.0, soft);
  let roadC = stripe(z, 0.0, 9.5, soft);
  let road = max(roadA, roadC);

  // Tyres polish the lanes and oil darkens the middle of them.
  var tone = 0.34 + 0.12 * vnoise(at * vec2f(0.9, 0.06)) + 0.1 * vnoise(at / 3.1);
  var paint = 0.0;
  let mid = roadA * (1.0 - smoothstep(9.0, 11.0, 20.0 - min(z, 20.0)));
  paint = max(paint, mid * stripe(x, 0.22, 0.07, soft));
  paint = max(paint, mid * stripe(x, 5.75, 0.07, soft) * step(fract(at.y / 9.0), 0.34));
  paint = max(paint, mid * stripe(x, 9.6, 0.06, soft));
  let along = roadC * smoothstep(17.0, 18.0, x);
  paint = max(paint, along * stripe(z, 0.22, 0.07, soft));
  // Crossings on all four sides, and the line cars stop at.
  paint = max(paint, roadA * stripe(z, 12.2, 1.4, soft) * step(fract(at.x / 1.3), 0.5));
  paint = max(paint, roadC * stripe(x, 15.6, 1.4, soft) * step(fract(at.y / 1.3), 0.5));
  paint = max(paint, roadA * stripe(z, 15.0, 0.22, soft));
  tone = mix(tone, 1.5, paint * 0.75);

  // Cars left at the kerb: a roof and a bonnet.
  let slot = vec2f(floor(at.x / 100.0) * 2.0 + step(0.0, at.x), floor(at.y / 6.4));
  let h = hash3(vec3u(vec2u(vec2i(slot) + vec2i(1 << 20)), 23u));
  let q = vec2f(x - 11.4, (fract(at.y / 6.4) - 0.5) * 6.4 + (h.y - 0.5) * 0.8);
  let car = box(abs(q) - vec2f(0.88, 2.25), vec2f(soft)) * step(h.x, 0.62) * step(17.5, z);
  let cabin = box(abs(q - vec2f(0.0, 0.25)) - vec2f(0.72, 1.15), vec2f(soft));
  let screen = box(vec2f(abs(abs(q.y - 0.25) - 1.35) - 0.28, abs(q.x) - 0.75), vec2f(soft));
  let surface = mix(vec3f(tone), mix(carPaint(h.z) * (0.8 + 0.3 * cabin), vec3f(0.12), screen), car);

  // The pavement stands up a kerb's height and is paler than the road.
  let flags = 0.95 + 0.2 * vnoise(at / 1.7) - 0.25 * max(stripe(fract(at.x / 1.8), 0.5, 0.02, soft / 1.8), stripe(fract(at.y / 1.8), 0.5, 0.02, soft / 1.8));
  let kerb = max(stripe(x, 13.1, 0.12, soft) * (1.0 - roadC), stripe(z, 9.6, 0.12, soft) * (1.0 - roadA));
  return vec4f(mix(vec3f(flags), surface, road) + 0.5 * kerb, max(avenue, cross_));
}

/// How much light the ground throws back at a point. Streets and lots are
/// plain paving. Everything else is house lots: a roof (pale gravel through
/// dark shingle, from a shed to a broad flat block) standing back from the
/// kerb in darker yard and trees.
/// `px` is the size of one pixel on the ground there, in metres, so edges stay
/// clean and detail too fine to resolve settles to an even grey.
fn groundTone(at: vec2f, px: vec2f, blur: f32) -> vec3f {
  // How much ground is mixed into one point of the picture: a pixel's worth, or more out of focus.
  let foot = px * max(blur, 1.0);
  if (g.scene.x > 0.5 && abs(at.x) + foot.x < 22.9 && px.x < 0.35 && max(foot.x, foot.y) > 0.7) {
    // The avenue, too far off or too soft for its paint: nothing else to work out.
    return vec3f(laneTone(at, foot.x));
  }
  let uv = (at - g.streets.xy) * g.streets.zw;
  let mapped = step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
  let plan = textureSampleLevel(streetTex, streetSamp, uv, 0.0).rg;
  let paving = smoothstep(0.3, 0.65, plan.r);
  // Nothing is built on the street or hard up against it.
  let buildable = 1.0 - smoothstep(0.1, 0.22, plan.g);

  // Nothing in a city stays ruler-straight for long: let the lot lines wander.
  let p = at + (vec2f(vnoise(at / 170.0), vnoise(at / 170.0 + 31.7)) - 0.5) * 46.0;
  // Blocks differ in which way their lots run, how big they are and how leafy.
  let block = hash3(vec3u(vec2u(vec2i(floor(p / vec2f(118.0, 212.0))) + vec2i(1 << 20)), 3u));
  var lot = vec2f(17.0, 28.0) * (0.8 + 0.6 * block.x);
  if (block.y < 0.3) {
    lot = lot.yx;
  }
  let soft = max(foot, vec2f(0.5));

  // Houses: anything from a shed to a building that fills its lot.
  let h = hash3(vec3u(vec2u(vec2i(floor(p / lot)) + vec2i(1 << 20)), 5u));
  let q = (fract(p / lot) - 0.5) * lot;
  let size = vec2f(0.1, 0.09) + vec2f(0.32, 0.34) * h.xy * h.xy;
  let house = box(abs(q - (vec2f(h.z, h.x) - 0.5) * lot * 0.3) - lot * size, soft);
  let built = step(0.2 + 0.55 * block.z * block.z, fract(h.z * 7.0));

  // Here and there something much larger: a school, a market, a works.
  let plot = vec2f(86.0, 64.0);
  let hb = hash3(vec3u(vec2u(vec2i(floor(p / plot)) + vec2i(1 << 20)), 9u));
  let qb = (fract(p / plot) - 0.5) * plot;
  let hall = box(abs(qb - (hb.yz - 0.5) * plot * 0.2) - plot * (vec2f(0.12) + 0.24 * hb.xy), soft);
  let large = hall * step(hb.z, 0.11);

  // A roof stands up into the light and faces it, so it catches far more than flat ground does.
  let tone = mix(mix(1.4, 3.4, fract(h.y * 13.0)), mix(1.6, 3.6, hb.x), large);
  let roof = max(house * built, large) * buildable;
  let yard = 0.22 + 0.3 * vnoise(p / 5.0);
  let detail = mix(mix(yard, tone, roof), 0.55, paving);
  let unresolved = max(smoothstep(4.0, 14.0, max(px.x, px.y)), 1.0 - mapped);
  var ground = vec3f(mix(detail, 0.85, unresolved));
  let fine = max(foot.x, foot.y);
  if (g.scene.x < 0.5) {
    return ground;
  }
  let near = 1.0 - smoothstep(0.35, 0.9, px.x);
  // Out of focus the building line is as soft as everything else.
  let give = select(0.0, foot.x, blur > 1.0) + 0.001;
  let avenue = near * (1.0 - smoothstep(23.0 - give, 23.0 + give, abs(at.x)));
  if (avenue > 0.0) {
    ground = mix(ground, vec3f(laneTone(at, foot.x)), avenue);
  }
  if (fine > 0.7) {
    return ground;
  }
  let street = streetPaint(at, fine);
  // Paving away from the street is somebody's car park: marked bays either side of an aisle.
  if (paving > 0.0) {
    let soft = max(fine, 0.05);
    let row = floor(at.y / 16.4);
    let q = vec2f((fract(at.x / 2.7) - 0.5) * 2.7, abs((fract(at.y / 16.4) - 0.5) * 16.4) - 5.4);
    let mark = box(vec2f(1.35 - abs(q.x) - 0.06, abs(q.y) - 2.5), vec2f(soft));
    let h = hash3(vec3u(vec2u(vec2i(vec2f(floor(at.x / 2.7), row * 2.0 + step(0.5, fract(at.y / 16.4)))) + vec2i(1 << 20)), 27u));
    let here = step(h.x, 0.3);
    let car = box(abs(q - vec2f((h.y - 0.5) * 0.3, 0.0)) - vec2f(0.88, 2.2), vec2f(soft)) * here;
    let glass = box(vec2f(abs(abs(q.y + 0.2) - 1.3) - 0.28, abs(q.x) - 0.74), vec2f(soft));
    let asphalt = 0.3 + 0.16 * vnoise(at / 2.3) + 0.12 * vnoise(at / 9.0);
    let lot = mix(vec3f(mix(asphalt, 0.95, mark * 0.6)), mix(carPaint(h.z), vec3f(0.1), glass), car);
    ground = mix(ground, lot, paving * (1.0 - smoothstep(0.3, 0.7, fine)));
  }
  return mix(ground, street.rgb, street.a * (1.0 - smoothstep(0.3, 0.7, fine)));
}
