import type { ReadbackImage, ReadbackRegion } from "../../../domain/types/backend.ts";

/**
 * T1869b — AN OUTPUT READ BACK AS A SMALL TILE: the device half of `readOutput`'s `tile`.
 *
 * `readOutput` moves the whole texture across the bus (16 MiB for 1080p half-float), which
 * is the stall §V7 keeps out of a playing session. A tile is the same picture box-averaged
 * ON THE GPU to at most `maxEdge` pixels on its long side, and only the tile is copied out:
 * 128 × 72 half-float texels are 74 KiB. One fragment pass reads every source texel of the
 * region once; nothing else is drawn, and nothing is read back until the copy below.
 *
 * Each tile texel is the mean of the source texels it covers, with the same box
 * `resizePlane` uses on the CPU (`floor(i * source / tile)` to the next one, never empty).
 * The mean is taken in LINEAR light: a texture whose stored values are display-encoded and
 * whose format does not decode on load is decoded per texel first (`linearize`). The result
 * is always `rgba16float`, linear, so it holds an over-range float output as it is; a mean
 * is rounded to a 16-bit float.
 */

const BUFFER_MAP_READ = 0x0001;
const BUFFER_COPY_DST = 0x0008;
const BUFFER_UNIFORM = 0x0040;
const TEXTURE_COPY_SRC = 0x01;
const TEXTURE_RENDER_ATTACHMENT = 0x10;
const MAP_MODE_READ = 0x0001;

const TILE_FORMAT = "rgba16float";
const TILE_BYTES_PER_PIXEL = 8;

const SHADER = `struct Shape {
  origin: vec2u,
  size: vec2u,
  tile: vec2u,
  linearize: u32,
  pad: u32,
};
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<uniform> shape: Shape;

@vertex
fn vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let corner = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return vec4f(corner * 2.0 - 1.0, 0.0, 1.0);
}

fn decode(value: f32) -> f32 {
  if (value <= 0.04045) {
    return value / 12.92;
  }
  return pow((value + 0.055) / 1.055, 2.4);
}

@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let at = vec2u(position.xy);
  let low = shape.origin + (at * shape.size) / shape.tile;
  let high = max(low + vec2u(1u, 1u), shape.origin + ((at + vec2u(1u, 1u)) * shape.size) / shape.tile);
  var sum = vec4f(0.0);
  for (var y = low.y; y < high.y; y = y + 1u) {
    for (var x = low.x; x < high.x; x = x + 1u) {
      var texel = textureLoad(source, vec2u(x, y), 0);
      if (shape.linearize == 1u) {
        // Alpha is never encoded.
        texel = vec4f(decode(texel.r), decode(texel.g), decode(texel.b), texel.a);
      }
      sum = sum + texel;
    }
  }
  return sum / f32((high.x - low.x) * (high.y - low.y));
}
`;

/** The tile a region of `width × height` box-averages to: long side at most `maxEdge`, never upscaled. */
export function tileSizeFor(width: number, height: number, maxEdge: number): readonly [number, number] {
  const long = Math.max(width, height);
  const edge = Math.max(1, Math.trunc(maxEdge));
  if (long <= edge) return [width, height];
  const scale = edge / long;
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
}

export interface OutputTileRequest {
  /** The source rectangle, in pixels, already clamped to the texture. */
  readonly region: ReadbackRegion;
  readonly maxEdge: number;
  /** Decode the sRGB curve per texel before averaging (stored display values, no `-srgb` format). */
  readonly linearize: boolean;
}

export interface OutputTileReader {
  read(texture: GPUTexture, request: OutputTileRequest): Promise<ReadbackImage>;
  dispose(): void;
}

/** One tile reader per device. The pipeline is built on the first read and kept. */
export function createOutputTileReader(device: GPUDevice): OutputTileReader {
  let pipeline: GPURenderPipeline | null = null;
  let tile: { readonly texture: GPUTexture; readonly width: number; readonly height: number } | null = null;
  const uniform = device.createBuffer({ label: "output tile: shape", size: 32, usage: BUFFER_UNIFORM | BUFFER_COPY_DST });
  let disposed = false;

  const pipelineOf = (): GPURenderPipeline => {
    if (pipeline !== null) return pipeline;
    const module = device.createShaderModule({ label: "output tile", code: SHADER });
    pipeline = device.createRenderPipeline({
      label: "output tile",
      layout: "auto",
      vertex: { module, entryPoint: "vs" },
      fragment: { module, entryPoint: "fs", targets: [{ format: TILE_FORMAT }] },
      primitive: { topology: "triangle-list" },
    });
    return pipeline;
  };

  const tileOf = (width: number, height: number): GPUTexture => {
    if (tile !== null && tile.width === width && tile.height === height) return tile.texture;
    tile?.texture.destroy();
    const texture = device.createTexture({
      label: "output tile",
      size: [width, height],
      format: TILE_FORMAT,
      usage: TEXTURE_RENDER_ATTACHMENT | TEXTURE_COPY_SRC,
    });
    tile = { texture, width, height };
    return texture;
  };

  return {
    async read(texture, request) {
      if (disposed) throw new Error("output tile: read() after dispose().");
      const { region } = request;
      if (region.width < 1 || region.height < 1) {
        throw new Error(`output tile: a ${region.width}×${region.height} region holds no pixel to average.`);
      }
      const [width, height] = tileSizeFor(region.width, region.height, request.maxEdge);
      // A pass that fails validation draws nothing, and a tile of zeros reads as a black
      // picture. The scope turns that into a thrown reason (§V288).
      device.pushErrorScope("validation");
      let scoped = true;
      const target = tileOf(width, height);
      const active = pipelineOf();
      device.queue.writeBuffer(
        uniform,
        0,
        Uint32Array.from([region.x, region.y, region.width, region.height, width, height, request.linearize ? 1 : 0, 0]),
      );
      const bindings = device.createBindGroup({
        layout: active.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: texture.createView() },
          { binding: 1, resource: { buffer: uniform } },
        ],
      });
      const rowBytes = Math.ceil((width * TILE_BYTES_PER_PIXEL) / 256) * 256;
      // Its own staging buffer, so two reads in flight never share a mapping.
      const staging = device.createBuffer({
        label: "output tile: readback",
        size: rowBytes * height,
        usage: BUFFER_MAP_READ | BUFFER_COPY_DST,
      });
      try {
        const encoder = device.createCommandEncoder({ label: "output tile" });
        const pass = encoder.beginRenderPass({
          label: "output tile",
          colorAttachments: [{ view: target.createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }],
        });
        pass.setPipeline(active);
        pass.setBindGroup(0, bindings);
        pass.draw(3);
        pass.end();
        encoder.copyTextureToBuffer({ texture: target }, { buffer: staging, bytesPerRow: rowBytes, rowsPerImage: height }, [width, height]);
        // Queue order puts this after the frame that drew the output and before the next one.
        device.queue.submit([encoder.finish()]);
        scoped = false;
        const invalid = await device.popErrorScope();
        if (invalid !== null) throw new Error(`output tile: the GPU refused the tile pass (${invalid.message}).`);
        await staging.mapAsync(MAP_MODE_READ);
        const mapped = new Uint8Array(staging.getMappedRange());
        const tight = width * TILE_BYTES_PER_PIXEL;
        const bytes = new Uint8Array(tight * height);
        for (let row = 0; row < height; row += 1) {
          bytes.set(mapped.subarray(row * rowBytes, row * rowBytes + tight), row * tight);
        }
        staging.unmap();
        return { width, height, format: TILE_FORMAT, rowStride: tight, bytes };
      } finally {
        // Thrown before the submit: the scope is still open and must not swallow a later error.
        if (scoped) void device.popErrorScope().catch(() => null);
        staging.destroy();
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      tile?.texture.destroy();
      tile = null;
      uniform.destroy();
    },
  };
}
