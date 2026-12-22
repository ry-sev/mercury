// Vehicles near enough to see more of than their lamps. A car is a roof and a
// bonnet catching the street light, drawn flat. Vans, trucks and buses stand
// high enough to hide what is behind them, so they are solid boxes, drawn along
// with the buildings.
//
// An instance is a = x, z of the front, kind, a number of its own; b = half
// width, length, height; c = velocity; d = stop and go times; e = its path, as a
// lamp's is. See src/traffic.ts.

@group(1) @binding(2) var glowTex: texture_2d<f32>;

// Matches GLOW_MAX in src/downtown.ts.
const GLOW_MAX = 4.0;
// Beyond this many metres to the pixel a vehicle is no more than its lamps.
const FINEST = 0.55;

// Matches KIND in src/traffic.ts.
const TAXI = 1u;
const VAN = 2u;
const TRUCK = 3u;
const BUS = 4u;

const TAXI_YELLOW = vec3f(2.1, 1.2, 0.08);

/// Street light where a vehicle is, on the scale of the pools on the ground.
fn lampsAt(mid: vec2f) -> vec3f {
  let e = textureSampleLevel(glowTex, streetSamp, (mid - g.streets.xy) * g.streets.zw, 0.0).rgb;
  return e * e * (GLOW_MAX * g.atmos.w);
}
/// The same with its color taken out of it: headlights all around throw some up
/// off the road, and that is whiter than the street lamps and lets paint show.
fn strayOf(lamps: vec3f) -> vec3f {
  return vec3f(1.0, 0.92, 0.8) * dot(lamps, vec3f(0.3, 0.6, 0.1));
}

// --- Cars.

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) rel: vec2f, // metres from the car's middle: across, and forward
  @location(1) @interpolate(flat) light: vec3f,
  @location(2) @interpolate(flat) paint: vec3f,
  @location(3) @interpolate(flat) blur: vec2f, // metres the lens spreads it: across, and along
  @location(4) @interpolate(flat) half: vec2f,
  @location(5) @interpolate(flat) depth: f32,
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
  let half = vec2f(b.x, b.y * 0.5);
  let front = placed(g.camPos.w, a, c, d, e).at;
  let back = placed(g.camPos.w, vec4f(a.xy - normalize(c.xy) * b.y, a.zw), c, d, vec4f(e.xy, 0.0, b.y)).at;
  let way = normalize(front - back);
  let right = vec2f(-way.y, way.x);
  let mid = (front + back) * 0.5;
  let toEye = g.camPos.xyz - vec3f(mid.x, 0.0, mid.y);
  let dist = length(toEye);
  let depth = dot(-toEye, g.camFwd.xyz);
  if (dist > FINEST * g.optics.x || depth < 5.0) {
    return out;
  }
  // Seen from above, a flat roof. Seen from low down, a plate leaning back from
  // the near bumper to the far roof line, which has the outline of a car's end.
  let rise = toEye.y / dist;
  let low = 1.0 - smoothstep(0.3, 0.7, rise);
  // Out of focus it spreads as its lamps do. The plate is seen foreshortened, so
  // the same blur on screen is a longer way along it.
  let radius = abs(blurAt(depth)) * 0.85 * dist / g.optics.x;
  let facing = dot(way, toEye.xz) / max(length(toEye.xz), 0.001);
  let seen = mix(1.0, rise + 0.3 * low * sqrt(1.0 - rise * rise), facing * facing);
  out.blur = vec2f(radius, radius / max(seen, 0.2));
  let corner = (vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u)) * 2.0 - 1.0) * (half + 0.2 + out.blur);
  let at = mid + right * corner.x + way * corner.y;
  let farther = 0.5 - 0.5 * corner.y / half.y * sign(dot(way, toEye.xz));
  let height = mix(1.1, mix(0.2, 1.6, farther), low);
  out.pos = g.viewProj * vec4f(at.x, height, at.y, 1.0);
  out.rel = corner;
  out.half = half;
  out.depth = depth;
  let lamps = lampsAt(mid);
  let stray = strayOf(lamps);
  out.light = lamps + mix(lamps * 0.6 + stray * 2.0, stray * 0.3, low);
  out.paint = carPaint(a.w);
  if (u32(a.z) == TAXI) {
    out.paint = TAXI_YELLOW;
  }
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
  let body = slab(in.rel.x, in.half.x, soft.x) * slab(in.rel.y, in.half.y, soft.y);
  let cabin = box(abs(in.rel + vec2f(0.0, 0.3)) - vec2f(0.72, 0.95), soft);
  let glass = box(vec2f(abs(abs(in.rel.y + 0.3) - 1.2) - 0.28, abs(in.rel.x) - 0.74), soft);
  let tone = mix(in.paint * (0.8 + 0.3 * cabin), vec3f(0.1), glass);
  // Whatever solid thing covers this point hides the car, unless it is beyond it.
  let there = buildingAt(vec2f(in.pos.x, -in.pos.y) + g.res.xy * vec2f(-0.5, 0.5));
  let cover = textureLoad(facadeTex, min(vec2i(in.pos.xy), vec2i(textureDimensions(facadeTex)) - 1), 0).a;
  let bare = select(1.0 - cover, 1.0, there > in.depth + 1.0 && there < g.focus.w * 0.5);
  let seen = body * bare;
  return vec4f(in.light * tone, 1.0) * seen;
}

// --- Vans, trucks and buses. Each is two boxes: the main body, and a bonnet, a
// cab, or what stands on a bus's roof.

struct Solid {
  @builtin(position) pos: vec4f,
  @location(0) at: vec3f,  // metres to the right of the middle, up from the road, forward of the back
  @location(1) @interpolate(flat) face: vec3f, // which way this side looks, in the same terms
  @location(2) @interpolate(flat) size: vec3f, // half width, height, length
  @location(3) @interpolate(flat) kind: vec2u, // kind, and which of its two boxes
  @location(4) @interpolate(flat) own: f32,
  @location(5) @interpolate(flat) lamps: vec3f,
  @location(6) @interpolate(flat) dist: f32,
};

@vertex
fn solidVs(
  @builtin(vertex_index) vi: u32,
  @location(0) a: vec4f,
  @location(1) b: vec4f,
  @location(2) c: vec4f,
  @location(3) d: vec4f,
  @location(4) e: vec4f,
) -> Solid {
  var out: Solid;
  out.pos = vec4f(2.0, 2.0, 2.0, 1.0);
  let front = placed(g.camPos.w, a, c, d, e).at;
  let back = placed(g.camPos.w, vec4f(a.xy - normalize(c.xy) * b.y, a.zw), c, d, vec4f(e.xy, 0.0, b.y)).at;
  let way = normalize(front - back);
  let right = vec2f(-way.y, way.x);
  let mid = (front + back) * 0.5;
  let dist = distance(g.camPos.xyz, vec3f(mid.x, 0.0, mid.y));
  if (dist > FINEST * g.optics.x) {
    return out;
  }
  let kind = u32(a.z);
  let part = vi / 30u;
  // The box's two corners.
  var lo = vec3f(-b.x, 0.35, 0.0);
  var hi = vec3f(b.x, b.z, b.y);
  if (kind == VAN) {
    if (part == 0u) { hi.z = b.y - 0.9; } else { lo.z = b.y - 0.9; hi.y = 1.15; }
  } else if (kind == TRUCK) {
    if (part == 0u) { hi.z = b.y - 2.3; lo.y = 0.8; } else { lo = vec3f(-b.x * 0.92, 0.4, b.y - 2.1); hi = vec3f(b.x * 0.92, 2.4, b.y); }
  } else if (part == 1u) {
    lo = vec3f(-0.8, b.z, 1.2);
    hi = vec3f(0.8, b.z + 0.28, 3.6);
  }
  let face = (vi % 30u) / 6u;
  let k = vi % 6u;
  let q = vec2f(select(0.0, 1.0, k == 1u || k == 2u || k == 4u), select(0.0, 1.0, k == 2u || k == 4u || k == 5u));
  var s: vec3f;
  switch (face) {
    case 0u: { s = vec3f(1.0, q.y, q.x); out.face = vec3f(1.0, 0.0, 0.0); }
    case 1u: { s = vec3f(0.0, q.y, q.x); out.face = vec3f(-1.0, 0.0, 0.0); }
    case 2u: { s = vec3f(q.x, q.y, 1.0); out.face = vec3f(0.0, 0.0, 1.0); }
    case 3u: { s = vec3f(q.x, q.y, 0.0); out.face = vec3f(0.0, 0.0, -1.0); }
    default: { s = vec3f(q.x, 1.0, q.y); out.face = vec3f(0.0, 1.0, 0.0); }
  }
  let at = mix(lo, hi, s);
  let flat_ = back + way * at.z + right * at.x;
  out.at = at;
  out.size = vec3f(b.x, b.z, b.y);
  out.kind = vec2u(kind, part);
  out.own = a.w;
  out.lamps = lampsAt(mid);
  out.dist = dist;
  out.pos = g.viewProj * vec4f(curved(vec3f(flat_.x, at.y, flat_.y), g.camPos.xyz), 1.0);
  return out;
}

/// How much of a pixel `w` across at x lies between lo and hi.
fn within(x: f32, lo: f32, hi: f32, w: f32) -> f32 {
  return clamp((min(x + 0.5 * w, hi) - max(x - 0.5 * w, lo)) / w, 0.0, 1.0);
}
/// The same for a row of openings `gap` apart, each `open` wide.
fn row(x: f32, gap: f32, open: f32, w: f32) -> f32 {
  let near = clamp((open * 0.5 + 0.5 * w - abs(fract(x / gap) - 0.5) * gap) / w, 0.0, 1.0);
  return mix(min(near, open / w), open / gap, smoothstep(0.4, 0.9, w / gap));
}

struct FOut {
  @location(0) front: vec4f, // the tower in front
  @location(1) rest: vec4f,  // everything else that is solid
};

// The inside of a bus at night, on the scale of the lamps outside.
const TUBES = vec3f(0.78, 1.0, 0.82) * 0.05;
// Small lamps along the top edge of anything this big.
const MARKER = 0.32;

@fragment
fn solidFs(in: Solid) -> FOut {
  let w3 = max(abs(dpdx(in.at)) + abs(dpdy(in.at)), vec3f(1e-3));
  let own = hash3(vec3u(u32(in.own * 65535.0), 5u, 71u));
  let kind = in.kind.x;
  let y = in.at.y;
  let z = in.at.z;
  let x = in.at.x;
  let wide = in.size.x;
  let tall = in.size.y;
  let long = in.size.z;
  let top = in.face.y > 0.5;
  let side = abs(in.face.x) > 0.5;
  let ahead = in.face.z > 0.5;
  let behind = in.face.z < -0.5;

  var paint = vec3f(1.9, 1.85, 1.75);
  var glow = vec3f(0.0);
  if (kind == BUS) {
    // White, with a band of the company's color under the windows and round the ends.
    let band = select(vec3f(0.95, 0.3, 0.05), vec3f(0.12, 0.3, 0.8), own.x > 0.6);
    if (!top) {
      paint = mix(paint, band, within(y, 0.75, 1.15, w3.y));
    }
    if (top) {
      paint *= 0.85 - 0.25 * within(abs(x), 0.0, 0.42, w3.x) * row(z + 1.0, 4.4, 0.8, w3.z);
      if (in.kind.y == 1u) { paint = vec3f(0.9); }
    } else if (in.kind.y == 0u && side) {
      let along = within(z, 0.7, long - 0.5, w3.z);
      let pane = row(z, 1.45, 1.22, w3.z) * within(y, 1.35, 2.4, w3.y) * along;
      // Someone sits at about every other window, and shows from the shoulders up.
      let seat = floor(z / 1.45);
      let sits = hash3(vec3u(u32(seat), u32(in.own * 65535.0), select(83u, 84u, in.face.x > 0.0)));
      let body = within(abs(fract(z / 1.45) - 0.35 - 0.3 * sits.y) * 1.45, 0.0, 0.22, w3.z) * within(y, 1.35, 1.75 + 0.2 * sits.z, w3.y);
      let inside = TUBES * (0.65 + 0.5 * smoothstep(1.5, 2.4, y)) * (1.0 - 0.8 * body * step(sits.x, 0.5));
      glow = inside * pane;
      paint = mix(paint, vec3f(0.08), pane);
      // Doors, on the side by the pavement.
      if (in.face.x > 0.0) {
        let door = (within(z, long - 1.7, long - 0.5, w3.z) + within(z, long * 0.42, long * 0.42 + 1.2, w3.z)) * within(y, 0.45, 2.4, w3.y);
        glow = mix(glow, TUBES * 0.6, door);
      }
      // An advertisement along the side.
      let ad = within(z, 2.0, 5.4, w3.z) * within(y, 0.55, 1.2, w3.y);
      paint = mix(paint, carPaint(own.y) * 1.1, ad);
    } else if (ahead) {
      let screen = within(abs(x), 0.0, wide - 0.12, w3.x) * within(y, 1.1, 2.3, w3.y);
      paint = mix(paint, vec3f(0.06), screen);
      glow = TUBES * 0.5 * screen;
      // Where it is going: a lit blind over the windscreen.
      let sign_ = within(abs(x), 0.0, 0.85, w3.x) * within(y, 2.45, 2.85, w3.y);
      let text = mix(step(0.45, hash3(vec3u(u32((x + 2.0) / 0.16), u32(in.own * 65535.0), 89u)).x), 0.5, smoothstep(0.08, 0.2, w3.x));
      glow += vec3f(1.0, 0.8, 0.42) * (0.28 * sign_ * (0.25 + 0.75 * text));
    } else if (behind) {
      let screen = within(abs(x), 0.0, 0.85, w3.x) * within(y, 1.6, 2.35, w3.y);
      glow = TUBES * 0.8 * screen;
      paint = mix(paint, vec3f(0.12), within(abs(x), 0.0, 0.9, w3.x) * within(y, 0.45, 0.72, w3.y));
      paint = mix(paint, vec3f(0.08), screen);
    }
  } else if (kind == TRUCK && in.kind.y == 0u) {
    // The load: an aluminium box, or a painted one with a stripe of its owner's color.
    let plain = own.x < 0.5;
    paint = select(carPaint(own.y) * 0.8, vec3f(1.45, 1.45, 1.4), plain);
    if (side) {
      paint = mix(paint, carPaint(own.z), within(y, 1.7, 2.5, w3.y) * within(z, 0.8, long - 3.2, w3.z) * 0.85);
      paint *= 1.0 - 0.12 * row(z, 0.6, 0.1, w3.z);
    } else if (behind) {
      // Double doors.
      paint *= 1.0 - 0.5 * within(abs(x), 0.0, 0.03, w3.x);
    } else if (top) {
      paint = vec3f(1.25) * (1.0 - 0.15 * row(z, 1.2, 0.1, w3.z));
    }
  } else {
    // A cab, or a van.
    paint = carPaint(own.z);
    if (kind == VAN && in.kind.y == 0u) {
      if (behind) {
        let pane = within(abs(abs(x) - 0.42), 0.0, 0.3, w3.x) * within(y, 1.25, 1.8, w3.y);
        paint = mix(paint, vec3f(0.08), pane);
      } else if (side) {
        paint = mix(paint, vec3f(0.08), within(z, long - 2.0, long - 1.1, w3.z) * within(y, 1.2, 1.8, w3.y));
      } else if (ahead) {
        paint = mix(paint, vec3f(0.07), within(y, 1.2, 1.95, w3.y));
      }
    } else if (kind == TRUCK) {
      if (ahead) {
        paint = mix(paint, vec3f(0.07), within(y, 1.35, 2.15, w3.y));
      } else if (side) {
        paint = mix(paint, vec3f(0.08), within(z, long - 1.3, long - 0.4, w3.z) * within(y, 1.35, 2.1, w3.y));
      }
    }
  }

  // Five along the top of the front, amber, and of the back, red.
  if (kind != VAN && in.kind.y == 0u && (ahead || behind)) {
    let spot = row(x + 0.225, 0.45, 0.1, w3.x) * within(abs(x), 0.0, 1.05, w3.x) * within(y, tall - 0.17, tall - 0.07, w3.y);
    glow += select(vec3f(1.0, 0.05, 0.02), vec3f(1.0, 0.45, 0.05), ahead) * (MARKER * spot);
  }

  // The composite's wide glow over the ground misses anything solid, and from
  // above that is a good part of what a car is seen by, so it is made up for here.
  //
  // The lamps are overhead, so roofs have the best of it. Walls get what is left,
  // and what the road throws back, which is most near the ground.
  let stray = strayOf(in.lamps);
  let rise = smoothstep(0.3, 0.7, g.camPos.y / in.dist);
  var light = in.lamps + mix(stray * 0.3, in.lamps * 1.4 + stray * 4.5, rise);
  if (!top) {
    light = (in.lamps * 0.4 + stray * 0.3) * mix(1.2, 0.8, y / tall);
  }
  // Wheels and the dark under it.
  if (!top) {
    light *= mix(0.25, 1.0, smoothstep(0.35, 0.6, y));
  }
  var out: FOut;
  out.front = vec4f(0.0);
  out.rest = vec4f((light * paint + glow) * exp(-in.dist * g.atmos.xyz), 1.0);
  return out;
}
