import { compute, draw, effect, pingPong, pingPongStorage, sampler, storage, target, uniforms } from "vgpu";
import type { Compute, Draw, Effect, Gpu, PingPongStorage, PingPongTargets, SharedUniforms, StorageBuffer, Target, Texture } from "vgpu";
import type { RuntimeDiagnostic } from "../../../domain/types/diagnostics.ts";
import { BackendDiagnosticCode, backendDiagnostic, describeError } from "../diagnostics.ts";
import type { BuildStats } from "../backend-types.ts";
import type { FrameGuard } from "../frame-guard.ts";
import { preparedPassShader } from "./prepared-shader.ts";
import type { WarmEffectSource } from "./warm-effects.ts";
import type {
  BufferBindingDescriptor,
  DrawPassDescriptor,
  EffectPassDescriptor,
  PassDescriptor,
  ResourceDescriptor,
  TextureBindingDescriptor,
  UniformValues,
} from "../plan.ts";
import { initialSharedUniforms, type SharedUniformValues } from "../shared-uniforms.ts";

/**
 * A draw pass's pipeline state as vgpu's `draw` takes it: everything but the shader, the set
 * and the label. One function, so the build and the warm-up (`prime-passes.ts`) ask the
 * device for the same pipeline.
 */
export function drawStateOf(pass: DrawPassDescriptor) {
  return {
    // Topology rides on a minimal geometry descriptor — vgpu has no top-level
    // topology option; a buffer-less GeometryLike carries it for vertex-pulling
    // draws (positions come from storage buffers, not vertex buffers).
    geometry: { topology: pass.topology, vertexCount: pass.vertexCount ?? 6 },
    ...(typeof pass.instances === "number" ? { instances: pass.instances } : {}),
    ...(pass.blend === undefined ? {} : { blend: pass.blend }),
    /* T917: additive light draws stop writing depth; they still test against it. */
    ...(pass.depthWrite === false || pass.depthEqual === true
      ? { depth: { ...(pass.depthWrite === false ? { write: false } : {}), ...(pass.depthEqual === true ? { compare: "equal" as const } : {}) } }
      : {}),
  };
}

/**
 * Builds every GPU object a plan needs — targets, ping-pong pairs, samplers, uniform
 * buffers, effects and their pipelines — before any frame is opened (§V8).
 *
 * All of it is owned by the `Gpu`, so `gpu.dispose()` (which is what a device rebuild does)
 * releases the lot; there is no per-resource teardown to get wrong.
 */

/**
 * An `externalTexture` resource, live (T229, §V135). The texture is GPU-allocated here;
 * its CONTENTS arrive from the media source registered under `sourceId`, uploaded by
 * the backend when — and only when — the source's frameId advances (§V136).
 */
export interface ExternalTextureEntry {
  readonly texture: Texture;
  readonly sourceId: string;
  readonly size: readonly [number, number];
  readonly format: string;
  /** Mutable: the frameId last uploaded, so an unchanged frame uploads nothing (§V136). */
  lastFrameId: number | undefined;
  /** Registration lifetime, without retaining the producer or its frame payload. */
  lastSourceToken?: object;
}

/**
 * T1353b — a plain storage buffer whose BYTES come from a registered source (a decoded
 * mesh). The buffer itself lives in `buffers` like any other; this is only the upload
 * cursor, with the same meaning `ExternalTextureEntry.lastFrameId` has (§V136).
 */
export interface ExternalBufferEntry {
  readonly sourceId: string;
  /** Mutable: the frameId last written, so an unchanged frame writes nothing. */
  lastFrameId: number | undefined;
  /** Registration lifetime, without retaining the producer or its payload. */
  lastSourceToken?: object;
}

/**
 * N textures, one written per frame, older ones readable by tap (T237, §V226).
 *
 * `pingPong` with a bigger modulus: `head` is the slice this frame writes, `rotate()`
 * advances it, and `tap(n)` is the slice written n frames ago. Nothing is copied — the
 * rotation is an integer, which is the entire argument for the kind existing (§V227).
 *
 * `written` is what makes §V229 work: before the ring has filled, a tap deeper than the
 * history clamps to the OLDEST slice rather than reading a never-written texture. Black
 * there would flash on every reset and would differ between a live session and a headless
 * render that started at frame 0 — the class of bug that only shows up in parity runs.
 */
export interface RingTargets {
  readonly frames: number;
  /** The single write target — producers render into it every frame (T321). */
  current(): Target;
  /** Raw single-layer view of the frame written `n` ago, clamped to the oldest (§V229). */
  tapView(n: number): GPUTextureView;
  /** Raw 2d-array view of the whole history — the slit-scan binding (T321). */
  arrayView(): GPUTextureView;
  /** Layer index of the MOST RECENT frame — the per-frame uniform array readers need. */
  latestLayer(): number;
  /** Frames actually recorded, capped at `frames` (§V229). */
  writtenCount(): number;
  /**
   * Marks rotation due. The plan's swap pass calls this DURING encode; the actual
   * copy happens at the next frame entry via `flush()`, after the frame that wrote
   * the target has been submitted — copying mid-encode would archive LAST frame.
   */
  rotate(): void;
  /** Performs a pending rotation: copy write target → layer[head], advance. OUTSIDE any open frame. */
  flush(): void;
  /** Zeroes every history layer from the (cleared) write target and resets the counters. */
  resetHistory(): void;
  dispose(): void;
}

/**
 * Allocates a ring (T237, restorage by T321): ONE ordinary write target — producers
 * render into it exactly as before — plus ONE `texture_2d_array` of N layers holding
 * the history. `rotate()` marks; `flush()` (next frame entry, after the writing frame
 * submitted) copies the target into layer[head] and advances.
 *
 * BOTH consumers come off the same storage: a fixed tap binds a single-layer view
 * (`dimension: "2d"`), which IS an ordinary `texture_2d` at the WGSL level — T237's
 * shaders unchanged — and per-pixel time (slit-scan) binds the whole-array view. The
 * per-frame price is one full-frame copy PER RING (§V228: five Cache nodes is five
 * copies a frame; the node states this beside its byte arithmetic).
 *
 * The array texture is raw-device (§V3's sanctioned reach-through — vgpu's target()
 * owns its own texture and cannot wrap layers); the views are created ONCE and reused,
 * so binding identity stays stable for the bind-group cache and nothing allocates in
 * the frame loop (§V8: flush encodes a copy, allocates nothing).
 */
function createRing(
  gpu: Gpu,
  size: readonly [number, number],
  format: GPUTextureFormat,
  frames: number,
  label: string,
): RingTargets {
  const count = Math.max(2, Math.floor(frames));
  const raw = gpu.gpu;
  const writeTarget = target(gpu, { size, format, label: `${label} [write]` });
  // Literal usage bits with a global fallback: the mock host has no GPUTextureUsage
  // global, and the values are spec constants (TEXTURE_BINDING = 4, COPY_DST = 2).
  const usage =
    (globalThis as { GPUTextureUsage?: { TEXTURE_BINDING: number; COPY_DST: number } }).GPUTextureUsage ??
    { TEXTURE_BINDING: 4, COPY_DST: 2 };
  const history = raw.createTexture({
    size: { width: size[0], height: size[1], depthOrArrayLayers: count },
    format,
    usage: usage.TEXTURE_BINDING | usage.COPY_DST,
    label: `${label} [history]`,
  });
  const layerViews = Array.from({ length: count }, (_, index) =>
    history.createView({
      dimension: "2d",
      baseArrayLayer: index,
      arrayLayerCount: 1,
      label: `${label} [layer ${index}]`,
    }),
  );
  const wholeView = history.createView({ dimension: "2d-array", label: `${label} [array]` });
  /** Next layer to write. `latest` = (head - 1) mod count once anything is written. */
  let head = 0;
  /** How many layers hold a frame. Caps at count; only ever grows (§V229). */
  let written = 0;
  let pendingRotate = false;

  const copyInto = (layer: number): void => {
    const encoder = raw.createCommandEncoder({ label: `${label} rotate` });
    encoder.copyTextureToTexture(
      { texture: writeTarget.color.gpu },
      { texture: history, origin: { x: 0, y: 0, z: layer } },
      { width: size[0], height: size[1], depthOrArrayLayers: 1 },
    );
    raw.queue.submit([encoder.finish()]);
  };

  return {
    frames: count,
    current() {
      return writeTarget;
    },
    tapView(n) {
      // §V229: before the ring has filled, the deepest available layer stands in for
      // a deeper tap — never a layer nobody has written.
      const back = Math.min(Math.max(1, Math.floor(n)), Math.max(written, 1));
      const latest = (head - 1 + count) % count;
      return layerViews[(latest - (back - 1) + count * 2) % count] as GPUTextureView;
    },
    arrayView() {
      return wholeView;
    },
    latestLayer() {
      return (head - 1 + count) % count;
    },
    writtenCount() {
      return written;
    },
    rotate() {
      pendingRotate = true;
    },
    flush() {
      if (!pendingRotate) return;
      pendingRotate = false;
      copyInto(head);
      written = Math.min(written + 1, count);
      head = (head + 1) % count;
    },
    resetHistory() {
      // The caller cleared the write target; archive that zero frame into every layer.
      for (let layer = 0; layer < count; layer += 1) copyInto(layer);
      head = 0;
      written = 0;
      pendingRotate = false;
    },
    dispose() {
      history.destroy();
    },
  };
}

/**
 * A LAYERED TARGET, live (T1623b slice 4): one array texture, a render target a layer, one
 * `2d-array` view to bind, and at most one depth buffer shared by the layers.
 */
export interface LayeredTargets {
  readonly layers: number;
  /** What a draw into layer `index` renders into: a target as vgpu's passes take one. */
  layer(index: number): Target;
  /** Every layer, as the `texture_2d_array` a shader binds. */
  arrayView(): GPUTextureView;
  /** One layer's own view: what a `layer` binding reads as `texture_2d`, and what a clear that goes round vgpu attaches (the boundary rite). */
  layerView(index: number): GPUTextureView;
  dispose(): void;
}

/**
 * Allocates a layered target. The array texture and the depth buffer are raw-device (§V3's
 * sanctioned reach-through, as the ring's history is: vgpu's `target()` owns a texture of
 * one layer and cannot wrap one of many). Every view is created ONCE, so what a pass
 * attaches and what a shader binds keep their identity and nothing allocates in the frame
 * loop (§V8).
 *
 * A layer is handed to vgpu as a TARGET: `Frame.pass` and a draw's pipeline ask a target for
 * its render pass descriptor, its attachment formats, its sample count and its size, and
 * for nothing else (read off vgpu 0.6.0's `frame.js`, `draw.js` and `pipeline-store.js`), so
 * an object that answers those is one. The descriptor is `OffscreenTarget`'s own, attachment
 * for attachment (`target-utils.js`): load on preserve, clear otherwise, always store.
 */
function createLayeredTarget(
  gpu: Gpu,
  size: readonly [number, number],
  format: GPUTextureFormat,
  layers: number,
  depth: boolean,
  label: string,
): LayeredTargets {
  const count = Math.max(1, Math.floor(layers));
  const raw = gpu.gpu;
  // Literal usage bits with a global fallback, as the ring's: the mock host has no
  // GPUTextureUsage global (COPY_SRC = 1, TEXTURE_BINDING = 4, RENDER_ATTACHMENT = 16).
  const usage =
    (globalThis as { GPUTextureUsage?: { COPY_SRC: number; TEXTURE_BINDING: number; RENDER_ATTACHMENT: number } }).GPUTextureUsage ??
    { COPY_SRC: 1, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 };
  const color = raw.createTexture({
    size: { width: size[0], height: size[1], depthOrArrayLayers: count },
    format,
    usage: usage.RENDER_ATTACHMENT | usage.TEXTURE_BINDING | usage.COPY_SRC,
    label: `${label} [layers]`,
  });
  const layerViews = Array.from({ length: count }, (_, index) =>
    color.createView({ dimension: "2d", baseArrayLayer: index, arrayLayerCount: 1, label: `${label} [layer ${index}]` }),
  );
  // Named a 2d-array whatever the count: a texture of ONE layer would otherwise default to a 2d view.
  const wholeView = color.createView({ dimension: "2d-array", baseArrayLayer: 0, arrayLayerCount: count, label: `${label} [array]` });
  const depthFormat = "depth24plus" as const;
  const depthTexture = depth
    ? raw.createTexture({ size: { width: size[0], height: size[1] }, format: depthFormat, usage: usage.RENDER_ATTACHMENT, label: `${label} [depth]` })
    : undefined;
  const depthView = depthTexture?.createView({ label: `${label} [depth]` });
  const clearValueOf = (clear: unknown): GPUColor =>
    Array.isArray(clear) ? { r: clear[0] as number, g: clear[1] as number, b: clear[2] as number, a: clear[3] as number } : (clear as GPUColor);
  const DEFAULT_CLEAR = [0, 0, 0, 1] as const;
  const targets = layerViews.map(
    (view) =>
      ({
        size,
        format,
        colors: [{ format }],
        depth: depthTexture === undefined ? undefined : { format: depthFormat },
        sampleCount: 1,
        clearColor: DEFAULT_CLEAR,
        renderPassDescriptor(options: { clear?: unknown; preserve?: boolean; clearDepth?: number } = {}): GPURenderPassDescriptor {
          const preserve = options.preserve === true;
          return {
            colorAttachments: [
              {
                view,
                loadOp: preserve ? "load" : "clear",
                storeOp: "store",
                ...(preserve ? {} : { clearValue: clearValueOf(options.clear ?? DEFAULT_CLEAR) }),
              },
            ],
            ...(depthView === undefined
              ? {}
              : {
                  depthStencilAttachment: {
                    view: depthView,
                    depthLoadOp: preserve ? "load" : "clear",
                    depthStoreOp: "store",
                    ...(preserve ? {} : { depthClearValue: options.clearDepth ?? 1 }),
                  },
                }),
          };
        },
      }) as unknown as Target,
  );
  return {
    layers: count,
    layer(index) {
      const found = targets[index];
      if (found === undefined) throw new Error(`Layered target "${label}" has layers 0 to ${count - 1}; layer ${index} was asked for.`);
      return found;
    },
    arrayView() {
      return wholeView;
    },
    layerView(index) {
      return layerViews[index] as GPUTextureView;
    },
    dispose() {
      color.destroy();
      depthTexture?.destroy();
    },
  };
}

export interface ResourceSet {
  readonly targets: ReadonlyMap<string, Target>;
  /** Layered targets (T1623b), keyed by resource id. */
  readonly layered: ReadonlyMap<string, LayeredTargets>;
  readonly pingPongs: ReadonlyMap<string, PingPongTargets>;
  /** Frame history rings (T237), keyed by resource id. */
  readonly rings: ReadonlyMap<string, RingTargets>;
  readonly samplers: ReadonlyMap<string, GPUSampler>;
  /** CPU-fed sampleable textures, keyed by resource id (T229). */
  readonly externalTextures: ReadonlyMap<string, ExternalTextureEntry>;
  /** SoA point storage (T118, §V75): one packed buffer per producer (T1076), plus counters. */
  readonly buffers: ReadonlyMap<string, StorageBuffer>;
  readonly bufferPairs: ReadonlyMap<string, PingPongStorage>;
  /** T1353b: upload cursors of the fed buffers in `buffers`, keyed by resource id. */
  readonly externalBuffers: ReadonlyMap<string, ExternalBufferEntry>;
  /**
   * T510: storage ids ALLOCATED by this build (zero-filled), as opposed to carried — the
   * backend hands the passes that bind them one frame of `firstRun = 1u`, then clears
   * this set. Covers point SoA pairs AND plain storage buffers: the lifecycle's counts
   * and scan scratch are plain buffers, and a spawn cursor that missed the fresh signal
   * kept treating frameIndex == 0 as "my storage is zero", which a timeline lap made
   * false. The seeding signal for storage that is genuinely fresh.
   */
  readonly freshStorage: Set<string>;
  readonly effects: ReadonlyMap<string, Effect>;
  /** Compute pipelines per dispatch pass (T172). */
  readonly computes: ReadonlyMap<string, Compute>;
  /** Draw pipelines per draw pass (T172) — the sprite/instances/mesh spine. */
  readonly draws: ReadonlyMap<string, Draw>;
  readonly passUniforms: ReadonlyMap<string, SharedUniforms<Record<string, unknown>>>;
  readonly shared: SharedUniforms<SharedUniformValues>;
  /**
   * Texture bindings that must be re-pointed each frame because their source is a
   * ping-pong read half, which changes identity on every swap. Rebinding is a `set()` —
   * it allocates nothing (§V8).
   */
  readonly dynamicTextures: ReadonlyMap<string, ReadonlyArray<TextureBindingDescriptor>>;
  /** Buffer bindings whose source is a bufferPair read half — re-pointed after each swap. */
  readonly dynamicBuffers: ReadonlyMap<string, ReadonlyArray<BufferBindingDescriptor>>;
  /** Render target per effect pass, resolved once. Ping-pong passes render into the write half. */
  readonly renderTargets: ReadonlyMap<string, () => Target>;
}

/**
 * GPU objects carried over from the previous program because their structure keys are
 * unchanged (T143, §V22). A carried ping-pong keeps its CONTENTS — adding an unrelated
 * node must not zero someone's feedback history. A carried effect is reused only when
 * its pass key AND everything it binds survived; the caller decides that.
 */
export interface CarryOver {
  readonly targets: ReadonlyMap<string, Target>;
  /** T1623b: a carried layered target is the same textures. Optional: absent carries none. */
  readonly layered?: ReadonlyMap<string, LayeredTargets>;
  /** A carried ring keeps its CONTENTS and its position, exactly as a pair does (§V62b). */
  readonly rings: ReadonlyMap<string, RingTargets>;
  readonly pingPongs: ReadonlyMap<string, PingPongTargets>;
  readonly samplers: ReadonlyMap<string, GPUSampler>;
  /** A carried external texture keeps its contents AND its upload cursor (§V136). */
  readonly externalTextures: ReadonlyMap<string, ExternalTextureEntry>;
  /** A carried buffer keeps its CONTENTS — a sim's state survives unrelated edits (§V22). */
  readonly buffers: ReadonlyMap<string, StorageBuffer>;
  readonly bufferPairs: ReadonlyMap<string, PingPongStorage>;
  /**
   * T1353b: a carried fed buffer keeps its upload cursor with its contents — a mesh is
   * not re-uploaded because an unrelated node was edited. Optional: absent carries none.
   */
  readonly externalBuffers?: ReadonlyMap<string, ExternalBufferEntry>;
  readonly effects: ReadonlyMap<string, Effect>;
  readonly computes: ReadonlyMap<string, Compute>;
  readonly draws: ReadonlyMap<string, Draw>;
  readonly passUniforms: ReadonlyMap<string, SharedUniforms<Record<string, unknown>>>;
  readonly shared: SharedUniforms<SharedUniformValues> | undefined;
}

export const emptyCarryOver: CarryOver = {
  targets: new Map(),
  rings: new Map(),
  pingPongs: new Map(),
  samplers: new Map(),
  externalTextures: new Map(),
  buffers: new Map(),
  bufferPairs: new Map(),
  effects: new Map(),
  computes: new Map(),
  draws: new Map(),
  passUniforms: new Map(),
  shared: undefined,
};

/**
 * Resources owned by ANOTHER resource set that passes in this build may bind but never
 * render into (T161). This is how the preview program samples the main program's
 * outputs: tile targets are local, the sampled node outputs are external. Externals are
 * looked up as binding sources only — a pass whose render target is external is a plan
 * error, and externals are never destroyed by this set's lifecycle.
 */
export interface ExternalResources {
  readonly targets: ReadonlyMap<string, Target>;
  readonly pingPongs: ReadonlyMap<string, PingPongTargets>;
  readonly samplers: ReadonlyMap<string, GPUSampler>;
  /** T563: the main program's storage, for a preview program's synthesized draws. */
  readonly buffers?: ReadonlyMap<string, StorageBuffer>;
  readonly bufferPairs?: ReadonlyMap<string, PingPongStorage>;
}

/**
 * T1521b — what the device said while ONE pass's pipeline objects were being created.
 *
 * vgpu opens an error scope around the pipeline and around nothing else, so whatever the
 * device objects to BEFORE that — the shader module above all, which is where a WGSL error
 * is actually raised — went out on the uncaptured path, naming no pass and no node. The
 * pipeline then failed inside vgpu's scope with "is invalid due to a previous error", and
 * the node got that sentence while the reason sat in a separate row with no owner (§V27).
 *
 * A scope answers with the FIRST error raised inside it, so there is one per pass, opened
 * around that pass alone: whose error it is, is then a fact about the scope rather than a
 * reading of the message.
 */
export interface PassBuildVerdict {
  readonly passId: string;
  /** The first validation error raised while the pass was built, or null. */
  readonly error: Promise<GPUError | null>;
}

export const noExternalResources: ExternalResources = {
  targets: new Map(),
  pingPongs: new Map(),
  samplers: new Map(),
};

/**
 * T1076: one REGION of a storage buffer, as the raw `GPUBufferBinding` WebGPU already
 * defines — `{ buffer, offset, size }`.
 *
 * This is the seam that makes packed point storage cost nothing at the consumers: every
 * renderer keeps its `array<vec3f>` WGSL and binds a slice of the packed buffer instead of
 * a buffer of its own. The bytes at that slice are the bytes the dedicated buffer held,
 * so nothing downstream can tell the difference.
 *
 * vgpu identifies such a binding per (buffer, offset, size) since 0.6.0, so its bind-group
 * cache tells two attributes of one buffer apart. Its aliasing preflight still reports
 * two NON-OVERLAPPING writable regions of one buffer as an alias (a proximity node writes
 * four attributes at once), which `patches/vgpu.patch` corrects (T1705b).
 *
 * ⚠ Reaching `gpu` needs a cast: `StorageBuffer` is vgpu's public facade and does not
 * publish the underlying `GPUBuffer`, though every implementation (real and mock) has it.
 */
/**
 * T1076: the region a binding names, or undefined for a whole-buffer binding. ONE reader
 * for the pair of optional numbers, so no site can honour `offset` and forget `bytes` —
 * which would bind to the END of a packed buffer and silently read past the attribute.
 */
export function regionOf(
  binding: Pick<BufferBindingDescriptor, "offset" | "bytes">,
): { readonly offset: number; readonly bytes: number } | undefined {
  return binding.offset === undefined || binding.bytes === undefined
    ? undefined
    : { offset: binding.offset, bytes: binding.bytes };
}

export function bufferRegion(
  buffer: StorageBuffer,
  region: { readonly offset: number; readonly bytes: number },
): GPUBufferBinding {
  const handle = buffer as unknown as { readonly gpu: GPUBuffer };
  return { buffer: handle.gpu, offset: region.offset, size: region.bytes };
}

export class ResourceBuildError extends Error {
  readonly diagnostics: ReadonlyArray<RuntimeDiagnostic>;
  /**
   * §T1706b: the passes whose consumer the CPU refused to build, each with the index of its
   * diagnostic. vgpu validates a prepared shader on the CPU and can refuse WGSL the device
   * would also refuse, before the device is asked; the caller puts these to the device's
   * compiler, whose messages carry the author's line.
   */
  readonly refused: ReadonlyMap<string, number>;

  constructor(diagnostics: ReadonlyArray<RuntimeDiagnostic>, refused: ReadonlyMap<string, number> = new Map()) {
    super(diagnostics.map((diagnostic) => diagnostic.message).join("; ") || "Resource build failed.");
    this.name = "ResourceBuildError";
    this.diagnostics = diagnostics;
    this.refused = refused;
  }
}

function samplerDescriptor(
  filter: "nearest" | "linear" | undefined,
  addressMode: "clamp-to-edge" | "repeat" | "mirror-repeat" | undefined,
): GPUSamplerDescriptor {
  const mode = addressMode ?? "clamp-to-edge";
  const filterMode = filter ?? "linear";
  return {
    magFilter: filterMode,
    minFilter: filterMode,
    addressModeU: mode,
    addressModeV: mode,
  };
}

export function buildResources(
  gpu: Gpu,
  resources: ReadonlyArray<ResourceDescriptor>,
  passes: ReadonlyArray<PassDescriptor>,
  guard: FrameGuard,
  carry: CarryOver = emptyCarryOver,
  stats?: BuildStats,
  externals: ExternalResources = noExternalResources,
  /**
   * T258: fault isolation. When given, problems land HERE and the build returns the
   * PARTIAL set — every pass that resolved still runs; a pass with a broken binding is
   * simply absent. The preview host uses this: one node's bad binding must black out
   * ONE tile, never every preview. The main program stays strict (absent = throw),
   * because a half-built main program rendering quietly is §V9's bug inverted.
   */
  tolerate?: { diagnostics: RuntimeDiagnostic[] },
  /**
   * T1521b: when given, every effect, draw and (T1522b) dispatch pass is BUILT inside its
   * own device error scope and the scope's answer lands here. The caller owns the answers
   * from then on — a verdict nobody reads is an error nobody was told about, which is why a
   * caller that does not collect them gets no scopes at all and its errors stay on the
   * uncaptured path, where the net is.
   */
  verdicts?: PassBuildVerdict[],
  /**
   * §T1507b: Effects built ahead for passes this plan may bring back (a bypassed Layer's).
   * A new effect pass whose id and bytes match takes the held one and binds its bag, so the
   * switch neither reflects its WGSL again nor builds its pipeline — see `warm-effects.ts`.
   */
  warmed?: WarmEffectSource,
  /**
   * T2005b: when given, every effect, draw and dispatch built here compiles its pipeline
   * through the device's ASYNC path (`compile()`: createRender/ComputePipelineAsync) instead
   * of `compileSync`, and the promise lands here. The caller waits for all of them before it
   * installs, so the program it replaces keeps rendering while the device compiles off the
   * calling thread. A rejection is the failure `compileSync` would have reported through
   * `gpu.onError`, and the caller owns it from then on. Absent (a preview, a device
   * rebuild), pipelines are built synchronously, as they always were.
   */
  pipelines?: Array<Promise<unknown>>,
): ResourceSet {
  /** Builds a pipeline now (`now`), or asks for it (`ahead`) and leaves the promise with the caller. */
  const compilePipeline = (now: () => unknown, ahead: () => Promise<unknown>): void => {
    if (pipelines === undefined) {
      now();
      return;
    }
    const compiled = ahead();
    // Observed here so a build that throws part-way leaves no unhandled rejection behind.
    compiled.catch(() => undefined);
    pipelines.push(compiled);
  };
  guard.assertOutsideFrame("plan resources");

  const targets = new Map<string, Target>();
  const layered = new Map<string, LayeredTargets>();
  const pingPongs = new Map<string, PingPongTargets>();
  const rings = new Map<string, RingTargets>();
  const samplers = new Map<string, GPUSampler>();
  const externalTextures = new Map<string, ExternalTextureEntry>();
  const buffers = new Map<string, StorageBuffer>();
  const bufferPairs = new Map<string, PingPongStorage>();
  const externalBuffers = new Map<string, ExternalBufferEntry>();
  const freshStorage = new Set<string>();
  const effects = new Map<string, Effect>();
  const computes = new Map<string, Compute>();
  const draws = new Map<string, Draw>();
  const passUniforms = new Map<string, SharedUniforms<Record<string, unknown>>>();
  const dynamicTextures = new Map<string, ReadonlyArray<TextureBindingDescriptor>>();
  const dynamicBuffers = new Map<string, ReadonlyArray<BufferBindingDescriptor>>();
  const renderTargets = new Map<string, () => Target>();
  const diagnostics: RuntimeDiagnostic[] = [];
  /** §T1706b: see `ResourceBuildError.refused`. */
  const refused = new Map<string, number>();

  const shared = carry.shared ?? uniforms<SharedUniformValues>(gpu, initialSharedUniforms());

  const note = (field: keyof BuildStats): void => {
    if (stats) stats[field] = (stats[field] ?? 0) + 1;
  };

  for (const resource of resources) {
    try {
      if (resource.kind === "target") {
        const carried = carry.targets.get(resource.id);
        if (carried) {
          targets.set(resource.id, carried);
          note("resourcesReused");
          continue;
        }
        targets.set(
          resource.id,
          target(gpu, {
            size: resource.size,
            format: resource.format as GPUTextureFormat,
            // T1307: presentation reads stored display bytes without hardware decode.
            ...(resource.format === "rgba8unorm-srgb" ? { viewFormats: ["rgba8unorm" as const] } : {}),
            // T295: depth24plus attachment; draws into this target depth-test by
            // vgpu's default (write, less-equal) with no per-pass plumbing.
            ...(resource.depth === true ? { depth: true } : {}),
            // T939: 4x MSAA — the patched vgpu stores samples across preserve passes
            // and resolves into `.color` every pass, so mid-chain readers (the glass
            // pyramid) always see the current resolved image.
            ...(resource.msaa === true ? { msaa: 4 as const } : {}),
            label: resource.label ?? resource.id,
          }),
        );
        note("resourcesCreated");
      } else if (resource.kind === "pingPong") {
        // A carried pair keeps its texture CONTENTS: this is what makes feedback
        // history survive an unrelated structural edit (§V22, T143).
        const carried = carry.pingPongs.get(resource.id);
        if (carried) {
          pingPongs.set(resource.id, carried);
          note("resourcesReused");
          continue;
        }
        pingPongs.set(
          resource.id,
          pingPong(gpu, resource.size[0], resource.size[1], {
            format: resource.format as GPUTextureFormat,
            ...(resource.format === "rgba8unorm-srgb" ? { viewFormats: ["rgba8unorm" as const] } : {}),
            label: resource.label ?? resource.id,
          }),
        );
        note("resourcesCreated");
      } else if (resource.kind === "layers") {
        // T1623b: `layers`, the size, the format and the depth are its structure key, so a
        // carried one is this allocation exactly.
        const carried = carry.layered?.get(resource.id);
        if (carried) {
          layered.set(resource.id, carried);
          note("resourcesReused");
          continue;
        }
        layered.set(
          resource.id,
          createLayeredTarget(gpu, resource.size, resource.format as GPUTextureFormat, resource.layers, resource.depth === true, resource.label ?? resource.id),
        );
        note("resourcesCreated");
      } else if (resource.kind === "ring") {
        // Carried like a pair, and for the same reason: adding an unrelated node must not
        // throw away seconds of history someone is reading from (§V22, §V62b). `frames` is
        // in the structure key, so a deeper ring is a new allocation rather than a carried
        // one with the wrong length.
        const carried = carry.rings.get(resource.id);
        if (carried) {
          rings.set(resource.id, carried);
          note("resourcesReused");
          continue;
        }
        rings.set(
          resource.id,
          createRing(gpu, resource.size, resource.format as GPUTextureFormat, resource.frames, resource.label ?? resource.id),
        );
        note("resourcesCreated");
      } else if (resource.kind === "externalTexture") {
        // T229: the texture is ours; the contents are the media source's. A carried
        // entry keeps both the pixels and the upload cursor — a structural edit
        // elsewhere must not re-upload (or blank) a paused video frame (§V136). The
        // sourceId is part of the structure key, so a re-pointed source never carries.
        const carried = carry.externalTextures.get(resource.id);
        if (carried) {
          externalTextures.set(resource.id, carried);
          note("resourcesReused");
          continue;
        }
        externalTextures.set(resource.id, {
          texture: gpu.device.createTexture({
            kind: "2d",
            size: resource.size,
            format: resource.format as GPUTextureFormat,
            // RENDER_ATTACHMENT is not optional here, and it is not this file's choice:
            // `copyExternalImageToTexture` REQUIRES `COPY_DST | RENDER_ATTACHMENT` on the
            // destination, because the implementation performs the copy as a draw (that
            // is what buys the colour-space conversion and the flip). Without it every
            // upload fails validation on the device's uncaptured-error path — no throw
            // for the caller's try/catch to see — and the texture stays black forever.
            usage: ["texture_binding", "copy_dst", "render_attachment"],
            label: resource.label ?? resource.id,
          }),
          sourceId: resource.sourceId,
          size: resource.size,
          format: resource.format,
          lastFrameId: undefined,
        });
        note("resourcesCreated");
      } else if (resource.kind === "sampler") {
        const carried = carry.samplers.get(resource.id);
        if (carried) {
          samplers.set(resource.id, carried);
          note("resourcesReused");
          continue;
        }
        samplers.set(
          resource.id,
          sampler(gpu, samplerDescriptor(resource.filter, resource.addressMode)),
        );
        note("resourcesCreated");
      } else if (resource.kind === "buffer") {
        // T118 (§V75): SoA point storage. "uniform" usage is not a storage buffer and
        // stays a per-pass uniform block's business.
        if (resource.usage === "uniform") {
          diagnostics.push(
            backendDiagnostic(
              "warning",
              BackendDiagnosticCode.planInvalid,
              `Resource "${resource.id}" declares usage "uniform"; kernel uniforms belong to the pass uniform block, not a storage buffer.`,
            ),
          );
          continue;
        }
        const carried = carry.buffers.get(resource.id);
        if (resource.sourceId !== undefined) {
          // T1353b: the cursor rides with the contents. The structure key carries the
          // sourceId, so a carried buffer was fed by this same source.
          const cursor = carried === undefined ? undefined : carry.externalBuffers?.get(resource.id);
          externalBuffers.set(resource.id, cursor ?? { sourceId: resource.sourceId, lastFrameId: undefined });
        }
        if (carried) {
          buffers.set(resource.id, carried);
          note("resourcesReused");
          continue;
        }
        const bytes = resource.stride * resource.capacity;
        buffers.set(
          resource.id,
          storage(
            gpu,
            bytes,
            resource.usage === "indirect"
              ? { access: "read-write", indirect: true }
              : resource.usage === "storage-read"
                ? "read"
                : "read-write",
          ),
        );
        // T510: a plain storage buffer allocated here is zero-filled — the lifecycle's
        // counts/scan scratch read that as "fresh" via firstRun, same as a SoA pair.
        freshStorage.add(resource.id);
        note("resourcesCreated");
      } else if (resource.kind === "bufferPair") {
        // A carried pair keeps its contents, exactly like a texture ping-pong (§V22).
        const carried = carry.bufferPairs.get(resource.id);
        if (carried) {
          bufferPairs.set(resource.id, carried);
          note("resourcesReused");
          continue;
        }
        bufferPairs.set(resource.id, pingPongStorage(gpu, resource.stride * resource.capacity));
        freshStorage.add(resource.id);
        note("resourcesCreated");
      }
    } catch (error) {
      diagnostics.push(
        backendDiagnostic(
          "error",
          BackendDiagnosticCode.planInvalid,
          `Failed to allocate resource "${resource.id}": ${describeError(error)}`,
        ),
      );
    }
  }

  /**
   * The slice a binding reads (T237). A tap is resolved per FRAME, not once: the ring
   * rotates under it, which is why ring bindings join the dynamic set below.
   */
  const readRingSlice = (
    resourceId: string,
    tap: number | undefined,
    array?: boolean,
    live?: boolean,
  ): unknown => {
    const ring = rings.get(resourceId);
    if (ring === undefined) return undefined;
    // B160: `live` binds the ring's WRITE TARGET — the frame being composed now, so an
    // empty history (frame 0, post-reset) can pass the input through instead of
    // flashing a never-written layer (§V229). The Target itself, per T94's rule, so a
    // resize re-wires the binding.
    if (live === true) return ring.current();
    // T321: the whole-array view for per-pixel time; a single-layer view for a fixed
    // tap — an ordinary texture_2d at the WGSL level, T237's shaders untouched.
    return array === true ? ring.arrayView() : ring.tapView(Math.max(1, tap ?? 1));
  };

  const readTexture = (resourceId: string, tap?: number, array?: boolean, live?: boolean, layer?: number): unknown => {
    const slice = readRingSlice(resourceId, tap, array, live);
    if (slice !== undefined) return slice;
    // T1623b: a layered target binds whole, as `texture_2d_array`, or ONE layer of it as
    // `texture_2d` (`layer`). Either view is created once and never changes identity, so it
    // is no dynamic binding. (The plan reader refuses one bound with neither, and a layer it has not.)
    const layers = layered.get(resourceId);
    if (layers !== undefined) return array === true ? layers.arrayView() : layer !== undefined && layer < layers.layers ? layers.layerView(layer) : undefined;
    // T94: bind the Target itself, never its .color texture. vgpu wires
    // onTexturesRecreated only for Target values, and Target.resize() destroys and
    // recreates its textures — a bound .color would keep pointing at the destroyed
    // one after resize, and every pass sampling it would break.
    const plain = targets.get(resourceId) ?? externals.targets.get(resourceId);
    if (plain) return plain;
    // Ping-pong halves swap identity per frame; they are re-pointed explicitly by
    // rebindDynamicTextures before each render, so no recreation wiring is needed here.
    const pair = pingPongs.get(resourceId) ?? externals.pingPongs.get(resourceId);
    if (pair) return pair.read.color;
    // T229: an external texture binds as the (stable-identity) Texture itself — its
    // contents change via queue writes, never its object, so no re-pointing is needed.
    const external = externalTextures.get(resourceId);
    if (external) return external.texture;
    return undefined;
  };

  /** T1076: bind ONE region of a packed point buffer. See `bufferRegion` for the shape. */
  const bufferValue = (
    resourceId: string,
    half: "read" | "write",
    region?: { readonly offset: number; readonly bytes: number },
  ): unknown => {
    const plain = buffers.get(resourceId) ?? externals.buffers?.get(resourceId);
    if (plain) return region === undefined ? plain : bufferRegion(plain, region);
    // T121: a pair binds the SELECTED half — a stateful kernel reads "read" and writes
    // "write", the pair swaps as one identity. Both halves swap per frame, so both are
    // re-pointed by the backend before each render. External pairs (T563: a preview
    // program's splat binding the main program's point storage) resolve the same way
    // and are re-pointed by presentPreviews before each encode.
    const pair = bufferPairs.get(resourceId) ?? externals.bufferPairs?.get(resourceId);
    if (pair) {
      const side = half === "write" ? pair.write : pair.read;
      return region === undefined ? side : bufferRegion(side, region);
    }
    return undefined;
  };

  /** Builds a dispatch/draw set bag: buffers + textures + uniforms. Returns undefined on a bad ref. */
  const buildComputeDrawBag = (
    passId: string,
    nodeId: string | undefined,
    bufferBindings: ReadonlyArray<BufferBindingDescriptor>,
    textureBindings: ReadonlyArray<TextureBindingDescriptor>,
    uniformsValue: Readonly<Record<string, unknown>> | undefined,
    uniformBinding: string | undefined,
  ): Record<string, unknown> | undefined => {
    const bag: Record<string, unknown> = {};
    for (const binding of bufferBindings) {
      const value = bufferValue(binding.resourceId, binding.half ?? "read", regionOf(binding));
      if (value === undefined) {
        diagnostics.push(
          backendDiagnostic(
            "error",
            BackendDiagnosticCode.unknownResource,
            `Pass "${passId}" binds unknown buffer resource "${binding.resourceId}".`,
            nodeId === undefined ? {} : { nodeId },
          ),
        );
        return undefined;
      }
      bag[binding.binding] = value;
    }
    for (const binding of textureBindings) {
      const value = readTexture(binding.resourceId, binding.tap, binding.array, binding.live, binding.layer);
      if (value === undefined) {
        diagnostics.push(
          backendDiagnostic(
            "error",
            BackendDiagnosticCode.unknownResource,
            `Pass "${passId}" binds unknown texture resource "${binding.resourceId}".`,
            nodeId === undefined ? {} : { nodeId },
          ),
        );
        return undefined;
      }
      bag[binding.binding] = value;
    }
    if (uniformsValue !== undefined && uniformBinding !== undefined) {
      const block = uniforms<Record<string, unknown>>(gpu, { ...uniformsValue });
      passUniforms.set(passId, block);
      bag[uniformBinding] = block;
    }
    return bag;
  };

  const noteDynamicBindings = (
    passId: string,
    bufferBindings: ReadonlyArray<BufferBindingDescriptor>,
    textureBindings: ReadonlyArray<TextureBindingDescriptor>,
  ): void => {
    const dynamicTex = textureBindings.filter(
      (binding) =>
        pingPongs.has(binding.resourceId) ||
        externals.pingPongs.has(binding.resourceId) ||
        // T237: a tap points at a different slice after every rotation, so it is
        // re-pointed each frame exactly as a ping-pong read half is.
        rings.has(binding.resourceId),
    );
    if (dynamicTex.length > 0) dynamicTextures.set(passId, dynamicTex);
    const dynamicBuf = bufferBindings.filter(
      (binding) =>
        bufferPairs.has(binding.resourceId) ||
        externals.bufferPairs?.has(binding.resourceId) === true ||
        // T563: a plain EXTERNAL buffer (a splat's counts) is replaced wholesale when
        // the main program recompiles, so it is re-pointed per encode like a pair.
        externals.buffers?.has(binding.resourceId) === true,
    );
    if (dynamicBuf.length > 0) dynamicBuffers.set(passId, dynamicBuf);
  };

  const raw = gpu.gpu;
  /** T1521b: runs `build` inside a device error scope whose answer is `passId`'s verdict. */
  const underScope = (passId: string, build: () => void): void => {
    // The mock device has no error scopes, and neither does a caller that collects none.
    if (
      verdicts === undefined ||
      typeof raw.pushErrorScope !== "function" ||
      typeof raw.popErrorScope !== "function"
    ) {
      build();
      return;
    }
    raw.pushErrorScope("validation");
    try {
      build();
    } finally {
      // Popped whether or not `build` threw: vgpu's own scope sits inside this one and is
      // balanced on both of its paths, so the stack is exactly as it was found.
      verdicts.push({ passId, error: raw.popErrorScope() });
    }
  };

  for (const pass of passes) {
    if (pass.kind === "dispatch") {
      // T172: kernels run in frames. Carried pipelines skip WGSL recompilation exactly
      // like effects; the caller's carry rules decided reuse safety.
      const carried = carry.computes.get(pass.id);
      if (carried) {
        computes.set(pass.id, carried);
        const carriedUniforms = carry.passUniforms.get(pass.id);
        if (carriedUniforms) passUniforms.set(pass.id, carriedUniforms);
        noteDynamicBindings(pass.id, pass.buffers ?? [], pass.textures ?? []);
        note("effectsReused");
        continue;
      }
      const bag = buildComputeDrawBag(pass.id, pass.nodeId, pass.buffers ?? [], pass.textures ?? [], pass.uniforms, pass.uniformBinding);
      if (bag === undefined) continue;
      try {
        // T1522b: this scope reads what the device says about the kernel's module and
        // layouts, so a broken kernel is told on its pass and never as an uncaptured error
        // that names none.
        //
        // T1705b: since vgpu 0.6.0 a compute builds its pipeline on first use. Compiled
        // here, the pipeline exists before the program is installed and its failure arrives
        // in the compile's error window under this pass's id, as an effect's does. Left
        // lazy, a kernel the device refuses would install and fail on its first frame.
        // T2005b: before the install still, but off the calling thread when the caller waits.
        underScope(pass.id, () => {
          const created = compute(gpu, preparedPassShader(pass.shader, pass.id), { set: bag, entry: pass.entryPoint, label: pass.id });
          compilePipeline(
            () => created.compileSync(),
            () => created.compile(),
          );
          computes.set(pass.id, created);
        });
        noteDynamicBindings(pass.id, pass.buffers ?? [], pass.textures ?? []);
        note("effectsBuilt");
      } catch (error) {
        refused.set(pass.id, diagnostics.length);
        diagnostics.push(
          backendDiagnostic(
            "error",
            BackendDiagnosticCode.planInvalid,
            `Dispatch pass "${pass.id}" failed to compile: ${describeError(error)}`,
            pass.nodeId === undefined ? {} : { nodeId: pass.nodeId },
          ),
        );
      }
      continue;
    }

    if (pass.kind === "draw") {
      // T1623b: a draw into a layered target renders into the layer it names.
      const layerOf = layered.get(pass.target);
      const plainTarget = layerOf !== undefined && pass.layer !== undefined && pass.layer < layerOf.layers ? layerOf.layer(pass.layer) : targets.get(pass.target);
      const pair = pingPongs.get(pass.target);
      if (!plainTarget && !pair) {
        diagnostics.push(
          backendDiagnostic(
            "error",
            BackendDiagnosticCode.unknownResource,
            `Draw pass "${pass.id}" renders into unknown target "${pass.target}".`,
            pass.nodeId === undefined ? {} : { nodeId: pass.nodeId },
          ),
        );
        continue;
      }
      const resolveTarget: () => Target = plainTarget ? () => plainTarget : () => pair!.write;

      const carried = carry.draws.get(pass.id);
      if (carried) {
        draws.set(pass.id, carried);
        renderTargets.set(pass.id, resolveTarget);
        const carriedUniforms = carry.passUniforms.get(pass.id);
        if (carriedUniforms) passUniforms.set(pass.id, carriedUniforms);
        noteDynamicBindings(pass.id, pass.buffers ?? [], pass.textures ?? []);
        note("effectsReused");
        continue;
      }
      const bag = buildComputeDrawBag(pass.id, pass.nodeId, pass.buffers ?? [], pass.textures ?? [], pass.uniforms, pass.uniformBinding);
      if (bag === undefined) continue;
      if (pass.sharedBinding !== undefined) bag[pass.sharedBinding] = shared;
      try {
        underScope(pass.id, () => {
          const created = draw(gpu, {
            shader: preparedPassShader(pass.shader, pass.id),
            set: bag,
            label: pass.id,
            ...drawStateOf(pass),
          });
          compilePipeline(
            () => created.compileSync(resolveTarget()),
            () => created.compile(resolveTarget()),
          );
          draws.set(pass.id, created);
        });
        renderTargets.set(pass.id, resolveTarget);
        noteDynamicBindings(pass.id, pass.buffers ?? [], pass.textures ?? []);
        note("effectsBuilt");
      } catch (error) {
        refused.set(pass.id, diagnostics.length);
        diagnostics.push(
          backendDiagnostic(
            "error",
            BackendDiagnosticCode.planInvalid,
            `Draw pass "${pass.id}" failed to compile: ${describeError(error)}`,
            pass.nodeId === undefined ? {} : { nodeId: pass.nodeId },
          ),
        );
      }
      continue;
    }

    if (pass.kind !== "effect") continue;

    const plainTarget = targets.get(pass.target);
    const pair = pingPongs.get(pass.target);
    const ring = rings.get(pass.target);
    if (!plainTarget && !pair && !ring) {
      diagnostics.push(
        backendDiagnostic(
          "error",
          BackendDiagnosticCode.unknownResource,
          `Pass "${pass.id}" renders into unknown target "${pass.target}".`,
          pass.nodeId === undefined ? {} : { nodeId: pass.nodeId },
        ),
      );
      continue;
    }
    // A ring renders into the slice this frame owns, resolved per frame like a pair's
    // write half — the resolver is called at encode time, never cached (T237).
    const resolveTarget: () => Target = plainTarget
      ? () => plainTarget
      : ring
        ? () => ring.current()
        : () => pair!.write;

    // A carried effect's set bag already points at the carried resource objects — the
    // caller only offers it when the pass key and everything it binds survived.
    const carriedEffect = carry.effects.get(pass.id);
    if (carriedEffect) {
      effects.set(pass.id, carriedEffect);
      renderTargets.set(pass.id, resolveTarget);
      const carriedUniforms = carry.passUniforms.get(pass.id);
      if (carriedUniforms) passUniforms.set(pass.id, carriedUniforms);
      const dynamic = (pass.textures ?? []).filter(
        (binding) =>
          pingPongs.has(binding.resourceId) ||
          externals.pingPongs.has(binding.resourceId) ||
          rings.has(binding.resourceId),
      );
      if (dynamic.length > 0) dynamicTextures.set(pass.id, dynamic);
      note("effectsReused");
      continue;
    }

    const setBag = buildSetBag(pass, { readTexture, samplers, externals, shared, passUniforms, gpu, diagnostics });
    if (!setBag) continue;

    try {
      let adopted = false;
      underScope(pass.id, () => {
        // §T1507b: built ahead under the same id and bytes; `set` binds the bag exactly as
        // the constructor's `opts.set` does.
        const held = warmed?.take(pass.id, pass.shader);
        adopted = held !== undefined;
        const created = held !== undefined ? held.set(setBag) : effect(gpu, preparedPassShader(pass.shader, pass.id), {
          set: setBag,
          // B229: the pass id, never `pass.label`. vgpu reports an async pipeline failure as
          // `<label>.compileSync`, and a human label is shared by every pass of a node type
          // ("Custom WGSL"), so it named the first such pass in the plan, not the broken one.
          label: pass.id,
        });
        // Builds the render pipeline before the install, so the first frame encodes without
        // creating one (§V8); off the calling thread when the caller waits (T2005b).
        compilePipeline(
          () => created.compileSync(resolveTarget()),
          () => created.compile(resolveTarget()),
        );
        effects.set(pass.id, created);
      });
      renderTargets.set(pass.id, resolveTarget);
      note(adopted ? "effectsWarmed" : "effectsBuilt");

      const dynamic = (pass.textures ?? []).filter(
        (binding) =>
          pingPongs.has(binding.resourceId) ||
          externals.pingPongs.has(binding.resourceId) ||
          rings.has(binding.resourceId),
      );
      if (dynamic.length > 0) dynamicTextures.set(pass.id, dynamic);
    } catch (error) {
      refused.set(pass.id, diagnostics.length);
      diagnostics.push(
        backendDiagnostic(
          "error",
          BackendDiagnosticCode.planInvalid,
          `Pass "${pass.id}" failed to compile: ${describeError(error)}`,
          pass.nodeId === undefined ? {} : { nodeId: pass.nodeId },
        ),
      );
    }
  }

  if (diagnostics.length > 0) {
    if (tolerate === undefined) throw new ResourceBuildError(diagnostics, refused);
    tolerate.diagnostics.push(...diagnostics);
  }

  return {
    targets,
    layered,
    rings,
    pingPongs,
    samplers,
    externalTextures,
    buffers,
    bufferPairs,
    externalBuffers,
    freshStorage,
    effects,
    computes,
    draws,
    passUniforms,
    shared,
    dynamicTextures,
    dynamicBuffers,
    renderTargets,
  };
}

interface SetBagContext {
  readonly gpu: Gpu;
  readonly readTexture: (resourceId: string, tap?: number, array?: boolean, live?: boolean, layer?: number) => unknown;
  readonly samplers: ReadonlyMap<string, GPUSampler>;
  readonly externals: ExternalResources;
  readonly shared: SharedUniforms<SharedUniformValues>;
  readonly passUniforms: Map<string, SharedUniforms<Record<string, unknown>>>;
  readonly diagnostics: RuntimeDiagnostic[];
}

function buildSetBag(
  pass: EffectPassDescriptor,
  ctx: SetBagContext,
): Record<string, unknown> | undefined {
  const bag: Record<string, unknown> = {};

  for (const binding of pass.textures ?? []) {
    const texture = ctx.readTexture(binding.resourceId, binding.tap, binding.array, binding.live, binding.layer);
    if (texture === undefined) {
      ctx.diagnostics.push(
        backendDiagnostic(
          "error",
          BackendDiagnosticCode.unknownResource,
          `Pass "${pass.id}" binds unknown texture resource "${binding.resourceId}".`,
          pass.nodeId === undefined ? {} : { nodeId: pass.nodeId },
        ),
      );
      return undefined;
    }
    bag[binding.binding] = texture;
  }

  for (const binding of pass.samplers ?? []) {
    const found = ctx.samplers.get(binding.resourceId) ?? ctx.externals.samplers.get(binding.resourceId);
    if (!found) {
      ctx.diagnostics.push(
        backendDiagnostic(
          "error",
          BackendDiagnosticCode.unknownResource,
          `Pass "${pass.id}" binds unknown sampler "${binding.resourceId}".`,
          pass.nodeId === undefined ? {} : { nodeId: pass.nodeId },
        ),
      );
      return undefined;
    }
    bag[binding.binding] = found;
  }

  if (pass.uniforms && pass.uniformBinding) {
    const block = uniforms<Record<string, unknown>>(ctx.gpu, toMutable(pass.uniforms));
    ctx.passUniforms.set(pass.id, block);
    bag[pass.uniformBinding] = block;
  }

  // vgpu rejects a set value with no matching WGSL binding, so the shared block is only
  // bound when the pass declares it.
  if (pass.sharedBinding) bag[pass.sharedBinding] = ctx.shared;

  return bag;
}

export function toMutable(values: UniformValues): Record<string, unknown> {
  return { ...values };
}
