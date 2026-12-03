import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { FrameInputs } from "../../../domain/types/backend.ts";
import type { RuntimeDiagnostic } from "../../../domain/types/diagnostics.ts";
import type { FrameLoopControl } from "../backend-types.ts";
import { BackendDiagnosticCode } from "../diagnostics.ts";
import { FrameEncodingViolation } from "../frame-guard.ts";
import { GENERATE_WGSL_EDITED, fixturePlan } from "./plan-fixture.ts";
import { mockGpuHost, type MockGpuHost, type MockInstrumentation } from "./mock-gpu-host.ts";
import { createVgpuBackend, type VgpuBackend } from "./vgpu-backend.ts";
import { wgsl } from "../wgsl.ts";

const teardown: Array<() => void> = [];

afterEach(() => {
  while (teardown.length > 0) teardown.pop()?.();
});

interface Harness {
  readonly backend: VgpuBackend;
  readonly host: MockGpuHost;
  readonly diagnostics: RuntimeDiagnostic[];
}

async function harness(
  hostOptions: {
    features?: ReadonlyArray<GPUFeatureName>;
    validateShader?: (source: string) => string | null;
  } = {},
  init: { requiredFeatures?: ReadonlyArray<string> } = {},
): Promise<Harness> {
  const host = mockGpuHost(hostOptions);
  const backend = createVgpuBackend({ host });
  const diagnostics: RuntimeDiagnostic[] = [];
  backend.onDiagnostic((diagnostic) => diagnostics.push(diagnostic));
  teardown.push(() => backend.dispose());
  // §V47: no canvas. The headless path is the default path, not a fallback.
  await backend.initialize(init.requiredFeatures ? { requiredFeatures: init.requiredFeatures } : {});
  return { backend, host, diagnostics };
}

/**
 * T1705b: one frame's turn ends before the next begins, as in any frame loop. vgpu 0.6.0
 * captures a frame's managed uniforms into a pooled page and returns the page when the
 * frame completes, so frames encoded back to back inside ONE turn each take a new page:
 * a buffer per frame that no running loop allocates.
 */
function frameCompleted(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function frameInputs(frameIndex: number): FrameInputs {
  return {
    frame: {
      timeSeconds: frameIndex / 60,
      deltaSeconds: 1 / 60,
      frameIndex,
      mode: "offline",
      randomSeed: 7,
    },
    pointer: { x: 0.25, y: 0.5, buttons: 0 },
    resolution: [64, 64],
  };
}

function snapshot(instrumentation: MockInstrumentation | undefined): Record<string, number> {
  if (!instrumentation) throw new Error("no live mock device");
  return { ...instrumentation.calls };
}

async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("vgpu backend — initialization and capabilities", () => {
  /** §V47: `BackendInitOptions.canvas` is optional so the plan can render with no surface. */
  it("initializes and renders with no canvas at all", async () => {
    const { backend } = await harness();
    const plan = await backend.compile(fixturePlan());

    backend.render(plan, frameInputs(0));
    backend.render(plan, frameInputs(1));

    expect(backend.status.initialized).toBe(true);
    expect(backend.status.framesSubmitted).toBe(2);
    // A readback is available for the offline path, but playback never triggers one (§V48).
    expect(backend.status.readbacks).toBe(0);
    const image = await backend.readOutput("output");
    // §V60 (T173): descriptor + bytes. rowStride is tight — vgpu unpads.
    expect(image.width).toBe(64);
    expect(image.height).toBe(64);
    expect(image.format).toBe("rgba8unorm");
    expect(image.rowStride).toBe(64 * 4);
    expect(image.bytes.byteLength).toBe(64 * 64 * 4);
    expect(backend.status.readbacks).toBe(1);

    // Export owns its returned bytes; mutating them must not touch the texture or
    // a later readback when the backend forwards vgpu's owned array directly.
    const original = image.bytes.slice();
    image.bytes.fill(255);
    const nextImage = await backend.readOutput("output");
    expect(nextImage.bytes).toEqual(original);
    expect(nextImage.bytes.buffer).not.toBe(image.bytes.buffer);

    // A region crop comes back region-sized, still fully described.
    const probe = await backend.readOutput("output", { x: 1, y: 2, width: 3, height: 4 });
    expect([probe.width, probe.height]).toEqual([3, 4]);
    expect(probe.bytes.byteLength).toBe(3 * 4 * 4);
  });

  /** §V12: optional features are reported, never assumed, and their absence is not fatal. */
  it("reports timestamp query as unavailable and keeps working", async () => {
    const { backend, diagnostics } = await harness();

    expect(backend.capabilities?.timestampQuery).toBe(false);
    expect(diagnostics.map((d) => d.code)).toContain(BackendDiagnosticCode.timestampUnavailable);
    // Absence degrades to "no GPU timings", never to an error.
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const plan = await backend.compile(fixturePlan());
    backend.render(plan, frameInputs(0));
    expect(backend.status.framesSubmitted).toBe(1);
  });

  it("reports timestamp query as available when the adapter has it", async () => {
    const { backend, diagnostics } = await harness(
      { features: ["timestamp-query"] },
      { requiredFeatures: ["timestamp-query"] },
    );

    expect(backend.capabilities?.timestampQuery).toBe(true);
    expect(backend.capabilities?.features).toContain("timestamp-query");
    expect(diagnostics.map((d) => d.code)).not.toContain(BackendDiagnosticCode.timestampUnavailable);
  });

  /**
   * B172 — THE TEST THAT WOULD HAVE CAUGHT IT.
   *
   * The case above proves the PLUMBING: hand `initialize` a `requiredFeatures` array and
   * the capability report reflects it. Nothing proved that the PRODUCT ever passes one,
   * and it did not — `"timestamp-query"` appeared in a `requiredFeatures` array in this
   * file and nowhere else in the repository, while `gpu-status.ts` (the one production
   * caller) calls `initialize({})`. WebGPU grants an optional feature only if the request
   * named it, so `features.has("timestamp-query")` could never be true on any machine.
   *
   * So this asserts the bare production call, both ways round: adapter offers it → the
   * device has it and nothing complains; adapter does not → it is absent, the app still
   * initializes and renders (§V12), and the diagnostic names the fact it can actually
   * measure — that the request did not ask — without claiming anything about what the
   * adapter offered (§V469).
   */
  it("ASKS for timestamp-query on the bare production call when the adapter offers it (B172)", async () => {
    const { backend, diagnostics } = await harness({ features: ["timestamp-query"] });

    expect(backend.capabilities?.timestampQuery).toBe(true);
    expect(backend.capabilities?.timestampQueryRequested).toBe(true);
    expect(backend.capabilities?.features).toContain("timestamp-query");
    expect(diagnostics.map((d) => d.code)).not.toContain(BackendDiagnosticCode.timestampUnavailable);
  });

  it("omits it on the bare production call when the adapter does not offer it (B172, §V12)", async () => {
    const { backend, diagnostics } = await harness({ features: [] });

    expect(backend.capabilities?.timestampQuery).toBe(false);
    // Asked for nothing optional, because there was nothing on offer to ask for — an
    // optional feature never becomes a required one, so the device still comes up.
    expect(backend.capabilities?.timestampQueryRequested).toBe(false);
    expect(backend.capabilities?.features).not.toContain("timestamp-query");
    const note = diagnostics.find((d) => d.code === BackendDiagnosticCode.timestampUnavailable);
    expect(note?.severity).toBe("info");
    /*
     * §V469: the message says WHICH MEASURED fact this is, and NOTHING ELSE.
     *
     * "Not requested" and "not granted" are different facts and the message must pick
     * one. It must also stop there: the copy this replaced went on to explain that the
     * adapter had not offered the feature, which is a claim about the machine that this
     * code cannot make — the host also drops the optional ask when the raised request
     * fails, and the owner read exactly that sentence on a Mac whose adapter offered
     * `timestamp-query` and whose device had granted it. So the absence of the word
     * "adapter" is asserted, not incidental.
     */
    expect(note?.message).toContain("did not ask for timestamp-query");
    expect(note?.message).not.toContain("adapter");
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const plan = await backend.compile(fixturePlan());
    backend.render(plan, frameInputs(0));
    expect(backend.status.framesSubmitted).toBe(1);
  });

  it("reports the baseline tier and the limits the compiler needs", async () => {
    const { backend } = await harness();
    const capabilities = backend.capabilities;

    expect(capabilities?.tier).toBe("B");
    expect(capabilities?.formats).toContain("rgba16float");
    expect(capabilities?.limits["maxTextureDimension2D"]).toBeGreaterThan(0);
    expect(capabilities?.limits["maxStorageBuffersPerShaderStage"]).toBeGreaterThan(0);
  });

  it("fails loudly when a required feature is missing", async () => {
    const host = mockGpuHost();
    const backend = createVgpuBackend({ host });
    const diagnostics: RuntimeDiagnostic[] = [];
    backend.onDiagnostic((diagnostic) => diagnostics.push(diagnostic));
    teardown.push(() => backend.dispose());

    await expect(backend.initialize({ requiredFeatures: ["timestamp-query"] })).rejects.toThrow();
    expect(diagnostics.map((d) => d.code)).toContain(BackendDiagnosticCode.initFailed);
  });
});

describe("vgpu backend — uniform updates (§V5)", () => {
  it("updates a uniform without recompiling anything", async () => {
    const { backend, host } = await harness();
    const plan = await backend.compile(fixturePlan());

    // Warm up: the first frames create the cached bind groups.
    backend.render(plan, frameInputs(0));
    await frameCompleted();
    backend.render(plan, frameInputs(1));
    await frameCompleted();

    const before = snapshot(host.instrumentation);
    const buildsBefore = backend.status.resourceBuilds;

    backend.updateUniforms({ passId: "generate", values: { amount: 0.25 } });
    backend.render(plan, frameInputs(2));
    await frameCompleted();
    backend.updateUniforms({ passId: "generate", values: { amount: 0.5, tint: 0.9 } });
    backend.render(plan, frameInputs(3));

    const after = snapshot(host.instrumentation);

    expect(backend.status.resourceBuilds).toBe(buildsBefore);
    expect(after["createShaderModule"]).toBe(before["createShaderModule"]);
    expect(after["createRenderPipeline"]).toBe(before["createRenderPipeline"]);
    // T2005b: a compile asks for pipelines through the async path; neither may move.
    expect(after["createRenderPipelineAsync"]).toBe(before["createRenderPipelineAsync"]);
    expect(after["createBindGroupLayout"]).toBe(before["createBindGroupLayout"]);
    expect(after["createBuffer"]).toBe(before["createBuffer"]);
  });

  /**
   * The value path is closed structurally: a plan that differs only in uniform values has
   * the same structural signature, so `compile()` cannot reach resource construction.
   */
  it("recompiling a plan whose only difference is uniform values reuses the program", async () => {
    const { backend, host } = await harness();
    const first = await backend.compile(fixturePlan({ uniforms: { amount: 1, tint: 0 } }));
    backend.render(first, frameInputs(0));

    const before = snapshot(host.instrumentation);
    const buildsBefore = backend.status.resourceBuilds;

    const second = await backend.compile(fixturePlan({ uniforms: { amount: 0.1, tint: 0.4 } }));

    expect(second.id).toBe(first.id);
    expect(backend.status.resourceBuilds).toBe(buildsBefore);
    expect(snapshot(host.instrumentation)["createRenderPipeline"]).toBe(before["createRenderPipeline"]);
    expect(snapshot(host.instrumentation)["createRenderPipelineAsync"]).toBe(before["createRenderPipelineAsync"]);
  });

  /** Control case: without this the test above could pass for a backend that never rebuilds. */
  it("a shader-source change does rebuild", async () => {
    const { backend } = await harness();
    const first = await backend.compile(fixturePlan());
    const buildsBefore = backend.status.resourceBuilds;

    const second = await backend.compile(fixturePlan({ generateShader: GENERATE_WGSL_EDITED }));

    expect(second.id).not.toBe(first.id);
    expect(backend.status.resourceBuilds).toBe(buildsBefore + 1);
  });

  it("reports an unknown pass instead of silently dropping the update", async () => {
    const { backend, diagnostics } = await harness();
    await backend.compile(fixturePlan());

    backend.updateUniforms({ passId: "does-not-exist", values: { amount: 1 } });

    expect(diagnostics.map((d) => d.code)).toContain(BackendDiagnosticCode.unknownPass);
  });
});

describe("vgpu backend — frame loop allocation (§V8)", () => {
  it("allocates nothing once the plan is warm", async () => {
    const { backend, host } = await harness();
    const plan = await backend.compile(fixturePlan());

    // Two warm-up frames: the ping-pong pair alternates between two cached bind groups.
    for (let index = 0; index < 3; index += 1) {
      backend.render(plan, frameInputs(index));
      await frameCompleted();
    }

    const before = snapshot(host.instrumentation);
    const buildsBefore = backend.status.resourceBuilds;
    for (let index = 3; index < 20; index += 1) {
      backend.render(plan, frameInputs(index));
      await frameCompleted();
    }
    const after = snapshot(host.instrumentation);

    // vgpu/mock does not instrument createTexture, so the backend's own build counter
    // covers target and ping-pong allocation that the device counters cannot see.
    expect(backend.status.resourceBuilds).toBe(buildsBefore);

    for (const [name, count] of Object.entries(before)) {
      // A command encoder per frame is the point; everything else must be flat.
      if (name === "createCommandEncoder") continue;
      expect(`${name}=${after[name]}`).toBe(`${name}=${count}`);
    }
    expect(after["createCommandEncoder"]).toBe((before["createCommandEncoder"] ?? 0) + 17);
  });

  /** The guard makes the violation impossible rather than merely discouraged. */
  it("refuses to allocate or resize while a frame is open", async () => {
    const { backend } = await harness();
    const plan = await backend.compile(fixturePlan());

    let control: FrameLoopControl | undefined;
    const caught = await new Promise<{ resize: unknown; compile: Promise<unknown> }>((resolve) => {
      control = backend.loop(() => {
        let resize: unknown;
        try {
          backend.resize("scene", [32, 32]);
        } catch (error) {
          resize = error;
        }
        // compile() is async, so the guard surfaces as a rejection rather than a throw.
        const compile = backend.compile(fixturePlan({ size: [128, 128] }));
        backend.render(plan, frameInputs(0));
        control?.stop();
        resolve({ resize, compile });
      });
    });

    expect(caught.resize).toBeInstanceOf(FrameEncodingViolation);
    await expect(caught.compile).rejects.toBeInstanceOf(FrameEncodingViolation);
    expect(backend.status.framesSubmitted).toBe(1);
  });

  it("encodes into the loop's frame rather than opening a nested one", async () => {
    const { backend, diagnostics } = await harness();
    const plan = await backend.compile(fixturePlan());

    let control: FrameLoopControl | undefined;
    let ticks = 0;
    await new Promise<void>((resolve) => {
      control = backend.loop(() => {
        ticks += 1;
        backend.render(plan, frameInputs(ticks));
        if (ticks >= 3) {
          control?.stop();
          resolve();
        }
      });
    });

    expect(ticks).toBe(3);
    expect(backend.status.framesSubmitted).toBe(3);
    // VGPU-FRAME-REENTRANT would have surfaced as a throw, not a diagnostic; assert clean.
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });
});

describe("vgpu backend — device loss (§V23)", () => {
  it("halts submission, diagnoses, rebuilds and resets temporal history", async () => {
    const { backend, host, diagnostics } = await harness();
    const plan = await backend.compile(fixturePlan());
    backend.render(plan, frameInputs(0));

    const generationBefore = backend.status.deviceGeneration;
    const resetsBefore = backend.status.temporalResets;
    const buildsBefore = backend.status.resourceBuilds;

    // Observe the halted window: while halted, render() must submit nothing.
    let submittedWhileHalted = 0;
    backend.onDiagnostic((diagnostic) => {
      if (diagnostic.code !== BackendDiagnosticCode.deviceLost) return;
      expect(backend.status.halted).toBe(true);
      const before = backend.status.framesSubmitted;
      backend.render(plan, frameInputs(1));
      backend.render(plan, frameInputs(2));
      submittedWhileHalted = backend.status.framesSubmitted - before;
    });

    host.loseDevice({ reason: "destroyed", message: "simulated" });
    await until(() => backend.status.deviceGeneration > generationBefore, "device rebuild");
    await backend.whenSettled();

    const codes = diagnostics.map((d) => d.code);
    expect(codes).toContain(BackendDiagnosticCode.deviceLost);
    expect(codes).toContain(BackendDiagnosticCode.deviceRestored);
    expect(codes).toContain(BackendDiagnosticCode.temporalReset);

    expect(submittedWhileHalted).toBe(0);
    expect(backend.status.halted).toBe(false);
    expect(backend.status.deviceGeneration).toBe(generationBefore + 1);
    expect(backend.status.temporalResets).toBeGreaterThan(resetsBefore);
    expect(backend.status.resourceBuilds).toBe(buildsBefore + 1);
    expect(host.sessionsCreated).toBe(2);

    // The plan handle survives the rebuild, so callers do not have to recompile.
    const submittedBefore = backend.status.framesSubmitted;
    backend.render(plan, frameInputs(3));
    expect(backend.status.framesSubmitted).toBe(submittedBefore + 1);
  });

  it("keeps live uniform values across a rebuild", async () => {
    const { backend, host } = await harness();
    const plan = await backend.compile(fixturePlan({ uniforms: { amount: 1, tint: 0 } }));
    backend.updateUniforms({ passId: "generate", values: { amount: 0.125 } });

    const generationBefore = backend.status.deviceGeneration;
    host.loseDevice();
    await until(() => backend.status.deviceGeneration > generationBefore, "device rebuild");
    await backend.whenSettled();

    // A recompile of the same structure must still be a no-op after the rebuild, which is
    // only true if the rebuilt program kept its identity and its live values.
    const buildsBefore = backend.status.resourceBuilds;
    const again = await backend.compile(fixturePlan({ uniforms: { amount: 1, tint: 0 } }));
    expect(again.id).toBe(plan.id);
    expect(backend.status.resourceBuilds).toBe(buildsBefore);
  });

  it("stays halted and says so when the rebuild cannot get a device", async () => {
    const host = mockGpuHost();
    const failing: typeof host = {
      ...host,
      create(options) {
        if (host.sessionsCreated >= 1) return Promise.reject(new Error("adapter gone"));
        return host.create(options);
      },
    };
    const backend = createVgpuBackend({ host: failing });
    const diagnostics: RuntimeDiagnostic[] = [];
    backend.onDiagnostic((diagnostic) => diagnostics.push(diagnostic));
    teardown.push(() => backend.dispose());

    await backend.initialize({});
    const plan = await backend.compile(fixturePlan());
    host.loseDevice();

    await until(
      () => diagnostics.some((d) => d.code === BackendDiagnosticCode.rebuildFailed),
      "rebuild failure diagnostic",
    );

    expect(backend.status.halted).toBe(true);
    const submittedBefore = backend.status.framesSubmitted;
    backend.render(plan, frameInputs(1));
    expect(backend.status.framesSubmitted).toBe(submittedBefore);
  });
});

describe("vgpu backend — plan handling", () => {
  it("rejects a malformed plan and keeps the last valid program", async () => {
    const { backend, diagnostics } = await harness();
    const good = await backend.compile(fixturePlan());
    const builds = backend.status.resourceBuilds;

    await expect(
      backend.compile({ passes: [{ kind: "effect", id: "broken" }], resources: [], diagnostics: [] }),
    ).rejects.toThrow();

    expect(diagnostics.map((d) => d.code)).toContain(BackendDiagnosticCode.planInvalid);
    expect(backend.status.resourceBuilds).toBe(builds);

    // §V9: the previously valid program still renders.
    backend.render(good, frameInputs(0));
    expect(backend.status.framesSubmitted).toBe(1);
  });

  it("reports a pass that references a resource the plan never declares", async () => {
    const { backend, diagnostics } = await harness();

    await expect(
      backend.compile({
        resources: [{ kind: "target", id: "output", size: [8, 8], format: "rgba8unorm" }],
        passes: [
          {
            kind: "effect",
            id: "orphan",
            shader: wgsl`@fragment fn fs() -> @location(0) vec4f { return vec4f(1.0); }`,
            target: "missing",
          },
        ],
        diagnostics: [],
      }),
    ).rejects.toThrow();

    expect(diagnostics.map((d) => d.code)).toContain(BackendDiagnosticCode.unknownResource);
  });

  it("skips a frame and says why when handed a stale plan handle", async () => {
    const { backend, diagnostics } = await harness();
    const stale = await backend.compile(fixturePlan());
    await backend.compile(fixturePlan({ generateShader: GENERATE_WGSL_EDITED }));

    backend.render(stale, frameInputs(0));

    expect(backend.status.framesSubmitted).toBe(0);
    expect(diagnostics.map((d) => d.code)).toContain(BackendDiagnosticCode.planNotCurrent);
  });

  it("keeps rendering cleanly after a sampled intermediate target resizes (T94)", async () => {
    // "scene" is a plain target sampled by the feedback pass. Target.resize() destroys
    // and recreates its textures, and vgpu follows the recreation automatically only
    // when the Target itself is bound — a bound .color texture keeps pointing at the
    // destroyed one, and on a real device every later frame samples a dead texture.
    const { backend, diagnostics } = await harness();
    const plan = await backend.compile(fixturePlan());
    backend.render(plan, frameInputs(0));

    backend.resize("scene", [128, 128]);
    backend.render(plan, frameInputs(1));

    expect(backend.status.framesSubmitted).toBe(2);
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });

  it("binds plain targets as Targets so resize recreation re-points them (T94)", () => {
    // The mock device cannot observe destroyed-texture sampling (no lifecycle
    // validation at encode, and bind-group descriptors carry opaque views), so the
    // binding CHOICE is asserted at the source level, the way §V1/§V11 are. The real
    // runtime coverage is the Dawn headless snapshot suite (T47/T69).
    const source = readFileSync(
      fileURLToPath(new URL("./resources.ts", import.meta.url)),
      "utf8",
    );
    const readTexture = source.slice(source.indexOf("const readTexture"), source.indexOf("for (const pass of passes)"));
    // Plain targets bind the Target (auto re-pointed via onTexturesRecreated)…
    expect(readTexture).toMatch(/if \(plain\) return plain;/);
    // …while ping-pong halves stay per-frame rebound and must NOT bind a half Target,
    // whose identity is frozen at build time while parity swaps every frame.
    expect(readTexture).toMatch(/return pair\.read\.color;/);
  });

  it("resizes an output and resets the feedback history that resize invalidated", async () => {
    const { backend, diagnostics } = await harness();
    const plan = await backend.compile(fixturePlan());
    backend.render(plan, frameInputs(0));

    const resetsBefore = backend.status.temporalResets;
    backend.resize("history", [128, 128]);
    expect(backend.status.temporalResets).toBe(resetsBefore + 1);

    backend.resize("nope", [16, 16]);
    expect(diagnostics.map((d) => d.code)).toContain(BackendDiagnosticCode.unknownOutput);
  });

  it("resets ONE feedback pair by id, refusing unknowns loudly (T215, §V126)", async () => {
    const { backend, diagnostics } = await harness();
    const plan = await backend.compile(fixturePlan());
    backend.render(plan, frameInputs(0));

    const resetsBefore = backend.status.temporalResets;
    backend.resetTemporalHistory(["history"]);
    expect(backend.status.temporalResets).toBe(resetsBefore + 1);
    const info = diagnostics.filter((d) => d.code === BackendDiagnosticCode.temporalReset).at(-1);
    expect(info?.message).toContain("1 feedback pair(s) cleared (of 1 requested)");

    // Unknown id: reported with the known pairs named, never silently skipped.
    backend.resetTemporalHistory(["nope"]);
    const unknown = diagnostics.filter((d) => d.code === BackendDiagnosticCode.unknownResource).at(-1);
    expect(unknown?.message).toContain('"nope"');
    expect(unknown?.suggestion).toContain("history");
    const after = diagnostics.filter((d) => d.code === BackendDiagnosticCode.temporalReset).at(-1);
    expect(after?.message).toContain("0 feedback pair(s) cleared");

    // No argument keeps the whole-backend semantics (device loss path).
    backend.resetTemporalHistory();
    const all = diagnostics.filter((d) => d.code === BackendDiagnosticCode.temporalReset).at(-1);
    expect(all?.message).toContain("1 feedback pair(s) cleared.");
  });

  it("routes shader build failures to onDiagnostic and flags the retained program stale (T95)", async () => {
    const { backend, diagnostics } = await harness();
    const good = await backend.compile(fixturePlan());
    expect(backend.status.stale).toBe(false);

    await expect(
      backend.compile(fixturePlan({ generateShader: wgsl`this is not wgsl at all {` })),
    ).rejects.toThrow();

    // §V9/§V27: the problems tab listens on onDiagnostic, so the failure must arrive
    // there, not only inside the thrown error.
    expect(diagnostics.map((d) => d.code)).toContain(BackendDiagnosticCode.planInvalid);
    expect(backend.status.stale).toBe(true);

    // The previous program keeps rendering while stale.
    backend.render(good, frameInputs(0));
    expect(backend.status.framesSubmitted).toBe(1);

    // A successful compile clears the flag.
    await backend.compile(fixturePlan());
    expect(backend.status.stale).toBe(false);
  });

  /**
   * B9 (T217): Dawn does NOT throw on invalid WGSL — pipeline creation succeeds
   * synchronously and validation fails ASYNCHRONOUSLY through the error scope. The T95
   * test above cannot see that: its shader breaks vgpu's CPU-side reflection, which
   * throws synchronously on every device. This test flags a semantically-broken shader
   * through the host's Dawn-shaped `validateShader`, so the failure takes the real
   * async path — the one that shipped a broken program with all lights green.
   */
  it("refuses to install a program whose pipeline fails DEVICE-side validation (B9, §V9)", async () => {
    const dawnError =
      "error: no matching function for call to notAFunction (shader.wgsl:12:9)";
    const { backend, diagnostics } = await harness({
      validateShader: (source) => (source.includes("__B9_SEMANTIC_ERROR__") ? dawnError : null),
    });
    const good = await backend.compile(fixturePlan());
    backend.render(good, frameInputs(0));
    const builds = backend.status.resourceBuilds;

    // Parses fine (the marker is a comment), so reflection passes and nothing throws
    // synchronously — exactly Dawn's shape for a semantic error.
    const broken = fixturePlan({
      generateShader: wgsl`${GENERATE_WGSL_EDITED}\n// __B9_SEMANTIC_ERROR__`,
    });
    await expect(backend.compile(broken)).rejects.toThrow();

    // §V9: previous program retained (not released, not rebuilt), flagged stale.
    expect(backend.status.stale).toBe(true);
    expect(backend.status.resourceBuilds).toBe(builds);

    // §V27: a structured diagnostic reaches onDiagnostic, attributed to the node whose
    // shader failed, carrying Dawn's message (line/column included).
    const failure = diagnostics.find((d) => d.code === BackendDiagnosticCode.compileFailed);
    expect(failure).toBeDefined();
    expect(failure?.severity).toBe("error");
    expect(failure?.nodeId).toBe("node-generate");
    expect(failure?.message).toContain("notAFunction");

    // The retained program still renders...
    backend.render(good, frameInputs(1));
    expect(backend.status.framesSubmitted).toBe(2);

    // ...and a fixed compile recovers.
    await backend.compile(fixturePlan());
    expect(backend.status.stale).toBe(false);
  });

  it("rejects resources beyond device texture limits before allocating anything (T97)", async () => {
    const { backend, diagnostics } = await harness();
    const buildsBefore = backend.status.resourceBuilds;

    await expect(backend.compile(fixturePlan({ size: [1_000_000, 8] }))).rejects.toThrow();

    expect(diagnostics.map((d) => d.code)).toContain(BackendDiagnosticCode.resourceLimit);
    // §V24: the limit is enforced before allocation, not discovered as a device error.
    expect(backend.status.resourceBuilds).toBe(buildsBefore);
  });

  it("reports an estimate of the program's texture memory (§V24)", async () => {
    const { backend } = await harness();
    await backend.compile(fixturePlan());
    // scene 64×64 rgba16float (8B) + output 64×64 rgba8unorm (4B) + history ping-pong
    // 64×64 rgba16float ×2 halves.
    expect(backend.status.estimatedResourceBytes).toBe(64 * 64 * (8 + 4 + 8 * 2));
  });
});

describe("vgpu backend — GPU pass timings (T163, §V16, §V12)", () => {
  it("delivers per-pass spans keyed by PASS ID when timestamp-query exists", async () => {
    const { backend } = await harness(
      { features: ["timestamp-query"] },
      { requiredFeatures: ["timestamp-query"] },
    );
    const results: Array<Readonly<Record<string, number>>> = [];
    backend.onGpuTimings((spans) => results.push(spans));

    const plan = await backend.compile(fixturePlan());
    backend.render(plan, frameInputs(0));
    backend.render(plan, frameInputs(1));
    await backend.whenSettled();
    await until(() => results.length > 0, "timer results");

    const spans = results[0] ?? {};
    // Span name = pass id — node/component attribution keys on it.
    expect(Object.keys(spans)).toContain("generate");
    for (const value of Object.values(spans)) expect(Number.isFinite(value)).toBe(true);
  });

  it("never fires without the feature, and rendering is unaffected (§V12)", async () => {
    const { backend } = await harness();
    let fired = 0;
    backend.onGpuTimings(() => {
      fired += 1;
    });
    const plan = await backend.compile(fixturePlan());
    backend.render(plan, frameInputs(0));
    await backend.whenSettled();
    expect(fired).toBe(0);
    expect(backend.status.framesSubmitted).toBe(1);
  });
});

describe("vgpu backend — standalone shader validation (T195, §V27)", () => {
  it("reports honestly when the device cannot validate at all", async () => {
    const { backend } = await harness();
    const result = await backend.compileShader("total garbage {", { label: "editor.wgsl" });
    // The mock device has no getCompilationInfo: unknown, NOT broken.
    expect(result.validated).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]?.code).toBe(BackendDiagnosticCode.shaderValidationUnavailable);
  });
});

describe("vgpu backend — timer-driven loop (T109, §V49)", () => {
  it("drives frames off setInterval through the same frame path as rAF", async () => {
    const { backend, diagnostics } = await harness();
    const plan = await backend.compile(fixturePlan());

    let ticks = 0;
    const control = backend.loop(
      () => {
        ticks += 1;
        backend.render(plan, frameInputs(ticks));
      },
      { scheduler: "timer", fps: 200 },
    );
    await until(() => ticks >= 3, "timer loop ticks");
    control.stop();

    const settled = backend.status.framesSubmitted;
    expect(settled).toBeGreaterThanOrEqual(3);
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    // Stopped means stopped: no more ticks arrive afterwards.
    const after = ticks;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(ticks).toBe(after);
  });

  it("a timer loop registered mid-recovery starts when the device returns", async () => {
    const { backend, host } = await harness();
    const plan = await backend.compile(fixturePlan());

    const generation = backend.status.deviceGeneration;
    host.loseDevice();
    let ticks = 0;
    // Whether this lands mid-recovery or just after, it must end up running.
    const control = backend.loop(
      () => {
        ticks += 1;
        backend.render(plan, frameInputs(ticks));
      },
      { scheduler: "timer", fps: 200 },
    );
    await until(() => backend.status.deviceGeneration > generation, "device rebuild");
    await until(() => ticks > 0, "loop running after recovery");
    control.stop();
    expect(ticks).toBeGreaterThan(0);
  });
});

describe("vgpu backend — the loop follows a frame source (§T1391b, §V202, T303)", () => {
  /** A window stand-in whose frames arrive only when the test flushes them. */
  function manualSource() {
    let next = 1;
    const queue = new Map<number, (time: number) => void>();
    return {
      closed: false,
      requestAnimationFrame(callback: (time: number) => void) {
        const id = next++;
        queue.set(id, callback);
        return id;
      },
      cancelAnimationFrame(id: number) {
        queue.delete(id);
      },
      pending: () => queue.size,
      flush() {
        const due = [...queue.values()];
        queue.clear();
        for (const callback of due) callback(0);
      },
    };
  }

  it("runs on the source's frames while one is set, and on its own realm's again after", async () => {
    const { backend } = await harness();
    const plan = await backend.compile(fixturePlan());
    const source = manualSource();
    backend.setFrameSource?.(source);

    let ticks = 0;
    const control = backend.loop(() => {
      ticks += 1;
      backend.render(plan, frameInputs(ticks));
    }, { fps: 1000 });

    // Nothing arrives from this realm while the source holds the loop: a hidden editor
    // tab's frames must not be what the show waits on.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(ticks).toBe(0);
    expect(source.pending()).toBe(1);

    for (let index = 0; index < 5; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
      source.flush();
    }
    expect(ticks).toBeGreaterThanOrEqual(3);

    // Back to this realm: the source is released and frames keep coming without it.
    backend.setFrameSource?.(null);
    expect(source.pending()).toBe(0);
    const before = ticks;
    await until(() => ticks > before, "realm frames after the source is released");
    control.stop();
  });

  it("falls back to its own realm instead of stalling when the source window has closed", async () => {
    const { backend } = await harness();
    const plan = await backend.compile(fixturePlan());
    const source = manualSource();
    backend.setFrameSource?.(source);
    let ticks = 0;
    const control = backend.loop(() => {
      ticks += 1;
      backend.render(plan, frameInputs(ticks));
    }, { fps: 1000 });
    source.closed = true;
    source.flush();
    await until(() => ticks > 1, "realm frames after the source closed");
    control.stop();
  });

  /*
   * T1409b — `frames` is what previews, viewer synthesis and the Syphon/NDI pump schedule
   * on. Each of those loops re-requests from inside its tick, so a request that is already
   * WAITING when the source changes is the one that matters: left on a hidden editor's rAF
   * it is never answered, and the loop is dead until the editor comes back.
   */
  it("answers `frames` requests from the source, and moves a waiting request when the source changes", async () => {
    const { backend } = await harness();
    const frames = backend.frames!;
    const source = manualSource();
    let answered = 0;
    // T1488b: `foreign` names who answers — what previews' hidden-page step keys on.
    expect(frames.foreign).toBe(false);

    // Waiting on this realm's frames when the perform window takes over.
    frames.requestAnimationFrame(() => (answered += 1));
    backend.setFrameSource?.(source);
    expect(frames.foreign).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(answered).toBe(0);
    expect(source.pending()).toBe(1);
    source.flush();
    expect(answered).toBe(1);

    // Waiting on the source when it is released: this realm answers it instead.
    frames.requestAnimationFrame(() => (answered += 1));
    backend.setFrameSource?.(null);
    expect(frames.foreign).toBe(false);
    expect(source.pending()).toBe(0);
    await until(() => answered === 2, "a waiting request answered by this realm after release");

    // A cancelled request is answered by nobody, wherever it was waiting.
    backend.setFrameSource?.(source);
    const id = frames.requestAnimationFrame(() => (answered += 1));
    frames.cancelAnimationFrame(id);
    expect(source.pending()).toBe(0);
  });

  it("answers `frames` from this realm once the source window has closed", async () => {
    const { backend } = await harness();
    const source = manualSource();
    backend.setFrameSource?.(source);
    source.closed = true;
    expect(backend.frames!.foreign).toBe(false);
    let answered = 0;
    backend.frames!.requestAnimationFrame(() => (answered += 1));
    expect(source.pending()).toBe(0);
    await until(() => answered === 1, "this realm's frame after the source closed");
  });
});

describe("vgpu backend — presentation seam (T87, §V64/§V70)", () => {
  /** A structural canvas whose webgpu context textures come from the live mock device. */
  function stubCanvas(host: MockGpuHost) {
    let frames = 0;
    const context = {
      configure() {},
      unconfigure() {},
      getCurrentTexture: () => {
        frames += 1;
        const device = host.device;
        if (!device) throw new Error("no live mock device");
        return device.createTexture({
          size: [64, 64],
          format: "rgba8unorm",
          usage: ["render_attachment", "texture_binding"] as unknown as GPUTextureUsageFlags,
        });
      },
    };
    return {
      canvas: { width: 64, height: 64, getContext: (kind: string) => (kind === "webgpu" ? context : null) },
      presentedFrames: () => frames,
    };
  }

  it("presents a compiled output to a handed-in canvas, GPU-to-GPU", async () => {
    const { backend, host, diagnostics } = await harness();
    const plan = await backend.compile(fixturePlan());
    const { canvas, presentedFrames } = stubCanvas(host);

    backend.present(canvas, { outputId: "output" });
    backend.render(plan, frameInputs(0));
    const afterFirst = presentedFrames();
    backend.render(plan, frameInputs(1));

    // vgpu may pull the context texture more than once per frame; what matters is
    // that every rendered frame reaches the canvas.
    expect(afterFirst).toBeGreaterThan(0);
    expect(presentedFrames()).toBeGreaterThan(afterFirst);
    // §V7/§V48: presenting is a blit, never a readback.
    expect(backend.status.readbacks).toBe(0);
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });

  it("presents the same output on multiple surfaces at once (§V70)", async () => {
    const { backend, host } = await harness();
    const plan = await backend.compile(fixturePlan());
    const first = stubCanvas(host);
    const second = stubCanvas(host);

    backend.present(first.canvas, { outputId: "output" });
    backend.present(second.canvas, { outputId: "output" });
    backend.render(plan, frameInputs(0));

    expect(first.presentedFrames()).toBeGreaterThan(0);
    expect(second.presentedFrames()).toBeGreaterThan(0);
  });

  /**
   * §T1391b — a perform window shows its Window Out's target 1:1. The CSS box is whatever
   * the OS window is; the backing store must be the target's W × H, and must follow a
   * recompile that resizes the target. The layout-sized case beside it is the control: the
   * same canvas, sized by its box, is a different number.
   */
  it("sizes a source-sized surface to its target, not its box, and follows a recompile", async () => {
    const { backend, host } = await harness();
    const small = await backend.compile(fixturePlan({ size: [640, 360] }));
    const sourced = { ...stubCanvas(host).canvas, clientWidth: 800, clientHeight: 600 };
    const boxed = { ...stubCanvas(host).canvas, clientWidth: 800, clientHeight: 600 };
    backend.present(sourced, { outputId: "output", sizing: "source" });
    backend.present(boxed, { outputId: "output" });
    backend.render(small, frameInputs(0));
    expect({ width: sourced.width, height: sourced.height }).toEqual({ width: 640, height: 360 });
    expect({ width: boxed.width, height: boxed.height }).toEqual({ width: 800, height: 600 });

    const large = await backend.compile(fixturePlan({ size: [1280, 720] }));
    backend.render(large, frameInputs(1));
    expect({ width: sourced.width, height: sourced.height }).toEqual({ width: 1280, height: 720 });
  });

  it("sizes a layout surface by the density of the window the canvas lives in (§T1391b)", async () => {
    const { backend, host } = await harness();
    const plan = await backend.compile(fixturePlan());
    // A canvas in a second window on a 2× screen, while this realm reports no ratio (1).
    const elsewhere = {
      ...stubCanvas(host).canvas,
      clientWidth: 800,
      clientHeight: 600,
      ownerDocument: { defaultView: { devicePixelRatio: 2 } },
    };
    backend.present(elsewhere, { outputId: "output" });
    backend.render(plan, frameInputs(0));
    expect({ width: elsewhere.width, height: elsewhere.height }).toEqual({ width: 1600, height: 1200 });
  });

  it("a surface attached before any compile lights up after one", async () => {
    const { backend, host, diagnostics } = await harness();
    const { canvas, presentedFrames } = stubCanvas(host);

    backend.present(canvas, { outputId: "output" });
    const plan = await backend.compile(fixturePlan());
    backend.render(plan, frameInputs(0));

    expect(presentedFrames()).toBeGreaterThan(0);
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });

  it("setOutput repoints a live surface, and presenting a feedback output tracks the swap", async () => {
    const { backend, host, diagnostics } = await harness();
    const plan = await backend.compile(fixturePlan());
    const { canvas, presentedFrames } = stubCanvas(host);

    const handle = backend.present(canvas, { outputId: "output" });
    backend.render(plan, frameInputs(0));
    const beforeSwitch = presentedFrames();
    handle.setOutput("history"); // a ping-pong output: rebinds every frame
    expect(handle.outputId).toBe("history");
    backend.render(plan, frameInputs(1));
    backend.render(plan, frameInputs(2));

    expect(beforeSwitch).toBeGreaterThan(0);
    expect(presentedFrames()).toBeGreaterThan(beforeSwitch);
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });

  it("keeps presenting across a structural recompile", async () => {
    const { backend, host, diagnostics } = await harness();
    const first = await backend.compile(fixturePlan());
    const { canvas, presentedFrames } = stubCanvas(host);
    backend.present(canvas, { outputId: "output" });
    backend.render(first, frameInputs(0));

    const beforeRecompile = presentedFrames();
    const second = await backend.compile(fixturePlan({ generateShader: GENERATE_WGSL_EDITED }));
    backend.render(second, frameInputs(1));

    expect(beforeRecompile).toBeGreaterThan(0);
    expect(presentedFrames()).toBeGreaterThan(beforeRecompile);
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });

  it("re-establishes surfaces after device loss (§V23)", async () => {
    const { backend, host, diagnostics } = await harness();
    const plan = await backend.compile(fixturePlan());
    const { canvas, presentedFrames } = stubCanvas(host);
    backend.present(canvas, { outputId: "output" });
    backend.render(plan, frameInputs(0));

    const generation = backend.status.deviceGeneration;
    host.loseDevice();
    await until(() => backend.status.deviceGeneration > generation, "device rebuild");
    await backend.whenSettled();

    const beforeLoss = presentedFrames();
    const recompiled = await backend.compile(fixturePlan());
    backend.render(recompiled, frameInputs(1));
    expect(beforeLoss).toBeGreaterThan(0);
    expect(presentedFrames()).toBeGreaterThan(beforeLoss);
    expect(diagnostics.filter((d) => d.code === BackendDiagnosticCode.presentFailed)).toEqual([]);
  });

  it("dispose frees the canvas for a new presentation", async () => {
    const { backend, host } = await harness();
    await backend.compile(fixturePlan());
    const { canvas } = stubCanvas(host);

    const handle = backend.present(canvas, { outputId: "output" });
    handle.dispose();
    // vgpu guards one live surface per canvas; a disposed one must release its claim.
    const again = backend.present(canvas, { outputId: "output" });
    expect(again.id).not.toBe(handle.id);
  });
});

describe("vgpu backend — preview host (T161, §V7, §V28)", () => {
  const PREVIEW_WGSL = wgsl`@group(0) @binding(0) var previewSampler: sampler;
@group(0) @binding(1) var previewSource: texture_2d<f32>;
@fragment
fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
  return textureSample(previewSource, previewSampler, uv);
}`;

  /** One tile sampling the MAIN program's "output" target as an external binding. */
  function tileProgram(signature = "p1") {
    return {
      resources: [
        { kind: "sampler" as const, id: "preview:sampler", filter: "linear" as const },
        { kind: "target" as const, id: "preview:tile:0", size: [192, 108] as const, format: "rgba8unorm" as const },
      ],
      passes: [
        {
          kind: "effect" as const,
          id: "preview:pass:0",
          shader: PREVIEW_WGSL,
          target: "preview:tile:0",
          samplers: [{ binding: "previewSampler", resourceId: "preview:sampler" }],
          textures: [{ binding: "previewSource", resourceId: "output" }],
        },
      ],
      signature,
    };
  }

  function frameCommand() {
    return {
      refresh: ["preview:pass:0"],
      composite: [
        { ref: { nodeId: "n", portId: "out" }, resourceId: "preview:tile:0", dest: { x: 8, y: 8, width: 96, height: 54 } },
      ],
      surface: { size: [800, 600] as const, dpr: 2 },
    };
  }

  function previewCanvas(host: MockGpuHost) {
    let frames = 0;
    let configured: Record<string, unknown> | undefined;
    const context = {
      configure(options: Record<string, unknown>) {
        configured = options;
      },
      unconfigure() {},
      getCurrentTexture: () => {
        frames += 1;
        const device = host.device;
        if (!device) throw new Error("no live mock device");
        return device.createTexture({
          size: [1600, 1200],
          format: "rgba8unorm",
          usage: ["render_attachment", "texture_binding"] as unknown as GPUTextureUsageFlags,
        });
      },
    };
    return {
      canvas: { width: 1600, height: 1200, getContext: (kind: string) => (kind === "webgpu" ? context : null) },
      surfaceFrames: () => frames,
      configured: () => configured,
    };
  }

  it("creates a TRANSPARENT overlay surface — opaque hid the entire app (V106)", async () => {
    const { backend, host } = await harness();
    await backend.compile(fixturePlan());
    const { canvas, configured } = previewCanvas(host);
    const preview = backend.previewHost(canvas);
    preview.setPreviewProgram(tileProgram());

    // The canvas context must composite with alpha; "opaque" paints black even under a
    // transparent clear. Asserted at the configure() call the surface actually made.
    expect(configured()?.["alphaMode"]).toBe("premultiplied");
    // And the clear itself must be zero-alpha — vgpu defaults to opaque black. Pinned
    // at the source since the surface object is not exposed past creation.
    const source = readFileSync(fileURLToPath(new URL("./vgpu-backend.ts", import.meta.url)), "utf8");
    const previewSurface = source.slice(source.indexOf('label: "previews"'), source.indexOf('label: "previews"') + 200);
    expect(previewSurface).toContain("clearColor: [0, 0, 0, 0]");
    preview.dispose();
  });

  it("renders a tile from a main output and composites it to the shared surface", async () => {
    const { backend, host, diagnostics } = await harness();
    const plan = await backend.compile(fixturePlan());
    const { canvas, surfaceFrames } = previewCanvas(host);

    const preview = backend.previewHost(canvas);
    preview.setPreviewProgram(tileProgram());

    backend.render(plan, frameInputs(0));
    preview.presentPreviews(frameCommand());

    expect(surfaceFrames()).toBeGreaterThan(0);
    // §V7/§V48: the whole path is GPU-to-GPU.
    expect(backend.status.readbacks).toBe(0);
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    preview.dispose();
  });

  /**
   * T1329b — THE BACKING STORE IS HELD FOR THE DURATION OF A PANE-RESIZE GESTURE.
   *
   * Assigning `canvas.width` reallocates the drawing buffer and CLEARS it, and a surface
   * sized from its CSS box does that once per frame — measured on E32 Pasture, 80 writes
   * across one 40-move drag of the bottom divider, all of them from the per-frame sizing.
   * The hold is what turns those 40 frames of reallocation into ONE, on release.
   *
   * Both halves are here, because a hold that never releases is the worse bug: the size
   * must not move while held, AND it must be correct the moment the gesture ends.
   */
  it("holds the backing store through a gesture and resizes once on release (§V8)", async () => {
    const { backend, host } = await harness();
    const plan = await backend.compile(fixturePlan());
    const { canvas } = previewCanvas(host);
    // A LAID-OUT canvas: the CSS box is what the surface sizes from, and it is what a
    // pane drag changes every frame.
    const laidOut = { ...canvas, clientWidth: 800, clientHeight: 600 };
    const preview = backend.previewHost(laidOut);
    preview.setPreviewProgram(tileProgram());

    preview.presentPreviews(frameCommand());
    const settled = { width: laidOut.width, height: laidOut.height };
    expect(settled).toEqual({ width: 800, height: 600 });

    // The gesture: the divider moves, so the box changes on every frame of it.
    backend.setSurfaceResizeHold(true);
    for (const height of [560, 520, 480, 440]) {
      laidOut.clientHeight = height;
      backend.render(plan, frameInputs(0));
      preview.presentPreviews(frameCommand());
      // Not one reallocation through the whole drag — the bitmap is scaled into the box
      // by the browser instead, which is the trade this feature makes.
      expect({ width: laidOut.width, height: laidOut.height }).toEqual(settled);
    }

    backend.setSurfaceResizeHold(false);
    // And the release catches up immediately, without waiting for another frame: a stale
    // picture after the gesture is exactly what a debounce would have shipped.
    expect({ width: laidOut.width, height: laidOut.height }).toEqual({ width: 800, height: 440 });
    preview.dispose();
  });

  it("an unchanged signature does not rebuild the tile resources (§V8)", async () => {
    const { backend, host } = await harness();
    await backend.compile(fixturePlan());
    const { canvas } = previewCanvas(host);
    const preview = backend.previewHost(canvas);

    preview.setPreviewProgram(tileProgram("same"));
    const modules = snapshot(host.instrumentation).createShaderModule ?? 0;
    preview.setPreviewProgram(tileProgram("same"));
    expect(snapshot(host.instrumentation).createShaderModule).toBe(modules);
    preview.dispose();
  });

  /**
   * T257 (§V162): the flicker root cause. buildPreviewHost used to rebuild from
   * emptyCarryOver, so ANY program change destroyed and recreated EVERY tile — one node
   * crossing the screen edge blanked all previews. The T143 per-entry diff now applies:
   * a tile whose structure key survives keeps its object and its contents.
   */
  it("carries surviving tiles across a preview program change (T257, §V162)", async () => {
    const { backend, host } = await harness();
    await backend.compile(fixturePlan());
    const { canvas } = previewCanvas(host);
    const preview = backend.previewHost(canvas);

    const tiles = (count: number, signature: string) => ({
      resources: [
        { kind: "sampler" as const, id: "preview:sampler", filter: "linear" as const },
        ...Array.from({ length: count }, (_, i) => ({
          kind: "target" as const,
          id: `preview:tile:${i}`,
          size: [192, 108] as const,
          format: "rgba8unorm" as const,
        })),
      ],
      passes: Array.from({ length: count }, (_, i) => ({
        kind: "effect" as const,
        id: `preview:pass:${i}`,
        shader: PREVIEW_WGSL,
        target: `preview:tile:${i}`,
        samplers: [{ binding: "previewSampler", resourceId: "preview:sampler" }],
        textures: [{ binding: "previewSource", resourceId: "output" }],
      })),
      signature,
    });

    preview.setPreviewProgram(tiles(2, "two"));
    expect(preview.lastBuildStats).toMatchObject({ resourcesCreated: 3, effectsBuilt: 2 });

    // One MORE tile: the two existing tiles and their effects must carry, not rebuild.
    preview.setPreviewProgram(tiles(3, "three"));
    expect(preview.lastBuildStats).toMatchObject({
      resourcesCreated: 1,
      resourcesReused: 3, // 2 tiles + the sampler
      effectsBuilt: 1,
      effectsReused: 2,
    });

    // One FEWER: nothing new is allocated at all; the survivors carry.
    preview.setPreviewProgram(tiles(2, "two-again"));
    expect(preview.lastBuildStats).toMatchObject({ resourcesCreated: 0, resourcesReused: 3, effectsReused: 2 });
    preview.dispose();
  });

  /**
   * T258: fault isolation + the retry that ends the blackout. A preview program racing
   * the main compile references outputs the current main program lacks; strict
   * building threw the whole set away and the retry fired only before the FIRST
   * compile — so one bad binding blacked out every preview, permanently.
   */
  it("builds a PARTIAL set around a bad binding and keeps the good tiles (T258)", async () => {
    const { backend, host, diagnostics } = await harness();
    await backend.compile(fixturePlan());
    const { canvas, surfaceFrames } = previewCanvas(host);
    const preview = backend.previewHost(canvas);

    preview.setPreviewProgram({
      resources: [
        { kind: "sampler" as const, id: "preview:sampler", filter: "linear" as const },
        { kind: "target" as const, id: "preview:tile:0", size: [192, 108] as const, format: "rgba8unorm" as const },
        { kind: "target" as const, id: "preview:tile:1", size: [192, 108] as const, format: "rgba8unorm" as const },
      ],
      passes: [
        {
          kind: "effect" as const,
          id: "preview:pass:0",
          shader: PREVIEW_WGSL,
          target: "preview:tile:0",
          samplers: [{ binding: "previewSampler", resourceId: "preview:sampler" }],
          textures: [{ binding: "previewSource", resourceId: "output" }],
        },
        {
          kind: "effect" as const,
          id: "preview:pass:1",
          shader: PREVIEW_WGSL,
          target: "preview:tile:1",
          // The race shape: an output id the CURRENT main program does not have.
          samplers: [{ binding: "previewSampler", resourceId: "preview:sampler" }],
          textures: [{ binding: "previewSource", resourceId: "target:ghost:out" }],
        },
      ],
      signature: "partial",
    });

    // The bad binding is reported (as a warning — the preview keeps running)...
    expect(
      diagnostics.some(
        (d) => d.code === BackendDiagnosticCode.unknownResource && d.severity === "warning",
      ),
    ).toBe(true);
    // ...and the GOOD tile was built and presents. One bad binding = one absent tile.
    expect(preview.lastBuildStats?.effectsBuilt).toBe(1);
    preview.presentPreviews({
      refresh: ["preview:pass:0"],
      composite: [
        { ref: { nodeId: "n", portId: "out" }, resourceId: "preview:tile:0", dest: { x: 0, y: 0, width: 96, height: 54 } },
      ],
      surface: { size: [800, 600] as const, dpr: 1 },
    });
    expect(surfaceFrames()).toBeGreaterThan(0);

    // Every subsequent STRUCTURAL main compile retries a dirty host — not just the
    // first one. The retry is visible in the stats: the good tile CARRIES (§V162)
    // instead of rebuilding, which also proves the retry ran a fresh build.
    await backend.compile(fixturePlan({ generateShader: GENERATE_WGSL_EDITED }));
    expect(preview.lastBuildStats).toMatchObject({ effectsBuilt: 0, effectsReused: 1 });
    preview.dispose();
  });

  /**
   * T311 (§V209): the retry must ride an UNCONDITIONAL path. T258 hung it on the main
   * compile — which the recompile classifier (T308) makes rarer: once a uniform-only
   * edit stops reaching `backend.compile`, a dirty preview would stay black through
   * any amount of knob-turning. Frame entry happens as long as anything renders at
   * all, so the heal cannot be optimised away; a persistent failure backs off instead
   * of rebuilding sixty times a second, and a healthy host costs nothing.
   */
  it("retries a dirty host at frame entry, without a compile, and backs off (T311)", async () => {
    const { backend, host } = await harness();
    const plan = await backend.compile(fixturePlan());
    const { canvas } = previewCanvas(host);
    const preview = backend.previewHost(canvas);

    preview.setPreviewProgram({
      resources: [
        { kind: "sampler" as const, id: "preview:sampler", filter: "linear" as const },
        { kind: "target" as const, id: "preview:tile:0", size: [192, 108] as const, format: "rgba8unorm" as const },
        { kind: "target" as const, id: "preview:tile:1", size: [192, 108] as const, format: "rgba8unorm" as const },
      ],
      passes: [
        {
          kind: "effect" as const,
          id: "preview:pass:0",
          shader: PREVIEW_WGSL,
          target: "preview:tile:0",
          samplers: [{ binding: "previewSampler", resourceId: "preview:sampler" }],
          textures: [{ binding: "previewSource", resourceId: "output" }],
        },
        {
          kind: "effect" as const,
          id: "preview:pass:1",
          shader: PREVIEW_WGSL,
          target: "preview:tile:1",
          samplers: [{ binding: "previewSampler", resourceId: "preview:sampler" }],
          textures: [{ binding: "previewSource", resourceId: "target:ghost:out" }],
        },
      ],
      signature: "partial",
    });
    expect(preview.lastBuildStats?.effectsBuilt).toBe(1);
    const statsAfterAttach = preview.lastBuildStats;

    // A render ALONE — no compile anywhere near it — reruns the build. A fresh stats
    // object proves the attempt; the good tile CARRIES through it (§V162).
    backend.render(plan, frameInputs(0));
    expect(preview.lastBuildStats).not.toBe(statsAfterAttach);
    expect(preview.lastBuildStats).toMatchObject({ effectsBuilt: 0, effectsReused: 1 });

    // Still failing, so the next frame is inside the backoff window: no new attempt.
    const statsAfterRetry = preview.lastBuildStats;
    backend.render(plan, frameInputs(1));
    expect(preview.lastBuildStats).toBe(statsAfterRetry);
    preview.dispose();
  });

  it("leaves a HEALTHY host alone at frame entry (T311)", async () => {
    const { backend, host } = await harness();
    const plan = await backend.compile(fixturePlan());
    const { canvas } = previewCanvas(host);
    const preview = backend.previewHost(canvas);
    preview.setPreviewProgram(tileProgram());
    const statsAfterAttach = preview.lastBuildStats;

    backend.render(plan, frameInputs(0));
    backend.render(plan, frameInputs(1));
    // Same stats object: no rebuild was attempted, because nothing was dirty.
    expect(preview.lastBuildStats).toBe(statsAfterAttach);
    preview.dispose();
  });

  it("keeps presenting after a structural recompile of the main program (T143 interplay)", async () => {
    const { backend, host, diagnostics } = await harness();
    const first = await backend.compile(fixturePlan());
    const { canvas, surfaceFrames } = previewCanvas(host);
    const preview = backend.previewHost(canvas);
    preview.setPreviewProgram(tileProgram());
    backend.render(first, frameInputs(0));
    preview.presentPreviews(frameCommand());

    const second = await backend.compile(fixturePlan({ generateShader: GENERATE_WGSL_EDITED }));
    backend.render(second, frameInputs(1));
    const before = surfaceFrames();
    preview.presentPreviews(frameCommand());

    expect(surfaceFrames()).toBeGreaterThan(before);
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    preview.dispose();
  });

  it("comes back after device loss with the retained program (§V23)", async () => {
    const { backend, host, diagnostics } = await harness();
    const plan = await backend.compile(fixturePlan());
    const { canvas, surfaceFrames } = previewCanvas(host);
    const preview = backend.previewHost(canvas);
    preview.setPreviewProgram(tileProgram());
    backend.render(plan, frameInputs(0));
    preview.presentPreviews(frameCommand());

    const generation = backend.status.deviceGeneration;
    host.loseDevice();
    await until(() => backend.status.deviceGeneration > generation, "device rebuild");
    await backend.whenSettled();

    const recompiled = await backend.compile(fixturePlan());
    backend.render(recompiled, frameInputs(1));
    const before = surfaceFrames();
    preview.presentPreviews(frameCommand());

    expect(surfaceFrames()).toBeGreaterThan(before);
    expect(diagnostics.filter((d) => d.code === BackendDiagnosticCode.presentFailed)).toEqual([]);
    preview.dispose();
  });
});

describe("vgpu backend — per-resource reuse across recompiles (T143, §V22)", () => {
  it("adding an unrelated node carries the feedback pair over instead of recreating it", async () => {
    const { backend, host, diagnostics } = await harness();
    const first = await backend.compile(fixturePlan());
    backend.render(first, frameInputs(0));
    backend.render(first, frameInputs(1));

    const shaderModules = snapshot(host.instrumentation).createShaderModule ?? 0;
    const resets = backend.status.temporalResets;

    const second = await backend.compile(fixturePlan({ extraGenerator: true }));
    backend.render(second, frameInputs(2));

    // scene + output + history + sampler carried; only "extra" is new.
    expect(backend.status.lastBuild).toEqual({
      resourcesCreated: 1,
      resourcesReused: 4,
      effectsBuilt: 1,
      effectsReused: 3,
      // T1882b: the main-thread share of the build, a measurement.
      syncMs: expect.any(Number),
    });
    // Only the new pass compiled a shader — carried effects skipped compilation.
    expect(snapshot(host.instrumentation).createShaderModule).toBe(shaderModules + 1);
    // The carried pair was never cleared or recreated: its CONTENTS survived the edit.
    expect(backend.status.temporalResets).toBe(resets);
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });

  it("a shader edit rebuilds that effect alone; everything else is carried", async () => {
    const { backend } = await harness();
    await backend.compile(fixturePlan());

    await backend.compile(fixturePlan({ generateShader: GENERATE_WGSL_EDITED }));

    expect(backend.status.lastBuild).toEqual({
      resourcesCreated: 0,
      resourcesReused: 4,
      effectsBuilt: 1, // generate
      effectsReused: 2, // feedback + composite
      // T1882b: the main-thread share of the build, a measurement.
      syncMs: expect.any(Number),
    });
  });

  it("a full first build reports zero reuse", async () => {
    const { backend } = await harness();
    await backend.compile(fixturePlan());
    expect(backend.status.lastBuild).toEqual({
      resourcesCreated: 4,
      resourcesReused: 0,
      effectsBuilt: 3,
      effectsReused: 0,
      // T1882b: the main-thread share of the build, a measurement.
      syncMs: expect.any(Number),
    });
  });
});

describe("vgpu backend — resize/compile reconciliation (R4)", () => {
  it("does not rebuild when the compiler hands back the sizes resize() already applied", async () => {
    const { backend } = await harness();
    const plan = await backend.compile(fixturePlan());
    backend.render(plan, frameInputs(0));
    const builds = backend.status.resourceBuilds;

    backend.resize("scene", [128, 128]);
    backend.resize("output", [128, 128]);
    backend.resize("history", [128, 128]);
    const resets = backend.status.temporalResets;

    // The compiler re-propagates resolution and emits the same plan at the new size.
    // The signature was reconciled by resize(), so this must be a cache hit: no
    // rebuild, and — critically — no second feedback-history wipe (§V22).
    await backend.compile(fixturePlan({ size: [128, 128] }));
    expect(backend.status.resourceBuilds).toBe(builds);
    expect(backend.status.temporalResets).toBe(resets);
  });

  it("does rebuild when the compiler asks for a size the live targets no longer have", async () => {
    const { backend } = await harness();
    await backend.compile(fixturePlan());
    const builds = backend.status.resourceBuilds;

    backend.resize("scene", [128, 128]);

    // The plan still says 64×64 for scene — descriptors no longer match, so this is a
    // real structural change, not a spurious cache hit on stale descriptors.
    await backend.compile(fixturePlan());
    expect(backend.status.resourceBuilds).toBe(builds + 1);
  });

  it("keeps the memory estimate in step with live resizes (§V24)", async () => {
    const { backend } = await harness();
    await backend.compile(fixturePlan());
    const before = backend.status.estimatedResourceBytes;

    backend.resize("scene", [128, 128]);
    // scene is rgba16float: 128² − 64² pixels at 8 bytes each.
    expect(backend.status.estimatedResourceBytes).toBe(before + (128 * 128 - 64 * 64) * 8);
  });
});

describe("vgpu backend — capability truth (T96, revised T150)", () => {
  it("reports every renderable format; filterability is per-binding, via features", async () => {
    // r32float is always RENDERABLE (textureLoad reads it anywhere); whether it can be
    // SAMPLED through a sampler is the float32-filterable feature's business, checked by
    // the compiler per texture binding rather than by hiding the format.
    const plain = await harness();
    expect(plain.backend.capabilities?.formats).toContain("r32float");
    expect(plain.backend.capabilities?.formats).toContain("rgba16float");
    expect(plain.backend.capabilities?.features).not.toContain("float32-filterable");

    const filterable = await harness(
      { features: ["float32-filterable"] },
      { requiredFeatures: ["float32-filterable"] },
    );
    expect(filterable.backend.capabilities?.features).toContain("float32-filterable");
  });
});

describe("vgpu backend — recovery hardening (T98)", () => {
  /** Wraps the mock host so `create` fails a set number of times before succeeding. */
  function flaky(inner: MockGpuHost, failures: number): MockGpuHost & { setFailures(n: number): void } {
    let remaining = failures;
    return {
      ...inner,
      get instrumentation() {
        return inner.instrumentation;
      },
      get sessionsCreated() {
        return inner.sessionsCreated;
      },
      loseDevice: (info) => inner.loseDevice(info),
      setFailures(n: number) {
        remaining = n;
      },
      async create(options) {
        if (remaining > 0) {
          remaining -= 1;
          throw new Error("adapter unavailable (simulated)");
        }
        return inner.create(options);
      },
    };
  }

  it("retries the rebuild and recovers on a later attempt", async () => {
    const inner = mockGpuHost();
    const host = flaky(inner, 0);
    const backend = createVgpuBackend({ host, retryDelay: () => Promise.resolve() });
    teardown.push(() => backend.dispose());
    await backend.initialize({});
    await backend.compile(fixturePlan());

    const generation = backend.status.deviceGeneration;
    host.setFailures(2); // first two re-acquires fail, the third succeeds
    inner.loseDevice();
    await until(() => backend.status.deviceGeneration > generation, "recovery after retries");
    await backend.whenSettled();

    expect(backend.status.halted).toBe(false);
  });

  it("gives up after the attempt budget and comes back through recover()", async () => {
    const inner = mockGpuHost();
    const host = flaky(inner, 0);
    const diagnostics: RuntimeDiagnostic[] = [];
    const backend = createVgpuBackend({
      host,
      maxRebuildAttempts: 2,
      retryDelay: () => Promise.resolve(),
    });
    backend.onDiagnostic((d) => diagnostics.push(d));
    teardown.push(() => backend.dispose());
    await backend.initialize({});
    await backend.compile(fixturePlan());

    host.setFailures(Number.POSITIVE_INFINITY);
    inner.loseDevice();
    await until(
      () => diagnostics.some((d) => d.code === BackendDiagnosticCode.submissionHalted),
      "halt after exhausted retries",
    );
    expect(backend.status.halted).toBe(true);

    // The GPU comes back; an explicit recover() must not be a dead end (§V23).
    host.setFailures(0);
    await backend.recover();
    expect(backend.status.halted).toBe(false);
    expect(backend.status.deviceGeneration).toBe(2);
  });

  it("lets compile() wait out the recovery window instead of throwing (R9)", async () => {
    const inner = mockGpuHost();
    const host = flaky(inner, 0);
    // The retry gate holds the recovery open so the mid-recovery window is observable.
    let releaseRetry!: () => void;
    const gate = new Promise<void>((resolve) => (releaseRetry = resolve));
    const backend = createVgpuBackend({ host, retryDelay: () => gate });
    teardown.push(() => backend.dispose());
    await backend.initialize({});
    await backend.compile(fixturePlan());

    host.setFailures(1); // first re-acquire fails, second (after the gate) succeeds
    inner.loseDevice();
    await until(() => backend.status.halted, "loss observed");

    // Issued mid-recovery: previously this threw "called before initialize()".
    const pending = backend.compile(fixturePlan({ size: [32, 32] }));
    releaseRetry();
    const compiled = await pending;
    expect(compiled.id).toBeDefined();
    expect(backend.status.halted).toBe(false);
  });

  it("halts the loop after repeated frame errors instead of throwing into rAF forever", async () => {
    const { backend, diagnostics } = await harness();
    await backend.compile(fixturePlan());

    backend.loop(() => {
      throw new Error("pass exploded");
    });
    await until(
      () => diagnostics.some((d) => d.code === BackendDiagnosticCode.submissionHalted),
      "halt after frame-error streak",
    );

    expect(backend.status.halted).toBe(true);
    expect(diagnostics.some((d) => d.code === BackendDiagnosticCode.frameError)).toBe(true);

    // The session is still alive — recover() resumes without a device rebuild.
    const generation = backend.status.deviceGeneration;
    await backend.recover();
    expect(backend.status.halted).toBe(false);
    expect(backend.status.deviceGeneration).toBe(generation);
  });
});

describe("the idle cook gate (T254, §V157)", () => {
  /** A plan nothing in which reads the clock or holds state — fully static. */
  const staticPlan = () => ({
    resources: [{ kind: "target" as const, id: "flat", size: [8, 8] as const, format: "rgba8unorm" as const }],
    passes: [
      {
        kind: "effect" as const,
        id: "fill",
        shader: wgsl`@fragment\nfn fs(@location(0) uv: vec2f) -> @location(0) vec4f { return vec4f(uv, 0.0, 1.0); }`,
        target: "flat",
      },
    ],
    diagnostics: [],
  });

  it("skips idle frames of a static plan under 'auto', and only then", async () => {
    const { backend } = await harness();
    backend.setCookPolicy("auto");
    const compiled = await backend.compile(staticPlan());

    backend.render(compiled, frameInputs(0)); // first frame draws (fresh program is dirty)
    backend.render(compiled, frameInputs(1));
    backend.render(compiled, frameInputs(2));
    expect(backend.status.framesSkipped).toBe(2);

    // §V159: a value change at the backend entry point makes the next frame draw.
    backend.updateUniforms({ passId: "fill", values: {} });
    backend.render(compiled, frameInputs(3));
    expect(backend.status.framesSkipped).toBe(2);

    // "always" never skips — the permanent bisect switch (§V157).
    backend.setCookPolicy("always");
    backend.render(compiled, frameInputs(4));
    backend.render(compiled, frameInputs(5));
    expect(backend.status.framesSkipped).toBe(2);
  });

  it("never skips a plan that reads the clock or holds state", async () => {
    const { backend } = await harness();
    backend.setCookPolicy("auto");
    // The fixture plan has feedback (pingPong) and shared-frame uniforms: every frame.
    const compiled = await backend.compile(fixturePlan());
    backend.render(compiled, frameInputs(0));
    backend.render(compiled, frameInputs(1));
    backend.render(compiled, frameInputs(2));
    expect(backend.status.framesSkipped).toBe(0);
  });
});
