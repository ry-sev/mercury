// Point lights. Each lamp is far smaller than a pixel, so what reaches the film
// is the lens's point-spread function: tight and round in the middle of the
// frame, smeared into soft wings toward the corners, and dragged along the
// lamp's path across the frame while the shutter was open.

const SKIRT_SCALE = 2.6;
const SKIRT_ENERGY = 0.3;
// A fast lens wide open. At the corner of the frame a point spreads this much
// further along the radius and across it (sagittal flare), and its halo slides
// outward into a short comet tail.
const LENS_RADIAL = 0.35;
const LENS_TANGENTIAL = 0.95;
const LENS_COMA = 1.1;
// Out of focus, a point becomes an image of the lens opening. Toward the corners
// the barrel of the lens cuts into it from one side: the cat's eye.
const CATS_EYE = 0.75;
// Points over which a lamp's view past a blurred edge is averaged.
const EDGE_TAPS = 12;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) local: vec2f, // px from the lamp's centre
  @location(1) @interpolate(flat) color: vec3f,
  @location(2) @interpolate(flat) inv: vec3f,  // inverse covariance of the spread (xx, xy, yy)
  @location(3) @interpolate(flat) halo: vec4f, // skirt weight, cutoff, skirt offset x, y
  @location(4) @interpolate(flat) disc: vec4f, // out of focus: colour scale, radius px, edge softness px, share of the light in the disc
  @location(5) @interpolate(flat) spot: vec4f, // the lamp on the frame (px from its centre), its distance, how far off the axis (0..1)
};

/// 1 if a building does not hide the lamp `dist` away, looking through this point of the frame.
/// `front` asks about the tower in front only, otherwise about everything behind it only.
fn clearAt(p: vec2f, dist: f32, front: bool) -> f32 {
  let there = buildingAt(p);
  if ((there < g.front.y) != front) {
    return 1.0;
  }
  return step(dist * 0.998 - 1.0, there);
}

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
  out.local = vec2f(0.0);
  out.color = vec3f(0.0);
  out.inv = vec3f(1.0, 0.0, 1.0);
  out.halo = vec4f(0.0, 9.0, 0.0, 0.0);
  out.disc = vec4f(0.0);
  out.spot = vec4f(0.0);
  // Light on the road whose lamp faces away: see car() in src/city.ts.
  if (c.z > 1.9) {
    return out;
  }
  let t1 = g.camPos.w;
  let t0 = g.prevCamPos.w;
  let s1 = placed(t1, a, c, d, e);
  let s0 = placed(t0, a, c, d, e);
  let w1 = curved(vec3f(s1.at.x, a.z, s1.at.y), g.camPos.xyz);
  let w0 = curved(vec3f(s0.at.x, a.z, s0.at.y), g.prevCamPos.xyz);
  // A mirror shows only what stands in front of it.
  if (dot(g.mirror.xyz, w1) + g.mirror.w <= 0.0) {
    return out;
  }
  let c1 = g.viewProj * vec4f(w1, 1.0);
  let c0 = g.prevViewProj * vec4f(w0, 1.0);
  if (c1.w < 40.0 || c0.w < 40.0) {
    return out;
  }
  let n1 = c1.xy / c1.w;
  if (abs(n1.x) > 1.2 || abs(n1.y) > 1.2) {
    return out;
  }

  let half = g.res.xy * 0.5;
  let p1 = n1 * half;
  let p0 = c0.xy / c0.w * half;
  let dist = length(w1 - g.camPos.xyz);

  // Everything that makes a lamp brighter or dimmer from moment to moment.
  var level = 1.0;
  if (a.w >= 0.0) {
    let seed = u32(a.w * 16777216.0);
    let frame = u32(g.res.w);
    let slow = frame / 3u;
    let k = f32(frame % 3u) / 3.0;
    let ha = hash3(vec3u(seed, slow, 7u));
    let hb = hash3(vec3u(seed, slow + 1u, 7u));
    let hf = hash3(vec3u(seed, frame, 19u));
    let hs = hash3(vec3u(seed, 3u, 41u));
    let far = smoothstep(1500.0, 22000.0, dist);
    // Scintillation: unsteady air between lamp and lens, stronger with distance.
    let amount = mix(0.14, 0.5, far);
    let n = mix(ha.x, hb.x, k) * 0.65 + hf.x * 0.35;
    level = max(0.06, 1.0 + (n - 0.5) * 2.0 * amount);

    // Trees and rooftops stand around every lamp. Whether one is in the way
    // depends on where you look from: each lamp has its own skyline, a height
    // below which it is hidden, that rises and falls with compass bearing.
    // So lamps drop out and return as the camera passes, and come clear as it
    // climbs over them. Lamps on wide streets and open lots stand clearer.
    if (c.z < 0.5) {
      let toCam = g.camPos.xyz - w1;
      let bearing = atan2(toCam.x, toCam.z) / 6.2832 + 0.5;
      let elevation = atan2(toCam.y, length(toCam.xz));
      let coarse = bearing * (10.0 + 12.0 * hs.y) + hs.z * 64.0;
      let fine = coarse * 4.3 + 17.0;
      let c0 = floor(coarse);
      let f0 = floor(fine);
      let s0 = smoothstep(0.0, 1.0, coarse - c0);
      let s1 = smoothstep(0.0, 1.0, fine - f0);
      let n0 = mix(hash3(vec3u(seed, u32(c0), 53u)).x, hash3(vec3u(seed, u32(c0) + 1u, 53u)).x, s0);
      let n1 = mix(hash3(vec3u(seed, u32(f0), 59u)).x, hash3(vec3u(seed, u32(f0) + 1u, 59u)).x, s1);
      let hemmed = hs.x * (1.0 - 0.85 * smoothstep(7.5, 12.0, b.w));
      let skyline = max(0.65 * n0 + 0.35 * n1 - 0.42, 0.0) / 0.58 * (0.1 + 0.8 * hemmed) * g.scene.w;
      level *= mix(0.04, 1.0, smoothstep(skyline - 0.035, skyline + 0.035, elevation));
    }
  }
  // Standing vehicles: brake lights come up, headlights are half lost on the car ahead.
  level *= 1.0 + d.z * halted(t1, d);
  // Warning beacons on masts flash: on for about a third of each period. So do
  // indicators, for half of it.
  if (d.w > 0.0) {
    let ph = fract(t1 / d.w + a.w);
    let on = select(0.3, 0.42, e.y != 0.0);
    level *= smoothstep(0.0, 0.08, ph) * (1.0 - smoothstep(on, on + 0.1, ph));
    if (e.y != 0.0) {
      level *= indicating(s1.done, e);
    }
  }
  // A vehicle that turns shows one end and then the other.
  if (abs(e.y) > TURN_FROM && b.w == 0.0 && c.w != 0.0) {
    let toEye = normalize(g.camPos.xyz - w1);
    level *= smoothstep(-0.75, -0.3, c.w * dot(s1.way, toEye.xz));
  }

  let s = g.res.z;

  // Out of focus: how wide a disc, and how much of the light has gone into it
  // rather than the lens's ordinary spread.
  let blur = blurAt(c1.w);
  let radius = abs(blur);
  let open = smoothstep(1.2 * s, 3.0 * s, radius);

  if (g.scene.x > 0.5) {
    // Buildings behind the one in front share the lamp's own blur, near enough:
    // one look, straight at it. The tower in front can be blurred on its own
    // account, and then its edge dims the lamp by degrees, taking away the
    // light that would have passed through one side of the lens. When it is the
    // lamp that is blurred, the edge cuts its disc instead: see fs().
    let p = (p0 + p1) * 0.5;
    var seen = clearAt(p, c1.w, false);
    if (seen > 0.0 && open < 1.0) {
      let edge = max(abs(blurAt(g.front.x)), 0.7 * s);
      var sum = 0.0;
      for (var k = 0; k < EDGE_TAPS; k++) {
        let turn = f32(k) * 2.39996;
        let u = vec2f(cos(turn), sin(turn)) * sqrt((f32(k) + 0.5) / f32(EDGE_TAPS));
        sum += clearAt(p + u * edge, c1.w, true);
      }
      seen *= mix(sum / f32(EDGE_TAPS), 1.0, open);
    }
    if (seen <= 0.0) {
      return out;
    }
    level *= seen;
    // Street lamps throw their light down. From high overhead mostly the
    // housing shows, and what is seen is the road it lights.
    if (b.w > 0.0) {
      let down = (g.camPos.y - w1.y) / dist;
      level *= mix(1.0, 0.12, smoothstep(0.3, 0.85, down));
    }
  }

  if (g.display.y > 0.5) {
    // The flight's low buildings. Looked at in five places, so that a lamp dims
    // as it goes behind a roof and does not just vanish.
    let p = (p0 + p1) * 0.5;
    let e = max(g.optics.y * s, 0.8);
    var seen = step(c1.w * 0.998 - 1.0, buildingAt(p)) * 2.0;
    seen += step(c1.w * 0.998 - 1.0, buildingAt(p + vec2f(e, 0.0)));
    seen += step(c1.w * 0.998 - 1.0, buildingAt(p - vec2f(e, 0.0)));
    seen += step(c1.w * 0.998 - 1.0, buildingAt(p + vec2f(0.0, e)));
    seen += step(c1.w * 0.998 - 1.0, buildingAt(p - vec2f(0.0, e)));
    if (seen <= 0.0) {
      return out;
    }
    level *= seen / 6.0;
  }

  // Distant lamps are seen through kilometres of unsteady air, which spreads them a little.
  var sigma = max(g.optics.y * s, 0.8) * (1.0 + 0.35 * smoothstep(7000.0, 40000.0, dist));
  if (a.w < 0.0) {
    // Aircraft lights carry their own spread: the glare of a searchlight in haze is not a point.
    sigma *= c.w;
  }

  // Where the lamp sits in the lens's field: 0 on the axis, 1 in the corner.
  let aspect = g.camUp.w;
  let field = n1 * vec2f(aspect, 1.0);
  let r = min(length(field) / length(vec2f(aspect, 1.0)), 1.15);
  var radial = vec2f(1.0, 0.0);
  if (r > 0.0001) {
    radial = normalize(field);
  }
  let tangent = vec2f(-radial.y, radial.x);
  let r2 = r * r;
  let sr = sigma * (1.0 + LENS_RADIAL * r2);
  let st = sigma * (1.0 + LENS_TANGENTIAL * r2);

  // The spread as a covariance: lens blur along and across the radius, plus the
  // variance of a streak the length of the lamp's travel during the exposure.
  let seg = p1 - p0;
  let vr = sr * sr;
  let vt = st * st;
  let cxx = vr * radial.x * radial.x + vt * tangent.x * tangent.x + seg.x * seg.x / 12.0;
  let cxy = vr * radial.x * radial.y + vt * tangent.x * tangent.y + seg.x * seg.y / 12.0;
  let cyy = vr * radial.y * radial.y + vt * tangent.y * tangent.y + seg.y * seg.y / 12.0;
  let det = max(cxx * cyy - cxy * cxy, 0.0001);

  // Energy is fixed per lamp and measured in reference pixels, so the picture
  // exposes the same at any resolution. Most of it lands in the core; the rest
  // in a soft skirt.
  let area = 6.2832 * sqrt(det) / (s * s);
  let ampCore = (1.0 - SKIRT_ENERGY) / area;
  let ampSkirt = SKIRT_ENERGY / (area * SKIRT_SCALE * SKIRT_SCALE);
  let flux = pow(g.optics.w / dist, g.optics.z);
  let energy = b.rgb * exp(-dist * g.atmos.xyz) * (flux * level);

  // Only pay for the skirt where it would actually register on the film.
  var reach = 3.0;
  var skirt = 0.0;
  var tail = vec2f(0.0);
  if (max(energy.r, max(energy.g, energy.b)) * ampSkirt * g.film.z > 0.003) {
    reach = 2.7 * SKIRT_SCALE;
    skirt = ampSkirt / ampCore;
    tail = radial * (LENS_COMA * r2 * sigma * SKIRT_SCALE);
  }
  let extent = reach * sqrt(vec2f(cxx, cyy)) + abs(tail);
  let corner = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0;
  let local = corner * extent;

  out.pos = vec4f(((p0 + p1) * 0.5 + local) / half, 0.5, 1.0);
  out.local = local;
  out.color = energy * ampCore;
  out.inv = vec3f(cyy, -cxy, cxx) / det;
  out.halo = vec4f(skirt, reach * reach, tail);

  out.spot = vec4f((p0 + p1) * 0.5, c1.w, r);
  if (open > 0.0) {
    let soft = max(sigma * 0.8, radius * 0.06);
    let wide = max(extent, vec2f(radius + 2.0 * soft));
    out.pos = vec4f((out.spot.xy + corner * wide) / half, 0.5, 1.0);
    out.local = corner * wide;
    // The same light over the disc's area instead.
    out.disc = vec4f(area * s * s / (3.1416 * radius * radius) / (1.0 - SKIRT_ENERGY), radius, soft, open);
  }
  return out;
}

/// The disc a blurred point makes, 0..1 across its edge: a little brighter toward the rim,
/// and clipped on one side toward the corners of the frame.
fn bokeh(p: vec2f, radius: f32, soft: f32, spot: vec4f) -> f32 {
  let d = length(p);
  let whole = 1.0 - smoothstep(radius - soft, radius + soft, d);
  let axis = spot.xy / max(length(spot.xy), 1.0);
  let barrel = length(p + axis * (radius * CATS_EYE * spot.w * spot.w));
  let kept = 1.0 - smoothstep(radius * 1.02 - soft, radius * 1.02 + soft, barrel);
  let q = d / radius;
  return whole * kept * (0.82 + 0.36 * q * q * q * q);
}

fn spread(p: vec2f, inv: vec3f) -> f32 {
  return inv.x * p.x * p.x + 2.0 * inv.y * p.x * p.y + inv.z * p.y * p.y;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let q = spread(in.local, in.inv);
  let core = max(exp(-0.5 * q) - 0.0111, 0.0) * 1.0112;
  let qs = spread(in.local - in.halo.zw, in.inv);
  let edge = 1.0 - smoothstep(0.5 * in.halo.y, in.halo.y, qs);
  let skirt = exp(-0.5 * qs / (SKIRT_SCALE * SKIRT_SCALE)) * edge;
  let sharp = core + in.halo.x * skirt;
  if (in.disc.w <= 0.0) {
    return vec4f(in.color * sharp, 1.0);
  }
  var disc = bokeh(in.local, in.disc.y, in.disc.z, in.spot) * in.disc.x;
  if (g.scene.x > 0.5) {
    // Each part of the disc is light that came through one part of the lens. It
    // got there only if the tower's edge was not in the way on that line.
    let blur = blurAt(in.spot.z);
    let past = in.spot.xy + in.local * (1.0 - blurAt(g.front.x) / blur);
    disc *= clearAt(past, in.spot.z, true);
  }
  return vec4f(in.color * mix(sharp, disc, in.disc.w), 1.0);
}
