// The helicopter's searchlight seen side-on through haze: a narrow cone of
// scattered light running from the aircraft to the ground.

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f, // along (0 at the lamp), across (-1..1)
  @location(1) @interpolate(flat) gain: vec2f,
};

@vertex
fn vs(@builtin(vertex_index) vi: u32) -> VOut {
  var out: VOut;
  out.pos = vec4f(2.0, 2.0, 2.0, 1.0);
  out.uv = vec2f(0.0);
  out.gain = vec2f(0.0);

  let a = curved(g.beamA.xyz, g.camPos.xyz);
  var b = curved(g.beamB.xyz, g.camPos.xyz);
  let ca = g.viewProj * vec4f(a, 1.0);
  var cb = g.viewProj * vec4f(b, 1.0);
  if (ca.w < 20.0) {
    return out;
  }
  // If the far end has swung behind the lens, shorten the beam to keep it in front.
  var reach = 1.0;
  if (cb.w < 20.0) {
    reach = (ca.w - 20.0) / (ca.w - cb.w);
    b = mix(a, b, reach);
    cb = g.viewProj * vec4f(b, 1.0);
  }

  let half = g.res.xy * 0.5;
  let pa = ca.xy / ca.w * half;
  let pb = cb.xy / cb.w * half;
  let seg = pb - pa;
  let len = max(length(seg), 0.001);
  let dir = seg / len;
  let perp = vec2f(-dir.y, dir.x);

  let ra = g.beamA.w;
  let rb = mix(ra, g.beamB.w, reach);
  let trueA = ra * g.optics.x / ca.w;
  let trueB = rb * g.optics.x / cb.w;
  let wa = max(trueA, 1.2 * g.res.z);
  let wb = max(trueB, 1.2 * g.res.z);

  let along = f32((vi >> 1u) & 1u);
  let side = f32(vi & 1u) * 2.0 - 1.0;
  let p = mix(pa, pb, along) + perp * side * mix(wa, wb, along);
  // Projective weight so the taper interpolates without a crease along the diagonal.
  let q = 1.0 / mix(wa, wb, along);
  out.pos = vec4f(p / half * q, 0.5 * q, q);
  out.uv = vec2f(along * reach, side);
  out.gain = vec2f(trueA / wa, ra / g.beamB.w);
  return out;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let u = in.uv.x;
  let v = in.uv.y;
  let profile = pow(max(1.0 - v * v, 0.0), 1.5);
  // Column of lit haze thins as the cone widens, and the air swallows the rest.
  let spread = 1.0 / mix(1.0, 1.0 / in.gain.y, u);
  let falloff = spread * exp(-u * 4.2) * smoothstep(0.0, 0.015, u);
  return vec4f(g.beamColor.rgb * (profile * falloff * in.gain.x), 1.0);
}
