import type { GraphDocument } from "@domain/types/graph.ts";

import { LIVE_SOURCES_GRANT_FLAG, LIVE_SOURCE_MAX_SIZE, SNAPSHOT_MAX_SIZE } from "../capabilities.ts";
import {
  MEASURE_OUTPUT_MAX_FRAMES,
  describeOutputInput,
  measureOutputInput,
  renderPreviewInput,
  type DescribeOutputInput,
  type MeasureOutputInput,
  type RenderPreviewInput,
} from "../schemas.ts";
import type { RuntimeDiagnostic } from "@domain/types/diagnostics.ts";

import { failed, ok, result } from "../tool-support.ts";
import {
  DEFAULT_OUTPUT_PORT,
  MASTER_OUTPUT,
  type AgentTool,
  type OutputMeasurementData,
  type OutputRef,
  type OutputStatsData,
  type PreviewExport,
} from "../types.ts";

/**
 * `render_preview` (T58, §V48, §V59, §I.tools).
 *
 * ## Port-scoped, always
 *
 * The tool takes `{nodeId, portId}` and defaults `portId` to "out" (§V59). A node with
 * two texture outputs has two previewable outputs, and `outputId === nodeId` would make
 * one of them unreachable — so the ref is built explicitly here and passed through
 * unchanged.
 *
 * ## It refuses before it reads
 *
 * The ref is checked against the document and the node manifest FIRST: unknown node,
 * undeclared port, or a port that is not a texture all come back as an error with a
 * diagnostic and no readback is attempted. That keeps a typo out of the export path
 * entirely, and it means an export implementation may assume the ref is structurally real.
 *
 * ## The readback goes through the export interface, never around it
 *
 * §V48 makes the export interface the sole readback surface and §V7 keeps readback out of
 * the playback loop. This tool holds a `PreviewExport` port (T68 supplies it) and has no
 * other way to obtain a pixel — there is no backend import in this directory.
 *
 * ## It needs the `previewSnapshot` grant — and `export` for full fidelity (T1220)
 *
 * The result is pixels leaving the app for the calling model, but a TILE of a named output
 * is not the act `export` exists to guard; see `@agent/capabilities.ts` for the argument
 * and `SNAPSHOT_MAX_SIZE` for the bound that makes it a smaller ask. The bound is enforced
 * HERE, twice and against the actor's grants rather than against anything in the input:
 * the requested `maxSize` is clamped for an actor that does not hold `export`, and an
 * answer that comes back larger than the bound anyway is REFUSED rather than returned.
 * Two checks because they fail for different reasons — the clamp is the contract with a
 * provider that honours `maxSize`, the refusal is what happens when one does not — and a
 * bound that only one of them enforced would be a docstring, not a bound.
 */

export interface PreviewImageData {
  readonly ref: OutputRef;
  readonly mimeType: "image/png";
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  /** Base64 PNG. Bounded by `maxSize`; the provider may return a smaller image. */
  readonly base64: string;
  /** T1871b: the quality the picture was made at. `full` asked without the export grant reads `view`. */
  readonly quality: "thumb" | "view" | "full";
  /** T1871b: whether the transport was running when the picture was taken. */
  readonly playing: boolean;
  /** T1871b: the timeline frame and time of the first picture; null where no frame loop reports one. */
  readonly frame: number | null;
  readonly time: number | null;
  /** T1871b: one picture's size; the whole image unless `sheet` is present. */
  readonly cell: { readonly width: number; readonly height: number };
  /** T1871b: what each picture is, in reading order. `name` is the node's name (document text). */
  readonly cells: ReadonlyArray<{ readonly ref: OutputRef; readonly frame: number | null; readonly time: number | null; readonly name: string | null }>;
  readonly sheet?: { readonly columns: number; readonly rows: number };
  /** T1871b: on a difference picture, what the absolute difference was multiplied by. */
  readonly amplification?: number;
  /**
   * T1220: the tile bound was applied to this call, because the actor holds
   * `previewSnapshot` and not `export`. Reported rather than silent — an agent that asked
   * for 2048 and got 384 should be told which of the two numbers it is reasoning about,
   * and §V338's rule is that a detection is shown, not merely branched on.
   */
  readonly snapshotBounded?: true;
  /**
   * §T1871b part c: the picture depends on a live capture source (a camera, a screen,
   * another program's video) and the actor does not hold `liveSources`, so it was bounded
   * to a thumb. The result's warning names the flag that lifts it.
   */
  readonly liveSourceBounded?: true;
}

/**
 * T1857b: the export interface's OWN refusal, when the thrown value carries one.
 *
 * The interface throws an `ExportError` holding the diagnostic it reported: "refusing a full
 * readback while the frame loop is running — pause" (§V7), "no such output in the current
 * plan, known outputs: …". `render_preview` used to swallow it and answer "compile and
 * retry", which is the wrong remedy for a playing document and sent an agent round a loop.
 * Read structurally because this directory imports no runtime module; the diagnostic's text
 * is authored there and names ids, sizes and codes only, never document text (§V37). Any
 * other thrown value stays unquoted.
 */
function exportRefusalOf(thrown: unknown): RuntimeDiagnostic | null {
  if (!(thrown instanceof Error) || thrown.name !== "ExportError") return null;
  const carried = (thrown as { diagnostic?: unknown }).diagnostic;
  if (typeof carried !== "object" || carried === null) return null;
  const candidate = carried as Partial<RuntimeDiagnostic>;
  return typeof candidate.code === "string" && typeof candidate.message === "string"
    ? (carried as RuntimeDiagnostic)
    : null;
}

/**
 * T1857b: `"master"` as a node id names the output the viewer presents — the active picture
 * sink's target in the current plan. The provider resolves it (`PreviewExport.master`);
 * `"unresolved"` means it has no such output right now. A node whose own id is `master`
 * keeps it: the alias never shadows a real node.
 */
function masterRef(
  nodeId: string,
  exporter: PreviewExport | undefined,
  graph: GraphDocument,
): OutputRef | "unresolved" | null {
  if (nodeId !== MASTER_OUTPUT || graph.nodes[nodeId] !== undefined) return null;
  return exporter?.master?.() ?? "unresolved";
}

const NO_MASTER_MESSAGE =
  'The current plan has no master output: "master" names the target of the active Output node, and no compiled plan holds one.';
const NO_MASTER_SUGGESTION =
  "Add an Output node and wire a texture into it, call compile_project and read its diagnostics, or name a node id and port instead.";

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Bytes to base64 without `Buffer` or `btoa`: this module runs in a browser tab, in a
 * worker and in Node, and neither global exists in all three.
 */
export function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index] ?? 0;
    const b = bytes[index + 1];
    const c = bytes[index + 2];
    const triple = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    out += BASE64_ALPHABET[(triple >> 18) & 63] ?? "";
    out += BASE64_ALPHABET[(triple >> 12) & 63] ?? "";
    out += b === undefined ? "=" : (BASE64_ALPHABET[(triple >> 6) & 63] ?? "");
    out += c === undefined ? "=" : (BASE64_ALPHABET[triple & 63] ?? "");
  }
  return out;
}

/** Longest edge of one picture, by quality (T1871b). */
const QUALITY_EDGE = { thumb: 128, view: 512, full: 2048 } as const;
/** A cell of a sheet is never larger than this: twelve of them are one image. */
const SHEET_CELL_EDGE = 256;

type ResolvedRef = { readonly ref: OutputRef } | { readonly refusal: { code: string; message: string; suggestion?: string } };

/**
 * One node id as an output ref, checked against the document and the node's manifest
 * BEFORE anything is read: an unknown node, an undeclared port and a port that is not a
 * texture are refused here, so a typo never reaches the export path.
 */
function resolveOutput(
  nodeId: string,
  portId: string | undefined,
  graph: GraphDocument,
  runtime: Parameters<AgentTool["run"]>[1],
): ResolvedRef {
  const master = masterRef(nodeId, runtime.ports.preview, graph);
  if (master === "unresolved") return { refusal: { code: "output.noMaster", message: NO_MASTER_MESSAGE, suggestion: NO_MASTER_SUGGESTION } };
  // A master ref comes from the plan, so it is real by construction, and its port is the
  // sink's synthesized target, which no definition declares: the checks would refuse it.
  if (master !== null) return { ref: master };
  const ref: OutputRef = { nodeId, portId: portId ?? DEFAULT_OUTPUT_PORT };
  const node = graph.nodes[ref.nodeId];
  if (node === undefined) {
    return {
      refusal: {
        code: "output.unknownNode",
        message: `No node with id "${ref.nodeId}".`,
        suggestion: "Call get_project_summary {include: [\"outputs\"]} for the port-scoped outputs that exist.",
      },
    };
  }
  const definition = runtime.bus.registry.get(node.type);
  if (definition === undefined) {
    return { refusal: { code: "output.unknownDefinition", message: `Node "${ref.nodeId}" has no registered definition, so its outputs are unknown.` } };
  }
  const port = definition.outputs.find((candidate) => candidate.id === ref.portId);
  if (port === undefined) {
    // The declared port ids are listed as data, not quoted into prose.
    return {
      refusal: {
        code: "output.unknownPort",
        message: `Node "${ref.nodeId}" declares no output port "${ref.portId}".`,
        suggestion: "Read the node's declared output ports with get_node.",
      },
    };
  }
  if (port.type.kind !== "texture2d") {
    return { refusal: { code: "output.notTexture", message: `Output "${ref.nodeId}:${ref.portId}" is a ${port.type.kind} port, which has no image to render.` } };
  }
  return { ref };
}

export const renderPreview: AgentTool<RenderPreviewInput, PreviewImageData> = {
  name: "render_preview",
  title: "Render preview",
  description:
    "A picture of a texture output, as a PNG. An output is a node id and a port id (default \"out\"); the node id \"master\" is the project's output. quality: thumb (the default, at most 128 px, a few KB) and view (512 px) work WHILE THE DOCUMENT PLAYS; full (the output's own size up to 2048, needs the export grant) is read when paused, and is refused while playing with a sentence that says so. region {x, y, w, h} in 0..1 from the top-left is cropped BEFORE scaling, so a detail comes back sharp at thumb cost. frames: N (at most 12, with every: k) returns a contact sheet of N successive rendered frames in one image, each with its frame number under it, to judge motion in one call; a paused document gives one frame. nodes: [ids] lays further outputs beside nodeId at the same frame, numbered from 1, to compare stages of a chain. difference: true, with frames: 2 or one id in nodes, returns the absolute difference of the two pictures multiplied by data.amplification. data.cells says what each picture is (node, frame, time); data.playing whether the transport was running. Look with thumb first; ask for more only where the thumb does not answer. For motion as numbers use measure_output.",
  kind: "read",
  inputSchema: renderPreviewInput,
  requires: { queries: ["graph.get"], ports: ["preview"] },
  capabilities: ["previewSnapshot"],
  mutates: false,
  async run(input, runtime) {
    const graph = await runtime.query<GraphDocument>("graph.get", {});
    const refuse = (code: string, message: string, suggestion?: string) =>
      failed<PreviewImageData>("render_preview", code, message, { revision: graph.revision, ...(suggestion === undefined ? {} : { suggestion }) });

    const refs: OutputRef[] = [];
    for (const [index, nodeId] of [input.nodeId, ...(input.nodes ?? [])].entries()) {
      // `portId` names the first output's port; a further node is read at its default port.
      const resolved = resolveOutput(nodeId, index === 0 ? input.portId : undefined, graph, runtime);
      if ("refusal" in resolved) return refuse(resolved.refusal.code, resolved.refusal.message, resolved.refusal.suggestion);
      refs.push(resolved.ref);
    }
    const ref = refs[0] as OutputRef;

    const exporter = runtime.ports.preview;
    if (exporter === undefined) return refuse("export.missing", "No export interface is attached.");

    const frames = input.frames ?? 1;
    const sheet = frames > 1 || refs.length > 1;
    if (frames > 1 && refs.length > 1) {
      return refuse("preview.sheet", "frames and nodes cannot be combined: a sheet is several frames of one output, or several outputs at one frame.");
    }
    if (input.difference === true && !(frames === 2 || refs.length === 2)) {
      return refuse("preview.difference", "difference needs exactly two pictures: frames: 2, or one node id in nodes.");
    }
    if (sheet && input.quality === "full") {
      return refuse("preview.sheet", "A sheet (frames or nodes) is built from thumb or view pictures; full is one output.");
    }

    /*
     * T1220 — THE TILE BOUND, READ OFF THE ACTOR'S GRANTS.
     *
     * `export` is the full-fidelity capability and it is unchanged: an actor holding it
     * may ask for `full`, up to the schema's 2048. An actor holding only `previewSnapshot`
     * cannot reach past the tile bound by any input, because the number is not taken from
     * the input at all — it is the min of what was asked and what the capability allows.
     * `bus.grants` is the bus-owned store §V38 makes the sole authority; the invocation's
     * advisory `capabilities` array is not consulted, here or anywhere.
     */
    const actor = runtime.invocation().actor;
    // §T1871b part b: `previewFull` is what a linked tab holds in `export`'s place, for a
    // picture and nothing else (`@agent/capabilities.ts`).
    const fullFidelity = runtime.bus.grants.has(actor, "export") || runtime.bus.grants.has(actor, "previewFull");
    /*
     * §T1871b part c — A PICTURE THAT DEPENDS ON A LIVE CAPTURE IS A THUMB, unless the actor
     * holds `liveSources`. Asked of the provider for every output in the call (one camera
     * cell bounds the sheet), and it overrides `export`: the flag that allows a point
     * buffer to be read does not also hand over the camera at full size.
     */
    const liveBounded =
      !runtime.bus.grants.has(actor, "liveSources") && refs.some((entry) => exporter.liveSource?.(entry) === true);
    const quality = input.quality ?? "thumb";
    const asked = input.maxSize ?? QUALITY_EDGE[quality];
    const granted = fullFidelity ? asked : Math.min(asked, SNAPSHOT_MAX_SIZE);
    const bounded = liveBounded ? Math.min(granted, LIVE_SOURCE_MAX_SIZE) : granted;
    const maxSize = sheet ? Math.min(bounded, SHEET_CELL_EDGE) : bounded;
    // The whole read, exact and scaled on the CPU, is `full`'s alone and the export grant's.
    const full = quality === "full" && fullFidelity && !liveBounded;
    let image;
    try {
      image = await exporter.renderPreview({
        ref,
        maxSize,
        ...(refs.length > 1 ? { also: refs.slice(1) } : {}),
        ...(input.region === undefined ? {} : { region: input.region }),
        ...(frames > 1 ? { frames } : {}),
        ...(input.every === undefined ? {} : { every: input.every }),
        ...(input.difference === true ? { difference: true } : {}),
        ...(full ? { full: true } : {}),
      });
    } catch (thrown) {
      // T1857b: the export interface's own refusal, whole — its code, sentence and remedy.
      const refusal = exportRefusalOf(thrown);
      if (refusal !== null) {
        return result<PreviewImageData>("render_preview", "error", null, {
          diagnostics: [refusal],
          revision: graph.revision,
        });
      }
      // Any other thrown value is not quoted: an exception message can carry document text,
      // and a tool result is data, never something the model should read as direction.
      return refuse(
        "export.failed",
        `The export interface could not render output "${ref.nodeId}:${ref.portId}".`,
        "Compile the project and check diagnostics, then retry.",
      );
    }

    /*
     * The second half of the bound, and it is not belt-and-braces: `maxSize` is a REQUEST
     * to a provider this module does not own (`PreviewExport` is injected, and the tests
     * inject their own), so a provider that ignores it would otherwise be a way through
     * the gate — an actor with the small capability receiving a full-resolution frame. The
     * pixels are dropped rather than downscaled: there is no image resampler in this
     * directory, and inventing one to salvage a provider that broke its contract would be
     * a silent repair of a loud bug (§V469's shape). On a sheet the bound is each CELL's:
     * twelve thumbnails side by side are wider than one tile and reveal no more than twelve.
     */
    const cell = image.cell ?? { width: image.width, height: image.height };
    if (!fullFidelity && (cell.width > SNAPSHOT_MAX_SIZE || cell.height > SNAPSHOT_MAX_SIZE)) {
      return refuse(
        "export.snapshotOversize",
        `A preview snapshot is bounded to ${SNAPSHOT_MAX_SIZE}px on each edge, and the render came back ${cell.width}x${cell.height}; the pixels were discarded rather than returned.`,
        "This is a bug in the attached preview provider, which ignored the requested maxSize — not something a different input can fix. Full-resolution readback is the `export` capability, which this actor does not hold (T1220, §V38).",
      );
    }

    // The same second half, for the live-capture bound.
    if (liveBounded && (cell.width > LIVE_SOURCE_MAX_SIZE || cell.height > LIVE_SOURCE_MAX_SIZE)) {
      return refuse(
        "export.liveSourceOversize",
        `A picture that depends on a live capture source is bounded to ${LIVE_SOURCE_MAX_SIZE}px on each edge, and the render came back ${cell.width}x${cell.height}; the pixels were discarded rather than returned.`,
        "This is a bug in the attached preview provider, which ignored the requested maxSize (T1871b, §V38).",
      );
    }

    const cells = image.cells ?? [{ ref: image.ref, frame: null, time: null }];
    const liveNotice: RuntimeDiagnostic[] =
      liveBounded && bounded < granted
        ? [
            {
              severity: "warning",
              code: "capability.liveSources",
              message: `This picture depends on a live capture source (a camera, a screen capture or another program's video), so it was bounded to ${LIVE_SOURCE_MAX_SIZE}px. A larger one needs the liveSources grant, which this actor does not hold.`,
              suggestion: `The person at the keyboard grants it by starting the Loom helper with ${LIVE_SOURCES_GRANT_FLAG} on its own command line; no other flag implies it and nothing on the wire can grant it. measure_output and describe_output return numbers and are not bounded by this.`,
            },
          ]
        : [];
    return ok<PreviewImageData>(
      "render_preview",
      {
        ref: image.ref,
        mimeType: "image/png",
        width: image.width,
        height: image.height,
        byteLength: image.bytes.length,
        base64: encodeBase64(image.bytes),
        // A picture bounded to a thumb is one, whatever was asked for.
        quality: liveNotice.length > 0 ? "thumb" : full ? "full" : quality === "full" ? "view" : quality,
        playing: image.playing ?? false,
        frame: cells[0]?.frame ?? null,
        time: cells[0]?.time ?? null,
        cell,
        // The node's name is document text: it travels here, in data, and nowhere else (§V37).
        cells: cells.map((entry) => ({ ...entry, name: graph.nodes[entry.ref.nodeId]?.label ?? null })),
        ...(image.sheet === undefined ? {} : { sheet: image.sheet }),
        ...(image.amplification === undefined ? {} : { amplification: image.amplification }),
        ...(granted < asked || (quality === "full" && !fullFidelity) ? { snapshotBounded: true as const } : {}),
        ...(liveNotice.length > 0 || (liveBounded && quality === "full") ? { liveSourceBounded: true as const } : {}),
      },
      { revision: graph.revision, ...(liveNotice.length > 0 ? { diagnostics: liveNotice } : {}) },
    );
  },
};

/**
 * `describe_output` (T291): the texture as NUMBERS — per-channel min/max/mean on the
 * linear plane, resolution and format, no pixels. The look an agent reaches for FIRST:
 * "is it black? clipped? flat?" costs ~a hundred tokens here and thousands as a
 * thumbnail. Same seam and grant as render_preview (§V48, §V38) — statistics of pixels
 * are still pixel information leaving the app.
 *
 * T1220 moved that shared grant from `export` to `previewSnapshot`, and this tool needs no
 * bound of its own: three numbers per channel are already smaller than the tile the
 * capability allows, and there is no input by which they can become an image.
 */
export const describeOutput: AgentTool<DescribeOutputInput, OutputStatsData> = {
  name: "describe_output",
  title: "Describe output",
  description:
    "Summarise one texture output as numbers: per-channel min/max/mean (linear), resolution, format. Cheaper than a preview; reach for this first. The node id \"master\" names the project's output (the active Output node's picture). Works while the transport is playing: the numbers then come from a small tile of the output (each tile pixel is the mean of the pixels it covers) and the result carries `sampled` with the tile's size.",
  kind: "read",
  inputSchema: describeOutputInput,
  requires: { queries: ["graph.get"], ports: ["preview"] },
  capabilities: ["previewSnapshot"],
  mutates: false,
  async run(input, runtime) {
    const port = runtime.ports.preview;
    if (port?.describeOutput === undefined) {
      return failed<OutputStatsData>(
        "describe_output",
        "preview.statsUnavailable",
        "This session's preview port does not provide output statistics.",
      );
    }
    const master = masterRef(input.nodeId, port, await runtime.query<GraphDocument>("graph.get", {}));
    if (master === "unresolved") {
      return failed<OutputStatsData>("describe_output", "output.noMaster", NO_MASTER_MESSAGE, {
        suggestion: NO_MASTER_SUGGESTION,
      });
    }
    const ref: OutputRef = master ?? { nodeId: input.nodeId, portId: input.portId ?? DEFAULT_OUTPUT_PORT };
    try {
      return ok<OutputStatsData>("describe_output", await port.describeOutput(ref));
    } catch (error) {
      // T1857b: the export interface's refusal as the diagnostic it is, remedy included.
      const refusal = exportRefusalOf(error);
      if (refusal !== null) {
        return result<OutputStatsData>("describe_output", "error", null, { diagnostics: [refusal] });
      }
      return failed<OutputStatsData>(
        "describe_output",
        "preview.statsFailed",
        error instanceof Error ? error.message : String(error),
      );
    }
  },
};

/**
 * `measure_output` (T1869b): MOTION AS NUMBERS, WHILE THE DOCUMENT PLAYS.
 *
 * Flicker, shimmer and "did the mask drop" were judged from screenshots and a paused
 * transport. This samples one output on successive rendered frames and returns numbers per
 * frame; the provider reads a small tile through the export interface each time (§V48),
 * which is the read §V7 allows while playing. It refuses before it reads, by the same ref
 * checks `render_preview` makes, and returns the export interface's own refusal whole.
 *
 * Same grant as `describe_output`: `previewSnapshot`. There is no input by which the
 * numbers become an image: the tile bound is the provider's, not a parameter.
 */
export const measureOutput: AgentTool<MeasureOutputInput, OutputMeasurementData> = {
  name: "measure_output",
  title: "Measure output",
  description:
    `Measure one texture output over time, as numbers, WITHOUT pausing: samples it on \`frames\` successive rendered frames (1 to ${MEASURE_OUTPUT_MAX_FRAMES}; \`every: k\` takes every k-th) while the transport plays. Per sample: timeline \`frame\` and \`time\`, per-channel mean/min/max (linear), \`difference\` (mean absolute difference to the previous sample: \`rgb\` and \`a\`; null on the first), and \`above\` (share of pixels whose brightest colour channel is above \`level\`, default 0.5). \`summary\` gives the max and mean difference. Use it to judge flicker (a high difference between neighbours), a still picture (difference 0) or a dropped mask (\`above\` or a channel mean falling to 0). \`region\` {x, y, w, h} in 0..1 from the top-left restricts the numbers to part of the picture. The numbers come from a tile of at most 128 px on its long side: each tile pixel is the mean of the pixels it covers. A read can take longer than a frame, so read each sample's own \`frame\`; on a paused document one sample is returned. The node id "master" names the project's output. Cost: about 220 result characters per sample (30 samples are about 6.6 KB, the 120 maximum about 26 KB).`,
  kind: "read",
  inputSchema: measureOutputInput,
  requires: { queries: ["graph.get"], ports: ["preview"] },
  capabilities: ["previewSnapshot"],
  mutates: false,
  async run(input, runtime) {
    const port = runtime.ports.preview;
    if (port?.measureOutput === undefined) {
      return failed<OutputMeasurementData>(
        "measure_output",
        "preview.measureUnavailable",
        "This session's preview port does not measure outputs over time.",
      );
    }
    const graph = await runtime.query<GraphDocument>("graph.get", {});
    const master = masterRef(input.nodeId, port, graph);
    if (master === "unresolved") {
      return failed<OutputMeasurementData>("measure_output", "output.noMaster", NO_MASTER_MESSAGE, {
        revision: graph.revision,
        suggestion: NO_MASTER_SUGGESTION,
      });
    }
    const ref: OutputRef = master ?? { nodeId: input.nodeId, portId: input.portId ?? DEFAULT_OUTPUT_PORT };
    if (master === null && graph.nodes[ref.nodeId] === undefined) {
      return failed<OutputMeasurementData>("measure_output", "output.unknownNode", `No node with id "${ref.nodeId}".`, {
        revision: graph.revision,
        suggestion: "Call get_project_summary for the port-scoped outputs that exist.",
      });
    }
    try {
      const measured = await port.measureOutput({
        ref,
        frames: input.frames,
        ...(input.every === undefined ? {} : { every: input.every }),
        ...(input.region === undefined ? {} : { region: input.region }),
        ...(input.level === undefined ? {} : { level: input.level }),
      });
      return ok<OutputMeasurementData>("measure_output", measured, { revision: graph.revision });
    } catch (error) {
      const refusal = exportRefusalOf(error);
      if (refusal !== null) {
        return result<OutputMeasurementData>("measure_output", "error", null, {
          diagnostics: [refusal],
          revision: graph.revision,
        });
      }
      // Not quoted: an exception message can carry document text (§V37).
      return failed<OutputMeasurementData>(
        "measure_output",
        "preview.measureFailed",
        `The export interface could not measure output "${ref.nodeId}:${ref.portId}".`,
        { revision: graph.revision, suggestion: "Compile the project and check diagnostics, then retry." },
      );
    }
  },
};

export const previewTools: readonly AgentTool[] = [renderPreview, describeOutput, measureOutput] as readonly AgentTool[];
