import type { City } from "@/city.ts";
import { FACADE, packBuildings } from "@/downtown.ts";
import { PERSON_FLOATS } from "@/shops.ts";
import carsSrc from "@/shaders/cars.wgsl?raw";
import commonSrc from "@/shaders/common.wgsl?raw";
import facadeSrc from "@/shaders/facade.wgsl?raw";
import lensSrc from "@/shaders/lens.wgsl?raw";
import peopleSrc from "@/shaders/people.wgsl?raw";
import shrinkSrc from "@/shaders/shrink.wgsl?raw";

const HDR: GPUTextureFormat = "rgba16float";
const DEPTH: GPUTextureFormat = "depth32float";
/** Five faces of a box (nobody sees the bottom), two triangles each. */
const BOX_VERTICES = 30;
/** Reduced copies kept of each layer, to blur from when it is out of focus. */
const COPIES = 5;

/** A texture with a view of each of its reduced copies, and one of all of them together. */
interface Layer {
  all: GPUTextureView;
  copies: GPUTextureView[];
  shrink: GPUBindGroup[];
}

/**
 * Draws the buildings. They are the only solid things in the picture, so they
 * go first, into images of their own: how far away they are, which the lamps
 * then read to know whether they are hidden, and the light of their windows,
 * which is put through the lens and added to the scene.
 *
 * Nothing here takes any memory until a take with buildings comes along.
 */
export class Facades {
  private readonly device: GPUDevice;
  private readonly boxPipeline: GPURenderPipeline;
  private readonly tankPipeline: GPURenderPipeline;
  private readonly lensPipeline: GPURenderPipeline;
  private readonly layPipeline: GPURenderPipeline;
  private readonly shrinkPipeline: GPURenderPipeline;
  private readonly carsPipeline: GPURenderPipeline;
  private readonly peoplePipeline: GPURenderPipeline;
  private readonly inputLayout: GPUBindGroupLayout;
  private readonly layersLayout: GPUBindGroupLayout;
  private readonly shrinkLayout: GPUBindGroupLayout;
  /** Blends between copies as well as within them. */
  private readonly sampler: GPUSampler;

  private buildings: GPUBuffer | null = null;
  private count = 0;
  /** Water tanks, which come after everything else in the list. */
  private tanks = 0;
  private people: GPUBuffer | null = null;
  private crowd = 0;
  private glow: GPUTexture | null = null;

  private width = 0;
  private height = 0;
  private textures: GPUTexture[] = [];
  private reflections: GPUTextureView[] = [];
  private front!: Layer;
  private rest!: Layer;
  private inputGroup: GPUBindGroup | null = null;
  private layersGroup!: GPUBindGroup;

  /** What the other passes read: distance to the buildings, and their light and cover as the lens draws them. */
  views: { depth: GPUTextureView; finished: GPUTextureView } | null = null;

  constructor(
    device: GPUDevice,
    globalsLayout: GPUBindGroupLayout,
    instanceLayout: GPUVertexBufferLayout,
    additive: GPUBlendState,
  ) {
    this.device = device;
    const textures = (count: number): GPUBindGroupLayout =>
      device.createBindGroupLayout({
        entries: Array.from({ length: count }, (_, binding) => ({
          binding,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          texture: {},
        })),
      });
    this.inputLayout = textures(3);
    this.layersLayout = textures(2);
    this.shrinkLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      ],
    });
    this.sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });

    const module = (label: string, code: string): GPUShaderModule =>
      device.createShaderModule({ label, code });
    const facade = module("facade", `${commonSrc}\n${facadeSrc}`);
    const boxPipeline = (label: string, entryPoint: string): GPURenderPipeline =>
      device.createRenderPipeline({
        label,
        layout: device.createPipelineLayout({
          bindGroupLayouts: [globalsLayout, this.inputLayout],
        }),
        vertex: { module: facade, entryPoint: "vs", buffers: [instanceLayout] },
        fragment: { module: facade, entryPoint, targets: [{ format: HDR }, { format: HDR }] },
        primitive: { topology: "triangle-list" },
        depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: "less" },
      });
    this.boxPipeline = boxPipeline("facade", "fs");
    // On its own because it leaves holes, which would stop the GPU skipping hidden walls.
    this.tankPipeline = boxPipeline("tanks", "tank");

    const lens = module("lens", `${commonSrc}\n${lensSrc}`);
    const lensLayout = device.createPipelineLayout({
      bindGroupLayouts: [globalsLayout, this.layersLayout],
    });
    this.lensPipeline = device.createRenderPipeline({
      label: "lens",
      layout: lensLayout,
      vertex: { module: lens, entryPoint: "vs" },
      fragment: { module: lens, entryPoint: "fs", targets: [{ format: HDR }] },
    });
    this.layPipeline = device.createRenderPipeline({
      label: "lay facades",
      layout: device.createPipelineLayout({ bindGroupLayouts: [globalsLayout] }),
      vertex: { module: lens, entryPoint: "vs" },
      fragment: { module: lens, entryPoint: "lay", targets: [{ format: HDR, blend: additive }] },
    });

    const over: GPUBlendComponent = { srcFactor: "one", dstFactor: "one-minus-src-alpha" };
    const solidPipeline = (label: string, code: string): GPURenderPipeline => {
      const made = module(label, `${commonSrc}\n${code}`);
      return device.createRenderPipeline({
        label,
        layout: device.createPipelineLayout({
          bindGroupLayouts: [globalsLayout, this.inputLayout],
        }),
        vertex: { module: made, entryPoint: "vs", buffers: [instanceLayout] },
        fragment: {
          module: made,
          entryPoint: "fs",
          // Unlike a light, a car or a person hides what is behind.
          targets: [{ format: HDR, blend: { color: over, alpha: over } }],
        },
        primitive: { topology: "triangle-strip" },
      });
    };
    this.carsPipeline = solidPipeline("cars", carsSrc);
    this.peoplePipeline = solidPipeline("people", peopleSrc);

    const shrink = module("shrink", shrinkSrc);
    this.shrinkPipeline = device.createRenderPipeline({
      label: "shrink",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.shrinkLayout] }),
      vertex: { module: shrink, entryPoint: "vs" },
      fragment: { module: shrink, entryPoint: "fs", targets: [{ format: HDR }] },
    });
  }

  /** Reflections are drawn at half size: broken up by the panes, they never look sharp anyway. */
  get reflectionSize(): { width: number; height: number } {
    return {
      width: Math.max(1, Math.round(this.width / 2)),
      height: Math.max(1, Math.round(this.height / 2)),
    };
  }

  setCity(city: City): void {
    const { device } = this;
    this.buildings?.destroy();
    this.glow?.destroy();
    this.buildings = null;
    this.glow = null;
    this.people?.destroy();
    this.people = null;
    this.crowd = city.people.length / PERSON_FLOATS;
    this.count = city.buildings.length;
    this.tanks = city.buildings.filter((b) => b.facade === FACADE.tank).length;
    if (!city.glow || this.count === 0) return;

    const boxes = packBuildings(city.buildings);
    this.buildings = device.createBuffer({
      label: "buildings",
      size: boxes.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.buildings, 0, boxes);
    if (this.crowd > 0) {
      this.people = device.createBuffer({
        label: "people",
        size: city.people.byteLength,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(this.people, 0, city.people);
    }

    const { data, width, height } = city.glow;
    this.glow = device.createTexture({
      label: "street light",
      size: [width, height],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture: this.glow }, data, { bytesPerRow: width * 4 }, [
      width,
      height,
    ]);
    this.bindInput();
  }

  resize(width: number, height: number): void {
    if (width === 0 || (width === this.width && height === this.height)) return;
    this.width = width;
    this.height = height;
    for (const t of this.textures) t.destroy();
    this.textures = [];

    const texture = (
      label: string,
      format: GPUTextureFormat,
      w: number,
      h: number,
      mipLevelCount = 1,
    ): GPUTexture => {
      const made = this.device.createTexture({
        label,
        size: [w, h],
        format,
        mipLevelCount,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      this.textures.push(made);
      return made;
    };
    const copies = Math.min(
      COPIES,
      1 + Math.floor(Math.log2(Math.max(1, Math.min(width, height)))),
    );
    const layer = (label: string): Layer => {
      const made = texture(label, HDR, width, height, copies);
      const views = Array.from({ length: copies }, (_, n) =>
        made.createView({ baseMipLevel: n, mipLevelCount: 1 }),
      );
      const shrink = views.slice(0, -1).map((view) =>
        this.device.createBindGroup({
          layout: this.shrinkLayout,
          entries: [
            { binding: 0, resource: this.sampler },
            { binding: 1, resource: view },
          ],
        }),
      );
      return { all: made.createView(), copies: views, shrink };
    };

    this.front = layer("tower in front");
    this.rest = layer("other buildings");
    this.views = {
      depth: texture("building depth", DEPTH, width, height).createView(),
      finished: texture("buildings through the lens", HDR, width, height).createView(),
    };
    const size = this.reflectionSize;
    this.reflections = ["side", "south"].map((name) =>
      texture(`reflected in the ${name} wall`, HDR, size.width, size.height).createView(),
    );
    this.layersGroup = this.device.createBindGroup({
      layout: this.layersLayout,
      entries: [
        { binding: 0, resource: this.front.all },
        { binding: 1, resource: this.rest.all },
      ],
    });
    this.bindInput();
  }

  private bindInput(): void {
    if (!this.glow || this.reflections.length === 0) return;
    this.inputGroup = this.device.createBindGroup({
      layout: this.inputLayout,
      entries: [
        { binding: 0, resource: this.reflections[0]! },
        { binding: 1, resource: this.reflections[1]! },
        { binding: 2, resource: this.glow.createView() },
      ],
    });
  }

  /**
   * Draw everything up to the finished layer. `reflect` draws the lamps as seen
   * in one of the tower's two visible walls. `defocus` says the lens may be off
   * the buildings, so their layers need the copies that wide blurs are taken from.
   */
  draw(
    encoder: GPUCommandEncoder,
    globals: GPUBindGroup,
    defocus: boolean,
    reflect: (pass: GPURenderPassEncoder, wall: number) => void,
  ): void {
    if (!this.views || !this.buildings || !this.inputGroup) return;
    const onto = (view: GPUTextureView, alpha = 0): GPURenderPassColorAttachment => ({
      view,
      clearValue: [0, 0, 0, alpha],
      loadOp: "clear",
      storeOp: "store",
    });

    this.reflections.forEach((view, wall) => {
      const pass = encoder.beginRenderPass({ colorAttachments: [onto(view, 1)] });
      reflect(pass, wall);
      pass.end();
    });

    const boxes = encoder.beginRenderPass({
      colorAttachments: [onto(this.front.copies[0]!), onto(this.rest.copies[0]!)],
      depthStencilAttachment: {
        view: this.views.depth,
        depthClearValue: 1,
        depthLoadOp: "clear",
        depthStoreOp: "store",
      },
    });
    boxes.setPipeline(this.boxPipeline);
    boxes.setBindGroup(0, globals);
    boxes.setBindGroup(1, this.inputGroup);
    boxes.setVertexBuffer(0, this.buildings);
    const { count, tanks } = this;
    boxes.draw(BOX_VERTICES, count - tanks);
    if (tanks > 0) {
      boxes.setPipeline(this.tankPipeline);
      boxes.draw(BOX_VERTICES, tanks, 0, count - tanks);
    }
    boxes.end();

    if (defocus) {
      for (const { copies, shrink } of [this.front, this.rest]) {
        shrink.forEach((group, n) => {
          const pass = encoder.beginRenderPass({ colorAttachments: [onto(copies[n + 1]!)] });
          pass.setPipeline(this.shrinkPipeline);
          pass.setBindGroup(0, group);
          pass.draw(3);
          pass.end();
        });
      }
    }

    const lens = encoder.beginRenderPass({ colorAttachments: [onto(this.views.finished)] });
    lens.setPipeline(this.lensPipeline);
    lens.setBindGroup(0, globals);
    lens.setBindGroup(1, this.layersGroup);
    lens.draw(3);
    lens.end();
  }

  /**
   * Add the bodies of nearby cars, then the buildings' light, then the people in front of them.
   * Expects the shared bind group and the city's lights to be set already.
   */
  lay(scene: GPURenderPassEncoder, lights: number): void {
    scene.setBindGroup(1, this.inputGroup);
    scene.setPipeline(this.carsPipeline);
    scene.draw(4, lights);
    scene.setPipeline(this.layPipeline);
    scene.draw(3);
    if (this.people) {
      scene.setPipeline(this.peoplePipeline);
      scene.setVertexBuffer(0, this.people);
      scene.draw(4, this.crowd);
    }
  }
}
