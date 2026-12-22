// Moving cars, near enough to see more of than their lamps: a roof and a bonnet
// catching the street light. Drawn from the same instances as the lamps. City
// gives a car's left lamp a `clear` of 1.25 rather than 1, and that lamp brings
// the body with it.

@group(1) @binding(2) var glowTex: texture_2d<f32>;

// Matches GLOW_MAX in src/downtown.ts.
const GLOW_MAX = 4.0;
// Beyond this many metres to the pixel a car is no more than its lamps.
const FINEST = 0.55;
const HALF = vec2f(0.9, 2.3);

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) rel: vec2f, // metres from the car's middle: across, and forward
  @location(1) @interpolate(flat) light: vec3f,
  @location(2) @interpolate(flat) paint: vec3f,
  @location(3) @interpolate(flat) blur: vec2f, // metres the lens spreads it: across, and along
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
  out.rel = vec2f(0.0);
  out.light = vec3f(0.0);
  out.paint = vec3f(0.0);
  out.blur = vec2f(0.0);
  if (c.z < 1.1 || c.z > 1.4) {
    return out;
  }
  let way = normalize(c.xy);
  let right = vec2f(-way.y, way.x);
  // Red lamps are at the back of the car, white ones at the front.
  let ends = select(-1.0, 1.0, b.r > 4.0 * b.g);
  let lamp = a.xy + c.xy * drive(g.camPos.w, d);
  let mid = lamp + right * 0.75 + way * (HALF.y * ends);
  let toEye = g.camPos.xyz - vec3f(mid.x, 0.0, mid.y);
  let dist = length(toEye);
  if (dist > FINEST * g.optics.x) {
    return out;
  }
  // Seen from above, a flat roof. Seen from low down, a plate leaning back from
  // the near bumper to the far roof line, which has the outline of a car's end.
  let rise = toEye.y / dist;
  let low = 1.0 - smoothstep(0.3, 0.7, rise);
  // Out of focus it spreads as its lamps do. The plate is seen foreshortened, so
  // the same blur on screen is a longer way along it.
  let radius = abs(blurAt(dot(-toEye, g.camFwd.xyz))) * 0.85 * dist / g.optics.x;
  let facing = dot(way, toEye.xz) / max(length(toEye.xz), 0.001);
  let seen = mix(1.0, rise + 0.3 * low * sqrt(1.0 - rise * rise), facing * facing);
  out.blur = vec2f(radius, radius / max(seen, 0.2));
  let corner = (vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0) * (HALF + 0.2 + out.blur);
  let at = mid + right * corner.x + way * corner.y;
  let farther = 0.5 - 0.5 * corner.y / HALF.y * sign(dot(way, toEye.xz));
  let height = mix(1.1, mix(0.2, 1.6, farther), low);
  out.pos = g.viewProj * vec4f(at.x, height, at.y, 1.0);
  out.rel = corner;
  let e = textureSampleLevel(glowTex, streetSamp, (mid - g.streets.xy) * g.streets.zw, 0.0).rgb;
  // A roof also catches what the headlights all around throw up off the road,
  // which is whiter than the street lamps and lets the paint show its color.
  let lamps = e * e * (GLOW_MAX * g.atmos.w);
  let stray = vec3f(1.0, 0.92, 0.8) * dot(lamps, vec3f(0.3, 0.6, 0.1));
  out.light = lamps + mix(lamps * 0.6 + stray * 2.0, stray * 0.3, low);
  out.paint = carPaint(fract(a.w * 61.7));
  return out;
}

/// How much of a strip `half` wide either side of 0 is seen at x, spread by
/// `soft`: once that is wider than the strip, it is never seen in full.
fn slab(x: f32, half: f32, soft: f32) -> f32 {
  let t = clamp((half + soft - abs(x)) / (2.0 * min(half, soft)), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t) * min(half / soft, 1.0);
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let soft = max(max(abs(dpdx(in.rel)) + abs(dpdy(in.rel)), vec2f(0.06)), in.blur);
  let body = slab(in.rel.x, HALF.x, soft.x) * slab(in.rel.y, HALF.y, soft.y);
  let cabin = box(abs(in.rel + vec2f(0.0, 0.3)) - vec2f(0.72, 0.95), soft);
  let glass = box(vec2f(abs(abs(in.rel.y + 0.3) - 1.2) - 0.28, abs(in.rel.x) - 0.74), soft);
  let tone = mix(in.paint * (0.8 + 0.3 * cabin), vec3f(0.1), glass);
  let bare = 1.0 - textureLoad(facadeTex, min(vec2i(in.pos.xy), vec2i(textureDimensions(facadeTex)) - 1), 0).a;
  return vec4f(in.light * tone, 1.0) * (body * bare);
}
