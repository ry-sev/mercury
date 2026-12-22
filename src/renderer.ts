import { type City, FREE, INSTANCE_FLOATS, trafficFor } from "@/city.ts";
import type { GpuContext } from "@/gpu.ts";
import { Facades } from "@/facades.ts";
import { HousesPass } from "@/houses-pass.ts";
import { multiply, perspective, viewFromBasis } from "@/math.ts";
import { type Camera, FPS, SHUTTER, helicopterAt } from "@/shot.ts";
import { type Piece, type Take, cameraAt } from "@/take.ts";
import { type Mirror, type TowerTake, CROSSING, nightAt, reflectedIn } from "@/tower.ts";
import beamSrc from "@/shaders/beam.wgsl?raw";
import commonSrc from "@/shaders/common.wgsl?raw";
import compositeSrc from "@/shaders/composite.wgsl?raw";
import lightsSrc from "@/shaders/lights.wgsl?raw";
import poolsSrc from "@/shaders/pools.wgsl?raw";
import sheenSrc from "@/shaders/sheen.wgsl?raw";
import postSrc from "@/shaders/post.wgsl?raw";

const HDR: GPUTextureFormat = "rgba16float";
const BLOOM_LEVELS = 6;
const GLOBALS_FLOATS = 108;
const INSTANCE_BYTES = INSTANCE_FLOATS * 4;
const DYNAMIC_INSTANCES = 3;

/** The look of the flight, in one place. Distances in metres, sizes in pixels of a 1040-line frame. */
const FLIGHT_LOOK = {
  /** Overall exposure, applied to every lamp. */
  exposure: 9.5,
  /** Width of the lens's point-spread function. */
  sigma: 1.1,
  /** How fast a lamp dims with distance (2 would be a bare point source). */
  falloff: 1.55,
  referenceDistance: 1300,
  /** Distance at which haze has removed all but 1/e of each colour. Red carries furthest. */
  haze: [14200, 13500, 10000],
  /** Brightness of lit ground relative to the lamps above it. */
  pools: 0.001,
  /** Grain strength, in stops of exposure. */
  grain: 0.3,
  /** Frame-to-frame registration error and exposure flicker. */
  weave: 0.45,
  flicker: 0.02,
  /** On an HDR screen, how many times brighter than ordinary white the hottest lamps may go. */
  hdrPeak: 4,
  /** How far roofs and trees hide the lamps among them. */
  cover: 1,
  /** Distance ahead of a car, in metres, that its headlights light the road. 0 lights the road under it. */
  headlightReach: 0,
  /** Fraction of each frame interval the shutter stays open in a time-lapse, which sets the length of its streaks. */
  lapseShutter: 0.9,
  /** Glow of the sky over the city, against which buildings stand out. */
  sky: 0,
};
type Look = typeof FLIGHT_LOOK;

/** The tower's look: the same film and lens. What differs comes of standing lower and closer. */
const TOWER_LOOK: Look = {
  ...FLIGHT_LOOK,
  exposure: 16,
  // Lamps come much nearer than the flight's ever do, and would burn out the frame.
  falloff: 1.3,
  pools: 0.0008,
  // Seen from low down, a true skyline would hide nearly every lamp beyond the first few streets.
  cover: 0.12,
  headlightReach: 13,
  sky: 0.00036,
};
const LOOKS: Record<Piece, Look> = { flight: FLIGHT_LOOK, tower: TOWER_LOOK };

/**
 * The helicopter, as light. The searchlight is a hard violet point inside a
 * wider blue glare (its spread in the lens is given as a multiple of an
 * ordinary lamp's), with a red beacon just above. The beam is a cone of lit
 * haze from the aircraft to the ground: its radius at either end in metres,
 * and its colour.
 */
const HELICOPTER = {
  lamp: { rgb: [0.42, 0.38, 1.0], gain: 10, spread: 1 },
  glare: { rgb: [0.16, 0.24, 1.0], gain: 13, spread: 3 },
  beacon: { rgb: [1.0, 0.05, 0.03], gain: 3, spread: 1 },
  beam: { rgb: [0.028, 0.054, 0.26], radiusAtLamp: 3, radiusAtGround: 40 },
} as const;

const ADDITIVE: GPUBlendState = {
  color: { srcFactor: "one", dstFactor: "one", operation: "add" },
  alpha: { srcFactor: "one", dstFactor: "one", operation: "add" },
};

function hash01(n: number, salt: number): number {
  let h = (Math.imul(n | 0, 0x27d4eb2d) ^ Math.imul(salt | 0, 0x165667b1)) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

export class Renderer {
  private readonly device: GPUDevice;
  private readonly context: GPUCanvasContext;

  private readonly globals = new Float32Array(GLOBALS_FLOATS);
  private readonly globalsBuffer: GPUBuffer;
  private readonly globalsLayout: GPUBindGroupLayout;
  private globalsGroup: GPUBindGroup | null = null;
  /** The same, for the passes that draw the buildings and so cannot also read them. */
  private bareGroup: GPUBindGroup | null = null;
  /** The city as each visible wall of the tower reflects it is drawn with a camera of its own. */
  private readonly mirrors: { data: Float32Array; buffer: GPUBuffer; group: GPUBindGroup | null }[];
  private readonly noDepth: GPUTexture;
  private readonly noFacade: GPUTexture;
  /** Buildings, in takes that have them. */
  private readonly facades: Facades;
  private hasBuildings = false;

  private cityBuffer: GPUBuffer | null = null;
  private cityCount = 0;
  private streetTexture: GPUTexture | null = null;
  private readonly dynamic = new Float32Array(DYNAMIC_INSTANCES * INSTANCE_FLOATS);
  private readonly dynamicBuffer: GPUBuffer;

  private readonly lightsPipeline: GPURenderPipeline;
  private readonly poolsPipeline: GPURenderPipeline;
  private readonly beamPipeline: GPURenderPipeline;
  private readonly sheenPipeline: GPURenderPipeline;
  private readonly houses: HousesPass;
  private readonly downPipeline: GPURenderPipeline;
  private readonly upPipeline: GPURenderPipeline;
  private readonly compositePipeline: GPURenderPipeline;

  private readonly downLayout: GPUBindGroupLayout;
  private readonly upLayout: GPUBindGroupLayout;
  private readonly compositeLayout: GPUBindGroupLayout;
  private readonly sampler: GPUSampler;

  /** Let highlights run past ordinary white. Only has an effect on an HDR-capable canvas and screen. */
  hdr = false;

  private width = 0;
  private height = 0;
  private textures: GPUTexture[] = [];
  private sceneView!: GPUTextureView;
  private downViews: GPUTextureView[] = [];
  private upViews: GPUTextureView[] = [];
  private downGroups: GPUBindGroup[] = [];
  private upGroups: GPUBindGroup[] = [];
  private compositeGroup!: GPUBindGroup;

  constructor(gpu: GpuContext) {
    const { device, context, format } = gpu;
    this.device = device;
    this.context = context;

    this.globalsBuffer = device.createBuffer({
      label: "globals",
      size: this.globals.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this.dynamicBuffer = device.createBuffer({
      label: "helicopter lights",
      size: this.dynamic.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });

    this.sampler = device.createSampler({
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });

    const globalsLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: "uniform" },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          sampler: {},
        },
        { binding: 2, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, texture: {} },
        {
          binding: 3,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          texture: { sampleType: "depth" },
        },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      ],
    });
    this.globalsLayout = globalsLayout;
    this.mirrors = ["side", "south"].map((name) => ({
      data: new Float32Array(GLOBALS_FLOATS),
      buffer: device.createBuffer({
        label: `globals, ${name} wall`,
        size: this.globals.byteLength,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
      group: null,
    }));
    // Stand-ins where there are no buildings. A new texture is all zeros: covering nothing.
    this.noDepth = device.createTexture({
      label: "no depth",
      size: [1, 1],
      format: "depth32float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.noFacade = device.createTexture({
      label: "no facades",
      size: [1, 1],
      format: HDR,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });

    const samplerEntry: GPUBindGroupLayoutEntry = {
      binding: 0,
      visibility: GPUShaderStage.FRAGMENT,
      sampler: {},
    };
    const textureEntry = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: GPUShaderStage.FRAGMENT,
      texture: {},
    });
    this.downLayout = device.createBindGroupLayout({ entries: [samplerEntry, textureEntry(1)] });
    this.upLayout = device.createBindGroupLayout({
      entries: [samplerEntry, textureEntry(1), textureEntry(2)],
    });
    this.compositeLayout = device.createBindGroupLayout({
      entries: [samplerEntry, textureEntry(1), textureEntry(2), textureEntry(3), textureEntry(4)],
    });

    /** Things that stand still, and people: four numbers fewer than a light, which can turn corners. */
    const boxLayout: GPUVertexBufferLayout = {
      arrayStride: 64,
      stepMode: "instance",
      attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x4" },
        { shaderLocation: 1, offset: 16, format: "float32x4" },
        { shaderLocation: 2, offset: 32, format: "float32x4" },
        { shaderLocation: 3, offset: 48, format: "float32x4" },
      ],
    };
    const instanceLayout: GPUVertexBufferLayout = {
      arrayStride: INSTANCE_BYTES,
      stepMode: "instance",
      attributes: [...boxLayout.attributes, { shaderLocation: 4, offset: 64, format: "float32x4" }],
    };

    const scenePipeline = (
      label: string,
      source: string,
      instanced: boolean,
    ): GPURenderPipeline => {
      const module = device.createShaderModule({ label, code: `${commonSrc}\n${source}` });
      return device.createRenderPipeline({
        label,
        layout: device.createPipelineLayout({ bindGroupLayouts: [globalsLayout] }),
        vertex: { module, entryPoint: "vs", buffers: instanced ? [instanceLayout] : [] },
        fragment: { module, entryPoint: "fs", targets: [{ format: HDR, blend: ADDITIVE }] },
        primitive: { topology: "triangle-strip" },
      });
    };
    this.lightsPipeline = scenePipeline("lights", lightsSrc, true);
    this.poolsPipeline = scenePipeline("pools", poolsSrc, true);
    this.beamPipeline = scenePipeline("beam", beamSrc, false);
    this.sheenPipeline = scenePipeline("sheen", sheenSrc, true);
    this.facades = new Facades(device, globalsLayout, boxLayout, instanceLayout, ADDITIVE);
    this.houses = new HousesPass(device, globalsLayout, boxLayout, ADDITIVE);

    const postModule = device.createShaderModule({ label: "post", code: postSrc });
    this.downPipeline = device.createRenderPipeline({
      label: "bloom down",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.downLayout] }),
      vertex: { module: postModule, entryPoint: "vs" },
      fragment: { module: postModule, entryPoint: "down", targets: [{ format: HDR }] },
    });
    this.upPipeline = device.createRenderPipeline({
      label: "bloom up",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.upLayout] }),
      vertex: { module: postModule, entryPoint: "vs" },
      fragment: { module: postModule, entryPoint: "up", targets: [{ format: HDR }] },
    });

    const compositeModule = device.createShaderModule({
      label: "composite",
      code: `${commonSrc}\n${compositeSrc}`,
    });
    this.compositePipeline = device.createRenderPipeline({
      label: "composite",
      layout: device.createPipelineLayout({
        bindGroupLayouts: [globalsLayout, this.compositeLayout],
      }),
      vertex: { module: compositeModule, entryPoint: "vs" },
      fragment: { module: compositeModule, entryPoint: "fs", targets: [{ format }] },
    });
  }

  /** Swap in the city for a new take: its lights, and the plan of its streets for the ground shader. */
  setCity(city: City): void {
    const { device } = this;
    this.cityBuffer?.destroy();
    this.streetTexture?.destroy();

    this.cityCount = city.count;
    this.cityBuffer = device.createBuffer({
      label: "city lights",
      size: Math.max(INSTANCE_BYTES, city.instances.byteLength),
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.cityBuffer, 0, city.instances);

    const { streets } = city;
    this.streetTexture = device.createTexture({
      label: "street map",
      size: [streets.width, streets.height],
      format: "rg8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: this.streetTexture },
      streets.data,
      { bytesPerRow: streets.width * 2 },
      [streets.width, streets.height],
    );
    this.globals.set([streets.x0, streets.z0, 1 / streets.spanX, 1 / streets.spanZ], 84);
    this.hasBuildings = city.buildings.length > 0;
    this.facades.setCity(city);
    if (this.hasBuildings) this.facades.resize(this.width, this.height);
    this.houses.setHouses(city.houses);
    if (this.houses.any) this.houses.resize(this.width, this.height);
    this.bind();
  }

  /** Rebuild the shared bind groups, after the city or the frame size has changed. */
  private bind(): void {
    const streets = this.streetTexture?.createView();
    if (!streets) return;
    const noDepth = this.noDepth.createView();
    const noFacade = this.noFacade.createView();
    const group = (
      buffer: GPUBuffer,
      depth: GPUTextureView,
      facade: GPUTextureView,
    ): GPUBindGroup =>
      this.device.createBindGroup({
        layout: this.globalsLayout,
        entries: [
          { binding: 0, resource: { buffer } },
          { binding: 1, resource: this.sampler },
          { binding: 2, resource: streets },
          { binding: 3, resource: depth },
          { binding: 4, resource: facade },
        ],
      });
    this.bareGroup = group(this.globalsBuffer, noDepth, noFacade);
    const drawn = this.hasBuildings
      ? this.facades.views
      : this.houses.any
        ? this.houses.views
        : null;
    this.globalsGroup = drawn
      ? group(this.globalsBuffer, drawn.depth, drawn.finished)
      : this.bareGroup;
    for (const m of this.mirrors) m.group = group(m.buffer, noDepth, noFacade);
  }

  /** (Re)build the frame and its bloom pyramid at a new pixel size. */
  resize(width: number, height: number): void {
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    for (const t of this.textures) t.destroy();
    this.textures = [];

    const target = (label: string, w: number, h: number): GPUTextureView => {
      const texture = this.device.createTexture({
        label,
        size: [Math.max(1, w), Math.max(1, h)],
        format: HDR,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      this.textures.push(texture);
      return texture.createView();
    };

    this.sceneView = target("scene", width, height);
    this.downViews = [];
    this.upViews = [];
    for (let i = 0; i < BLOOM_LEVELS; i++) {
      const w = width >> (i + 1);
      const h = height >> (i + 1);
      this.downViews.push(target(`down ${i}`, w, h));
      if (i < BLOOM_LEVELS - 1) this.upViews.push(target(`up ${i}`, w, h));
    }

    const sampler = { binding: 0, resource: this.sampler };
    this.downGroups = this.downViews.map((_, i) =>
      this.device.createBindGroup({
        layout: this.downLayout,
        entries: [
          sampler,
          { binding: 1, resource: i === 0 ? this.sceneView : this.downViews[i - 1]! },
        ],
      }),
    );
    this.upGroups = this.upViews.map((_, i) =>
      this.device.createBindGroup({
        layout: this.upLayout,
        entries: [
          sampler,
          {
            binding: 1,
            resource: i === BLOOM_LEVELS - 2 ? this.downViews[i + 1]! : this.upViews[i + 1]!,
          },
          { binding: 2, resource: this.downViews[i]! },
        ],
      }),
    );
    this.compositeGroup = this.device.createBindGroup({
      layout: this.compositeLayout,
      entries: [
        sampler,
        { binding: 1, resource: this.sceneView },
        { binding: 2, resource: this.upViews[0]! },
        { binding: 3, resource: this.downViews[2]! },
        { binding: 4, resource: this.downViews[4]! },
      ],
    });
    if (this.hasBuildings) this.facades.resize(width, height);
    if (this.houses.any) this.houses.resize(width, height);
    if (this.hasBuildings || this.houses.any) this.bind();
  }

  /** The part of the shared numbers that depends on where a view is seen from and how big it is drawn. */
  private aimGlobals(
    u: Float32Array,
    look: Look,
    now: { cam: Camera; t: number },
    before: { cam: Camera; t: number },
    width: number,
    height: number,
    near: number,
    filmFrame: number,
  ): void {
    const { cam, t } = now;
    const { cam: prev, t: t0 } = before;
    const FAR = 200000;
    const aspect = width / height;
    const proj = perspective(cam.fovY, aspect, near, FAR);
    const viewProj = multiply(proj, viewFromBasis(cam.pos, cam.right, cam.up, cam.fwd));
    const prevViewProj = multiply(proj, viewFromBasis(prev.pos, prev.right, prev.up, prev.fwd));
    const tanHalf = Math.tan(cam.fovY / 2);
    const focal = height / 2 / tanHalf;
    u.set(viewProj, 0);
    u.set(prevViewProj, 16);
    u.set([cam.pos[0], cam.pos[1], cam.pos[2], t], 32);
    u.set([prev.pos[0], prev.pos[1], prev.pos[2], t0], 36);
    u.set([width, height, height / 1040, filmFrame], 40);
    u.set([focal, look.sigma, look.falloff, look.referenceDistance], 44);
    u.set([cam.right[0], cam.right[1], cam.right[2], tanHalf], 52);
    u.set([cam.up[0], cam.up[1], cam.up[2], aspect], 56);
    u.set([(focal * cam.aperture) / 2, 1 / cam.focus, near, FAR], 88);
  }

  /** What only a take with a tower needs: where the tower is, how late it is, and the city its walls reflect. */
  private setTower(take: TowerTake, cam: Camera, t: number): Mirror[] {
    const { tower } = take;
    const away = (x: number, z: number): number =>
      Math.max(1, (x - cam.pos[0]) * cam.fwd[0] + (z - cam.pos[2]) * cam.fwd[2]);
    const corners = [-1, 1].flatMap((sx) =>
      [-1, 1].map((sz) => away(tower.x + sx * tower.halfX, tower.z + sz * tower.halfZ)),
    );
    const night = nightAt(take, t);
    this.globals.set([Math.min(...corners), Math.max(...corners) + 15, 0, CROSSING], 100);
    this.globals.set(
      [night.progress, night.crew, take.setUp === "lapse" ? 1 : 0, TOWER_LOOK.sky],
      104,
    );
    return reflectedIn(tower, cam);
  }

  /**
   * Expose one film frame: `t` seconds into `take`. `filmFrame` counts up
   * forever and keeps grain and weave from repeating; `fade` is 0 for black, 1 for full picture.
   */
  render(take: Take, t: number, filmFrame: number, fade: number): void {
    if (this.width === 0 || !this.cityBuffer) return;
    const { device, width, height } = this;
    const look = LOOKS[take.piece];
    const tower = take.piece === "tower" ? take : null;
    const lapse = tower?.setUp === "lapse";
    const t0 = t - (lapse ? look.lapseShutter / FPS : SHUTTER);

    const cam = cameraAt(take, t);
    const prev = cameraAt(take, t0);
    const heli = take.piece === "flight" ? helicopterAt(take, t) : null;

    const u = this.globals;
    // The tower's wall can pass within arm's reach of the lens.
    const near = tower ? 1 : 10;
    this.aimGlobals(u, look, { cam, t }, { cam: prev, t: t0 }, width, height, near, filmFrame);
    u.set(
      [1 / look.haze[0]!, 1 / look.haze[1]!, 1 / look.haze[2]!, look.pools * (tower?.ground ?? 1)],
      48,
    );
    u.set([cam.fwd[0], cam.fwd[1], cam.fwd[2], fade], 60);
    u.set(
      [
        (hash01(filmFrame, 1) - 0.5) * 2 * look.weave + 0.35 * Math.sin(filmFrame * 0.11),
        (hash01(filmFrame, 2) - 0.5) * 2 * look.weave + 0.35 * Math.sin(filmFrame * 0.073 + 1),
        look.exposure *
          (tower?.exposure ?? 1) *
          (1 + (hash01(filmFrame, 3) - 0.5) * 2 * look.flicker),
        look.grain,
      ],
      64,
    );
    if (heli) {
      const { beam } = HELICOPTER;
      u.set([heli.pos[0], heli.pos[1], heli.pos[2], beam.radiusAtLamp], 68);
      u.set([heli.spot[0], heli.spot[1], heli.spot[2], beam.radiusAtGround], 72);
      u.set([beam.rgb[0] * heli.lamp, beam.rgb[1] * heli.lamp, beam.rgb[2] * heli.lamp, 0], 76);
    }
    u.set([this.hdr ? look.hdrPeak : 1, this.houses.any ? 1 : 0, 0, 0], 80);
    u.set([this.hasBuildings ? 1 : 0, trafficFor(take).ease, look.headlightReach, look.cover], 92);
    u.set([0, 0, 0, 1], 96);
    const reflections = tower ? this.setTower(tower, cam, t) : [];
    const reflectionsBefore = tower ? reflectedIn(tower.tower, prev) : [];
    device.queue.writeBuffer(this.globalsBuffer, 0, u);
    reflections.forEach(({ camera, plane }, n) => {
      const mirror = this.mirrors[n]!;
      const v = mirror.data;
      v.set(u);
      const { width: w, height: h } = this.facades.reflectionSize;
      const before = { cam: reflectionsBefore[n]!.camera, t: t0 };
      this.aimGlobals(v, look, { cam: camera, t }, before, w, h, near, filmFrame);
      v[92] = 0; // Nothing stands in front of a reflection.
      v.set(plane, 96);
      device.queue.writeBuffer(mirror.buffer, 0, v);
    });

    // The helicopter's own lights, written as three instances in the same form
    // as the city's (see city.ts): they move with the aircraft, never twinkle
    // (seed -1) and never stop. As in the original, the beam fades into the
    // haze and throws no visible spot on the ground.
    if (heli) {
      const aircraftLight = (
        slot: number,
        light: { rgb: readonly number[]; gain: number; spread: number },
        power: number,
        dx: number,
        dy: number,
      ): void => {
        const k = light.gain * power;
        this.dynamic.set(
          [
            heli.origin[0] + dx,
            heli.origin[2],
            heli.pos[1] + dy,
            -1,
            light.rgb[0]! * k,
            light.rgb[1]! * k,
            light.rgb[2]! * k,
            0,
            heli.velocity[0],
            heli.velocity[2],
            0,
            light.spread,
            FREE,
            FREE,
            0,
            0,
          ],
          slot * INSTANCE_FLOATS,
        );
      };
      aircraftLight(0, HELICOPTER.lamp, heli.lamp, 0, 0);
      aircraftLight(1, HELICOPTER.glare, heli.lamp, 0, 0);
      aircraftLight(2, HELICOPTER.beacon, heli.beacon, 2, 4);
      device.queue.writeBuffer(this.dynamicBuffer, 0, this.dynamic);
    }

    const encoder = device.createCommandEncoder();

    if (this.hasBuildings) {
      const { cityBuffer, cityCount } = this;
      this.facades.draw(encoder, this.bareGroup!, cam.aperture > 0, (pass, n) => {
        pass.setBindGroup(0, this.mirrors[n]!.group);
        pass.setPipeline(this.lightsPipeline);
        pass.setVertexBuffer(0, cityBuffer);
        pass.draw(4, cityCount);
      });
    }

    if (this.houses.any) this.houses.draw(encoder, this.bareGroup!);

    const scene = encoder.beginRenderPass({
      colorAttachments: [
        { view: this.sceneView, clearValue: [0, 0, 0, 1], loadOp: "clear", storeOp: "store" },
      ],
    });
    scene.setBindGroup(0, this.globalsGroup);
    scene.setPipeline(this.poolsPipeline);
    scene.setVertexBuffer(0, this.cityBuffer);
    scene.draw(4, this.cityCount);
    if (heli) {
      scene.setVertexBuffer(0, this.dynamicBuffer);
      scene.draw(4, DYNAMIC_INSTANCES);
      scene.setPipeline(this.beamPipeline);
      scene.draw(4);
    }
    if (this.hasBuildings) {
      scene.setPipeline(this.sheenPipeline);
      scene.setVertexBuffer(0, this.cityBuffer);
      scene.draw(4, this.cityCount);
      this.facades.lay(scene);
    }
    if (this.houses.any) this.houses.lay(scene);
    scene.setPipeline(this.lightsPipeline);
    scene.setVertexBuffer(0, this.cityBuffer);
    scene.draw(4, this.cityCount);
    if (heli) {
      scene.setVertexBuffer(0, this.dynamicBuffer);
      scene.draw(4, DYNAMIC_INSTANCES);
    }
    scene.end();

    const blit = (view: GPUTextureView, pipeline: GPURenderPipeline, group: GPUBindGroup): void => {
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view, clearValue: [0, 0, 0, 1], loadOp: "clear", storeOp: "store" }],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.draw(3);
      pass.end();
    };
    for (let i = 0; i < BLOOM_LEVELS; i++)
      blit(this.downViews[i]!, this.downPipeline, this.downGroups[i]!);
    for (let i = BLOOM_LEVELS - 2; i >= 0; i--)
      blit(this.upViews[i]!, this.upPipeline, this.upGroups[i]!);

    const final = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.context.getCurrentTexture().createView(),
          clearValue: [0, 0, 0, 1],
          loadOp: "clear",
          storeOp: "store",
        },
      ],
    });
    final.setPipeline(this.compositePipeline);
    final.setBindGroup(0, this.globalsGroup);
    final.setBindGroup(1, this.compositeGroup);
    final.draw(3);
    final.end();

    device.queue.submit([encoder.finish()]);
  }
}
