export interface GpuContext {
  device: GPUDevice;
  context: GPUCanvasContext;
  format: GPUTextureFormat;
  /** True when the canvas can show values brighter than ordinary white on an HDR screen. */
  extended: boolean;
}

export async function initWebGPU(canvas: HTMLCanvasElement): Promise<GpuContext> {
  if (!navigator.gpu) {
    throw new Error("WebGPU is not supported in this browser.");
  }

  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) {
    throw new Error("No appropriate GPUAdapter found.");
  }

  const device = await adapter.requestDevice();
  device.lost.then((info) => {
    console.error(`WebGPU device lost: ${info.message}`);
  });

  const context = canvas.getContext("webgpu");
  if (!context) {
    throw new Error("Failed to get a WebGPU canvas context.");
  }

  // Ask for a floating-point canvas that passes values above 1.0 through to an
  // HDR screen. Browsers without it ignore the request, so check what stuck.
  let format: GPUTextureFormat = "rgba16float";
  context.configure({ device, format, alphaMode: "opaque", toneMapping: { mode: "extended" } });
  const extended = context.getConfiguration?.()?.toneMapping?.mode === "extended";
  if (!extended) {
    format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ device, format, alphaMode: "opaque" });
  }

  return { device, context, format, extended };
}
