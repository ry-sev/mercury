// Light landing on the ground: the pool of pavement under each street lamp,
// and the brighter wash under the lamps of lots and forecourts.

const POOL_FAR = 6000.0;
const MIN_HALF_PX = 1.3;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) rel: vec2f,   // metres from the pool centre
  @location(1) world: vec2f, // world xz, for ground texture
  @location(2) @interpolate(flat) color: vec3f,
  @location(3) @interpolate(flat) shape: vec2f, // pool radius (m), texture amount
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
  out.world = vec2f(0.0);
  out.color = vec3f(0.0);
  out.shape = vec2f(1.0, 0.0);
  if (b.w <= 0.0) {
    return out;
  }

  let t = g.camPos.w;
  let cam = g.camPos.xyz;
  let m = drive(t, d);
  let ctr = vec3f(a.x + c.x * m, 0.0, a.y + c.y * m);
  let dv = ctr - cam;
  let dist = length(dv);
  if (dist > POOL_FAR || dot(dv, g.camFwd.xyz) < 40.0) {
    return out;
  }

  let extent = b.w * 3.6;
  let gain = c.w;

  // Quad lies on the ground, squared up to the camera. Where it would project
  // thinner than a pixel it is widened and dimmed by the same factor.
  let fwd = normalize(dv.xz);
  let right = vec2f(-fwd.y, fwd.x);
  let pxPerM = g.optics.x / dist;
  let sinDep = max(-dv.y / dist, 0.01);
  let minHalf = MIN_HALF_PX * max(g.res.z, 0.75);
  let sr = max(1.0, minHalf / (extent * pxPerM));
  let sf = max(1.0, minHalf / (extent * pxPerM * sinDep));
  let corner = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0;
  let off = right * (corner.x * extent * sr) + fwd * (corner.y * extent * sf);
  let w = curved(vec3f(ctr.x + off.x, 0.0, ctr.z + off.y), cam);

  let fade = 1.0 - smoothstep(POOL_FAR * 0.45, POOL_FAR, dist);
  let ext = exp(-dist * g.atmos.xyz);

  out.pos = g.viewProj * vec4f(w, 1.0);
  out.rel = right * (corner.x * extent) + fwd * (corner.y * extent);
  out.world = ctr.xz + out.rel;
  out.color = b.rgb * ext * (g.atmos.w * gain * fade / (sr * sf));
  out.shape = vec2f(b.w, 1.0 - smoothstep(1200.0, 4000.0, dist));
  return out;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  // Illuminance under a lamp on a pole: cos^3 falloff, windowed to the quad.
  let r2 = dot(in.rel, in.rel) / (in.shape.x * in.shape.x);
  let m = pow(1.0 + r2, -1.5) * (1.0 - smoothstep(7.0, 12.96, r2));
  // What the light lands on: roofs catch it, yards and trees mostly swallow it.
  let px = abs(dpdx(in.world)) + abs(dpdy(in.world));
  let albedo = mix(1.0, groundTone(in.world, px) * 1.2, in.shape.y);
  return vec4f(in.color * (m * albedo), 1.0);
}
