// Light landing on the ground: the pool of pavement under each street lamp,
// and the brighter wash under the lamps of lots and forecourts.

const POOL_FAR = 6000.0;
const MIN_HALF_PX = 1.3;
// How much longer than it is wide a pair of headlights' patch of road is.
const BEAM_LENGTH = 2.2;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) rel: vec2f,   // metres from the pool centre
  @location(1) world: vec2f, // world xz, for ground texture
  @location(2) @interpolate(flat) color: vec3f,
  @location(3) @interpolate(flat) shape: vec3f, // pool radius (m), texture amount, blur (px)
};

@vertex
fn vs(
  @builtin(vertex_index) vi: u32,
  @location(0) a: vec4f,
  @location(1) b: vec4f,
  @location(2) c: vec4f,
  @location(3) d: vec4f,
  @location(4) e: vec4f,
) -> VOut {
  var out: VOut;
  out.pos = vec4f(2.0, 2.0, 2.0, 1.0);
  out.rel = vec2f(0.0);
  out.world = vec2f(0.0);
  out.color = vec3f(0.0);
  out.shape = vec3f(1.0, 0.0, 0.0);
  if (b.w <= 0.0) {
    return out;
  }

  // A shop's light goes off when it shuts, which in a time-lapse can be seen to happen.
  if (c.z > 1.9 && dot(c.xy, c.xy) == 0.0 && g.night.z > 0.5 && g.night.x > d.x) {
    return out;
  }
  let t = g.camPos.w;
  let cam = g.camPos.xyz;
  let spot = placed(t, a, c, d, e);
  var way = vec2f(0.0);
  var ctr = vec3f(spot.at.x, 0.0, spot.at.y);
  if (g.scene.z > 0.0 && dot(c.xy, c.xy) > 0.0) {
    // Close to, headlights can be seen to land on the road ahead of the car.
    way = spot.way;
    ctr = vec3f(ctr.x + way.x * g.scene.z, 0.0, ctr.z + way.y * g.scene.z);
  }
  let beam = dot(way, way) > 0.0;
  let dv = ctr - cam;
  let dist = length(dv);
  if (dist > POOL_FAR || dot(dv, g.camFwd.xyz) < 40.0) {
    return out;
  }

  // From the air the lamps of a street run together. Lower down each has its own
  // circle of light, with the road going dark before the next.
  let own = g.scene.x > 0.5 && !beam && b.w >= 9.0;
  let radius = select(b.w, b.w * 0.55, own);
  if (own && abs(abs(a.x) - 14.0) < 0.01) {
    // The avenue's lamps hang on arms, out over the traffic.
    ctr.x *= 0.68;
  }
  let extent = radius * select(3.6, 3.6 * BEAM_LENGTH, beam);
  // Close to, a crowded lot would wash out all that is drawn on the ground of it.
  let gain = select(c.w, min(c.w, 1.1) * select(1.0, 2.9, own), g.scene.x > 0.5 && dot(c.xy, c.xy) == 0.0);

  // Quad lies on the ground, squared up to the camera. Where it would project
  // thinner than a pixel it is widened and dimmed by the same factor.
  let fwd = normalize(dv.xz);
  let right = vec2f(-fwd.y, fwd.x);
  let pxPerM = g.optics.x / dist;
  let sinDep = max(-dv.y / dist, 0.01);
  let minHalf = MIN_HALF_PX * max(g.res.z, 0.75);
  var sr = max(1.0, minHalf / (extent * pxPerM));
  var sf = max(1.0, minHalf / (extent * pxPerM * sinDep));
  // Out of focus a pool spreads, and the dark between it and the next fills in.
  let blur = abs(blurAt(dot(dv, g.camFwd.xyz)));
  // Not far off, though, and away from the avenue only from lamps and cars that
  // are fairly near: every pool in the city spread this way would be drawn over
  // every other, for a difference nobody could see.
  let onAvenue = abs(a.x) < 23.0;
  let far = select(select(0.0, 1100.0, own || beam), select(1700.0, 700.0, beam), onAvenue);
  let count = select(0.0, 1.0 - smoothstep(0.6 * far, far, dist), far > 0.0);
  let spread = count * blur * 0.6 / (radius * pxPerM);
  sr = max(sr, sqrt(1.0 + spread * spread));
  sf = max(sf, sqrt(1.0 + spread * spread / (sinDep * sinDep)));
  let corner = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0;
  var rel = right * (corner.x * extent) + fwd * (corner.y * extent);
  var off = right * (corner.x * extent * sr) + fwd * (corner.y * extent * sf);
  if (beam && sr * sf < 1.02) {
    // A beam is long and narrow, so near enough to matter its quad lies along it.
    // From above, a street full of square ones would be drawn many times over.
    rel = vec2f(-way.y, way.x) * (corner.x * extent / BEAM_LENGTH) + way * (corner.y * extent);
    off = rel;
  }
  let w = curved(vec3f(ctr.x + off.x, 0.0, ctr.z + off.y), cam);

  let fade = 1.0 - smoothstep(POOL_FAR * 0.45, POOL_FAR, dist);
  let ext = exp(-dist * g.atmos.xyz);

  out.pos = g.viewProj * vec4f(w, 1.0);
  out.rel = rel;
  out.world = ctr.xz + select(out.rel, off, g.scene.x > 0.5);
  if (beam) {
    // Headlights reach further down the road than across it.
    out.rel = vec2f(dot(out.rel, vec2f(-way.y, way.x)), dot(out.rel, way) / BEAM_LENGTH);
  }
  out.color = b.rgb * ext * (g.atmos.w * gain * fade / (sr * sf));
  out.shape = vec3f(radius, 1.0 - smoothstep(1200.0, 4000.0, dist), blur);
  return out;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  // Illuminance under a lamp on a pole: cos^3 falloff, windowed to the quad.
  let r2 = dot(in.rel, in.rel) / (in.shape.x * in.shape.x);
  let m = pow(1.0 + r2, -1.5) * (1.0 - smoothstep(7.0, 12.96, r2));
  // What the light lands on: roofs catch it, yards and trees mostly swallow it.
  let px = abs(dpdx(in.world)) + abs(dpdy(in.world));
  if (m <= 0.0) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let albedo = mix(vec3f(1.0), groundTone(in.world, px, in.shape.z) * 1.2, in.shape.y);
  // A building covers whatever ground lies behind it.
  let bare = 1.0 - textureLoad(facadeTex, min(vec2i(in.pos.xy), vec2i(textureDimensions(facadeTex)) - 1), 0).a;
  return vec4f(in.color * (m * albedo * bare), 1.0);
}
