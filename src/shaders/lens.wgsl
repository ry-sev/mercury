// The buildings as the lens draws them. They come in as two sharp layers, the
// tower in front and everything behind it; each is given the lens's ordinary
// softness, or spread into discs if it is out of focus, and the front one is
// laid over the other. Alpha is how much of a pixel the buildings cover.

@group(1) @binding(0) var frontTex: texture_2d<f32>;
@group(1) @binding(1) var restTex: texture_2d<f32>;

// Points gathered over a disc.
const TAPS = 40;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex
fn vs(@builtin(vertex_index) vi: u32) -> VOut {
  var out: VOut;
  let p = vec2f(f32((vi << 1u) & 2u), f32(vi & 2u));
  out.pos = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(p.x, 1.0 - p.y);
  return out;
}

/// The same point-spread every lamp gets in the middle of the frame.
fn soften(tex: texture_2d<f32>, uv: vec2f, sigma: f32) -> vec4f {
  // Nine points weighted 1-4-1 each way have a gaussian's spread when they stand sqrt(3) sigma apart.
  let step = vec2f(1.732 * sigma) / g.res.xy;
  var sum = vec4f(0.0);
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      let w = select(1.0, 4.0, i == 0) * select(1.0, 4.0, j == 0);
      sum += textureSampleLevel(tex, streetSamp, uv + vec2f(f32(i), f32(j)) * step, 0.0) * w;
    }
  }
  return sum / 36.0;
}

/// The average over a disc, taken from a reduced copy of the layer so that nothing falls between the points.
fn spread(tex: texture_2d<f32>, uv: vec2f, radius: f32, turn: f32) -> vec4f {
  let gap = radius * sqrt(3.1416 / f32(TAPS));
  let lod = max(log2(gap) + 0.25, 0.0);
  var sum = vec4f(0.0);
  for (var k = 0; k < TAPS; k++) {
    let a = f32(k) * 2.39996 + turn;
    let o = vec2f(cos(a), sin(a)) * (radius * sqrt((f32(k) + 0.5) / f32(TAPS)));
    sum += textureSampleLevel(tex, streetSamp, uv + o / g.res.xy, lod);
  }
  return sum / f32(TAPS);
}

fn drawn(tex: texture_2d<f32>, uv: vec2f, radius: f32, turn: f32) -> vec4f {
  let s = g.res.z;
  let wide = smoothstep(1.2 * s, 3.0 * s, radius);
  var c = vec4f(0.0);
  if (wide < 1.0) {
    c += soften(tex, uv, max(g.optics.y * s, 0.7)) * (1.0 - wide);
  }
  if (wide > 0.0) {
    c += spread(tex, uv, radius, turn) * wide;
  }
  return c;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let turn = hash3(vec3u(vec2u(in.pos.xy), 3u)).x * 6.2832;
  let front = drawn(frontTex, in.uv, abs(blurAt(g.front.x)), turn);
  // The rest of downtown is all far enough off to share one focus.
  let rest = drawn(restTex, in.uv, abs(blurAt(1100.0)), turn);
  return front + rest * (1.0 - front.a);
}

/// Adds the finished layer to the scene.
@fragment
fn lay(in: VOut) -> @location(0) vec4f {
  return vec4f(textureSampleLevel(facadeTex, streetSamp, in.uv, 0.0).rgb, 1.0);
}
