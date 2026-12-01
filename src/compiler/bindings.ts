import type { BackendCapabilities } from "../domain/types/backend.ts";
import { fittingPointCount } from "../points/packing.ts";
import type { PassDescriptor } from "../runtime/backend/plan.ts";

/**
 * Per-pass binding budgets, checked before a GPU exists (T328, B33, §V24, §V12).
 *
 * ## The failure this refuses
 *
 * Binding nine storage buffers where the device allows eight does not throw. Pipeline
 * creation fails, every dispatch that would have used it silently no-ops, and the plan
 * compiles with zero diagnostics while frames keep "rendering". T327 caught it at
 * runtime with a persistent error net; this catches it at COMPILE, which is what covers
 * the cases that net cannot reach — a headless render, CI, and the user whose device is
 * stricter than the author's. On the author's machine the limit is generous and nothing
 * ever goes wrong.
 *
 * ## Why the whole class, not just storage buffers
 *
 * Storage buffers are what bit us, but the capability report has carried every one of
 * these limits since T13 and NOTHING read any of them except `maxTextureDimension2D`.
 * That is the same disease one layer down: the discovery exists, and no consumer. So
 * this is a table rather than an `if`, and a new binding category is a new row.
 *
 * ## Absent limits fall back to the WebGPU FLOOR, and that is not an assumption
 *
 * §V12 says discover before use. The thing that needs discovering is HEADROOM: every
 * conforming device meets the baseline, so treating the baseline as known is knowledge,
 * while exceeding it without having been told you may is the unsafe act. Falling back to
 * the floor when a report omits a key therefore refuses in exactly the direction §V12
 * wants — and it keeps the check alive for headless runs and test fixtures, which report
 * few limits and are precisely the runs with no GPU to complain later.
 *
 * ## Two ROW KINDS, because the limits are not all counts (T1076)
 *
 * Every budget here was "how many of X does this pass bind, against a per-stage maximum".
 * `maxStorageBufferBindingSize` is not that shape: it is BYTES PER BINDING, not a count
 * per pass, and jamming it into `count(pass)` would either report a nonsense number or
 * silently pick one binding to speak for all of them. So the table carries two kinds —
 * `count` rows compare one number per pass, `size` rows compare EACH binding's own bytes
 * — and `BindingOverflow` says which unit it is reporting in.
 *
 * It became load-bearing with T1076: point attributes are packed into one storage buffer
 * per producer, so the ceiling stopped being "how many attributes fit in 8 bindings" and
 * became "how many bytes fit in one binding". The schema-level refusal lives where the
 * layout arithmetic is (`points/packing.ts`) and speaks in attributes and capacity; this
 * is the device-aware backstop, and it is the ONLY one that lowers when a real device
 * reports a smaller limit than the baseline.
 *
 * ## What this deliberately does NOT cover
 *
 * `maxStorageTexturesPerShaderStage` is a real baseline limit (4) and is left out because
 * the plan has no storage-texture binding to count: `TextureBindingDescriptor` describes
 * a sampled texture, and a write-to-texture binding does not exist in the IR yet. Adding
 * a row for it would be counting zero and reporting a guarantee this cannot make. When
 * the binding kind arrives, this is where it is counted.
 */

/**
 * WebGPU's guaranteed minimums — what a conforming device supports without being asked.
 * Used only when the capability report does not name the limit; a report that names it
 * always wins, in both directions (a stricter device lowers the budget).
 */
const BASELINE: Readonly<Record<string, number>> = Object.freeze({
  maxStorageBuffersPerShaderStage: 8,
  maxSampledTexturesPerShaderStage: 16,
  maxSamplersPerShaderStage: 16,
  maxUniformBuffersPerShaderStage: 12,
  /** T1076: bytes ONE storage binding may carry — 128 MiB. A size row, not a count row. */
  maxStorageBufferBindingSize: 134_217_728,
  /** T1894b: bytes ONE buffer may be, whatever it is bound as — 256 MiB. */
  maxBufferSize: 268_435_456,
  /** T1894b: workgroups one dispatch may ask for along one dimension. */
  maxComputeWorkgroupsPerDimension: 65_535,
});

export interface BindingCountBudget {
  readonly kind: "count";
  /** What the user is being told they have too many of. */
  readonly what: string;
  /** The limit's name in the capability report, which is also its WebGPU spelling. */
  readonly limitKey: string;
  /** How many of this kind the pass binds. */
  readonly count: (pass: PassDescriptor) => number;
  /** How to get under the limit, phrased for this particular kind. */
  readonly remedy: string;
}

/**
 * T1076: a per-BINDING byte budget. Each binding is measured on its own — one oversized
 * buffer is a refusal even where every other binding on the pass is tiny.
 */
export interface BindingSizeBudget {
  readonly kind: "size";
  readonly what: string;
  readonly limitKey: string;
  /** Every binding whose byte size this pass declares, named so the message can say which. */
  readonly sizes: (pass: PassDescriptor) => ReadonlyArray<{ readonly binding: string; readonly bytes: number; readonly resourceId: string }>;
  readonly remedy: string;
}

export type BindingBudget = BindingCountBudget | BindingSizeBudget;

const textureCount = (pass: PassDescriptor): number =>
  "textures" in pass ? (pass.textures?.length ?? 0) : 0;

/**
 * Uniform BLOCKS a pass binds: its own, plus the shared frame block when the shader
 * declares one. Two at most today — counted anyway, because the point of a table is that
 * the next category to grow is already being watched.
 */
const uniformCount = (pass: PassDescriptor): number => {
  const own = "uniformBinding" in pass && pass.uniformBinding !== undefined ? 1 : 0;
  const shared = "sharedBinding" in pass && pass.sharedBinding !== undefined ? 1 : 0;
  return own + shared;
};

/**
 * T1076: the bytes a point-attribute binding declares. Only REGION bindings carry a size —
 * a plain whole-buffer binding's bytes live in the resource table, not the pass — so this
 * reports what the plan actually states rather than inventing the rest.
 */
const bufferRegionSizes = (
  pass: PassDescriptor,
): ReadonlyArray<{ binding: string; bytes: number; resourceId: string }> =>
  "buffers" in pass
    ? (pass.buffers ?? []).flatMap((binding) =>
        binding.bytes === undefined ? [] : [{ binding: binding.binding, bytes: binding.bytes, resourceId: binding.resourceId }],
      )
    : [];

export const BINDING_BUDGETS: ReadonlyArray<BindingBudget> = Object.freeze([
  {
    kind: "count",
    what: "storage buffers",
    limitKey: "maxStorageBuffersPerShaderStage",
    count: (pass) => ("buffers" in pass ? (pass.buffers?.length ?? 0) : 0),
    remedy:
      "Split the work across passes, or shorten the chain feeding it — since T1076 a point kernel spends one storage buffer per PRODUCER it reads from, not one per attribute.",
  },
  {
    kind: "count",
    what: "sampled textures",
    limitKey: "maxSampledTexturesPerShaderStage",
    count: textureCount,
    remedy: "Composite in stages: fold some inputs in an earlier pass and read its result.",
  },
  {
    kind: "count",
    what: "samplers",
    limitKey: "maxSamplersPerShaderStage",
    count: (pass) => ("samplers" in pass ? (pass.samplers?.length ?? 0) : 0),
    remedy: "Reuse one sampler across bindings that want the same filtering.",
  },
  {
    kind: "count",
    what: "uniform buffers",
    limitKey: "maxUniformBuffersPerShaderStage",
    count: uniformCount,
    remedy: "Merge the pass's uniform blocks into one.",
  },
  {
    kind: "size",
    what: "storage buffer",
    limitKey: "maxStorageBufferBindingSize",
    sizes: bufferRegionSizes,
    remedy:
      "Lower the point capacity, or carry fewer attributes — a packed point buffer is (sum of attribute strides) × capacity per half.",
  },
]);

export interface BindingOverflow {
  readonly passId: string;
  readonly nodeId?: string;
  readonly what: string;
  readonly limitKey: string;
  /** What was bound: a COUNT for a count row, a BYTE total for a size row. */
  readonly count: number;
  readonly limit: number;
  /** T1076: which unit `count` and `limit` are in, so the message can say MiB when it should. */
  readonly unit: "count" | "bytes";
  /** T1076: the offending binding's WGSL name, on a size row. */
  readonly binding?: string;
  /** T1894b: the buffer that binding is a region of, on a size row. */
  readonly resourceId?: string;
  /** True when the number came from the device report rather than the WebGPU floor. */
  readonly discovered: boolean;
  readonly remedy: string;
}

export function limitFor(
  capabilities: Pick<BackendCapabilities, "limits">,
  key: string,
): { limit: number; discovered: boolean } {
  const reported = capabilities.limits[key];
  if (typeof reported === "number" && Number.isFinite(reported) && reported > 0) {
    return { limit: reported, discovered: true };
  }
  return { limit: BASELINE[key] ?? Number.POSITIVE_INFINITY, discovered: false };
}

/** Every pass that binds more of something than the device allows. */
export function bindingOverflows(
  passes: ReadonlyArray<PassDescriptor>,
  capabilities: Pick<BackendCapabilities, "limits">,
): BindingOverflow[] {
  const overflows: BindingOverflow[] = [];
  for (const pass of passes) {
    // A swap and a counter bind nothing a shader stage sees; the budgets are per stage.
    if (pass.kind === "swap" || pass.kind === "counter") continue;
    for (const budget of BINDING_BUDGETS) {
      const { limit, discovered } = limitFor(capabilities, budget.limitKey);
      const base = {
        passId: pass.id,
        ...(pass.nodeId === undefined ? {} : { nodeId: pass.nodeId }),
        what: budget.what,
        limitKey: budget.limitKey,
        limit,
        discovered,
        remedy: budget.remedy,
      };
      if (budget.kind === "size") {
        // T1076: EACH binding against the limit — one oversized region is a refusal even
        // where every other binding on the pass is small.
        for (const entry of budget.sizes(pass)) {
          if (entry.bytes <= limit) continue;
          overflows.push({ ...base, count: entry.bytes, unit: "bytes", binding: entry.binding, resourceId: entry.resourceId });
        }
        continue;
      }
      const count = budget.count(pass);
      if (count === 0) continue;
      if (count <= limit) continue;
      overflows.push({ ...base, count, unit: "count" });
    }
  }
  return overflows;
}

/**
 * The sentence a person reads when they hit one (§V228).
 *
 * It states the budget where it is hit: what was bound, what is allowed, which limit that
 * is, and whether the number came from this device or from the floor every device meets.
 * "Too many storage buffers" would send someone counting bindings by hand in generated
 * WGSL — which is how the advanced kernel's own producer-side refusal is already worded,
 * and it is worth being consistent with it.
 */
export function describeOverflow(overflow: BindingOverflow): string {
  // T1076: bytes read as MiB. "binds 201326592 bytes; the limit is 134217728" is a number
  // nobody can hold; "192.0 MiB against 128.0 MiB" is a decision someone can make.
  const bytes = overflow.unit === "bytes";
  const ceiling = bytes ? describeMiB(overflow.limit) : String(overflow.limit);
  const source = overflow.discovered
    ? `this device's ${overflow.limitKey} is ${ceiling}`
    : `the WebGPU baseline ${overflow.limitKey} is ${ceiling}, and this device did not report its own`;
  const bound = bytes
    ? `${describeMiB(overflow.count)} to ${overflow.what} "${String(overflow.binding)}"`
    : `${overflow.count} ${overflow.what}`;
  return `Pass "${overflow.passId}" binds ${bound}; ${source}.`;
}

function describeMiB(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(1)} MiB`;
}

/**
 * THE BYTE BUDGET OF ONE STORAGE BUFFER, against what the device GRANTS (T1894b).
 *
 * A pointset's real ceiling is bytes: one packed buffer per half, bound whole by every
 * kernel that reads it, so it may be no larger than the smaller of
 * `maxStorageBufferBindingSize` and `maxBufferSize`. Until T1894b the layout refused it at
 * the WebGPU baseline (`points/packing.ts`), before anything that knows the device had a
 * say, and a device granting sixteen times that was held to the floor. It is refused HERE
 * now, once, for every producer, because here is where the capability report is.
 *
 * Two answers, by the owner's ruling:
 *  - over what the device grants: an ERROR. The allocation or the bind would fail.
 *  - inside the grant and over the baseline: a WARNING. It runs here; the baseline is
 *    what a document may rely on everywhere (§V12, §V588), so the project will not open on
 *    a device that grants only that, and the message says so.
 *
 * A report that omits a limit is read as the baseline, as everywhere in this file.
 */
export interface StorageClaim {
  readonly resourceId: string;
  readonly nodeId?: string;
  /** The bytes of ONE buffer (one half of a pair). */
  readonly bytes: number;
  /** Present when the buffer is a node's packed point storage: its schema, as packed. */
  readonly points?: {
    readonly capacity: number;
    readonly attributes: ReadonlyArray<{ readonly name: string; readonly stride: number }>;
  };
}

export interface StorageVerdict {
  readonly severity: "error" | "warning";
  readonly resourceId: string;
  readonly nodeId?: string;
  readonly message: string;
  readonly suggestion: string;
}

const STORAGE_LIMIT_KEYS = ["maxStorageBufferBindingSize", "maxBufferSize"] as const;

/** The bytes one storage buffer may hold on this device, the limit that sets it, and the portable floor. */
export function storageBudget(capabilities: Pick<BackendCapabilities, "limits">): {
  readonly limit: number;
  readonly limitKey: string;
  readonly discovered: boolean;
  readonly baseline: number;
} {
  const limits = STORAGE_LIMIT_KEYS.map((limitKey) => ({ limitKey: limitKey as string, ...limitFor(capabilities, limitKey) }));
  const tightest = limits.reduce((low, next) => (next.limit < low.limit ? next : low));
  const baseline = Math.min(...STORAGE_LIMIT_KEYS.map((key) => BASELINE[key] as number));
  return { ...tightest, baseline };
}

export function storageVerdicts(
  claims: ReadonlyArray<StorageClaim>,
  capabilities: Pick<BackendCapabilities, "limits">,
): StorageVerdict[] {
  const budget = storageBudget(capabilities);
  const verdicts: StorageVerdict[] = [];
  for (const claim of claims) {
    if (claim.bytes <= budget.baseline && claim.bytes <= budget.limit) continue;
    const refused = claim.bytes > budget.limit;
    const subject = claim.nodeId === undefined ? `Buffer "${claim.resourceId}"` : `Node "${claim.nodeId}"`;
    const points = claim.points;
    const published = points?.attributes.map((attribute) => attribute.stride) ?? [];
    /* What the buffer holds a point beyond what the node PUBLISHES (an advanced kernel's
       lifecycle flags): it is in the bytes, so it is in the count that fits. Alignment
       padding is under one step an attribute, far below one byte a point at any capacity
       that reaches a budget, so the floor is the schema's own sum. */
    const own = points === undefined ? 0 : Math.max(0, Math.floor(claim.bytes / points.capacity) - published.reduce((total, stride) => total + stride, 0));
    const strides = own > 0 ? [...published, own] : published;
    const perPoint = strides.reduce((total, stride) => total + stride, 0);
    const widest = Math.max(0, ...published);
    const costly = points?.attributes.filter((attribute) => attribute.stride === widest).map((attribute) => `"${attribute.name}"`) ?? [];
    const needs =
      points === undefined
        ? `${subject} needs ${describeMiB(claim.bytes)} in one storage buffer`
        : `${subject}: ${points.attributes.length} ${points.attributes.length === 1 ? "attribute" : "attributes"}${own > 0 ? ` and ${own} bytes a point of the node's own` : ""} at ${points.capacity} points need ${describeMiB(claim.bytes)} of point storage in one buffer`;
    // Ties are the common case (a vec3f and a vec4f both stride 16), so the sentence names up to two and counts the rest.
    const cost =
      points === undefined
        ? ""
        : points.attributes.length === 1
          ? ` ${costly[0]} is all of it, ${perPoint} bytes a point.`
          : costly.length === points.attributes.length
            ? ` Every attribute costs ${widest} of the ${perPoint} bytes a point.`
            : costly.length === 1
              ? ` ${costly[0]} costs most, ${widest} of the ${perPoint} bytes a point.`
              : ` ${costly.slice(0, 2).join(costly.length === 2 ? " and " : ", ")}${costly.length > 2 ? ` and ${costly.length - 2} more` : ""} cost most, ${widest} bytes each of the ${perPoint} a point.`;
    const granted = budget.discovered
      ? `this device's ${budget.limitKey} is ${describeMiB(budget.limit)}`
      : `the WebGPU baseline ${budget.limitKey} is ${describeMiB(budget.limit)}, and this device did not report its own`;
    const owner = claim.nodeId === undefined ? {} : { nodeId: claim.nodeId };
    if (refused) {
      const fits = points === undefined ? undefined : fittingPointCount(strides, budget.limit);
      verdicts.push({
        severity: "error",
        resourceId: claim.resourceId,
        ...owner,
        message: `${needs}; ${granted}.${cost}${fits === undefined ? "" : ` This schema fits ${fits} points.`}`,
        suggestion:
          fits === undefined ? "Make the buffer smaller." : `Lower the count to ${fits} or fewer, or carry fewer attributes.`,
      });
      continue;
    }
    const fits = points === undefined ? undefined : fittingPointCount(strides, budget.baseline);
    verdicts.push({
      severity: "warning",
      resourceId: claim.resourceId,
      ...owner,
      message:
        `${needs}. It runs here: ${granted}. The WebGPU baseline guarantees ${describeMiB(budget.baseline)}, ` +
        `so this project will not open on a device that grants only the baseline.` +
        `${cost}${fits === undefined ? "" : ` The baseline fits ${fits} points of this schema.`}`,
      suggestion:
        fits === undefined
          ? "Keep it if the project only runs on devices like this one."
          : `Keep it if the project only runs on devices like this one; ${fits} points or fewer open everywhere.`,
    });
  }
  return verdicts;
}

/**
 * A DISPATCH WIDER THAN ONE DIMENSION ALLOWS (T1894b).
 *
 * Every point kernel dispatches along x alone, `ceil(count / workgroup size)` groups, and
 * `maxComputeWorkgroupsPerDimension` is 65,535 on the baseline. At 64 threads a group that
 * is 4,194,240 points. Past it `dispatchWorkgroups` is a validation error: the pass does
 * not run, and the frame keeps drawing what the buffer held. So it is refused at compile,
 * by the limit's name, with the count that fits.
 */
export interface DispatchOverflow {
  readonly passId: string;
  readonly nodeId?: string;
  readonly workgroups: number;
  readonly limit: number;
  readonly discovered: boolean;
  /** Threads in one workgroup, read from the pass's own shader; absent when not legible. */
  readonly groupSize?: number;
}

const DISPATCH_LIMIT_KEY = "maxComputeWorkgroupsPerDimension";

function workgroupSizeOf(shader: string, entryPoint: string): number | undefined {
  const entry = shader.search(new RegExp(`\\bfn\\s+${entryPoint}\\s*\\(`));
  if (entry < 0) return undefined;
  const sizes = [...shader.slice(0, entry).matchAll(/@workgroup_size\(\s*(\d+)u?\s*(?:,\s*(\d+)u?\s*)?(?:,\s*(\d+)u?\s*)?\)/g)];
  const last = sizes[sizes.length - 1];
  if (last === undefined) return undefined;
  return Number(last[1]) * Number(last[2] ?? 1) * Number(last[3] ?? 1);
}

export function dispatchOverflows(
  passes: ReadonlyArray<PassDescriptor>,
  capabilities: Pick<BackendCapabilities, "limits">,
): DispatchOverflow[] {
  const { limit, discovered } = limitFor(capabilities, DISPATCH_LIMIT_KEY);
  const overflows: DispatchOverflow[] = [];
  for (const pass of passes) {
    if (pass.kind !== "dispatch" || !Array.isArray(pass.workgroups)) continue;
    const widest = Math.max(...(pass.workgroups as ReadonlyArray<number>));
    if (widest <= limit) continue;
    const groupSize = workgroupSizeOf(pass.shader, pass.entryPoint);
    overflows.push({
      passId: pass.id,
      ...(pass.nodeId === undefined ? {} : { nodeId: pass.nodeId }),
      workgroups: widest,
      limit,
      discovered,
      ...(groupSize === undefined ? {} : { groupSize }),
    });
  }
  return overflows;
}

export function describeDispatchOverflow(overflow: DispatchOverflow): { message: string; suggestion: string } {
  const source = overflow.discovered
    ? `this device's ${DISPATCH_LIMIT_KEY} is ${overflow.limit}`
    : `the WebGPU baseline ${DISPATCH_LIMIT_KEY} is ${overflow.limit}, and this device did not report its own`;
  const reach =
    overflow.groupSize === undefined
      ? ""
      : ` At ${overflow.groupSize} to a workgroup that is ${overflow.limit * overflow.groupSize} points in one pass.`;
  return {
    message: `Pass "${overflow.passId}" dispatches ${overflow.workgroups} workgroups along one dimension; ${source}.${reach}`,
    suggestion:
      overflow.groupSize === undefined
        ? "Lower the point count this pass covers."
        : `Lower the point count to ${overflow.limit * overflow.groupSize} or fewer: a kernel dispatches along one dimension only.`,
  };
}
