import { useMemo, useRef } from "react";

import type { AgentPorts } from "@agent/index.ts";
import type { PixelProbe } from "@runtime/previews/index.ts";
import type { ExportInterface } from "@runtime/export/index.ts";
import type { CompiledGraph } from "../compiler/types.ts";
import type { LoomBackend } from "@runtime/backend/index.ts";
import { createAgentPorts } from "@runtime/export/agent-ports.ts";
import { createAgentLibraryCatalogue } from "@editor/library/agent-library.ts";
import type { GraphDocument } from "@domain/types/graph.ts";
import type { NodeRegistryView } from "@nodes/registry/registry.ts";
import { absFrameIndexOf } from "@domain/types/frame.ts";
import type { FrameInputs } from "@domain/types/backend.ts";

/** T1869b: how often a measurement looks for the next rendered frame. Well under a 120 Hz frame. */
const MEASURE_POLL_MS = 3;

/**
 * The agent's pixel ports, CONSTRUCTED (T291 — and B12's shape closed a third time):
 * `render_preview` and `describe_output` were built, tested and unavailable in the
 * product because nothing in `src/app/**` handed the surface a preview port. This hook
 * is that seam. The BODY lives in `runtime/export/agent-ports.ts` (T294): the headless
 * MCP server builds the same ports from the same factory, so the two pipes cannot
 * drift. Refs keep every getter answering from the CURRENT render; `Date.now` is
 * injected here, at a composition root — the one place §V44 permits a wall clock.
 *
 * T1211 — THE LIBRARY PORT IS NOT CONDITIONAL ON A BACKEND, and that is the point of where
 * it sits. The pixel ports need a GPU and vanish until one exists; the shipped examples and
 * components are bytes in the build, so `list_examples` and `get_example` answer from the
 * first render — including on a machine with no WebGPU at all, which is exactly the session
 * where an agent most needs to be shown how a working graph is wired.
 */
export function useAgentPorts(inputs: {
  backend: LoomBackend | undefined;
  compiled: CompiledGraph | null;
  playing: boolean;
  graph: () => GraphDocument;
  /** T1857b: so `"master"` resolves — see `createAgentPorts`. */
  registry?: Pick<NodeRegistryView, "get">;
  /**
   * T1869b: the last frame the loop rendered, sampled (§V16), so `measure_output` can tell
   * one rendered frame from the next while the document plays.
   */
  latestFrame?: () => FrameInputs | null;
  /** T1860b: the plan for the document as it is now — see `createAgentPorts`. */
  compileNow?: () => CompiledGraph | null;
  /** §T1871b part c: the flattened graph, so a capture inside a component is seen. */
  flattened?: () => Pick<GraphDocument, "nodes" | "edges">;
}): AgentPorts & { probe?: PixelProbe | undefined; exports?: ExportInterface | undefined } {
  const compiledRef = useRef(inputs.compiled);
  compiledRef.current = inputs.compiled;
  const playingRef = useRef(inputs.playing);
  playingRef.current = inputs.playing;
  const graphRef = useRef(inputs.graph);
  graphRef.current = inputs.graph;
  const latestFrameRef = useRef(inputs.latestFrame);
  latestFrameRef.current = inputs.latestFrame;
  const compileNowRef = useRef(inputs.compileNow);
  compileNowRef.current = inputs.compileNow;
  const flattenedRef = useRef(inputs.flattened);
  flattenedRef.current = inputs.flattened;

  const backend = inputs.backend;
  const registry = inputs.registry;
  const library = useMemo(() => createAgentLibraryCatalogue(), []);
  return useMemo(() => {
    if (backend === undefined) return { library };
    return {
      library,
      ...createAgentPorts({
        backend,
        compiled: () => compiledRef.current,
        playing: () => playingRef.current,
        graph: () => graphRef.current(),
        flattened: () => (flattenedRef.current ?? graphRef.current)(),
        ...(registry === undefined ? {} : { registry }),
        compileNow: () => (compileNowRef.current === undefined ? compiledRef.current : compileNowRef.current()),
        now: Date.now,
        // The timer lives here, at a composition root, like the wall clock above (§V44).
        frames: {
          frame: () => {
            const frame = latestFrameRef.current?.()?.frame;
            return frame === undefined
              ? null
              : { tick: absFrameIndexOf(frame), frameIndex: frame.frameIndex, timeSeconds: frame.timeSeconds };
          },
          wait: () => new Promise<void>((done) => setTimeout(done, MEASURE_POLL_MS)),
        },
      }),
    };
  }, [backend, library, registry]);
}
