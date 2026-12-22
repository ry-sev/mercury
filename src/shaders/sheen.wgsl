// The sheen of the road. Asphalt worn smooth, seen at a shallow angle, half
// mirrors whatever hangs over it: each lamp has an image as far below the road
// as the lamp is above, drawn out toward the camera by the roughness of the
// surface into a long upright streak. Looked down on, the road shows none.

// How far the surface tips from level, in radians: the length of the streaks.
const ROUGHNESS = 0.0085;
// How much of a perfect wet mirror the road is.
const POLISH = 1.5;
// Only the avenue is worn smooth. On a narrow side street all but a scrap of
// each streak falls on the land beside it, and full strength shows up as slabs
// of color with no lamp to belong to.
const SIDE_STREET = 0.22;
const SHEEN_FAR = 2600.0;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) rel: vec2f, // from the streak's middle, in its own widths and lengths
  @location(1) @interpolate(flat) color: vec3f,
  @location(2) @interpolate(flat) blur: f32, // px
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
  out.color = vec3f(0.0);
  out.blur = 0.0;
  // Roof lights are too high to show in the road, and some instances are light without a lamp.
  if (a.z > 20.0 || c.z > 1.9) {
    return out;
  }
  let t = g.camPos.w;
  let cam = g.camPos.xyz;
  let place = placed(t, a, c, d, e).at;
  let lamp = vec3f(place.x, a.z, place.y);
  let away = lamp.xz - cam.xz;
  let flat_ = length(away);
  if (flat_ > SHEEN_FAR || dot(lamp - cam, g.camFwd.xyz) < 40.0) {
    return out;
  }
  // The point of the road that throws the lamp at the camera must be road.
  let spot = lamp.xz - away * (lamp.y / (lamp.y + cam.y));
  let plan = textureSampleLevel(streetTex, streetSamp, (spot - g.streets.xy) * g.streets.zw, 0.0).r;
  if (plan < 0.2) {
    return out;
  }
  let real = g.viewProj * vec4f(curved(lamp, cam), 1.0);
  let image = g.viewProj * vec4f(curved(vec3f(lamp.x, -lamp.y, lamp.z), cam), 1.0);
  let half = g.res.xy * 0.5;
  // A lamp behind a building does not reach the road in front of it.
  if (buildingAt(real.xy / real.w * half) < real.w * 0.998 - 1.0) {
    return out;
  }

  let dist = length(vec3f(flat_, lamp.y + cam.y, 0.0));
  let dip = (lamp.y + cam.y) / dist;
  let mirror = 0.02 + 0.98 * pow(1.0 - dip, 5.0);
  var level = 1.0 + d.z * halted(t, d);
  if (d.w > 0.0) {
    level = 0.0;
  }
  level *= mix(1.0, SIDE_STREET, smoothstep(14.0, 24.0, abs(spot.x)));
  level *= mirror * POLISH * (1.0 - smoothstep(0.6 * SHEEN_FAR, SHEEN_FAR, flat_));

  let s = g.res.z;
  let blur = abs(blurAt(real.w)) * 0.6;
  let lens = max(g.optics.y * s, 0.8);
  let spread = g.optics.x * ROUGHNESS;
  let wide = length(vec2f(lens * 1.25 + spread * dip * 0.6, blur));
  let long = length(vec2f(lens + spread, blur));
  let flux = pow(g.optics.w / dist, g.optics.z);
  let area = 6.2832 * wide * long / (s * s);
  let color = b.rgb * exp(-dist * g.atmos.xyz) * (flux * level / area);
  if (max(color.r, max(color.g, color.b)) * g.film.z < 0.004) {
    return out;
  }
  let corner = (vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0) * 2.8;
  // The image trails toward the camera rather than away from it: the road is steeper to the eye there.
  let mid = image.xy / image.w * half - vec2f(0.0, 0.5 * spread);
  out.pos = vec4f((mid + corner * vec2f(wide, long)) / half, 0.5, 1.0);
  out.rel = corner;
  out.color = color;
  out.blur = blur / s;
  return out;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let bare = 1.0 - textureLoad(facadeTex, min(vec2i(in.pos.xy), vec2i(textureDimensions(facadeTex)) - 1), 0).a;
  // Which bit of the road this is.
  let ndc = (in.pos.xy / g.res.xy * 2.0 - 1.0) * vec2f(1.0, -1.0);
  let ray = g.camFwd.xyz + g.camRight.xyz * (ndc.x * g.camRight.w * g.camUp.w) + g.camUp.xyz * (ndc.y * g.camRight.w);
  if (bare <= 0.0 || ray.y > -0.002) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let at = g.camPos.xz + ray.xz * (g.camPos.y / -ray.y);
  let plan = textureSampleLevel(streetTex, streetSamp, (at - g.streets.xy) * g.streets.zw, 0.0).r;
  // Patched and mended, so it shines in one place and is dull in the next.
  let worn = 0.35 + 1.0 * smoothstep(0.25, 0.8, vnoise(at * vec2f(0.45, 0.07)) * 0.65 + vnoise(at / 23.0) * 0.35);
  // Out of focus the patches run together.
  let patchy = mix(worn, 0.85, smoothstep(1.0, 6.0, in.blur));
  let shape = exp(-0.5 * dot(in.rel, in.rel)) - 0.0198;
  return vec4f(in.color * (max(shape, 0.0) * patchy * smoothstep(0.2, 0.6, plan) * bare), 1.0);
}
