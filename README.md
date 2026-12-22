# Mercury

A city at night, made of light, in the browser. Two pieces after the night
aerial in _Koyaanisqatsi_ (1982) that falls between the tracks "Microchip" and
"Prophecies". Everything is generated at runtime with WebGPU. No footage,
images or recordings are used, apart from the two stills on the front page,
which are frames of the pieces themselves.

View it at **https://mercury.severino.dev/** in a browser with WebGPU.

![The front page: two night views of a city side by side, titled Overflight and The Tower](docs/front.webp)

<table>
  <tr>
    <td><img src="docs/overflight.webp" alt="A night aerial of a city as a grid of green lights, an orange avenue running to the horizon, and a helicopter below with its searchlight on" /></td>
    <td><img src="docs/overflight-later.webp" alt="Another city from the air, the orange avenue running off to the right and a white street to the left" /></td>
  </tr>
  <tr>
    <td><img src="docs/tower.webp" alt="The corner of a dark office tower with a few lit windows, and past it an orange avenue running between other towers" /></td>
    <td><img src="docs/tower-focus.webp" alt="Lit offices in sharp focus, with the avenue behind them blurred into discs of light" /></td>
  </tr>
  <tr>
    <td><img src="docs/tower-down.webp" alt="Straight down the side of the tower to a crossing, with cars, a bus and people" /></td>
    <td><img src="docs/tower-lapse.webp" alt="The whole tower with most of its offices lit, and traffic drawn into streaks" /></td>
  </tr>
</table>

## Overflight

At `/flight`: the film's shot itself. A city seen from a helicopter as a field
of green lights, a sodium-lit avenue swinging across the frame, and a second
helicopter passing below with its searchlight.

The first take is the original shot as measured from the film. After it, the
piece cuts to a new take every 13 to 18 seconds: a different city, a different
line of flight, the helicopter somewhere else or absent.

## The Tower

A companion piece, at `/tower`: the same night and the same film, from about
the 30th floor, with the corner of an office tower standing in front of the
city. Five set-ups play in turn, and each time round the city, the tower and
the side of the avenue it stands on are different.

| `?take=` | Set-up                                                                  |
| -------- | ----------------------------------------------------------------------- |
| `0`      | Locked-off telephoto, with the avenue compressed behind the corner      |
| `1`      | A slow drift sideways, the building's edge wiping across the city       |
| `2`      | Rack focus, from the offices to the city                                |
| `3`      | Straight down the wall to the crossing below                            |
| `4`      | Time-lapse: offices go dark one by one while the cleaners' lights climb |

It plays the same organ in the same room, and opens on the same held chord.
Broken chords then gather under it, thin out, and hand back to the chord alone.

## Running it

You need a browser with WebGPU (current Chrome, Edge or Safari) and a recent
Node.

```sh
npm install
npm run dev
```

Then open the address Vite prints.

| Script              | What it does                                  |
| ------------------- | --------------------------------------------- |
| `npm run dev`       | Start the dev server                          |
| `npm run build`     | Type-check, then build to `dist/`             |
| `npm run preview`   | Serve the built version                       |
| `npm run typecheck` | Type-check only                               |
| `npm run lint`      | Lint with oxlint (`lint:fix` to apply fixes)  |
| `npm run fmt`       | Format with oxfmt (`fmt:check` to only check) |

## Controls

| Key or action     | Effect                                                 |
| ----------------- | ------------------------------------------------------ |
| Click, or any key | Start the sound (browsers block it until you interact) |
| Space             | Pause and resume, picture and sound                    |
| M                 | Mute and unmute                                        |
| F                 | Fullscreen on and off                                  |
| H                 | HDR highlights on and off (only on an HDR screen)      |
| Esc               | Back to the front page                                 |

On a phone or tablet, the first tap starts the sound and goes fullscreen,
turning the picture to landscape where the browser allows it. After that a tap
pauses and resumes, or goes back to fullscreen if you have left it. iPhone
Safari cannot make a page fullscreen, so there you turn the phone yourself.

Options in the address bar of either piece:

| Option    | Effect                                                        |
| --------- | ------------------------------------------------------------- |
| `?take=3` | Start from a later take (takes are numbered from 0)           |
| `?t=5.5`  | Hold on one moment, in seconds, of the chosen take. No sound. |
| `?hdr=0`  | Force HDR highlights off (`?hdr=1` forces them on)            |

Options combine with `&`, for example `/flight?take=2&t=6`.

## What is on screen

- **The city.** Tens of thousands of lights per take: street lamps on main
  streets that converge on the horizon, neighbourhoods each laid out to their
  own plan, dark parks and hills, a few districts on a turned grid, far towns
  on rising ground, masts with red beacons, and a freeway.
- **Traffic.** Signals along the avenue with queues that form and release.
  Vehicles travelling away from the camera show tail-lights, vehicles coming
  toward it show headlights.
- **The ground.** Roofs and yards that catch light from nearby lamps, laid out
  around a map of the streets so that nothing is built in the road.
  Near the camera, and where there is light to see them by, the roofs stand up
  as low buildings, with more in rows along the lit streets. Further off they
  sink back into the flat pattern.
- **The film.** 24 frames a second, grain, halation, lens softness and colour
  fringing toward the corners, gate weave, exposure flicker, dust, and a
  1.85:1 frame.
- **The sound.** A held organ chord over a pedal note, synthesized from
  oscillators, whose balance shifts slowly and never repeats.

## How the code is laid out

| File                          | Role                                                                                    |
| ----------------------------- | --------------------------------------------------------------------------------------- |
| `index.html`, `src/front.css` | The front page; its two pictures are in `src/stills/`                                   |
| `src/main.ts`                 | Start-up, the timeline of takes and cuts, keyboard and window handling                  |
| `src/take.ts`                 | Which piece a take belongs to, and where its camera is                                  |
| `src/shot.ts`                 | Overflight's takes: the camera's path and the helicopter's                              |
| `src/tower.ts`                | The tower's takes: its five set-ups, and what its walls reflect                         |
| `src/city.ts`                 | Generates one take's city: every light, and the map of its streets                      |
| `src/city.worker.ts`          | Runs the city generator on a background thread for the next take                        |
| `src/downtown.ts`             | Places buildings on ground the streets leave free, for the tower                        |
| `src/infill.ts`               | The low buildings between, and what stands on their roofs                               |
| `src/houses.ts`               | The flight's low buildings: which roofs stand up, and the rows along lit streets        |
| `src/houses-pass.ts`          | The passes that draw them                                                               |
| `src/shops.ts`                | The tower's street life: shopfronts, signs, awnings, and people                         |
| `src/traffic.ts`              | The tower's vehicles: what kinds there are, who turns or changes lanes, and their lamps |
| `src/renderer.ts`             | The WebGPU pipelines and the per-frame draw                                             |
| `src/facades.ts`              | The passes that draw buildings, their reflections and their focus                       |
| `src/audio.ts`                | The synthesized soundtrack                                                              |
| `src/arpeggio.ts`             | The tower's figures: its chords, their order, and who plays when                        |
| `src/gpu.ts`                  | WebGPU and canvas set-up, including HDR                                                 |
| `src/math.ts`                 | Small vector and matrix helpers                                                         |
| `src/random.ts`               | Seeded random numbers, so each take is the same on every load                           |
| `src/shaders/`                | WGSL: lamps, ground, road sheen, beam, facades, vehicles, people, lens, bloom, film     |

Each frame is drawn in three stages. Ground pools, the searchlight beam and
the lamps are added into a floating-point image. That image is blurred at
several scales for glare, halation and haze. A final pass applies the lens and
film look and writes to the screen.

With the tower there is a stage before these. The city is drawn as each visible
wall of the tower reflects it, then the buildings are drawn as plain boxes into
images of their own, with every window and the room behind it worked out in the
shader. The lamps read how far away the buildings are to know whether they are
hidden. A lamp is hidden or not at its own point, so its glare still spreads
over the edge it stands behind; out of focus, the edge cuts into its disc.

## Changing the look

| To change                                                 | Look at                                                          |
| --------------------------------------------------------- | ---------------------------------------------------------------- |
| Exposure, grain, haze, lamp size, HDR peak                | `FLIGHT_LOOK` and `TOWER_LOOK` in `src/renderer.ts`              |
| The helicopter's lights and beam                          | `HELICOPTER` in `src/renderer.ts`                                |
| The original shot, and how later takes vary               | `makeFlightTake()` in `src/shot.ts`                              |
| The searchlight's sweep                                   | `SWEEP_KEYS` in `src/shot.ts`                                    |
| Freeway, turned districts, where the avenue turns orange  | `layoutFor()` in `src/city.ts`                                   |
| Hills and where the city ends                             | `terrain()` and `cityEdge()` in `src/city.ts`                    |
| Lens softness toward the corners                          | The `LENS_` constants in `src/shaders/lights.wgsl`               |
| Bloom, halation, ground brightness, colour                | The constants at the top of `src/shaders/composite.wgsl`         |
| The rooftop pattern                                       | `groundTone()` in `src/shaders/common.wgsl`                      |
| The flight's low buildings: how far, how bright, how tall | `REACH`, `DIM`, `ROW_DIM` and `raiseHouses()` in `src/houses.ts` |
| The tower's set-ups: camera, lens, focus, lit offices     | `makeTowerTake()` in `src/tower.ts`                              |
| How many buildings, how tall, and where                   | `layDowntown()` in `src/downtown.ts`                             |
| Which offices are lit, and what is in them                | `office()` and `room()` in `src/shaders/facade.wgsl`             |
| How tightly the blocks are built up, and roof furniture   | `fillIn()` in `src/infill.ts`                                    |
| How many shops are open, their signs, and the crowd       | `openShops()` and `crowd()` in `src/shops.ts`                    |
| How many buses, trucks, vans and taxis, and their sizes   | `MIX` and `SIZES` in `src/traffic.ts`                            |
| How often vehicles turn or change lanes                   | `manoeuvre()` in `src/traffic.ts`                                |
| What buses, trucks and vans look like                     | `solidFs()` in `src/shaders/vehicles.wgsl`                       |
| What colors the cars are painted                          | `PAINTS` in `src/shaders/common.wgsl`                            |
| How far the avenue shines, and how long its streaks are   | `POLISH`, `ROUGHNESS` in `src/shaders/sheen.wgsl`                |
| The tower's chords, figures, balance and tempo            | `CHORDS`, `FIGURES`, `STOPS`, `ARC` in `src/arpeggio.ts`         |
| The chord, the pedal note, pitch waver                    | `VOICES`, `PEDAL` and `WOW` in `src/audio.ts`                    |

## License

Licensed under the [MIT license](LICENSE). The typeface is
[Antonio](https://fonts.google.com/specimen/Antonio), under the SIL Open Font
License.
