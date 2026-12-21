import { type City, FREE, INSTANCE_FLOATS } from "@/city.ts";
import type { GpuContext } from "@/gpu.ts";
import { multiply, perspective, viewFromBasis } from "@/math.ts";
import { FOV_Y, SHUTTER, type Take, cameraAt, helicopterAt } from "@/shot.ts";
import beamSrc from "@/shaders/beam.wgsl?raw";
import commonSrc from "@/shaders/common.wgsl?raw";
import compositeSrc from "@/shaders/composite.wgsl?raw";
import lightsSrc from "@/shaders/lights.wgsl?raw";
import poolsSrc from "@/shaders/pools.wgsl?raw";
import postSrc from "@/shaders/post.wgsl?raw";

const HDR: GPUTextureFormat = "rgba16float";
const BLOOM_LEVELS = 6;
const GLOBALS_FLOATS = 88;
const INSTANCE_BYTES = INSTANCE_FLOATS * 4;
const DYNAMIC_INSTANCES = 3;

/** The look, in one place. Distances in metres, sizes in pixels of a 1040-line frame. */
const LOOK = {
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
};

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
  private globalsGroup!: GPUBindGroup;

  private cityBuffer: GPUBuffer | null = null;
  private cityCount = 0;
  private streetTexture: GPUTexture | null = null;
  private readonly dynamic = new Float32Array(DYNAMIC_INSTANCES * INSTANCE_FLOATS);
  private readonly dynamicBuffer: GPUBuffer;

  private readonly lightsPipeline: GPURenderPipeline;
  private readonly poolsPipeline: GPURenderPipeline;
  private readonly beamPipeline: GPURenderPipeline;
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
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      ],
    });
    this.globalsLayout = globalsLayout;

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

    const instanceLayout: GPUVertexBufferLayout = {
      arrayStride: INSTANCE_BYTES,
      stepMode: "instance",
      attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x4" },
        { shaderLocation: 1, offset: 16, format: "float32x4" },
        { shaderLocation: 2, offset: 32, format: "float32x4" },
        { shaderLocation: 3, offset: 48, format: "float32x4" },
      ],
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
    this.globalsGroup = device.createBindGroup({
      layout: this.globalsLayout,
      entries: [
        { binding: 0, resource: { buffer: this.globalsBuffer } },
        { binding: 1, resource: this.sampler },
        { binding: 2, resource: this.streetTexture.createView() },
      ],
    });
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
  }

  /**
   * Expose one film frame: `t` seconds into `take`. `filmFrame` counts up
   * forever and keeps grain and weave from repeating; `fade` is 0 for black, 1 for full picture.
   */
  render(take: Take, t: number, filmFrame: number, fade: number): void {
    if (this.width === 0 || !this.cityBuffer) return;
    const { device, width, height } = this;
    const t0 = t - SHUTTER;

    const cam = cameraAt(take, t);
    const prev = cameraAt(take, t0);
    const aspect = width / height;
    const proj = perspective(FOV_Y, aspect, 10, 200000);
    const viewProj = multiply(proj, viewFromBasis(cam.pos, cam.right, cam.up, cam.fwd));
    const prevViewProj = multiply(proj, viewFromBasis(prev.pos, prev.right, prev.up, prev.fwd));
    const tanHalf = Math.tan(FOV_Y / 2);
    const heli = helicopterAt(take, t);

    const u = this.globals;
    u.set(viewProj, 0);
    u.set(prevViewProj, 16);
    u.set([cam.pos[0], cam.pos[1], cam.pos[2], t], 32);
    u.set([prev.pos[0], prev.pos[1], prev.pos[2], t0], 36);
    u.set([width, height, height / 1040, filmFrame], 40);
    u.set([height / 2 / tanHalf, LOOK.sigma, LOOK.falloff, LOOK.referenceDistance], 44);
    u.set([1 / LOOK.haze[0]!, 1 / LOOK.haze[1]!, 1 / LOOK.haze[2]!, LOOK.pools], 48);
    u.set([cam.right[0], cam.right[1], cam.right[2], tanHalf], 52);
    u.set([cam.up[0], cam.up[1], cam.up[2], aspect], 56);
    u.set([cam.fwd[0], cam.fwd[1], cam.fwd[2], fade], 60);
    u.set(
      [
        (hash01(filmFrame, 1) - 0.5) * 2 * LOOK.weave + 0.35 * Math.sin(filmFrame * 0.11),
        (hash01(filmFrame, 2) - 0.5) * 2 * LOOK.weave + 0.35 * Math.sin(filmFrame * 0.073 + 1),
        LOOK.exposure * (1 + (hash01(filmFrame, 3) - 0.5) * 2 * LOOK.flicker),
        LOOK.grain,
      ],
      64,
    );
    const { beam } = HELICOPTER;
    u.set([heli.pos[0], heli.pos[1], heli.pos[2], beam.radiusAtLamp], 68);
    u.set([heli.spot[0], heli.spot[1], heli.spot[2], beam.radiusAtGround], 72);
    u.set([beam.rgb[0] * heli.lamp, beam.rgb[1] * heli.lamp, beam.rgb[2] * heli.lamp, 0], 76);
    u.set([this.hdr ? LOOK.hdrPeak : 1, 0, 0, 0], 80);
    device.queue.writeBuffer(this.globalsBuffer, 0, u);

    // The helicopter's own lights, written as three instances in the same form
    // as the city's (see city.ts): they move with the aircraft, never twinkle
    // (seed -1) and never stop. As in the original, the beam fades into the
    // haze and throws no visible spot on the ground.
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

    const encoder = device.createCommandEncoder();

    const scene = encoder.beginRenderPass({
      colorAttachments: [
        { view: this.sceneView, clearValue: [0, 0, 0, 1], loadOp: "clear", storeOp: "store" },
      ],
    });
    scene.setBindGroup(0, this.globalsGroup);
    scene.setPipeline(this.poolsPipeline);
    scene.setVertexBuffer(0, this.cityBuffer);
    scene.draw(4, this.cityCount);
    scene.setVertexBuffer(0, this.dynamicBuffer);
    scene.draw(4, DYNAMIC_INSTANCES);
    scene.setPipeline(this.beamPipeline);
    scene.draw(4);
    scene.setPipeline(this.lightsPipeline);
    scene.setVertexBuffer(0, this.cityBuffer);
    scene.draw(4, this.cityCount);
    scene.setVertexBuffer(0, this.dynamicBuffer);
    scene.draw(4, DYNAMIC_INSTANCES);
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
