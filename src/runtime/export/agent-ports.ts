import type { AgentPorts, PointsExport, PreviewExport, ShaderCheck } from "../../agent/index.ts";
import type { CompiledGraph } from "../../compiler/types.ts";
import type { LoomBackend } from "../backend/index.ts";
import type { GraphDocument } from "../../domain/types/graph.ts";
import type { PixelProbe } from "../previews/index.ts";
import type { ExportInterface } from "./types.ts";
import { describeOutputTile, measureOutput, type MeasureClock } from "./measure.ts";
import { checkNodeShaders } from "./shader-check.ts";
import { renderPreviewPicture } from "./preview-picture.ts";
import {
  createExportInterface,
  createPixelProbe,
  createPointsReadback,
  describeOutputStats,
  exportOutputsFrom,
  readbackSourceFromBackend,
} from "./index.ts";
import { pointSetInfoFor } from "../../nodes/definitions/index.ts";
import type { NodeRegistryView } from "../../nodes/registry/registry.ts";
import { presentsPicture } from "../../compiler/prune.ts";
import { dependsOnLiveCapture } from "../../domain/render/live-capture.ts";

/**
 * The agent's pixel ports as a PURE factory (T294 splitting T291's hook): the same
 * `preview` and `points` ports the in-tab agent gets, buildable anywhere a backend
 * exists — the React hook wraps this with refs, the headless MCP server calls it
 * directly, and the two cannot drift because there is one body.
 *
 * §V48 stands: everything goes through the export interface, nothing reads pixels off
 * the backend directly. Inputs are GETTERS so a port never answers from a stale plan.
 *
 * It also returns the VIEWER's pixel probe (T329), from THIS export interface rather than
 * a second one. The interface keeps counters — readbacks, refusals, bytes and a once-only
 * playback warning — so a second instance would split the accounting in half and warn
 * twice about the same thing. The extra field is additive: a caller that wants only
 * `AgentPorts` is unaffected.
 */
export function createAgentPorts(inputs: {
  backend: LoomBackend;
  compiled: () => CompiledGraph | null;
  playing: () => boolean;
  graph: () => GraphDocument;
  /**
   * T1857b: the node catalogue, so `"master"` can be resolved by the compiler's own rule
   * for which sink is the picture (`presentsPicture`). Absent, the port offers no `master`.
   */
  registry?: Pick<NodeRegistryView, "get">;
  now: () => number;
  /**
   * T1869b: the frame loop as `measure_output` samples it: the last frame rendered, and a
   * short wait. Given where a loop runs (the tab); absent, a measurement is one sample.
   */
  frames?: MeasureClock;
  /**
   * §T1871b part c: the FLATTENED graph the plan is built from, so a capture source inside
   * a component is seen when a picture is checked for one. Absent, the document graph
   * answers and every component instance counts as one that may hold a capture.
   */
  flattened?: () => Pick<GraphDocument, "nodes" | "edges">;
  /**
   * T1860b: the plan for the document AS IT IS NOW (the root's `project.compile` path), so
   * a shader check after an edit is about that edit. Absent, `compiled()` answers, which a
   * root may not have refreshed yet.
   */
  compileNow?: () => CompiledGraph | null;
}): AgentPorts & { readonly probe: PixelProbe; readonly exports: ExportInterface } {
  const { backend, registry } = inputs;
  const exports = createExportInterface({
    source: readbackSourceFromBackend(backend),
    outputs: () => exportOutputsFrom(inputs.compiled()?.outputs ?? []),
    isPlaying: () => inputs.playing(),
  });
  const preview: PreviewExport = {
    // T1871b: built from tiles (the read §V7 allows while playing), or the whole read when `full`.
    async renderPreview(request) {
      const picture = await renderPreviewPicture(
        exports,
        {
          refs: [request.ref, ...(request.also ?? [])],
          maxEdge: request.maxSize,
          ...(request.region === undefined ? {} : { region: request.region }),
          ...(request.frames === undefined ? {} : { frames: request.frames }),
          ...(request.every === undefined ? {} : { every: request.every }),
          ...(request.difference === undefined ? {} : { difference: request.difference }),
          ...(request.full === undefined ? {} : { full: request.full }),
        },
        { playing: () => inputs.playing(), ...(inputs.frames === undefined ? {} : { clock: inputs.frames }) },
      );
      return {
        ref: request.ref,
        mimeType: picture.mimeType,
        width: picture.width,
        height: picture.height,
        bytes: picture.bytes,
        playing: picture.playing,
        cell: picture.cell,
        cells: picture.cells,
        ...(picture.sheet === undefined ? {} : { sheet: picture.sheet }),
        ...(picture.amplification === undefined ? {} : { amplification: picture.amplification }),
      };
    },
    // T1869b: a playing document is read as a tile (§V7 as amended); a still one in full.
    describeOutput: (ref) => (inputs.playing() ? describeOutputTile(exports, ref) : describeOutputStats(exports, ref)),
    measureOutput: (request) =>
      measureOutput(exports, request, {
        playing: () => inputs.playing(),
        ...(inputs.frames === undefined ? {} : { clock: inputs.frames }),
      }),
    ...(registry === undefined
      ? {}
      : {
          // §T1871b part c: derived from the catalogue's own ledger, never a list kept here.
          liveSource: (ref) => dependsOnLiveCapture((inputs.flattened ?? inputs.graph)(), registry, ref.nodeId),
          /*
           * T1857b: the rule the viewer and render-out apply (`side-panes.tsx`,
           * `use-render-range.ts`), over the same plan this interface reads from: the first
           * resolved output whose node presents the picture. Its port is the synthesized
           * sink target, which no definition declares and no caller could have guessed.
           */
          master: () => {
            const graph = inputs.graph();
            for (const output of inputs.compiled()?.outputs ?? []) {
              const type = graph.nodes[output.nodeId]?.type;
              const definition = type === undefined ? undefined : registry.get(type);
              if (definition !== undefined && presentsPicture(definition)) {
                return { nodeId: output.nodeId, portId: output.portId };
              }
            }
            return null;
          },
        }),
  };
  const points: PointsExport = createPointsReadback({
    readBuffer: (resourceId) => backend.readBuffer(resourceId),
    pointSetInfo: (nodeId) => {
      const node = inputs.graph().nodes[nodeId];
      return node === undefined ? undefined : pointSetInfoFor(node);
    },
    now: inputs.now,
  });
  // T433 — the timeline render takes THIS interface, not one of its own. The counters
  // (readbacks, refusals, bytes, the once-only playback warning) live on the instance, so
  // a second one would split the accounting in half and warn twice about one thing — the
  // same reason the probe is returned from here rather than built beside it.
  // T1860b: one node's shaders against the device's compiler; no pipeline, no readback.
  const shaders: ShaderCheck = {
    check: (nodeId) => checkNodeShaders(backend, (inputs.compileNow ?? inputs.compiled)(), nodeId),
  };
  return { preview, points, shaders, probe: createPixelProbe(exports), exports };
}
