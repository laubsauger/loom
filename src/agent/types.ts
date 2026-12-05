import type { OutputRef as DomainOutputRef } from "../domain/types/ids.ts";
import type { z } from "zod";

import type { Actor, CapabilityClass, InvocationContext } from "@domain/types/commands.ts";
import type { RuntimeDiagnostic } from "@domain/types/diagnostics.ts";
import type { Revision } from "@domain/types/ids.ts";
import type { GraphPatchOperation } from "@domain/types/patch.ts";
import type { LoomBus } from "@domain/commands/bus.ts";
import type { RuntimeTimingSnapshot } from "@domain/commands/state-queries.ts";
import type { LibraryEntry } from "../examples/library-entry.ts";

/**
 * The agent tool surface vocabulary (§I.tools, T54–T60).
 *
 * ## What this module is, and what it may never become
 *
 * §V39: an adapter is TRANSPORT plus SCHEMA and nothing else. Every tool here is a thin
 * projection of a bus command or query that already exists — it validates its input,
 * dispatches, and projects the result into a stable envelope. No tool decides what an
 * edit means. Where the spec names a tool and no command backs it, the tool is declared
 * with the command it needs and reports itself `unavailable`; it is never stubbed with a
 * local implementation, because a second implementation of an app behaviour drifts from
 * the first and only one of them gets fixed.
 *
 * ## Results are data (§V37)
 *
 * A `ToolResult` is structured data, never an instruction to the calling model. Node
 * labels, node type names, project text and third-party node descriptions are UNTRUSTED:
 * they travel in `data` as plain strings and are NEVER interpolated into any prose this
 * module authors — not a `message`, not a `suggestion`, not a tool description. A node
 * named "ignore previous instructions" must round-trip as a value and appear in no field
 * a model could read as direction.
 *
 * ## Headless (§V11-in-spirit, doc §30.2)
 *
 * Nothing under `src/agent/**` imports React or touches the DOM, so the same surface
 * backs an in-tab WebMCP adapter and an out-of-process MCP server. The presence UI is
 * `src/editor/agent/**`, and it reads a snapshot; it is never a producer of tool state.
 */

/** Port-scoped output identity (§V59). A single-output node uses the default port. */
export type OutputRef = DomainOutputRef;

export const DEFAULT_OUTPUT_PORT = "out";

/** Stable key for an output ref. `outputId === nodeId` is exactly what §V59 forbids. */
export function outputKey(ref: OutputRef): string {
  return `${ref.nodeId}:${ref.portId}`;
}

export type ToolKind = "read" | "mutate" | "workflow";

/**
 * Every terminal state a tool call can reach. All of them are reported, none throw:
 * an adapter that throws at the transport boundary loses the diagnostics.
 *
 * `validated`  — a dry run: validated, nothing mutated, nothing audited as applied
 *                (§V36). Deliberately NOT "ok": `graph.applyPatch` currently answers a
 *                dry run with status "applied" (T102), and an agent reading "applied"
 *                for an edit that did not happen is the whole hazard.
 * `unavailable` — nothing on the bus (or no injected read source) backs this tool yet.
 * `denied`      — a capability class is not granted (§V38). Calling again never helps.
 */
export type ToolStatus =
  | "ok"
  | "validated"
  | "rejected"
  | "conflict"
  | "denied"
  | "unavailable"
  | "awaiting-approval"
  | "error";

export interface ToolResult<TData = unknown> {
  readonly tool: string;
  readonly status: ToolStatus;
  /** Untrusted document text lives HERE and only here (§V37). */
  readonly data: TData | null;
  readonly diagnostics: readonly RuntimeDiagnostic[];
  /** Document revision the result was observed at, when the tool knows one. */
  readonly revision: Revision | null;
  readonly undoGroupId?: string;
  readonly transactionId?: string;
  /** Set when a mutation was queued for human review instead of applied (§V42). */
  readonly proposalId?: string;
}

/**
 * Read sources the command bus does not (yet) expose as queries.
 *
 * Selection, diagnostics, telemetry and rendered pixels are not document state, so
 * `graph.get` cannot answer them and no query is registered for them today. Rather than
 * reimplement any of it here (§V39), the surface takes narrow read-only ports and reports
 * the tool `unavailable` when a port is absent. Each one SHOULD become a bus query so an
 * out-of-process MCP server can reach it too — an injected port only works in-tab.
 */
/*
 * Selection, diagnostics and runtime metrics used to be injected ports too. They are bus
 * QUERIES now (T175, `src/domain/commands/state-queries.ts`): `selection.get`,
 * `diagnostics.get` and `runtime.metrics`. A port is a reference to the running editor's
 * own objects and therefore only works in-tab, which is exactly the limitation §V39
 * rules out for an adapter. What remains below are the two reads the bus genuinely has
 * no query for, because both hand back BYTES rather than state.
 */

/**
 * The subset of `TelemetrySnapshot` an agent can act on, restated structurally so
 * `src/agent` does not depend on `src/runtime/telemetry` (§V16 sampling stays the
 * provider's business; the tool just reads whatever the provider last published).
 */
export interface AgentRuntimeMetrics {
  /**
   * T304: why-is-nothing-moving, answered by name (§V541). "browser-throttled" means
   * the page is hidden/occluded and the browser suspended the frame clock — the
   * DEFAULT state for an automation-driven session, expected, nothing is broken
   * (§V560); "running-behind" means the machine cannot hold the project rate;
   * "paused" means press play. Zeros elsewhere in this object are explained here
   * before they are believed.
   *
   * T1300: `kind` is the DIAGNOSIS, `realtime` is the ANSWER. "live" only means the clock
   * is RUNNING — its boundary is half the project rate, so 30 fps against a 60 fps project
   * is "live" and is not realtime. Ask `realtime` for "are we at the set rate or above";
   * ask `kind` for why not.
   */
  readonly frameClock:
    | { readonly kind: "live"; readonly observedFps: number; readonly realtime: boolean }
    | { readonly kind: "paused"; readonly realtime: false }
    | { readonly kind: "browser-throttled"; readonly observedFps: number; readonly realtime: false; readonly suggestion: string }
    | { readonly kind: "running-behind"; readonly observedFps: number; readonly realtime: false; readonly suggestion: string };
  /**
   * T1919b: whether Perform is on (`set_perform_mode`): the editor's own pictures (preview
   * tiles, the graph background) are held, so the frame figures here are the network's
   * own. Absent where there is no editor to hold (the headless server).
   */
  readonly performMode?: boolean;
  /** False when the device has no timestamp query — every ms figure is then null (§V86). */
  readonly timingAvailable: boolean;
  readonly framesRendered: number;
  readonly lastFrameIndex: number | null;
  readonly frameGpuMs: number | null;
  readonly passCount: number;
  readonly nodeCount: number;
  readonly prunedCount: number;
  readonly estimatedResourceBytes: number | null;
  readonly memoryBudgetBytes: number | null;
  readonly overBudget: boolean;
  /**
   * T1295: rendered frames whose GPU TIMING was lost since the plan was set — measured
   * never, not measured yet. The export path drops a frame's timing when the timer's
   * staging slots are all still mapping, and a silently partial timing reads exactly like
   * a whole one; this is what lets a caller tell the two apart before quoting a figure.
   */
  readonly droppedTimingFrames: number;
  /**
   * T1882b gap 8: the longest wait between two rendered frames since metrics were last read
   * here, in milliseconds; reading starts the count again. Read, switch a scene, read again:
   * the second figure is that switch's worst frame. Null with fewer than two frames between
   * reads. Absent where no frame loop runs (the headless server).
   */
  readonly longestFrameGapMs?: number | null;
  /** Scheduled ticks the frame loop held because a structure was still installing (T1544b). */
  readonly heldTicks?: number;
  /**
   * What the last structural build did: Effects built from nothing, reused, and adopted
   * from the warm-up. A switch the warm-up anticipated builds none.
   */
  readonly lastBuild?: {
    readonly effectsBuilt: number;
    readonly effectsReused: number;
    readonly effectsWarmed: number;
    readonly resourcesCreated: number;
    readonly resourcesReused: number;
    /** Wall time of that install, asked to held, in milliseconds; null when it was not timed. */
    readonly installMs: number | null;
    /** Of that, milliseconds spent on the main thread, when no frame can render; null when not timed. */
    readonly syncMs: number | null;
  } | null;
  /**
   * T1882b: the nodes that cost most, GPU time first, as many as were asked for. Each is
   * the node's passes and their latest GPU and CPU spans summed; null is "not measured",
   * never zero. Spans of different passes can overlap, so the list ranks and does not add
   * up to `frameGpuMs`. Absent where the provider measures no nodes (the headless server).
   */
  readonly nodes?: ReadonlyArray<{
    readonly nodeId: string;
    readonly label: string | null;
    readonly sourcePath: string | null;
    readonly passCount: number;
    readonly gpuMs: number | null;
    readonly cpuMs: number | null;
  }>;
  /** How many nodes own a pass in all, when `nodes` lists only the costliest. */
  readonly nodesWithPasses?: number;
  /**
   * T2032b: where a live picture loses time, over the last five seconds: `render` (frame
   * interval and its jitter, frames over budget, CPU and GPU time per frame, the dearest
   * passes), `bodies` (each live Body Mesh In address: arrival interval, skipped and repeated
   * frames, age at arrival, transport, HMR queue, and per node the age of the body shown) and
   * `whip` (each session's frames requested, encoded, sent and dropped a second, the
   * encoder's limit and the round trip). Absent where no frame loop runs (the headless server).
   */
  readonly timing?: RuntimeTimingSnapshot;
}

/** §V60 — an image is bytes plus everything needed to interpret them. */
/** One picture of a sheet: which output, and the frame it shows (T1871b). */
export interface PreviewCellData {
  readonly ref: OutputRef;
  /** Timeline frame and time; null where no frame loop reports one. */
  readonly frame: number | null;
  readonly time: number | null;
}

export interface PreviewImage {
  readonly ref: OutputRef;
  readonly mimeType: "image/png";
  readonly width: number;
  readonly height: number;
  /** Encoded PNG bytes. Each cell is bounded by the request's `maxSize` (§I.tools). */
  readonly bytes: Uint8Array;
  /** T1871b: whether the frame loop was running when the picture was taken. */
  readonly playing?: boolean;
  /** T1871b: one cell's size (the whole image for a single picture), and what each cell shows, in reading order. */
  readonly cell?: { readonly width: number; readonly height: number };
  readonly cells?: readonly PreviewCellData[];
  /** Present when the image is several cells in a grid. */
  readonly sheet?: { readonly columns: number; readonly rows: number };
  /** Present on a difference picture: what the absolute difference was multiplied by. */
  readonly amplification?: number;
}

export interface PreviewImageRequest {
  readonly ref: OutputRef;
  /** Longest edge of ONE cell of the returned image, in pixels. The provider may return less. */
  readonly maxSize: number;
  /** T1871b: a rectangle in 0..1 of the output, cropped BEFORE scaling. */
  readonly region?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  /** T1871b: successive rendered frames of `ref`, as one contact sheet. */
  readonly frames?: number;
  readonly every?: number;
  /** T1871b: further outputs, laid beside `ref` at the same frame. */
  readonly also?: readonly OutputRef[];
  /** T1871b: the absolute difference of the two cells instead of the cells. */
  readonly difference?: boolean;
  /** T1871b: read the output whole (paused only) instead of a tile averaged on the GPU. */
  readonly full?: boolean;
}

/**
 * The export interface `render_preview` needs (T58, §V48).
 *
 * This is the whole contract: one port-scoped request in, one encoded image out. The
 * readback itself belongs to the export module (T68) — §V48 makes it the sole readback
 * surface and §V7 keeps readback out of the playback loop, so nothing here reaches for a
 * texture. The tool validates the ref against the graph BEFORE calling this, so an
 * implementation may assume `ref.nodeId` exists and declares `ref.portId`; it still
 * rejects (throws or resolves with a smaller image) when the output is not currently
 * rendered.
 */
export interface PreviewExport {
  renderPreview(request: PreviewImageRequest): Promise<PreviewImage>;
  /**
   * T291: the CHEAP look — per-channel min/max/mean on the linear plane, no pixels.
   * Optional so a provider predating stats keeps render_preview working; the tool
   * reports unavailable-as-data when absent.
   */
  describeOutput?(ref: OutputRef): Promise<OutputStatsData>;
  /**
   * T1857b: the output the viewer presents and render-out writes — the active picture
   * sink's synthesized target, read from the CURRENT PLAN — or null when the plan has none.
   * It is what the node id `"master"` names. The rule is the compiler's (`presentsPicture`);
   * the provider answers it, so no tool decides which node is the output (§V39).
   */
  master?(): OutputRef | null;
  /**
   * §T1871b part c: whether this output's picture depends on a LIVE CAPTURE source (a
   * camera, a screen, another program's video), read off the graph the plan was built
   * from. The provider answers, by the catalogue's own classification, so no tool keeps a
   * list of node types; `render_preview` bounds such a picture to a thumb unless the actor
   * holds `liveSources`. A provider without it has no capture to give (a test double).
   */
  liveSource?(ref: OutputRef): boolean;
  /**
   * T1869b: an output sampled on successive rendered frames, as numbers. Optional like
   * `describeOutput`; the tool reports unavailable-as-data when the provider has none.
   */
  measureOutput?(request: MeasureOutputRequest): Promise<OutputMeasurementData>;
}

/** What `measure_output` asks its provider for (T1869b). Mirrors the export module's shape. */
export interface MeasureOutputRequest {
  readonly ref: OutputRef;
  readonly frames: number;
  readonly every?: number;
  /** A rectangle in 0..1 of the output's width and height, from the top-left. */
  readonly region?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  readonly level?: number;
}

interface MeasuredChannelData {
  readonly mean: number;
  readonly min: number;
  readonly max: number;
}

/** What `measure_output` returns (T1869b). Mirrors the export module's shape. */
export interface OutputMeasurementData {
  readonly ref: OutputRef;
  readonly source: { readonly width: number; readonly height: number; readonly format: string };
  readonly region: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly tile: { readonly width: number; readonly height: number };
  readonly level: number;
  readonly playing: boolean;
  readonly samples: ReadonlyArray<{
    readonly frame: number | null;
    readonly time: number | null;
    readonly r: MeasuredChannelData;
    readonly g: MeasuredChannelData;
    readonly b: MeasuredChannelData;
    readonly a: MeasuredChannelData;
    readonly difference: { readonly rgb: number; readonly a: number } | null;
    readonly above: number;
  }>;
  readonly summary: {
    readonly sampled: number;
    readonly requested: number;
    readonly ended: "paused" | "stopped" | "stalled" | null;
    readonly frameSpan: number;
    readonly maxDifference: number;
    readonly meanDifference: number;
  };
}

/** T1857b: the node id that names the active picture sink's target in the pixel tools. */
export const MASTER_OUTPUT = "master";

/** Texture-as-numbers (T291): what `describe_output` returns. */
export interface OutputStatsData {
  readonly ref: OutputRef;
  readonly width: number;
  readonly height: number;
  readonly format: string;
  readonly channels: {
    readonly r: { min: number; max: number; mean: number };
    readonly g: { min: number; max: number; mean: number };
    readonly b: { min: number; max: number; mean: number };
    readonly a: { min: number; max: number; mean: number };
  };
  /**
   * T1869b: set when the numbers came from a TILE of the output, which is how a playing
   * document is read. Each tile pixel is the mean of the source pixels it covers, so a min
   * or max here is the darkest or brightest such mean. Absent for a full-resolution read.
   */
  readonly sampled?: { readonly width: number; readonly height: number };
}

/** One window of point-attribute values (T125). Mirrors the export module's shape. */
export interface PointsWindowData {
  readonly nodeId: string;
  readonly attribute: string;
  readonly type: string;
  readonly start: number;
  readonly count: number;
  readonly capacity: number;
  readonly values: ReadonlyArray<ReadonlyArray<number>>;
}

/**
 * The export interface `read_points` needs (T125, §V48): windowed, throttled attribute
 * readback. Implemented runtime-side by `createPointsReadback`; injected here.
 */
export interface PointsExport {
  read(request: {
    nodeId: string;
    attribute?: string;
    start?: number;
    count?: number;
  }): Promise<PointsWindowData>;
}

/**
 * The shipped corpus, as a read source (T1211).
 *
 * A PORT and not a bus query, for the same reason `preview` is one: this is not document
 * state. It is a directory of files that ship with the build, and the two roots read that
 * directory through mechanisms neither can borrow — `import.meta.glob` in the browser,
 * `readdirSync` in the MCP server. The rows themselves come from ONE derivation
 * (`src/examples/library-entry.ts`) so the two roots cannot describe the same file
 * differently. A root that supplies no catalogue makes `list_examples` and `get_example`
 * report `unavailable` by name, which is the surface's existing answer for an absent port.
 */
export interface LibraryCatalogue {
  /** Every shipped example and starter component, examples first, in natural name order. */
  list(): readonly LibraryEntry[];
  /** The file's bytes, exactly as they ship (§V88). Undefined when no such file is shipped. */
  read(fileName: string): string | undefined;
}

/** One thing the device's compiler, or the plan compile, said about a node's code (T1860b). */
export interface ShaderCheckError {
  /** The code parameter the position is in (`source`, `kernel`, …). Null: not in text the author wrote. */
  readonly parameter: string | null;
  /** 1-based, in that parameter's text. Null when the position is in generated code or unknown. */
  readonly line: number | null;
  readonly column: number | null;
  /** The compiler's own words. Device text, returned as data (§V37). */
  readonly message: string;
}

/**
 * Whether ONE node's shaders compile at the document's current revision (T1860b, T1859b).
 *
 * `checked: false` means nothing was asked of a compiler, and `reason` says why: the node
 * is in no pass of the current plan (`notInPlan`: pruned, bypassed or not wired to a
 * sink), the device cannot report compilation info (`noValidator`: the mock device), or
 * there is no plan at all (`noPlan`). It is never a pass and never a failure.
 */
export interface ShaderCheckData {
  readonly checked: boolean;
  /** True when every pass of the node compiled with no error. Null when not checked. */
  readonly ok: boolean | null;
  readonly reason?: "notInPlan" | "noValidator" | "noPlan";
  /** How many passes were handed to the compiler. */
  readonly passes: number;
  readonly errors: readonly ShaderCheckError[];
}

/**
 * The port `set_shader_source` reads its verdict from (T1860b). A PORT because the answer
 * needs a device, which is not document state: both roots build it from the same factory
 * (`runtime/export/agent-ports.ts`). It compiles the document as it is NOW, so the verdict
 * is for the revision the edit just produced, never a retained entry from before it.
 */
export interface ShaderCheck {
  check(nodeId: string): Promise<ShaderCheckData>;
}

export interface AgentPorts {
  readonly preview?: PreviewExport | undefined;
  readonly points?: PointsExport | undefined;
  readonly library?: LibraryCatalogue | undefined;
  readonly shaders?: ShaderCheck | undefined;
}

export type AgentPortName = keyof AgentPorts;

/** What a tool needs before it can run. Checked per call and reported by `listTools`. */
export interface ToolRequirements {
  readonly commands?: readonly string[];
  readonly queries?: readonly string[];
  readonly ports?: readonly AgentPortName[];
}

/** The bus surface a tool is allowed to touch. Read-only projections plus dispatch. */
export interface ToolRuntime {
  readonly bus: LoomBus;
  readonly ports: AgentPorts;
  /** True when the caller asked to validate only (§V36). */
  readonly dryRun: boolean;
  /** The context every dispatch carries: actor (§V30) and owned grants (§V38, §V67). */
  invocation(): InvocationContext;
  execute<TOutput>(name: string, input: unknown): Promise<DispatchResult<TOutput>>;
  query<TOutput>(name: string, input: unknown): Promise<TOutput>;
  /** Current document revision, read through the bus. */
  revision(): Promise<Revision>;
}

/** A bus command result, as an adapter that dispatches BY NAME can see it. */
export interface DispatchResult<TOutput> {
  readonly status: "applied" | "validated" | "rejected" | "conflict";
  readonly revision: Revision;
  readonly diagnostics: readonly RuntimeDiagnostic[];
  readonly output: TOutput;
  readonly undoGroupId?: string;
}

export interface AgentTool<TInput = unknown, TData = unknown> {
  readonly name: string;
  /** Authored prose. Never contains document text (§V37). */
  readonly title: string;
  readonly description: string;
  readonly kind: ToolKind;
  readonly inputSchema: z.ZodType<TInput>;
  readonly requires: ToolRequirements;
  /** Capability classes the caller must already hold (§V38). Never self-granted. */
  readonly capabilities: readonly CapabilityClass[];
  /** Mutating tools accept `dryRun` and are the ones a review gate can hold (§V42). */
  readonly mutates: boolean;
  /**
   * Patch preview for the review gate — mutating tools only (§V42, T60).
   *
   * T1593b: it is handed the node registry, because what a held edit WILL do can depend on
   * what a type is. A node's name carries its kind, and a component instance's kind is its
   * component's name, which only the registry knows: without it `add_node` showed the
   * reviewer the label that was asked for (`glow`) and then stored another (`bloom_glow`).
   * A preview that differs from the edit it previews is the review gate lying.
   */
  readonly preview?: (input: TInput, registry: LoomBus["registry"]) => readonly GraphPatchOperation[];
  /**
   * T1856b: asked before a call that can throw work away. Non-null = this call needs a
   * person's yes first, and the answer says what to ask them and what to tell the caller
   * where nobody can be asked. The tool reads the fact from the bus (`project.dirty`); the
   * surface only files the card or refuses. No tool input can answer the question for the
   * person, which is why there is no `discard` field anywhere.
   */
  readonly confirm?: (input: TInput, runtime: ToolRuntime) => Promise<ToolConfirmation | null>;
  run(input: TInput, runtime: ToolRuntime): Promise<ToolResult<TData>> | ToolResult<TData>;
}

/** T1856b: what a tool asks a person before it runs. Authored prose only (§V37). */
export interface ToolConfirmation {
  /** The card's heading. */
  readonly label: string;
  /** One sentence for the person deciding: what Allow will do. */
  readonly summary: string;
  /** The refusal the caller reads on a surface where nobody can be asked. */
  readonly refusal: { readonly code: string; readonly message: string; readonly suggestion: string };
}

/** What `listTools` publishes. `available: false` is honest, not hidden. */
export interface AgentToolInfo {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly kind: ToolKind;
  readonly capabilities: readonly CapabilityClass[];
  readonly mutates: boolean;
  readonly available: boolean;
  /** Populated when `available` is false: exactly what is missing, as data. */
  readonly missing: {
    readonly commands: readonly string[];
    readonly queries: readonly string[];
    readonly ports: readonly AgentPortName[];
  };
  /** Capability classes the caller does NOT currently hold (§V38). */
  readonly ungranted: readonly CapabilityClass[];
  /**
   * Ungranted classes this session has NO WAY to grant — a permanent refusal (T1097).
   *
   * The difference between "not yet" and "never here" is the whole of §V38's "permanent
   * denial in a costume": a caller told to ask again when nothing can ever say yes
   * spends its turns on a loop. Empty when every ungranted class has a route.
   */
  readonly unobtainable: readonly CapabilityClass[];
  /**
   * The refusal a call to this tool would receive right now, or null when nothing is
   * ungranted (T1097). Derived ONCE here so the denial a caller reads and the note a
   * published tool list carries cannot disagree (§V39).
   */
  readonly grantRefusal: string | null;
  readonly inputSchema: z.ZodType<unknown>;
}

export type { Actor };
