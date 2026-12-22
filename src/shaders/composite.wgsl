// Lens and film. Takes the linear frame and puts it through what a fast lens,
// a pushed high-speed negative and a release print would have done to it.

@group(1) @binding(0) var samp: sampler;
@group(1) @binding(1) var sceneTex: texture_2d<f32>;
@group(1) @binding(2) var bloomTex: texture_2d<f32>;
@group(1) @binding(3) var halationTex: texture_2d<f32>;
@group(1) @binding(4) var hazeTex: texture_2d<f32>;

const BLOOM = 0.12;
const HALATION = 0.035;
const CHROMATIC = 0.0009;
const VIGNETTE = 0.3;
const SATURATION = 1.1;
// Base fog of the negative: film black is never zero, and here it leans blue-green.
const FOG = vec3f(0.0012, 0.0021, 0.0038);
const BLOOM_NORM = 1.0 / 2.38;
// Exposure at which a highlight starts to climb past ordinary white on an HDR screen.
const HDR_KNEE = 4.0;
// How much of a far district's light hangs in the haze above it.
const HAZE = 0.016;
// Ground between the lamps. It is lit two ways: by whatever lamps are nearby
// (taken from a very wide blur of the frame), and by the faint glow the whole
// city throws back down from the haze overhead.
const GROUND_NEAR = 0.034;
const GROUND_SKY = vec3f(0.00003, 0.000045, 0.00005);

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

// Grain as overlapping soft clumps on a jittered lattice, a fresh pattern every
// frame. Sized in reference pixels, so it stays film-sized at any resolution.
fn grainLayer(q: vec2f, frame: u32, salt: u32) -> vec3f {
  let base = floor(q);
  var acc = vec3f(0.0);
  var wsum = 0.0;
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      let cell = base + vec2f(f32(i), f32(j));
      let key = vec3u(u32(cell.x + 16.0) + salt * 7919u, u32(cell.y + 16.0), frame * 3u + salt);
      let h1 = hash3(key);
      let h2 = hash3(key + vec3u(101u, 57u, 13u));
      let d = q - (cell + 0.5 + (h1.xy - 0.5) * 0.8);
      let w = exp(-dot(d, d) * 2.4);
      acc += w * (h2 * 2.0 - 1.0);
      wsum += w * w;
    }
  }
  return acc * inverseSqrt(max(wsum, 1e-4)) * 1.732;
}

fn encodeSrgb(c: vec3f) -> vec3f {
  let lo = c * 12.92;
  let hi = 1.055 * pow(max(c, vec3f(0.0)), vec3f(1.0 / 2.4)) - 0.055;
  return select(hi, lo, c <= vec3f(0.0031308));
}

fn tent(tex: texture_2d<f32>, uv: vec2f) -> vec3f {
  let t = 1.0 / vec2f(textureDimensions(tex));
  var c = textureSampleLevel(tex, samp, uv, 0.0).rgb * 4.0;
  c += (textureSampleLevel(tex, samp, uv + t * vec2f(-1.0, 0.0), 0.0).rgb +
    textureSampleLevel(tex, samp, uv + t * vec2f(1.0, 0.0), 0.0).rgb +
    textureSampleLevel(tex, samp, uv + t * vec2f(0.0, -1.0), 0.0).rgb +
    textureSampleLevel(tex, samp, uv + t * vec2f(0.0, 1.0), 0.0).rgb) * 2.0;
  c += textureSampleLevel(tex, samp, uv + t * vec2f(-1.0, -1.0), 0.0).rgb +
    textureSampleLevel(tex, samp, uv + t * vec2f(1.0, -1.0), 0.0).rgb +
    textureSampleLevel(tex, samp, uv + t * vec2f(-1.0, 1.0), 0.0).rgb +
    textureSampleLevel(tex, samp, uv + t * vec2f(1.0, 1.0), 0.0).rgb;
  return c / 16.0;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let res = g.res.xy;
  let s = g.res.z;
  let frame = u32(g.res.w);
  let aspect = g.camUp.w;

  // Gate weave: the frame never sits in exactly the same place twice.
  let uv = in.uv + g.film.xy * s / res;
  let cc = uv - 0.5;

  // Lateral colour from the lens: red and blue land at slightly different scales.
  var col = vec3f(
    textureSampleLevel(sceneTex, samp, 0.5 + cc * (1.0 + CHROMATIC), 0.0).r,
    textureSampleLevel(sceneTex, samp, uv, 0.0).g,
    textureSampleLevel(sceneTex, samp, 0.5 + cc * (1.0 - CHROMATIC), 0.0).b,
  );

  // Veiling glare in the glass, then halation: light that passes through the
  // emulsion, bounces off the film base and re-exposes it as a red-orange halo.
  let bloom = textureSampleLevel(bloomTex, samp, uv, 0.0).rgb * BLOOM_NORM;
  let back = tent(halationTex, uv);
  col += bloom * BLOOM;
  col += dot(back, vec3f(0.5, 0.4, 0.1)) * vec3f(1.0, 0.3, 0.07) * HALATION;

  // The glow a city this size throws into the haze along its own horizon.
  let ndc = vec2f(in.uv.x * 2.0 - 1.0, 1.0 - in.uv.y * 2.0);
  let ray = normalize(g.camFwd.xyz + g.camRight.xyz * (ndc.x * g.camRight.w * aspect) + g.camUp.xyz * (ndc.y * g.camRight.w));
  let above = asin(ray.y) + 0.0085;
  let band = smoothstep(-0.035, -0.004, above) * exp(-max(above, 0.0) / 0.03);
  // A very wide blur of the frame, read from just below, so each cluster of far
  // lights lifts a warm smudge into the air over itself and dark country stays dark.
  let haze = textureSampleLevel(hazeTex, samp, uv + vec2f(0.0, 0.012), 0.0).rgb;
  // Whatever part of the pixel a building covers shows neither the sky nor the ground behind it.
  let bare = 1.0 - textureSampleLevel(facadeTex, samp, uv, 0.0).a;
  col += haze * vec3f(1.0, 0.74, 0.5) * (HAZE * band * bare);
  // Higher up, the same light spread thin over the whole sky. It is what a building's outline shows against.
  let dome = smoothstep(-0.02, 0.0, above) * (0.75 * exp(-max(above, 0.0) / 0.07) + 0.25 * exp(-max(above, 0.0) / 0.35));
  col += vec3f(1.0, 0.72, 0.52) * (g.night.w * dome * bare);

  // Where this pixel's line of sight meets the ground, and what is there.
  let reach = g.camPos.y / max(-ray.y, 0.004);
  let spot = g.camPos.xz + ray.xz * reach;
  let footprint = abs(dpdx(spot)) + abs(dpdy(spot));
  let lit = textureSampleLevel(hazeTex, samp, uv, 0.0).rgb * (GROUND_NEAR * mix(1.0, 0.4, g.scene.x)) + GROUND_SKY;
  let seen = step(0.004, -ray.y) * (1.0 - smoothstep(2500.0, 7000.0, reach));
  col += lit * (groundTone(spot, footprint, abs(blurAt(reach))) * seen * bare);
  // The flight's low buildings catch it too.
  col += lit * (1.5 * g.display.y * seen * (1.0 - bare));

  let corner = length(cc * vec2f(aspect, 1.0)) / length(vec2f(aspect, 1.0) * 0.5);
  let falloff = 1.0 - VIGNETTE * corner * corner;

  var x = col * (g.film.z * falloff * g.camFwd.w) + FOG;

  // The stock's colour: dyes a little richer than life.
  x = max(mix(vec3f(dot(x, vec3f(0.25, 0.6, 0.15))), x, SATURATION), vec3f(0.0));

  // Grain lives in the negative, so it multiplies exposure before the print curve.
  let fp = in.uv * res / s;
  var grain = grainLayer(fp / 1.3, frame, 1u) + 0.45 * grainLayer(fp / 3.3, frame, 2u);
  grain = mix(vec3f(dot(grain, vec3f(1.0 / 3.0))), grain, 0.6) * vec3f(1.0, 0.86, 1.28);
  x *= exp2(grain * g.film.w);

  // Print response: straight toe, long shoulder, each dye layer on its own, so
  // hot lamps burn through to white at the core and keep their colour at the rim.
  var y = 1.0 - exp(-x);
  y = mix(y, y * y * (3.0 - 2.0 * y), 0.22);

  // On an HDR screen the hottest lamps keep going past paper white, the way
  // they burn on a projected print. Shadows and midtones are left as they were.
  let peak = g.display.x;
  let hot = x / HDR_KNEE;
  y += (peak - 1.0) * (1.0 - exp(-hot * hot * hot));

  // Dirt on the negative prints white; dirt on the print shows black.
  for (var k = 0u; k < 2u; k++) {
    let h = hash3(vec3u(frame, k, 99u));
    if (h.z < 0.09) {
      let hh = hash3(vec3u(frame, k, 77u));
      let d = (fp - h.xy * res / s) / (0.6 + 2.2 * hh.x);
      let ang = hh.z * 6.2832;
      let dr = vec2f(d.x * cos(ang) + d.y * sin(ang), (d.y * cos(ang) - d.x * sin(ang)) * (1.0 + 2.0 * hh.y));
      let m = exp(-dot(dr, dr));
      if (hh.y < 0.7) {
        y += vec3f(m * 0.55);
      } else {
        y *= 1.0 - m * 0.8;
      }
    }
  }

  return vec4f(encodeSrgb(clamp(y, vec3f(0.0), vec3f(peak))), 1.0);
}
