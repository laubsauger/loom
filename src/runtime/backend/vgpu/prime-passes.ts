import { compute, draw, effect } from "vgpu";
import type { Gpu, TargetSignature } from "vgpu";
import type { LogicalExecutionPlan } from "../../../domain/types/backend.ts";
import type { PassDescriptor, ResourceDescriptor } from "../plan.ts";
import { readExecutionPlan } from "../plan.ts";
import { keepWarmShaders, warmPreparedShader } from "./prepared-shader.ts";
import { drawStateOf } from "./resources.ts";

/**
 * T2007b — EVERY LOOK'S PASSES, BUILT ON THE DEVICE BEFORE THE FIRST GO.
 *
 * A look that is off is pruned, so its first switch on is a structural compile that builds
 * every pass it brings. T2005b moved the pipelines off the calling thread and kept what a
 * switch built for the session; what a FIRST switch still paid was preparing (reflecting)
 * each new shader and creating its module, 60-170 ms on Dawn for a pom-pom look. A show
 * runs from TouchDesigner's or Notch's habit instead: build at load, switch at run time.
 *
 * So after a document is installed the frame loop hands this every state the document's
 * banks can switch to (`app/look-states.ts`, one compiled plan at a time), and for every
 * effect, draw and dispatch pass the installed program would not carry it:
 *
 *  - prepares the shader and HOLDS the artifact (`warmPreparedShader`), so the switch's
 *    `preparedPassShader` finds it;
 *  - builds the pass's consumer with no bindings, which creates (or finds) its shader module,
 *    bind group layouts and pipeline layout in vgpu's per-device caches;
 *  - asks for its pipeline through the device's ASYNC path (`compile(signature)`), into the
 *    store the switch's own `compile` reads.
 *
 * Nothing is kept but the artifacts: the consumer is dropped, and its module, layouts and
 * pipeline live where vgpu keeps every one it ever built (`pipeline-store.js`, for the life
 * of the device). A switch then builds its consumers from cache hits: no reflection, no
 * module, no pipeline.
 *
 * ## Off the frame
 *
 * In the idle time the frame loop GRANTS (`slot`), one slot after each frame it renders:
 * a slot either takes the next plan (the app compiles one state of the document there) or
 * primes passes while the next one's cost, guessed from its WGSL's length at the rate the
 * builds so far ran, still fits (the first of a slot always runs: a module is created
 * whole). Measured on the pom-pom show, the same work in back-to-back macrotasks held a
 * 60 Hz loop to a median 32 ms between frames. A newer call stops an older one; so does
 * anything `blocked` says (a frame encoding, a lost device).
 *
 * ## Errors stay the switch's to tell
 *
 * Each build runs in a device error scope; what it catches goes to `onBuildError` (the
 * backend keeps the reason against the source, T1523b(c), because vgpu now holds the
 * invalid module and the switch's own build would be told nothing new). A CPU-side refusal
 * and a pipeline the device rejects are dropped: the switch builds them again in its own
 * scope and reports them as it always did.
 *
 * ## Bounded
 *
 * By the document: every state its banks can switch to, each pass once (`primed`, by pass
 * id, kind and bytes). When a warm-up runs to its end, the warm artifacts of passes it did
 * not meet are let go. The bytes are held as the plan's own string, never copied into a key
 * (T2011b: a key of kind, id and WGSL was a second copy of every primed shader).
 */
export interface PassPrimer {
  /** The device the primed objects belong to; a primer is made per device. */
  readonly gpu: Gpu;
  prime(plans: AsyncIterator<LogicalExecutionPlan | null>, hooks: PrimeHooks): Promise<PrimeReport>;
  /** Stops a running warm-up. */
  stop(): void;
}

export interface PrimeHooks {
  /** The installed program would carry this pass as it is: nothing to build. */
  readonly live: (pass: PassDescriptor) => boolean;
  /** True while building now would be wrong (a frame is encoding, the device went away). */
  readonly blocked: () => boolean;
  /** The device rejected a build; `message` is what its scope caught. */
  readonly onBuildError: (shader: string, message: string) => void;
  /** Resolves when the frame loop has idle time to give, with how many milliseconds of it. */
  readonly slot: () => Promise<number>;
  /** Measures time (the backend's clock); never read by anything but the slot's budget. */
  readonly now: () => number;
}

export interface PrimeReport {
  /** The plans taken from the iterator. */
  readonly plans: number;
  /** Passes primed this run (not already primed, not carried by the installed program). */
  readonly passes: number;
  /** Distinct WGSL sources among every pass the run met. */
  readonly sources: number;
  /** True when the run met the iterator's end; false when it was stopped or superseded. */
  readonly complete: boolean;
  /** The longest task, in milliseconds (a plan's compile or a run of primes). */
  readonly longestTaskMs: number;
}

/** The signature a pass's pipeline is keyed on, from the resource it renders into (`resources.ts`'s targets). */
export function passSignature(resource: ResourceDescriptor | undefined): TargetSignature | undefined {
  if (resource === undefined) return undefined;
  if (resource.kind === "target") {
    return {
      colors: [resource.format as GPUTextureFormat],
      // vgpu's `target({ depth: true })` is depth24plus (`target-utils.js`).
      ...(resource.depth === true ? { depth: "depth24plus" as GPUTextureFormat } : {}),
      ...(resource.msaa === true ? { sampleCount: 4 } : {}),
    };
  }
  if (resource.kind === "layers") {
    return { colors: [resource.format as GPUTextureFormat], ...(resource.depth === true ? { depth: "depth24plus" as GPUTextureFormat } : {}) };
  }
  if (resource.kind === "pingPong" || resource.kind === "ring") return { colors: [resource.format as GPUTextureFormat] };
  return undefined;
}

type PrimedPass = PassDescriptor & { readonly shader: string };
/** By pass kind and id, the WGSL texts met or built there. */
type ByPass = Map<string, Set<string>>;
const passSlot = (pass: PrimedPass): string => `${pass.kind}\u0000${pass.id}`;
const holds = (table: ByPass, pass: PrimedPass): boolean => table.get(passSlot(pass))?.has(pass.shader) === true;
function note(table: ByPass, pass: PrimedPass): void {
  const slot = passSlot(pass);
  const texts = table.get(slot);
  if (texts === undefined) table.set(slot, new Set([pass.shader]));
  else texts.add(pass.shader);
}

export function createPassPrimer(gpu: Gpu): PassPrimer {
  const raw = (gpu.device as { gpu?: GPUDevice }).gpu;
  /** Every pass built ahead on this device: by kind and id, the WGSL texts built there. */
  const primed: ByPass = new Map();
  let generation = 0;

  const build = (pass: PassDescriptor, signature: TargetSignature | undefined, hooks: PrimeHooks): void => {
    if (pass.kind !== "effect" && pass.kind !== "draw" && pass.kind !== "dispatch") return;
    const scoped = raw !== undefined && typeof raw.pushErrorScope === "function";
    if (scoped) raw.pushErrorScope("validation");
    let pipeline: Promise<unknown> | undefined;
    try {
      const shader = warmPreparedShader(pass.shader, pass.id);
      if (pass.kind === "dispatch") pipeline = compute(gpu, shader, { entry: pass.entryPoint, label: pass.id }).compile();
      else if (pass.kind === "draw") {
        const built = draw(gpu, { shader, label: pass.id, ...drawStateOf(pass) });
        if (signature !== undefined) pipeline = built.compile(signature);
      } else {
        const built = effect(gpu, shader, { label: pass.id });
        if (signature !== undefined) pipeline = built.compile(signature);
      }
    } catch {
      // A CPU-side refusal (reflection, an entry point): the switch meets it again and says so.
    }
    // Into vgpu's store, where the switch's `compile` looks first. A rejection is forgotten by
    // the store; the switch then builds the pipeline in its own scope and reports it.
    void pipeline?.catch(() => undefined);
    if (scoped) {
      void raw.popErrorScope().then(
        (error) => {
          if (error !== null) hooks.onBuildError(pass.shader, error.message);
        },
        () => undefined,
      );
    }
  };

  return {
    gpu,
    stop() {
      generation += 1;
    },
    async prime(plans, hooks) {
      const mine = (generation += 1);
      const met = new Set<string>();
      const queue: Array<{ readonly pass: PrimedPass; readonly signature: TargetSignature | undefined }> = [];
      const queued: ByPass = new Map();
      let taken = 0;
      let built = 0;
      let longest = 0;
      /** What a build has cost per character of WGSL, leaning to the dearest seen. */
      let msPerChar = 0;
      const report = (complete: boolean): PrimeReport => ({ plans: taken, passes: built, sources: met.size, complete, longestTaskMs: longest });
      for (;;) {
        const budget = await hooks.slot();
        if (mine !== generation || hooks.blocked()) return report(false);
        const start = hooks.now();
        if (queue.length === 0) {
          // One state of the document per task: the app compiles it inside `next`.
          let step: IteratorResult<LogicalExecutionPlan | null>;
          try {
            step = await plans.next();
          } catch {
            return report(false);
          }
          longest = Math.max(longest, hooks.now() - start);
          if (mine !== generation) return report(false);
          if (step.done === true) break;
          taken += 1;
          if (step.value === null) continue;
          const read = readExecutionPlan(step.value);
          if (!read.ok) continue;
          const byId = new Map(read.resources.map((resource) => [resource.id, resource]));
          for (const pass of read.passes) {
            if (pass.kind !== "effect" && pass.kind !== "draw" && pass.kind !== "dispatch") continue;
            met.add(pass.shader);
            if (holds(primed, pass) || holds(queued, pass) || hooks.live(pass)) continue;
            note(queued, pass);
            queue.push({ pass, signature: pass.kind === "dispatch" ? undefined : passSignature(byId.get(pass.target)) });
          }
          continue;
        }
        let inSlot = 0;
        while (queue.length > 0) {
          // A build that would overrun what is left of the slot waits for the next one: its
          // cost is guessed from its WGSL's length at the rate the builds so far ran.
          const next = queue[0]!;
          const elapsed = hooks.now() - start;
          if (inSlot > 0 && elapsed + next.pass.shader.length * msPerChar > budget) break;
          queue.shift();
          const before = hooks.now();
          build(next.pass, next.signature, hooks);
          const took = hooks.now() - before;
          const rate = took / Math.max(1, next.pass.shader.length);
          msPerChar = rate > msPerChar ? rate : (msPerChar + rate) / 2;
          note(primed, next.pass);
          built += 1;
          inSlot += 1;
        }
        longest = Math.max(longest, hooks.now() - start);
      }
      // Run to its end: the artifacts of a state this document no longer reaches go, and so
      // does the note that they were built, so a later warm-up that meets them prepares them again.
      keepWarmShaders(met);
      for (const [slot, texts] of primed) {
        for (const text of texts) if (!met.has(text)) texts.delete(text);
        if (texts.size === 0) primed.delete(slot);
      }
      return report(true);
    },
  };
}
