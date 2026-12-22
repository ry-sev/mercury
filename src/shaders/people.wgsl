// People on the pavements: a head, shoulders and a pair of legs, a few pixels
// high. They are seen as dark shapes against lit pavement and shop windows, so
// like the cars, and unlike everything else in the scene, they hide what is
// behind them.
//
// An instance is laid out as a lamp is: a = x, z, height, a number of their own;
// b = clothes; c = velocity; d = when they stop and set off again.

@group(1) @binding(2) var glowTex: texture_2d<f32>;

// Matches GLOW_MAX in src/downtown.ts.
const GLOW_MAX = 4.0;
// Beyond this many metres to the pixel there is nothing left to see.
const FINEST = 0.4;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) at: vec2f, // metres across the picture, and up the body from the feet
  @location(1) @interpolate(flat) tall: f32,  // how high they stand in the picture, in metres
  @location(2) @interpolate(flat) step_: f32, // feet apart
  @location(3) @interpolate(flat) soft: f32,
  @location(4) @interpolate(flat) light: vec3f,
  @location(5) @interpolate(flat) dist: f32,
  @location(6) @interpolate(flat) above: f32, // sine of the angle they are looked down on at
};

@vertex
fn vs(
  @builtin(vertex_index) vi: u32,
  @location(0) a: vec4f,
  @location(1) b: vec4f,
  @location(2) c: vec4f,
  @location(3) d: vec4f,
) -> VOut {
  var out: VOut;
  out.pos = vec4f(2.0, 2.0, 2.0, 1.0);
  let walked = drive(g.camPos.w, d);
  let foot = vec3f(a.x + c.x * walked, 0.0, a.y + c.y * walked);
  let from_ = foot - g.camPos.xyz;
  let dist = dot(from_, g.camFwd.xyz);
  if (dist < 5.0 || dist > FINEST * g.optics.x) {
    return out;
  }
  let perM = g.optics.x / dist;
  let half = g.res.xy * 0.5;
  let low = g.viewProj * vec4f(foot, 1.0);
  let high = g.viewProj * vec4f(foot + vec3f(0.0, a.z, 0.0), 1.0);
  let p0 = low.xy / low.w * half;
  let body = high.xy / high.w * half - p0;
  let reach = length(body);
  let up = select(vec2f(0.0, 1.0), body / max(reach, 1e-4), reach > 0.5);
  let across = vec2f(up.y, -up.x);

  let pace = length(c.xy);
  let going = pace * (1.0 - halted(g.camPos.w, d));
  // Seen from the side the legs open and close; from ahead or behind hardly at all.
  let sideways = abs(dot(c.xy, g.camRight.xz)) / max(pace, 0.01);
  out.tall = reach / perM;
  out.step_ = 0.06 + 0.2 * abs(sin(walked * pace * 2.1 + a.w * 6.28)) * (0.25 + 0.75 * sideways) * step(0.1, going);
  out.soft = max(0.6 / perM, abs(blurAt(dist)) * 0.85 / perM);
  out.dist = dist;
  out.above = clamp(-normalize(from_).y, 0.0, 1.0);

  let margin = 0.42 + out.soft;
  let q = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u));
  out.at = vec2f((q.x * 2.0 - 1.0) * margin, mix(-margin, out.tall + margin, q.y));
  out.pos = vec4f((p0 + (across * out.at.x + up * out.at.y) * perM) / half, 0.5, 1.0);

  let e = textureSampleLevel(glowTex, streetSamp, (foot.xz - g.streets.xy) * g.streets.zw, 0.0).rgb;
  out.light = b.rgb * e * e * (GLOW_MAX * g.atmos.w * mix(0.5, 1.3, out.above)) * exp(-dist * g.atmos.xyz);
  return out;
}

fn capsule(p: vec2f, a: vec2f, b: vec2f, r: f32) -> f32 {
  let ab = b - a;
  let k = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-5), 0.0, 1.0);
  return length(p - a - ab * k) - r;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  // Behind a building, or under an awning.
  if (buildingAt(vec2f(in.pos.x, -in.pos.y) + g.res.xy * vec2f(-0.5, 0.5)) < in.dist - 0.6) {
    return vec4f(0.0);
  }
  let t = in.tall;
  let hip = t * 0.5;
  var d = capsule(in.at, vec2f(-in.step_, 0.04), vec2f(-0.05, hip), 0.075);
  d = min(d, capsule(in.at, vec2f(in.step_, 0.04), vec2f(0.05, hip), 0.075));
  d = min(d, capsule(in.at, vec2f(0.0, hip), vec2f(0.0, t * 0.74), 0.19));
  d = min(d, capsule(in.at, vec2f(-0.1, t * 0.77), vec2f(0.1, t * 0.77), 0.11));
  let head = length(in.at - vec2f(0.0, t - 0.11 * (1.0 - in.above))) - 0.115;
  d = min(d, head);
  let thin = min(0.24 / in.soft, 1.0);
  let cover = (1.0 - smoothstep(-in.soft, in.soft, d)) * thin * thin;
  // The dark they stand in, under their feet.
  let pool = length(in.at / vec2f(0.4, 0.12 + 0.25 * in.above));
  let shade = 0.45 * (1.0 - smoothstep(0.2, 1.0 + in.soft, pool)) * thin * thin;
  let hair = 1.0 - smoothstep(-in.soft, in.soft, head);
  return vec4f(in.light * (cover * mix(1.0, 0.35, hair)), max(cover, shade));
}
