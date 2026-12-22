import { HOUSE_FLOATS } from "@/houses.ts";
import commonSrc from "@/shaders/common.wgsl?raw";
import housesSrc from "@/shaders/houses.wgsl?raw";

const HDR: GPUTextureFormat = "rgba16float";
const DEPTH: GPUTextureFormat = "depth32float";
/** Four walls and a roof, two triangles each. */
const BOX_VERTICES = 30;

/**
 * Draws the flight's low buildings, before anything else, into images of their
 * own: their distance, which the lamps read to know whether they are hidden,
 * and their light and cover, which is added to the scene. Takes no memory
 * until there are some to draw.
 */
export class HousesPass {
  private readonly device: GPUDevice;
  private readonly boxes: GPURenderPipeline;
  private readonly soften: GPURenderPipeline;
  private readonly laid: GPURenderPipeline;
  private readonly rawLayout: GPUBindGroupLayout;

  private buffer: GPUBuffer | null = null;
  private count = 0;
  private width = 0;
  private height = 0;
  private textures: GPUTexture[] = [];
  private raw!: GPUTextureView;
  private rawGroup!: GPUBindGroup;

  /** What the other passes read, in the same form as the tower's buildings. */
  views: { depth: GPUTextureView; finished: GPUTextureView } | null = null;

  constructor(
    device: GPUDevice,
    globalsLayout: GPUBindGroupLayout,
    instanceLayout: GPUVertexBufferLayout,
    additive: GPUBlendState,
  ) {
    this.device = device;
    this.rawLayout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} }],
    });
    const module = device.createShaderModule({
      label: "houses",
      code: `${commonSrc}\n${housesSrc}`,
    });
    const alone = device.createPipelineLayout({ bindGroupLayouts: [globalsLayout] });
    this.boxes = device.createRenderPipeline({
      label: "houses",
      layout: alone,
      vertex: { module, entryPoint: "vs", buffers: [instanceLayout] },
      fragment: { module, entryPoint: "fs", targets: [{ format: HDR }] },
      primitive: { topology: "triangle-list" },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: "less" },
    });
    this.soften = device.createRenderPipeline({
      label: "soften houses",
      layout: device.createPipelineLayout({ bindGroupLayouts: [globalsLayout, this.rawLayout] }),
      vertex: { module, entryPoint: "whole" },
      fragment: { module, entryPoint: "soften", targets: [{ format: HDR }] },
    });
    this.laid = device.createRenderPipeline({
      label: "lay houses",
      layout: alone,
      vertex: { module, entryPoint: "whole" },
      fragment: { module, entryPoint: "lay", targets: [{ format: HDR, blend: additive }] },
    });
  }

  get any(): boolean {
    return this.count > 0;
  }

  setHouses(houses: Float32Array<ArrayBuffer>): void {
    this.buffer?.destroy();
    this.buffer = null;
    this.count = houses.length / HOUSE_FLOATS;
    if (this.count === 0) return;
    this.buffer = this.device.createBuffer({
      label: "houses",
      size: houses.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(this.buffer, 0, houses);
  }

  resize(width: number, height: number): void {
    if (width === 0 || (width === this.width && height === this.height)) return;
    this.width = width;
    this.height = height;
    for (const t of this.textures) t.destroy();
    this.textures = [];
    const view = (label: string, format: GPUTextureFormat): GPUTextureView => {
      const made = this.device.createTexture({
        label,
        size: [width, height],
        format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      this.textures.push(made);
      return made.createView();
    };
    this.raw = view("houses", HDR);
    this.views = { depth: view("house depth", DEPTH), finished: view("houses softened", HDR) };
    this.rawGroup = this.device.createBindGroup({
      layout: this.rawLayout,
      entries: [{ binding: 0, resource: this.raw }],
    });
  }

  draw(encoder: GPUCommandEncoder, globals: GPUBindGroup): void {
    if (!this.views || !this.buffer) return;
    const onto = (view: GPUTextureView): GPURenderPassColorAttachment => ({
      view,
      clearValue: [0, 0, 0, 0],
      loadOp: "clear",
      storeOp: "store",
    });
    const boxes = encoder.beginRenderPass({
      colorAttachments: [onto(this.raw)],
      depthStencilAttachment: {
        view: this.views.depth,
        depthClearValue: 1,
        depthLoadOp: "clear",
        depthStoreOp: "store",
      },
    });
    boxes.setPipeline(this.boxes);
    boxes.setBindGroup(0, globals);
    boxes.setVertexBuffer(0, this.buffer);
    boxes.draw(BOX_VERTICES, this.count);
    boxes.end();

    const soften = encoder.beginRenderPass({ colorAttachments: [onto(this.views.finished)] });
    soften.setPipeline(this.soften);
    soften.setBindGroup(0, globals);
    soften.setBindGroup(1, this.rawGroup);
    soften.draw(3);
    soften.end();
  }

  lay(scene: GPURenderPassEncoder): void {
    scene.setPipeline(this.laid);
    scene.draw(3);
  }
}
