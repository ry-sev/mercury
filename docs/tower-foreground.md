# Tower foreground

A design note for a possible companion piece to Mercury. The camera sits at
about the 30th floor, close to an office tower, so one corner of the building
fills a third of the frame. Past the corner, the city spreads out the way it
does in Mercury: lamp grids, the orange avenue running to the horizon,
traffic. It is the same film look and the same night, but now with one large
object that has depth, and parallax between it and the city behind.

## What is on screen

- **The tower.** A dark facade that reads almost entirely through its windows.
  Most offices are dark. The lit ones vary: greenish-white fluorescent, warm
  desk lamps, blinds half down, a corridor lit along one floor, an exit sign.
- **The facade lit from below.** The lowest floors catch light from the street
  lamps and fade to black higher up. This is the same idea as Mercury's ground
  pools, turned onto a wall.
- **Reflections in dark glass.** Unlit windows show a faint, broken reflection
  of the city lights. Each pane is slightly warped, so the reflection jumps at
  every mullion.
- **Other towers in the middle distance.** Window grids getting smaller with
  distance, red aircraft beacons blinking, maybe a rooftop sign.
- **Mercury's streets behind,** seen from lower down and closer than the
  helicopter shots, so the traffic queues and signals are easier to read.
- **Glow around the silhouette.** Bright lamps behind the building's edge bloom
  and halate around it. The film pass already does this; it just needs an edge
  to wrap around.

## Takes

1. **Locked-off telephoto.** The tower corner sits on the left and the avenue
   is compressed behind it. Nothing moves except traffic, windows and beacons.
   This is the most _Koyaanisqatsi_ of the set.
2. **Slow drift past the corner.** A helicopter or a crane moves sideways, and
   the building's edge wipes across the city, revealing streets.
3. **Rack focus.** Start focused on the facade with the city as big
   out-of-focus discs, then pull focus to the city so the windows go soft.
4. **Looking down the facade.** Straight down the wall to the street and
   traffic below.
5. **Time-lapse.** Windows go out floor by floor as the night goes on. A
   cleaning crew's lights move up through the building.

## What is new compared to Mercury

Everything in Mercury is light added into one image, with no depth buffer:
every pipeline in `src/renderer.ts` blends additively. That works because
everything is a light lying on the ground. A building in front means something
now has to block what is behind it.

| Part                       | Approach                                                                                                                                                                                                                     |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Blocking what's behind** | Draw the buildings first as solid black boxes that write depth. Lamps, ground pools and the searchlight then test against that depth. The buildings are only boxes, so this is cheap.                                        |
| **Windows**                | Generate them procedurally in the fragment shader from the facade's surface coordinates. Hash per window to decide lit or dark, what kind of light, and whether blinds are down. A 50-storey tower costs no more than a box. |
| **Rooms behind the glass** | Interior mapping: fake a room behind each window in the shader, so close lit windows show depth and shift as the camera moves. This matters most in the close takes.                                                         |
| **Reflections**            | Once per take, render the lamp pass from the tower's position into a small cube map, blur it, and reflect it in dark panes with a per-pane warp.                                                                             |
| **Facade lit from below**  | The ground-pool idea applied to walls: falloff from the nearest street lamps, read from the street map.                                                                                                                      |
| **Downtown**               | Place towers on blocks using `StreetMap` (`src/city.ts`), which already keeps buildings out of the street. Height follows distance from the city core.                                                                       |
| **Depth of field**         | Spread out-of-focus lamps into discs shaped by the lens, cat's-eye shaped toward the corners. The `LENS_` constants in `src/shaders/lights.wgsl` are where it starts.                                                        |

## The hard part

The risk is that it looks like CG. The tower should stay almost black and read
through its windows, with the uneven pattern of which offices are lit doing
most of the work. Keep the concrete and glass texture faint, and only show it
where street light reaches. Grain, halation and the 24 fps cadence will do the
rest, as they do in Mercury.

## Order of work

1. Depth buffer, plus black boxes blocking the existing city. Take 1 with a
   plain silhouette already tells you whether the composition works.
2. Procedural windows.
3. Facade lit from below, and mid-distance towers with beacons.
4. Reflections in the dark glass and rooms behind the windows.
5. Depth of field and rack focus.
6. Time-lapse windows going out.
