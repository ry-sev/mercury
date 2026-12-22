// Buildings. Each is a plain box; everything on its walls is worked out here,
// per pixel, from where on the wall the pixel falls: which window, which office
// behind it, whether anyone has left the light on, and what the room looks like
// through the glass. The walls themselves are all but black. They show only
// where the street lights them from below, and in what the dark glass reflects.

@group(1) @binding(0) var sideTex: texture_2d<f32>;  // the city mirrored in the front tower's avenue wall
@group(1) @binding(1) var southTex: texture_2d<f32>; // and in the wall facing the camera
@group(1) @binding(2) var glowTex: texture_2d<f32>;  // street light by position, laid out as the street map is

// Brightness of a well-lit office, on the scale of the lamps outside.
const ROOM = 0.046;
// How much street light a wall throws back.
const WALL = 0.0026;
// How far out of true the panes hang, in radians, and how much each one bows.
const PANE_TILT = 0.0022;
const PANE_BOW = 0.0016;
// Matches GLOW_MAX in src/downtown.ts.
const GLOW_MAX = 4.0;
// Seconds in which half the offices with a changing light have changed it.
const SWITCHING = 900.0;

const CURTAIN = 0u;
const RIBBON = 1u;
const PUNCHED = 2u;
const PIERS = 3u;
const BLANK = 4u;
// Things that stand out from a wall at street level: see src/shops.ts.
const SHOP = 5u;
const SIGN = 6u;
const AWNING = 7u;
const MARQUEE = 8u;
const TANK = 9u;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) world: vec3f,
  @location(1) at: vec2f, // metres along the wall from its left end, and above the ground
  @location(2) @interpolate(flat) normal: vec3f,
  @location(3) @interpolate(flat) body: vec4f,  // wall width, base, top, seed
  @location(4) @interpolate(flat) build: vec4f, // floor height, window spacing, share of offices lit, 1 for the tower in front
  @location(5) @interpolate(flat) kind: u32,
  @location(6) @interpolate(flat) tint: vec4f, // of a shop or sign: color, and style or strength; of a tank: its middle and radius
};

@vertex
fn vs(
  @builtin(vertex_index) vi: u32,
  @location(0) a: vec4f,
  @location(1) b: vec4f,
  @location(2) c: vec4f,
  @location(3) d: vec4f,
) -> VOut {
  // Four walls and a roof, two triangles each.
  let face = vi / 6u;
  let k = vi % 6u;
  let q = vec2f(select(0.0, 1.0, k == 1u || k == 2u || k == 4u), select(0.0, 1.0, k == 2u || k == 4u || k == 5u));
  var normal = vec3f(0.0, 1.0, 0.0);
  if (face == 0u) { normal = vec3f(1.0, 0.0, 0.0); }
  if (face == 1u) { normal = vec3f(-1.0, 0.0, 0.0); }
  if (face == 2u) { normal = vec3f(0.0, 0.0, 1.0); }
  if (face == 3u) { normal = vec3f(0.0, 0.0, -1.0); }

  let half = vec3f(a.z, 0.0, a.w);
  var world: vec3f;
  var out: VOut;
  if (face == 4u) {
    world = vec3f(a.x + (q.x * 2.0 - 1.0) * a.z, b.y, a.y + (q.y * 2.0 - 1.0) * a.w);
    out.at = q * 2.0 * a.zw;
    out.body = vec4f(2.0 * a.z, b.x, b.y, b.z);
  } else {
    // Left to right as someone facing the wall sees it.
    let along = cross(vec3f(0.0, 1.0, 0.0), normal);
    let width = 2.0 * abs(dot(half, along));
    let out3 = normal * dot(half, abs(normal));
    world = vec3f(a.x, mix(b.x, b.y, q.y), a.y) + out3 + along * ((q.x - 0.5) * width);
    out.at = vec2f(q.x * width, world.y);
    out.body = vec4f(width, b.x, b.y, b.z);
  }
  out.tint = d;
  if (u32(b.w) == AWNING && world.y > b.y - 0.01) {
    // Canvas slopes down from the wall to its outer edge.
    let away = select(select(vec2f(0.0, 1.0), vec2f(-1.0, 0.0), c.y < 1.5), vec2f(1.0, 0.0), c.y < 0.5);
    if (dot(world.xz - a.xy, away) > 0.0) {
      world.y = b.x + 0.3;
    }
  }
  out.world = world;
  out.normal = normal;
  out.build = c;
  if (face == 4u && u32(b.w) < SHOP) {
    // A roof needs its depth where a wall needs its windows.
    out.build.y = 2.0 * a.w;
  }
  if (u32(b.w) == TANK) {
    out.tint = vec4f(a.xy, a.z, 0.0);
  }
  out.kind = u32(b.w);
  out.pos = g.viewProj * vec4f(curved(world, g.camPos.xyz), 1.0);
  return out;
}

fn cell3(x: i32, y: i32, z: u32) -> vec3f {
  return hash3(vec3u(u32(x + 4096), u32(y + 4096), z));
}

/// Street light falling on a wall at height `h`: the lamps in the street in
/// front of it, each fading with the square of its distance.
fn streetLight(foot: vec2f, n: vec2f, h: f32) -> vec3f {
  // By this height it has faded into the black.
  let fade = 1.0 - smoothstep(45.0, 75.0, h);
  if (fade <= 0.0) {
    return vec3f(0.0);
  }
  let t = vec2f(-n.y, n.x);
  var reach = array(4.0, 10.0, 20.0, 38.0);
  var width = array(6.0, 8.0, 14.0, 24.0);
  let gap = 7.0 + 0.45 * h;
  var sum = vec3f(0.0);
  for (var i = 0; i < 4; i++) {
    let r = reach[i];
    for (var j = -1; j <= 1; j++) {
      let s = f32(j) * gap;
      let p = foot + n * r + t * s;
      let e = textureSampleLevel(glowTex, streetSamp, (p - g.streets.xy) * g.streets.zw, 0.0).rgb;
      // The lamps hang at nine metres and throw downward, so above that a wall
      // gets only what comes back up off the road.
      let up = h - 5.0;
      let d2 = r * r + s * s + up * up;
      sum += e * e * (GLOW_MAX * width[i] * gap * r / (d2 * sqrt(d2)));
    }
  }
  return sum * (fade * mix(1.0, 0.3, smoothstep(7.0, 16.0, h)));
}

struct Office {
  start: f32,  // first window, counted along the wall
  count: f32,  // number of windows
  light: u32,  // DARK and so on, below
  level: f32,
  tint: vec3f,
  look: vec3f, // random numbers for the furnishings
};

const DARK = 0u;
const TUBES = 1u;    // fluorescent ceiling
const DESK = 2u;     // one warm lamp
const CORRIDOR = 3u; // lit only beyond an inner partition
const EXIT = 4u;     // nothing but the sign over the door

/// Which office a window belongs to, and what is on in there.
fn office(window: i32, floor_: i32, windows: i32, seed: u32, lit: f32, wall: u32, front: bool) -> Office {
  var o: Office;
  let storey = cell3(floor_, 77, seed);
  let habits = cell3(floor_, 78, seed);
  let lapse = g.night.z > 0.5;

  // Offices are runs of windows: each group of eight is split up one way or another.
  let group = window / 8;
  let cut = cell3(group + i32(wall) * 64, floor_, seed + 1u);
  let first = 2 + i32(cut.x * 3.0);
  let second = 5 + i32(cut.y * 4.0);
  let k = window - group * 8;
  var lo = 0;
  var hi = 8;
  if (cut.z < 0.8) {
    if (k < first) { hi = first; }
    else if (k < second) { lo = first; hi = second; }
    else { lo = second; }
  }
  var start = group * 8 + lo;
  var end = min(group * 8 + hi, windows);

  // Some storeys are one open floor, and either the whole of it is lit or none.
  let open = storey.x < 0.3;
  let floorLit = storey.y < lit * 0.55;
  let corridor = !open && storey.z < 0.05 + lit * 0.25;
  // (Over a whole night its lights go out a bay at a time, so there it is split up like the rest.)
  if (open && floorLit && !lapse) {
    start = 0;
    end = windows;
  }
  let h = cell3(start + i32(wall) * 512, floor_, seed + 2u);
  let h2 = cell3(start + i32(wall) * 512, floor_, seed + 3u);
  o.start = f32(start);
  o.count = f32(end - start);
  o.look = h2;
  o.light = DARK;
  o.level = 1.0;

  // Tubes come in every shade from green to pink; each floor bought its own.
  let warm = habits.x * 0.75 + h.z * 0.25;
  o.tint = mix(vec3f(0.66, 1.0, 0.76), vec3f(1.0, 0.9, 0.58), smoothstep(0.35, 0.9, warm));
  if (habits.y < 0.2) { o.tint = vec3f(0.74, 0.96, 1.0); }

  var on = select(h.x < lit * 0.6, floorLit, open);
  // Now and then someone reaches for the switch.
  if (!lapse && !open && h2.z < 0.9 && fract(h2.z * 97.0) * SWITCHING < g.camPos.w) {
    on = !on && h.x < lit * 4.0;
  }
  let h3 = cell3(start + i32(wall) * 512, floor_, seed + 6u);
  let trade = cell3(5, 5, seed);
  if (lapse) {
    // Early on most offices are still at work, and each goes dark at a moment of
    // its own. Neighbours on a floor lean the same way, but only a little. A few
    // people stay on late, and a few come back for something they forgot.
    let busy = select(0.3 + 0.5 * trade.y, 0.86, front);
    let late = select(0.45 + 0.6 * trade.x, 1.0, front);
    let leaves = 0.03 + 0.9 * late * mix(h3.x, storey.y, 0.25);
    on = h.y < busy && g.night.x < leaves;
    if (h.x < 0.1) { on = g.night.x < leaves + (1.1 - leaves) * h.y; }
    let back = leaves + 0.08 + 0.6 * h3.y;
    if (h3.z < 0.1 && g.night.x > back && g.night.x < back + 0.03 + 0.06 * h2.x) { on = true; }
  }
  if (on) {
    o.light = TUBES;
    o.level = 0.4 + 0.95 * h.y * h.y;
    if (!open && h2.y < 0.2) {
      o.light = DESK;
      o.tint = vec3f(1.0, 0.62, 0.27);
      o.level = 1.0;
    }
  } else if (corridor && (!lapse || g.night.x < 0.25 + 0.95 * h3.x)) {
    // (Through a time-lapse it goes out a stretch at a time.)
    o.light = CORRIDOR;
    o.start = 0.0;
    o.count = f32(windows);
    o.level = 0.4 + 0.3 * habits.z;
  } else if (h2.x < 0.012) {
    o.light = EXIT;
  }

  // The cleaners. They work upward, but not in step: some rooms are done before
  // others, some are left lit a while, and some are skipped. Each building has
  // its own crew, on its own floor.
  if (lapse) {
    let crew = g.night.y + select((trade.z - 0.5) * 44.0, 0.0, front);
    let visit = cell3(start + i32(wall) * 512, floor_, seed + 7u);
    let since_ = crew - f32(floor_) - 3.2 * visit.x;
    if (visit.z < 0.72 && since_ > 0.0 && since_ < 0.5 + 2.6 * visit.y * visit.y) {
      o.light = TUBES;
      o.start = f32(start);
      o.count = f32(end - start);
      o.level = 0.8 + 0.5 * visit.y;
    }
  }
  return o;
}

/// Average light from a room, for windows too small on the film to show what is in them.
fn roomMean(o: Office) -> vec3f {
  if (o.light == TUBES) { return o.tint * (0.42 * o.level); }
  if (o.light == DESK) { return o.tint * 0.13; }
  if (o.light == CORRIDOR) { return o.tint * (0.1 * o.level); }
  if (o.light == EXIT) { return vec3f(0.01, 0.001, 0.0005); }
  return vec3f(0.0);
}

/// Look into a room. `p` is where the line of sight crosses the glass (metres
/// from the room's left wall, above its floor), `dir` which way it goes on:
/// along the wall, up, and into the building. The room is a box; follow the line to
/// whichever side it meets first and see what is there.
fn room(o: Office, p: vec2f, dir: vec3f, size: vec3f, px: f32) -> vec3f {
  let inv = 1.0 / max(abs(dir), vec3f(1e-4));
  let toSide = select(p.x, size.x - p.x, dir.x > 0.0) * inv.x;
  let toFlat = select(p.y, size.y - p.y, dir.y > 0.0) * inv.y;
  let toBack = size.z * inv.z;
  let t = min(toSide, min(toFlat, toBack));
  let hit = vec3f(p, 0.0) + dir * t;
  let soft = max(px * 1.5, 0.02);

  // Things standing near the window, black against the room: desks, and on them
  // machines and piles of paper; cabinets, a coat stand, now and then a person.
  let stand = 0.9 + 1.4 * o.look.x;
  let sx = p.x + dir.x * inv.z * stand;
  let sy = p.y + dir.y * inv.z * stand;
  let item = floor(sx / 1.15);
  let ih = cell3(i32(item), i32(o.look.y * 4000.0), 5u);
  let ix = (fract(sx / 1.15) - 0.5) * 1.15;
  var tall = 0.74 * step(ih.x, 0.7);
  tall = max(tall, (0.95 + 0.35 * ih.y) * step(abs(ix - (ih.z - 0.5) * 0.4), 0.2 + 0.1 * ih.y) * step(ih.x, 0.6));
  tall = max(tall, 1.45 * step(0.86, ih.x) * step(abs(ix), 0.42));
  let head = length(vec2f(ix - 0.1, (sy - 1.56) * 0.85)) - 0.12;
  let person = step(0.955, ih.y) * (1.0 - smoothstep(0.0, soft, min(head, max(abs(ix - 0.1) - 0.23, sy - 1.38))));
  var shade = max(1.0 - smoothstep(tall - soft, tall + soft, sy), person);
  shade *= step(stand, t * dir.z) * step(0.0, sx) * step(sx, size.x);

  if (o.light == DESK) {
    let lamp = vec3f(size.x * (0.25 + 0.5 * o.look.z), 1.12, 1.3 + o.look.x);
    let d = hit - lamp;
    let reached = 0.34 / (0.35 + dot(d, d));
    let bx = p.x + dir.x * inv.z * lamp.z - lamp.x;
    let by = p.y + dir.y * inv.z * lamp.z - lamp.y;
    let bulb = 1.0 - smoothstep(0.1, 0.1 + soft, length(vec2f(bx, by * 1.6)));
    return o.tint * (reached * (1.0 - 0.85 * shade) + 2.2 * bulb);
  }

  if (o.light == EXIT) {
    let where_ = vec2f(p.x + dir.x * inv.z * size.z, p.y + dir.y * inv.z * size.z) - vec2f(size.x * o.look.z, 2.3);
    let sign = (1.0 - smoothstep(0.24, 0.24 + soft, abs(where_.x))) * (1.0 - smoothstep(0.1, 0.1 + soft, abs(where_.y)));
    let spill = 0.05 / (0.3 + dot(where_, where_));
    return vec3f(1.0, 0.09, 0.04) * (1.3 * sign + 0.35 * spill);
  }

  if (o.light == CORRIDOR) {
    // Glass over the partition, and doors standing open here and there.
    let inner = p + dir.xy * (inv.z * 5.2);
    let n = cell3(i32(floor(inner.x / 1.1)), i32(o.look.y * 4000.0), 6u);
    let above = smoothstep(2.0, 2.0 + soft, inner.y) * (1.0 - smoothstep(2.62, 2.62 + soft, inner.y));
    let door = step(0.86, n.x) * smoothstep(0.0, soft, inner.y) * (1.0 - smoothstep(2.0, 2.0 + soft, inner.y));
    return o.tint * (o.level * (0.75 * above + 0.6 * door + 0.015) * (1.0 - 0.8 * shade));
  }

  // Tubes. Bright troughs in a paler ceiling, walls that darken toward the floor.
  var seen: f32;
  if (t == toFlat && dir.y > 0.0) {
    let tile = vec2f(2.4, 1.9);
    let e = abs(fract(vec2f(hit.x, hit.z + 0.5) / tile) - 0.5) * tile;
    let grow = vec2f(soft, soft * 3.0);
    let trough = box(e - vec2f(0.6, 0.16), grow);
    let dead = step(0.93, cell3(i32(floor(hit.x / tile.x)), i32(floor((hit.z + 0.5) / tile.y)), 8u).x);
    seen = 0.3 + 4.0 * trough * (1.0 - dead);
  } else if (t == toFlat) {
    // Carpet, and the tops of desks with papers on them.
    let tile = hit.xz / vec2f(1.9, 1.7);
    let h = cell3(i32(floor(tile.x)) + i32(o.look.y * 4000.0), i32(floor(tile.y)), 9u);
    let e = abs(fract(tile) - 0.5) * vec2f(1.9, 1.7);
    let desk = box(e - vec2f(0.72, 0.36), vec2f(soft)) * step(h.x, 0.6);
    let sheets = step(0.62, lattice(floor(hit.xz / vec2f(0.24, 0.31)) + 50.0)) * (1.0 - smoothstep(0.05, 0.12, px));
    seen = mix(0.13, 0.3 + 0.35 * sheets, desk);
  } else {
    let across = select(hit.x, hit.z, t == toSide);
    let panel = cell3(i32(floor(across / 1.6)), i32(o.look.x * 4000.0) + i32(t == toSide), 7u);
    let up = clamp(hit.y / size.y, 0.0, 1.0);
    seen = mix(0.3, 0.52, up) * (0.85 + 0.3 * panel.y);
    // Doors, shelves and notice boards.
    let q = abs(fract(across / 1.6) - 0.5) * 1.6;
    if (panel.x < 0.2) {
      seen *= 1.0 - 0.72 * box(vec2f(q - 0.45, hit.y - 2.05), vec2f(soft));
    } else if (panel.x < 0.5) {
      seen *= 1.0 - 0.5 * box(vec2f(q - 0.7, abs(hit.y - 0.7) - 0.6), vec2f(soft));
    } else if (panel.x < 0.62) {
      seen *= 1.0 + 0.45 * box(vec2f(q - 0.55, abs(hit.y - 1.5) - 0.4), vec2f(soft));
    }
    if (t == toBack) { seen *= 0.85; }
  }
  return o.tint * (o.level * seen * (1.0 - 0.86 * shade));
}

/// Lettering nobody can read: upright and level strokes, a different set of them
/// for each letter. `p` is in letters, `soft` a pixel's width in the same.
fn letters(p: vec2f, soft: f32, seed: u32) -> f32 {
  let which = vec2i(floor(p));
  let q = fract(p);
  let h = cell3(which.x, which.y, seed);
  let h2 = cell3(which.x, which.y, seed + 1u);
  let w = vec2f(0.075);
  let s = vec2f(max(soft, 0.03));
  let near = vec2f(s.x);
  var on = box(abs(q - vec2f(0.22, 0.5)) - vec2f(w.x, 0.36), near) * step(h.x, 0.85);
  on = max(on, box(abs(q - vec2f(0.74, 0.5)) - vec2f(w.x, 0.36), near) * step(h.y, 0.55));
  on = max(on, box(abs(q - vec2f(0.48, 0.14)) - vec2f(0.3, w.y), near) * step(h.z, 0.6));
  on = max(on, box(abs(q - vec2f(0.48, 0.5)) - vec2f(0.26, w.y), near) * step(h2.x, 0.55));
  on = max(on, box(abs(q - vec2f(0.48, 0.86)) - vec2f(0.3, w.y), near) * step(h2.y, 0.6));
  // Too small to make out, it is an even glow.
  return mix(on, 0.3, smoothstep(0.2, 0.5, soft));
}

/// The light of a shop front, a sign, an awning or a cinema's canopy.
/// `street` is the street light falling on it.
fn shopLight(in: VOut, px: vec2f, street: vec3f) -> vec3f {
  let seed = u32(in.body.w * 65535.0) * 16u + 7u;
  let own = cell3(1, 1, seed);
  let own2 = cell3(2, 2, seed);
  let u = in.at.x;
  let v = in.at.y - in.body.y;
  let wide = in.body.x;
  let high = in.body.z - in.body.y;
  let size = max(px.x, px.y);
  let lapse = g.night.z > 0.5;
  let shut = lapse && g.night.x > in.build.z;
  let top = in.normal.y > 0.5;

  if (in.kind == AWNING) {
    let alongX = in.build.y > 1.5;
    let along = select(in.world.z, in.world.x, alongX);
    let each = 0.34 + 0.2 * own.x;
    let band = abs(fract(along / each * 0.5) - 0.5) * 2.0;
    let edge = max(size / each, 0.05);
    let white = select(0.0, mix(smoothstep(0.5 - edge, 0.5 + edge, band), 0.5, smoothstep(0.5, 1.2, edge)), own.y < 0.6);
    let cloth = mix(in.tint.rgb, vec3f(1.5, 1.45, 1.3), white);
    // The light underneath shows through the canvas.
    let through = select(in.tint.w, 0.0, shut) * select(0.05, 0.025, top);
    return cloth * (street * (WALL * select(2.2, 0.8, top)) + vec3f(1.0, 0.84, 0.6) * (ROOM * through));
  }
  if (top) {
    return street * (0.3 * WALL);
  }

  if (in.kind == SIGN) {
    var on = select(1.0, 0.0, shut);
    if (!lapse) {
      // One in a while is on its way out; a few are meant to flash.
      if (own.x > 0.94) { on = step(0.3, cell3(i32(g.camPos.w * 11.0), 3, seed).x); }
      else if (own.x > 0.84) { on = step(fract(g.camPos.w / (1.2 + own.y) + own.z), 0.62); }
    }
    if (wide < 0.4) {
      return in.tint.rgb * (0.5 * ROOM * on) + street * (0.4 * WALL);
    }
    let upright = in.tint.w > 0.5;
    let margin = 0.1;
    let letter = select((high - 2.0 * margin) * 0.8, wide - 2.0 * margin, upright);
    let room_ = vec2f(wide, high) - 2.0 * margin;
    let count = max(floor(room_ / vec2f(letter, select(high - 2.0 * margin, letter * 1.15, upright))), vec2f(1.0));
    let p = (vec2f(u, v) - margin) / room_;
    let inside = step(0.0, p.x) * step(p.x, 1.0) * step(0.0, p.y) * step(p.y, 1.0);
    let soft = size / letter;
    let text = letters(p * count, soft, seed) * inside;
    let rim = min(min(u, wide - u), min(v, high - v));
    let tube = (1.0 - smoothstep(0.03, 0.03 + max(size, 0.04), abs(rim - 0.06))) * min(0.08 / max(size, 0.02), 1.0);
    if (own2.x < 0.36 && !upright) {
      // A lit plastic box with dark letters.
      let face = mix(vec3f(1.0, 0.95, 0.82), in.tint.rgb, 0.5 + 0.45 * own2.y);
      return face * (ROOM * 0.95 * on * mix(1.0, 0.12, text)) + street * WALL;
    }
    // Neon: tube on a dark board, which it lights a little.
    let glow = in.tint.rgb;
    return glow * (ROOM * on * (2.7 * text + 1.9 * tube * step(own2.y, 0.6) + 0.16)) + street * (0.4 * WALL);
  }

  if (in.kind == MARQUEE) {
    let on = select(1.0, 0.0, shut);
    let rim = min(min(u, wide - u), min(v, high - v));
    // Bulbs round the edge, running.
    let turn = u + v;
    let bulb = fract(turn / 0.3);
    let chase = select(0.35, 1.0, fract(floor(turn / 0.3) / 3.0 - floor(g.camPos.w * 8.0) / 3.0) < 0.4);
    let dots = mix(1.0 - smoothstep(0.2, 0.35, abs(bulb - 0.5)), 0.5, smoothstep(0.08, 0.2, size));
    let border = 1.0 - smoothstep(0.24, 0.26 + size, rim);
    let rows = 3.0;
    let line = (high - 0.6) / rows;
    let q = vec2f((u - 0.4) / (line * 0.72), (v - 0.3) / line);
    let text = letters(q, size / line, seed) * (1.0 - border) * step(cell3(i32(floor(q.x)), i32(floor(q.y)), seed + 5u).x, 0.82);
    return (in.tint.rgb * (ROOM * 1.7 * mix(1.0, 0.1, text)) * (1.0 - border)
      + vec3f(1.0, 0.7, 0.34) * (ROOM * 5.0 * dots * chase * border)) * on + street * (0.4 * WALL);
  }

  // A shop. A sill, plate glass between thin bars, a door, and the board over it.
  let bars = max(round(wide / 2.1), 1.0);
  let pane = wide / bars;
  let which = floor(u / pane);
  let x = u - which * pane;
  let door = which == floor(own.x * bars);
  let sill = select(0.45 + 0.25 * own.y, 0.08, door);
  let head = high - 0.95;
  let clear = span(x, 0.06, pane - 0.06, px.x) * span(v, sill, head, px.y);
  let paint = mix(vec3f(0.5), carPaint(own2.z), 0.6);
  var light = street * paint * (WALL * 1.6 * (1.0 - clear));
  if (dot(in.tint.rgb, vec3f(1.0)) <= 0.0 || shut) {
    // Closed: a shutter, or dark glass with a light left on somewhere at the back.
    let ribs = mix(0.7 + 0.6 * abs(fract(v / 0.12) - 0.5) * 2.0, 1.0, smoothstep(0.04, 0.1, px.y));
    let shutter = step(own2.x, 0.45);
    light += street * (WALL * 1.1 * ribs * shutter * clear);
    light += vec3f(1.0, 0.7, 0.4) * (ROOM * 0.05 * (1.0 - shutter) * step(own2.y, 0.4) * clear);
    return light;
  }
  // Goods in the window, in all colors, against a bright wall with the tubes above it.
  let shelf = floor(max(v - sill, 0.0) / 0.55);
  let spot = floor(u / 0.42);
  let h = cell3(i32(spot), i32(shelf), seed + 3u);
  let h2 = cell3(i32(spot), i32(shelf), seed + 4u);
  let lift = (v - sill) - shelf * 0.55;
  let piece = box(vec2f(abs(fract(u / 0.42) - 0.5) * 0.42 - 0.07 - 0.12 * h.x, lift - 0.1 - 0.38 * h.y), vec2f(max(size, 0.03)))
    * step(h.z, 0.75) * step(shelf, 1.0 + floor(own.z * 3.0)) * select(1.0, 0.0, door);
  let fine = 1.0 - smoothstep(0.15, 0.45, size);
  let up = clamp(v / head, 0.0, 1.0);
  let tubes = 1.6 * (1.0 - smoothstep(0.05, 0.07 + size, abs(v - head + 0.2)));
  let back = vec3f(0.5 + 0.4 * up + tubes * step(0.35, own2.x));
  let goods = carPaint(h2.x) * (0.3 + 0.5 * h2.y);
  light += in.tint.rgb * mix(vec3f(0.62), mix(back, goods, piece), fine) * (ROOM * 1.35 * clear);
  return light;
}

/// How much of the span lo..hi a pixel `w` wide centred on `x` covers.
fn span(x: f32, lo: f32, hi: f32, w: f32) -> f32 {
  return clamp((min(x + 0.5 * w, hi) - max(x - 0.5 * w, lo)) / w, 0.0, 1.0);
}

/// A roof: tar laid in strips and mended, a parapet round the edge, a skylight
/// or two, and whatever light spills up from the street or down from a bulb.
fn roofLight(in: VOut, px: vec2f, grit: f32) -> vec3f {
  let size = vec2f(in.body.x, in.build.y);
  let at = in.at;
  let edge = min(min(at.x, size.x - at.x), min(at.y, size.y - at.y));
  let soft = max(max(px.x, px.y), 0.05);
  let seed = u32(in.body.w * 65535.0) * 16u + 3u;
  let own = cell3(4, 4, seed);
  let street = streetLight(in.world.xz, vec2f(0.0, 1.0), in.world.y + 12.0);
  // Gravel, silver paint or bare tar.
  var tone = mix(0.45, 1.5, own.x * own.x) * grit;
  let seam = abs(fract(at.x / 1.1) - 0.5) * 1.1;
  tone *= 1.0 - 0.3 * (1.0 - smoothstep(0.02, 0.04 + soft, seam)) * (1.0 - smoothstep(0.15, 0.4, soft));
  tone *= mix(0.65, 1.0, step(0.16, cell3(i32(floor(at.x / 3.3)), i32(floor(at.y / 4.1)), seed + 1u).x));
  // The parapet catches light along its top and shades the roof behind it.
  let rim = 1.0 - smoothstep(0.35, 0.35 + soft, edge);
  tone = mix(tone * mix(0.6, 1.0, smoothstep(0.35, 1.5, edge)), 2.4, rim * min(0.35 / soft, 1.0));
  var light = street * (0.5 * WALL * tone);
  if (in.tint.z > 0.0) {
    let d = at - in.tint.xy;
    let r2 = dot(d, d);
    light += vec3f(1.0, 0.66, 0.3) * (ROOM * 0.55 * in.tint.z * tone / pow(1.0 + r2 / 3.2, 1.5));
  }
  if (own.y < 0.3) {
    let spot = (0.25 + 0.5 * vec2f(own.z, own.x)) * size;
    let q = abs(at - spot) - vec2f(0.9, 1.5);
    let bars = 0.6 + 0.4 * smoothstep(0.03, 0.03 + soft, abs(fract(at.x / 0.6) - 0.5) * 0.6);
    light += vec3f(1.0, 0.86, 0.6) * (ROOM * 0.24 * own.z * bars * box(q, vec2f(soft)));
  }
  return light;
}

/// A wall built for a neighbour to stand against: brick, streaked by the rain
/// and patched, sometimes with the ghost of a painted advertisement on it.
fn paintedWall(in: VOut, px: vec2f) -> f32 {
  if (in.kind == BLANK) {
    return 1.0;
  }
  let own = in.body.w;
  let shift = own * 300.0;
  let size = max(px.x, px.y);
  let top = in.body.z;
  // Rain runs down from the coping; soot gathers lower.
  let streak = vnoise(vec2f(in.at.x / 0.9 + shift, in.at.y / 11.0));
  let stain = vnoise(vec2f(in.at.x / 5.5 - shift, in.at.y / 4.0));
  var tone = mix(0.5, 1.15, stain) * mix(1.0, 0.45 + 0.8 * streak, smoothstep(0.0, 1.0, in.at.y / top));
  // Where windows were bricked up, or a lower neighbour's roof once met it.
  let bay = vec2f(3.4, 3.6);
  let c = floor(in.at / bay);
  let h = cell3(i32(c.x), i32(c.y), u32(own * 65535.0) + 2u);
  let q = abs(fract(in.at / bay) - 0.5) * bay;
  tone *= 1.0 + (h.y - 0.45) * 0.7 * step(h.x, 0.3) * box(q - vec2f(0.6, 0.85), vec2f(max(size, 0.04)));
  let line = abs(in.at.y - top * (0.45 + 0.3 * fract(own * 37.0)));
  tone *= 1.0 - 0.35 * (1.0 - smoothstep(0.08, 0.1 + size, line)) * min(0.16 / max(size, 0.02), 1.0);
  tone *= 1.0 + 0.7 * smoothstep(top - 0.4, top - 0.3, in.at.y);
  if (own < 0.7) {
    return tone;
  }
  // The advertisement: a pale panel with a disc, one line of big letters and two of small, mostly worn away.
  let low = in.build.x + 0.9;
  let area = vec2f(min(in.body.x - 2.0, 15.0), top - low - 1.0);
  let p = (in.at - vec2f(1.0, low)) / area;
  if (area.y < 2.5 || p.x < 0.0 || p.x > 1.0 || p.y < 0.0 || p.y > 1.0) {
    return tone;
  }
  let m = p * area;
  let disc = 1.0 - smoothstep(-size, size, length(m - vec2f(area.y * 0.3 + 0.4, area.y * 0.52)) - area.y * 0.27);
  let right = m.x - area.y * 0.62 - 0.8;
  let big = area.y * 0.34;
  let small = area.y * 0.13;
  var text = 0.0;
  if (right > 0.0) {
    if (p.y > 0.5 && p.y < 0.84) { text = letters(vec2f(right / (big * 0.62), (p.y - 0.5) / 0.34), size / big, u32(own * 65535.0)); }
    else if (p.y > 0.16 && p.y < 0.42) { text = letters(vec2f(right / (small * 0.8), (p.y - 0.16) / 0.13), size / small, u32(own * 65535.0) + 4u); }
  }
  let worn = smoothstep(0.25, 0.75, vnoise(in.at / 1.7 + shift) * 0.6 + streak * 0.4);
  return tone * (1.0 + worn * (0.5 - 0.75 * max(text, disc * 0.6)));
}

struct FOut {
  @location(0) front: vec4f, // the tower in front
  @location(1) rest: vec4f,  // every other building
};

@fragment
fn fs(in: VOut) -> FOut {
  let px = max(abs(dpdx(in.at)) + abs(dpdy(in.at)), vec2f(1e-4));
  let toEye = g.camPos.xyz - in.world;
  let dist = length(toEye);
  let ray = -toEye / dist;
  let n = in.normal;
  var light = vec3f(0.0);

  let isFront = in.build.w > 0.5;
  let foot = in.world.xz;
  let grit = 0.75 + 0.5 * vnoise(in.at * vec2f(0.35, 0.8) + in.body.w * 90.0);

  if (in.kind >= SHOP) {
    light = shopLight(in, px, streetLight(foot, select(n.xz, vec2f(0.0, 1.0), n.y > 0.5), in.world.y));
  } else if (n.y > 0.5) {
    // A roof: gravel and tar, lit by whatever spills up from the street.
    light = roofLight(in, px, grit);
  } else if (in.kind == BLANK || (n.z > 0.5 && in.tint.w > 0.5 && in.at.y > in.build.x)) {
    light = streetLight(foot, n.xz, in.world.y) * (WALL * grit * paintedWall(in, px));
  } else {
    let seed = u32(in.body.w * 65535.0) * 16u;
    let wall = u32(abs(n.x) * 2.0 + max(n.x + n.z, 0.0));
    let windows = max(round(in.body.x / in.build.y), 1.0);
    let bay = in.body.x / windows;
    let storey = in.build.x;
    let along = cross(vec3f(0.0, 1.0, 0.0), n);
    let dir = vec3f(dot(ray, along), ray.y, max(-dot(ray, n), 1e-3));
    let topFloor = floor((in.body.z - 1.2) / storey + 0.01);

    // The opening in each bay: left edge, sill, head.
    var hole = vec3f(0.045, 0.72, storey - 0.62);
    if (in.kind == RIBBON) { hole = vec3f(0.03, 0.95, storey - 0.85); }
    if (in.kind == PUNCHED) { hole = vec3f(bay * 0.24, 0.95, storey - 0.8); }
    if (in.kind == PIERS) { hole = vec3f(bay * 0.17, 0.35, storey - 0.45); }

    // Seen edge-on or from far off, one pixel takes in several windows. Look at a few of them.
    let nu = clamp(i32(ceil(px.x / (bay * 0.4))), 1, 5);
    let nv = clamp(i32(ceil(px.y / (storey * 0.3))), 1, 3);
    let part = px / vec2f(f32(nu), f32(nv));
    var glass = 0.0;
    for (var i = 0; i < nu; i++) {
      for (var j = 0; j < nv; j++) {
        let u = in.at.x + (f32(i) - 0.5 * f32(nu - 1)) * part.x;
        let v = in.at.y + (f32(j) - 0.5 * f32(nv - 1)) * part.y;
        if (u < 0.0 || u >= in.body.x || v < storey || v >= topFloor * storey) {
          continue;
        }
        let window = floor(u / bay);
        let level = floor(v / storey);
        let x = u - window * bay;
        let y = v - level * storey;
        let clear = span(x, hole.x, bay - hole.x, part.x) * span(y, hole.y, hole.z, part.y);
        if (clear <= 0.0) {
          continue;
        }
        glass += clear;
        let o = office(i32(window), i32(level), i32(windows), seed, in.build.z, wall, isFront);
        if (o.light == DARK) {
          continue;
        }
        var seen: vec3f;
        let detail = 1.0 - smoothstep(0.2, 0.5, max(part.x, part.y));
        seen = roomMean(o);
        if (detail > 0.0) {
          let open = o.count * bay > 24.0;
          let size = vec3f(o.count * bay, storey - 0.75, select(5.5, 13.0, open));
          seen = mix(seen, room(o, vec2f(u - o.start * bay, y), dir, size, max(part.x, part.y)), detail);
        }
        // Blinds: most are up, some half way, a few right down and glowing with the room behind them.
        let hb = cell3(i32(window) + i32(wall) * 512, i32(level), seed + 9u);
        var drop = 0.0;
        if (hb.x > 0.55) { drop = 0.15 + 0.5 * hb.y; }
        if (hb.x > 0.9) { drop = 1.0; }
        let hem = hole.z - drop * (hole.z - hole.y);
        let down = smoothstep(hem - 0.5 * part.y, hem + 0.5 * part.y, y) * step(0.01, drop);
        let slats = mix(1.0, 0.72 + 0.56 * abs(fract(y / 0.09) - 0.5) * 2.0, 1.0 - smoothstep(0.015, 0.05, part.y));
        let shaded = roomMean(o) * vec3f(1.0, 0.94, 0.8) * ((0.45 + 0.35 * hb.z) * slats);
        light += mix(seen, shaded, down) * (clear * ROOM);
      }
    }
    let share = 1.0 / f32(nu * nv);
    light *= share;
    glass *= share;

    // The street, on whatever is not glass: panels, columns, the ground floor.
    let lamps = streetLight(foot, n.xz, in.at.y);
    let joint = 0.8 + 0.2 * smoothstep(0.0, 0.06 + px.y, abs(fract(in.at.y / storey) - 0.02) * storey);
    light += lamps * (WALL * grit * joint * mix(1.0, 0.25, glass));

    // The ground floor. The tower has a lobby with its lights on, and columns in
    // front of it. Elsewhere, where there are no shops, there is a way in.
    if (in.at.y < storey && in.body.y < 0.5 && !isFront) {
      let way = cell3(i32(wall), 21, seed);
      let middle = in.body.x * (0.25 + 0.5 * way.x);
      let door = span(in.at.x, middle - 0.6, middle + 0.6, px.x) * span(in.at.y, 0.1, 2.3, px.y);
      light += mix(vec3f(1.0, 0.62, 0.27), vec3f(0.8, 1.0, 0.9), step(0.85, way.y)) * (0.3 * ROOM * step(way.z, 0.4) * door);
    }
    if (in.at.y < storey && in.body.y < 0.5 && isFront) {
      let shop = cell3(i32(floor(in.at.x / 7.0)), i32(wall), seed + 4u);
      let pier = smoothstep(0.35, 0.35 + px.x, abs(fract(in.at.x / 7.0) - 0.5) * 7.0 - 0.1);
      let fascia = span(in.at.y, 0.4, storey - 0.9, px.y);
      light += mix(vec3f(1.0, 0.82, 0.52), vec3f(0.8, 1.0, 0.9), step(0.5, shop.y)) * (0.28 * ROOM * pier * fascia);
    }

    // What the glass reflects. Each pane hangs a little out of true and bows a
    // little, so the city breaks at every mullion.
    if (glass > 0.0) {
      let facing = max(-dot(ray, n), 0.0);
      let sheen = 0.09 + 0.91 * pow(1.0 - facing, 5.0);
      // The glow along the horizon, thrown back from eye level.
      let level = abs(ray.y + 0.004);
      light += vec3f(0.0006, 0.00044, 0.0003) * (exp(-level / 0.035) * sheen * glass);
      if (isFront) {
        let pane = floor(vec2f(in.at.x / bay, in.at.y / storey));
        let h1 = cell3(i32(pane.x) + i32(wall) * 512, i32(pane.y), seed + 11u);
        let h2 = cell3(i32(pane.x) + i32(wall) * 512, i32(pane.y), seed + 12u);
        let within = fract(vec2f(in.at.x / bay, in.at.y / storey)) - 0.5;
        // A pane too small to see bows and tilts away into plain blur.
        let tilt = (h1.xy + h2.xy - 1.0) * PANE_TILT + within * (h1.z - 0.35) * 2.0 * PANE_BOW;
        let shift = 2.0 * tilt * g.optics.x / g.res.xy;
        let uv = in.pos.xy / g.res.xy + vec2f(shift.x, -shift.y);
        var city: vec3f;
        if (abs(n.x) > 0.5) {
          city = textureSampleLevel(sideTex, streetSamp, uv, 0.0).rgb;
        } else {
          city = textureSampleLevel(southTex, streetSamp, uv, 0.0).rgb;
        }
        light += city * (sheen * glass * (0.8 + 0.4 * h2.z)) * vec3f(0.85, 0.95, 1.0);
      }
    }
  }

  var out: FOut;
  let through = vec4f(light * exp(-dist * g.atmos.xyz), 1.0);
  out.front = select(vec4f(0.0), through, isFront);
  out.rest = select(through, vec4f(0.0), isFront);
  return out;
}

/// A water tank on a roof: a wooden barrel with a pointed lid, up on a frame.
/// It is drawn as a box, and here the line of sight is followed into the box to
/// find what of the tank it meets, if anything.
@fragment
fn tank(in: VOut) -> FOut {
  let eye = g.camPos.xyz;
  let toIt = in.world - eye;
  let dist = length(toIt);
  let ray = toIt / dist;
  let radius = in.tint.z;
  let barrel = in.body.y + (in.body.z - in.body.y) * 0.4;
  let lid = in.body.z - radius * 0.62;
  // Work from the near face of the box, across from its axis.
  let from_ = in.world.xz - in.tint.xy;
  let a = dot(ray.xz, ray.xz);
  let b = dot(from_, ray.xz);
  var hit = -1.0;
  var out_ = vec3f(0.0);

  // The staves.
  let disc = b * b - a * (dot(from_, from_) - radius * radius);
  if (disc > 0.0) {
    let t = (-b - sqrt(disc)) / a;
    let y = in.world.y + ray.y * t;
    if (y > barrel && y < lid) {
      hit = t;
      out_ = vec3f((from_ + ray.xz * t) / radius, 0.0).xzy;
    }
  }
  // The lid, a cone.
  let k = radius / (in.body.z - lid);
  let y0 = in.body.z - in.world.y;
  let ca = a - k * k * ray.y * ray.y;
  let cb = b + k * k * y0 * ray.y;
  let cc = dot(from_, from_) - k * k * y0 * y0;
  let cd = cb * cb - ca * cc;
  if (cd > 0.0 && abs(ca) > 1e-6) {
    let r = sqrt(cd);
    let t1 = min((-cb - r) / ca, (-cb + r) / ca);
    let t2 = max((-cb - r) / ca, (-cb + r) / ca);
    let y1 = in.world.y + ray.y * t1;
    let y2 = in.world.y + ray.y * t2;
    var t = -1.0;
    if (y1 >= lid && y1 <= in.body.z) { t = t1; }
    else if (y2 >= lid && y2 <= in.body.z) { t = t2; }
    if (t > -0.5 && (hit < 0.0 || t < hit)) {
      hit = t;
      out_ = normalize(vec3f((from_ + ray.xz * t) / radius, 0.6).xzy);
    }
  }
  // The frame: legs and braces, taken as flat and facing the camera.
  var frame = false;
  if (hit < 0.0) {
    let t = -b / a;
    let p = from_ + ray.xz * t;
    let side_ = vec2f(-ray.z, ray.x) / sqrt(a);
    let u = dot(p, side_) / radius;
    let y = in.world.y + ray.y * t;
    let v = (y - in.body.y) / (barrel - in.body.y);
    let thick = max(0.1, 0.7 * dist / g.optics.x) / radius;
    let leg = min(abs(abs(u) - 0.72), abs(abs(u) - 0.3)) < thick;
    let brace = abs(abs(u) - abs(v * 2.0 - 1.0) * 0.72) < thick * 0.6;
    frame = v > 0.0 && v < 1.0 && abs(u) < 0.8 && (leg || brace);
    if (!frame) {
      discard;
    }
    hit = max(t, 0.0);
    out_ = vec3f(-ray.x, 0.0, -ray.z);
  }

  let at = in.world + ray * hit;
  let n = normalize(select(out_.xz, vec2f(0.0, 1.0), dot(out_.xz, out_.xz) < 1e-4));
  let turn = atan2(out_.z, out_.x) * 9.0;
  let size = dist / g.optics.x;
  let staves = mix(0.72 + 0.28 * smoothstep(0.05, 0.2, abs(fract(turn) - 0.5) * 2.0), 0.95, smoothstep(0.05, 0.2, size));
  let hoop = 1.0 - 0.35 * step(abs(fract((at.y - barrel) / 0.8) - 0.5), 0.07) * (1.0 - smoothstep(0.05, 0.15, size));
  let tone = select(1.5 * staves * hoop, 0.6, frame) * (1.0 - 0.45 * out_.y);
  let light = streetLight(at.xz, n, at.y) * (WALL * tone) + vec3f(0.00005, 0.00004, 0.000035);
  var out: FOut;
  out.front = vec4f(0.0);
  out.rest = vec4f(light * exp(-dist * g.atmos.xyz), 1.0);
  return out;
}
