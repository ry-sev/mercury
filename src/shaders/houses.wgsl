// The flight's low buildings: plain boxes standing on the roofs painted on the
// ground, lit by the street lamp nearest each of them. See src/houses.ts.
//
// An instance is a = x, z, half width, half depth; b = height, tone of the roof
// (below 0 if none is painted under it), where its lamp stands from it (x, z); c = the lamp's light, and the radius of
// its pool; d = the light of all other lamps, and the height of that lamp.

@group(1) @binding(0) var rawTex: texture_2d<f32>;

// Between these distances a building sinks into its painted square.
const SINK_START = 1250.0;
const SINK_END = 1850.0;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) at: vec3f, // from the middle of the building's foot
  @location(1) @interpolate(flat) normal: vec3f,
  @location(2) @interpolate(flat) b: vec4f,
  @location(3) @interpolate(flat) c: vec4f,
  @location(4) @interpolate(flat) d: vec4f,
  @location(5) @interpolate(flat) dist: f32,
  @location(6) @interpolate(flat) half: vec2f,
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
  let foot = vec3f(a.x, 0.0, a.y);
  let dist = distance(foot, g.camPos.xyz);
  let up = b.x * (1.0 - smoothstep(SINK_START, SINK_END, dist));
  if (up < 0.03) {
    return out;
  }
  // Four walls and a roof, two triangles each.
  let face = vi / 6u;
  let k = vi % 6u;
  let q = vec2f(select(0.0, 1.0, k == 1u || k == 2u || k == 4u), select(0.0, 1.0, k == 2u || k == 4u || k == 5u));
  let half = vec3f(a.z, 0.0, a.w);
  if (face == 4u) {
    out.normal = vec3f(0.0, 1.0, 0.0);
    out.at = vec3f((q.x * 2.0 - 1.0) * a.z, up, (q.y * 2.0 - 1.0) * a.w);
  } else {
    let sign_ = select(-1.0, 1.0, face % 2u == 0u);
    let n = select(vec3f(0.0, 0.0, sign_), vec3f(sign_, 0.0, 0.0), face < 2u);
    let along = cross(vec3f(0.0, 1.0, 0.0), n);
    out.normal = n;
    out.at = n * dot(half, abs(n)) + along * ((q.x * 2.0 - 1.0) * dot(half, abs(along))) + vec3f(0.0, up * q.y, 0.0);
  }
  out.b = b;
  out.c = c;
  out.d = d;
  out.dist = dist;
  out.half = a.zw;
  out.pos = g.viewProj * vec4f(curved(foot + out.at, g.camPos.xyz), 1.0);
  return out;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let roof = in.normal.y > 0.5;
  // As on the ground, what is lit loses its own tone to an even one far off: see pools.wgsl.
  let shown = 1.0 - smoothstep(1200.0, 4000.0, in.dist);
  let toLamp = vec3f(in.b.z, in.d.w, in.b.w) - in.at;
  let r2 = dot(toLamp.xz, toLamp.xz) / (in.c.w * in.c.w);
  var light: vec3f;
  if (roof) {
    // The same fall-off as the pool of light on the ground around it.
    let m = pow(1.0 + r2, -1.5) * (1.0 - smoothstep(7.0, 12.96, r2));
    // The parapet round it catches the light, as thin a line as that is from here.
    let across = max(in.dist / g.optics.x, 0.05);
    let rim = 1.0 - smoothstep(0.0, 1.0, min(in.half.x - abs(in.at.x), in.half.y - abs(in.at.z)) / max(across, 0.4));
    let tone = mix(1.0, abs(in.b.y) * 1.2, shown) * (1.0 + 0.8 * rim * min(0.5 / across, 1.0) * shown);
    light = (in.c.rgb * m + in.d.rgb) * tone;
  } else {
    // The lamp itself, if the wall is turned toward it, and on every wall what
    // comes back up off the lit road, strongest near the ground.
    let l2 = dot(toLamp, toLamp);
    let straight = max(dot(toLamp, in.normal), 0.0) * in.d.w * in.d.w / (l2 * sqrt(l2));
    let around = pow(1.0 + r2, -1.5) * mix(0.34, 0.12, clamp(in.at.y / 7.0, 0.0, 1.0));
    let m = (min(straight, 1.2) + around) * (1.0 - smoothstep(7.0, 12.96, r2));
    // Walls are darker than roofs, and darker again where there are windows.
    let along = select(in.at.x, in.at.z, abs(in.normal.x) > 0.5);
    let soft = max(in.dist / g.optics.x, 0.05);
    let window = box(vec2f(abs(fract(along / 3.1) - 0.5) * 3.1 - 0.6, abs(fract(in.at.y / 3.0) - 0.55) * 3.0 - 0.6), vec2f(soft));
    light = (in.c.rgb * m + in.d.rgb * 0.4) * (mix(0.7, 1.3, fract(abs(in.b.y) * 7.0)) * (1.0 - 0.7 * window));
  }
  // One with nothing painted under it fades out as it sinks.
  let there = select(1.0, 1.0 - smoothstep(SINK_START, SINK_END, in.dist), in.b.y < 0.0);
  return vec4f(light * exp(-in.dist * g.atmos.xyz) * g.atmos.w, 1.0) * there;
}

struct Screen {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn whole(@builtin(vertex_index) vi: u32) -> Screen {
  var out: Screen;
  let p = vec2f(f32((vi << 1u) & 2u), f32(vi & 2u));
  out.pos = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(p.x, 1.0 - p.y);
  return out;
}

/// Give their hard edges the softness of the lens.
@fragment
fn soften(in: Screen) -> @location(0) vec4f {
  let step_ = vec2f(1.732 * max(g.optics.y * g.res.z, 0.7)) / g.res.xy;
  var sum = vec4f(0.0);
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      let w = select(1.0, 4.0, i == 0) * select(1.0, 4.0, j == 0);
      sum += textureSampleLevel(rawTex, streetSamp, in.uv + vec2f(f32(i), f32(j)) * step_, 0.0) * w;
    }
  }
  return sum / 36.0;
}

/// Add them to the scene.
@fragment
fn lay(in: Screen) -> @location(0) vec4f {
  return vec4f(textureLoad(facadeTex, vec2i(in.pos.xy), 0).rgb, 1.0);
}
