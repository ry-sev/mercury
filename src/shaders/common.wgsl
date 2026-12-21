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
  display: vec4f,    // brightest white the screen is asked for, relative to ordinary white (1 unless HDR)
  streets: vec4f,    // street map: world x, z of its first cell, then 1 / its size in metres
};

@group(0) @binding(0) var<uniform> g: Globals;
// Plan of the ground near the flight path: r = paved, g = close to paving.
@group(0) @binding(1) var streetSamp: sampler;
@group(0) @binding(2) var streetTex: texture_2d<f32>;

// Earth radius stretched by 7/6 for standard atmospheric refraction.
const INV_2R = 1.0 / (2.0 * 7.43e6);

/// Drop a world position below the tangent plane so the city curves away to a real horizon.
fn curved(w: vec3f, cam: vec3f) -> vec3f {
  let d = w.xz - cam.xz;
  return vec3f(w.x, w.y - dot(d, d) * INV_2R, w.z);
}

/// Smooth max(x, 0): eases a vehicle into and out of a stop over about a quarter of a second.
fn since(x: f32) -> f32 {
  return 0.5 * (x + sqrt(x * x + 0.06));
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
  return 0.5 * (a / sqrt(a * a + 0.06) - b / sqrt(b * b + 0.06));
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

/// How much light the ground throws back at a point. Streets and lots are
/// plain paving. Everything else is house lots: a roof (pale gravel through
/// dark shingle, from a shed to a broad flat block) standing back from the
/// kerb in darker yard and trees.
/// `px` is the size of one pixel on the ground there, in metres, so edges stay
/// clean and detail too fine to resolve settles to an even grey.
fn groundTone(at: vec2f, px: vec2f) -> f32 {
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
  let soft = max(px, vec2f(0.5));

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
  return mix(detail, 0.85, unresolved);
}
