// Halves an image, alpha included. The facade layers are blurred from these reduced copies.

@group(0) @binding(0) var samp: sampler;
@group(0) @binding(1) var src: texture_2d<f32>;

@vertex
fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((vi << 1u) & 2u), f32(vi & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let size = vec2f(textureDimensions(src));
  let centre = pos.xy * 2.0;
  return 0.25 * (
    textureSampleLevel(src, samp, (centre + vec2f(-0.75, -0.75)) / size, 0.0) +
    textureSampleLevel(src, samp, (centre + vec2f(0.75, -0.75)) / size, 0.0) +
    textureSampleLevel(src, samp, (centre + vec2f(-0.75, 0.75)) / size, 0.0) +
    textureSampleLevel(src, samp, (centre + vec2f(0.75, 0.75)) / size, 0.0)
  );
}
