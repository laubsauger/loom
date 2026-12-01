import { describe, expect, it } from "vitest";

import {
  ASYNC_NOT_SETTLED,
  NODE_REPRODUCIBILITY,
  SETTLED_BY_EXPORT,
  nonReproducibleNodes,
  nonReproducibleRenderWarning,
  type Reproducibility,
} from "./reproducibility.ts";
import type { GraphDocument } from "../types/graph.ts";
import { allNodeDefinitions } from "../../nodes/definitions/index.ts";
import { createNodeRegistry } from "../../nodes/registry/registry.ts";

/**
 * §V329 AS A GATE (T645), in the two halves the property actually has.
 *
 * Half one is the §V437 half: the map is EXHAUSTIVE over the registry, so node #86 fails
 * this file until its author decides whether a take over it reproduces. That half alone is
 * worth little — classify `webcam` and it goes green forever, which is precisely the
 * unfalsifiable guard §V500 refuses. So half two asserts the CONSEQUENCE: that the render
 * warning names the node, on a document containing one. Delete the classification and half
 * one fails; delete the warning's use of it and half two fails; and neither can be made
 * green by touching the other.
 *
 * Both directions, every time (§V461, §V537): a document of only pure nodes must produce
 * NO warning. An implementation that warns about every project would pass every positive
 * assertion in this file and would be the same as not warning at all.
 */

const registry = createNodeRegistry(allNodeDefinitions);

const graphWith = (nodes: Record<string, unknown>): GraphDocument =>
  ({ revision: 1, nodes, edges: {} }) as unknown as GraphDocument;

const node = (type: string, label: string, parameters: Record<string, unknown> = {}) => ({
  id: label,
  type,
  definitionVersion: 1,
  position: { x: 0, y: 0 },
  label,
  parameters,
});

describe("T645 — every registered node type is classified, or this fails (§V437)", () => {
  it("names every node the registry can instantiate", () => {
    const missing = allNodeDefinitions
      .map((definition) => definition.type)
      .filter((type) => NODE_REPRODUCIBILITY[type] === undefined);

    expect(
      missing,
      "A node cannot ship without answering whether a take over it reproduces (§V329). " +
        "Add it to NODE_REPRODUCIBILITY — `pure` if it is a function of the frame and the " +
        "document, `external-live` if it reads a device, `async-cached` if it publishes a " +
        "result that arrives on its own schedule — and say why beside the entry. T644 is " +
        "what defaulting cost: `webcam` was never classified anywhere and a take over one " +
        "produced a different file every time with no diagnostic at all.",
    ).toEqual([]);
  });

  it("names no node that has stopped existing (§V421 rot)", () => {
    const live = new Set(allNodeDefinitions.map((definition) => definition.type));
    const stale = Object.keys(NODE_REPRODUCIBILITY).filter((type) => !live.has(type));
    expect(stale, "NODE_REPRODUCIBILITY classifies a node the registry no longer has.").toEqual([]);
  });

  it("classifies exactly the nodes that are not pure, and names every one", () => {
    const notPure = Object.entries(NODE_REPRODUCIBILITY)
      .filter(([, value]) => value !== "pure")
      .map(([type, value]) => `${type}:${value}`)
      .sort();
    // NAMED rather than counted, so one arriving is a decision someone made on purpose and
    // one going missing is a red test rather than a quiet loss of coverage. The title used
    // to say "four" and the list has held five since T654 — a count in a name goes stale
    // silently, which is why this one no longer carries a number.
    expect(notPure).toEqual([
      "analyze:async-cached",
      "audioIn:external-live",
      "bodyMeshIn:external-live",
      // T654: channelIn's canonical diet is analyze's readback, so it wears the same class
      // as the thing it reads (see the table's entry).
      "channelIn:async-cached",
      // T385/T715: inference, whose latency is unbounded rather than one frame.
      "depth:async-cached",
      // T957: the person matte. Async-cached with the strongest claim of the three model
      // nodes — MODNet is smoothed by a temporal EMA held in the WORKER, so what it
      // publishes depends on the sequence of frames that reached it, not on this one.
      "matte:async-cached",
      // T942: a MIDI controller. Live hardware in exactly the sense the mic is, and
      // deliberately NOT async-cached despite sharing analyze's `channels` seam — a MIDI
      // message is at most one frame old by construction, so there is no age to show.
      "midiIn:external-live",
      // T1762b: the same live device, read as notes.
      "midiNotes:external-live",
      "mouse:external-live",
      "ndiIn:external-live",
      // T942 tier 3: OSC arriving over the device bridge. `external-live` for midiIn's
      // reason — bounded latency, a different performance per take. Its SIBLING `oscOut`
      // is deliberately absent from this list: it is a passthrough wire whose render
      // reproduces, and its transmission is a live-session side effect that an offline
      // render never performs. See the table's entry for the argument.
      "oscIn:external-live",
      // T1029: the OS's Vision segmentation, over the bridge — matte's schedule, with the
      // per-machine portability caveat carried on the table row and the node description.
      "personMask:async-cached",
      "pose:async-cached",
      "screenIn:external-live",
      "spoutIn:external-live",
      "syphonIn:external-live",
      "webcam:external-live",
    ]);
  });

  it("keeps media FILES pure as types — the split the free-run check depends on", () => {
    // If these were `external-live`, a movie locked to the timeline would warn, and the one
    // configuration built specifically to reproduce would be reported as not reproducing.
    const asType: Reproducibility | undefined = NODE_REPRODUCIBILITY["movieFileIn"];
    expect(asType).toBe("pure");
    expect(NODE_REPRODUCIBILITY["audioFileIn"]).toBe("pure");
    expect(nonReproducibleNodes(graphWith({ clip1: node("movieFileIn", "clip1", { playMode: "timeline" }) }), registry)).toEqual([]);
  });
});

/**
 * The DERIVED SUBSET, gated in both directions — the half T747 left open.
 *
 * `NODE_REPRODUCIBILITY` is pinned to the registry above, so a node cannot ship
 * unclassified. `SETTLED_BY_EXPORT` is a second, finer question asked of the same nodes —
 * does the export path WAIT for this one's result — and it had no gate at all, so it
 * silently held two entries while `onFrameRendered` settled four. `matte` and then
 * `personMask` each landed async-cached and each got the wrong caveat in a take: "depends
 * on when a result arrived", about a result the take demonstrably waits for.
 *
 * §V855: exhaustiveness over the registry is not coverage of THIS axis. So every
 * async-cached node must appear in exactly one of the two lists, and adding a new one
 * fails here until someone answers for it.
 */
describe("SETTLED_BY_EXPORT is answered for every async-cached node, in both directions (§V855)", () => {
  const asyncCached = Object.entries(NODE_REPRODUCIBILITY)
    .filter(([, value]) => value === "async-cached")
    .map(([type]) => type)
    .sort();

  it("holds the four the export path actually settles, named not counted", () => {
    expect([...SETTLED_BY_EXPORT].sort()).toEqual(["depth", "matte", "personMask", "pose"]);
  });

  it("leaves no async-cached node unanswered", () => {
    const unanswered = asyncCached.filter(
      (type) => !SETTLED_BY_EXPORT.has(type) && ASYNC_NOT_SETTLED[type] === undefined,
    );
    expect(
      unanswered,
      "An async-cached node must either be settled by the export path (SETTLED_BY_EXPORT) " +
        "or say why it is not (ASYNC_NOT_SETTLED). Neither list is derivable from the " +
        "registry, which is how `matte` and `personMask` each shipped showing a take the " +
        "stale-arrival caveat for a result `onFrameRendered` waits for.",
    ).toEqual([]);
  });

  it("puts no node in both lists, and none in neither", () => {
    const both = asyncCached.filter(
      (type) => SETTLED_BY_EXPORT.has(type) && ASYNC_NOT_SETTLED[type] !== undefined,
    );
    expect(both, "A node cannot both be settled and documented as unsettled.").toEqual([]);
    expect([...SETTLED_BY_EXPORT, ...Object.keys(ASYNC_NOT_SETTLED)].sort()).toEqual(asyncCached);
  });

  it("names no node that is not async-cached — an entry here is inert otherwise", () => {
    // `nonReproducibleNodes` only consults the set on the async-cached branch, so a `pure`
    // or `external-live` type listed here would look like coverage and do nothing.
    const misfiled = [...SETTLED_BY_EXPORT, ...Object.keys(ASYNC_NOT_SETTLED)].filter(
      (type) => NODE_REPRODUCIBILITY[type] !== "async-cached",
    );
    expect(misfiled).toEqual([]);
  });

  it("reports the settled ones as model-inference and the rest as async-cached", () => {
    // The CONSEQUENCE half: the lists above are only worth something if the cause the user
    // is shown follows them. Cut `matte` out of the set and this is what changes.
    const causes = nonReproducibleNodes(
      graphWith({
        m1: node("matte", "m1"),
        d1: node("depth", "d1"),
        a1: node("analyze", "a1"),
      }),
      registry,
    ).map((entry) => `${entry.nodeId}:${entry.cause}`);
    expect(causes.sort()).toEqual([
      "a1:async-cached",
      "d1:model-inference",
      "m1:model-inference",
    ]);
  });
});

/**
 * T644 — THE SHIPPING BUG, as the test that could not pass before the fix.
 *
 * `webcam` declares no transport parameters, so `hasMediaTransport` was false, so
 * `freeRunMediaNodes` never saw it, so the render warning returned `null` for a document
 * whose entire content was a live camera. Every assertion here fails against the code as it
 * shipped, and classifying the node without wiring the classification into the warning does
 * not make any of them pass.
 */
describe("T644 — a take over a live device is named at render time", () => {
  it("names Screen In and its live capture at render time", () => {
    const warning = nonReproducibleRenderWarning(graphWith({ display: node("screenIn", "display") }), registry);
    expect(warning?.code).toBe("export.nonReproducible");
    expect(warning?.nodeId).toBe("display");
    expect(warning?.message).toContain('Screen In "display"');
    expect(warning?.message).toContain("Rendering the same range twice gives two different files.");
    expect(warning?.suggestion).toContain("Record the input to a file");
  });

  it("names the WEBCAM, which produced a different file every time and said nothing", () => {
    const warning = nonReproducibleRenderWarning(graphWith({ cam1: node("webcam", "cam1") }), registry);
    expect(warning, "a document whose whole content is a live camera warned about nothing").not.toBeNull();
    expect(warning?.severity).toBe("warning");
    expect(warning?.code).toBe("export.nonReproducible");
    expect(warning?.nodeId).toBe("cam1");
    expect(warning?.message).toContain('Webcam "cam1"');
    expect(warning?.message).toContain("Rendering the same range twice gives two different files.");
    // §V403: the route to having it, not just the absence of it.
    expect(warning?.suggestion).toContain('Webcam "cam1"');
    expect(warning?.suggestion).toContain("Record the input to a file");
  });

  it("names ANALYZE, whose value is from an unknown number of frames ago", () => {
    const warning = nonReproducibleRenderWarning(graphWith({ bright: node("analyze", "bright") }), registry);
    expect(warning?.message).toContain('Analyze "bright"');
    expect(warning?.message).toContain("latest completed readback");
    expect(warning?.suggestion).toContain("node info popup");
  });

  /**
   * T747 split this from Analyze's clause, because after it the two are no longer true of
   * the same thing. A single clause covering both would have been FALSE about one of them
   * — and specifically it would have gone on telling users that the offline path "is not
   * built" after it was built, which is the quietly-stale warning §V537 is about.
   */
  it("tells a model node's take it reproduces HERE, and names the machine as the caveat", () => {
    const warning = nonReproducibleRenderWarning(graphWith({ d1: node("depth", "d1") }), registry);
    expect(warning?.message).toContain('Depth "d1"');
    expect(warning?.message).toContain("waits for each frame");
    expect(warning?.message).toContain("different numbers");
    expect(warning?.suggestion).toContain("same file");
    // The stale promise must be gone for this cause: the offline path IS built now.
    expect(warning?.message).not.toContain("latest completed readback");
    expect(warning?.suggestion).not.toContain("is not built");
  });

  it("keeps Analyze's clause unchanged, because nothing settles ITS readback in a take", () => {
    // The half that did NOT get fixed has to keep saying so rather than inheriting the
    // model node's better news.
    const warning = nonReproducibleRenderWarning(graphWith({ bright: node("analyze", "bright") }), registry);
    expect(warning?.message).toContain("latest completed readback");
    expect(warning?.suggestion).toContain("is not built");
  });

  it("names both causes separately when one document has both", () => {
    const warning = nonReproducibleRenderWarning(
      graphWith({ d1: node("depth", "d1"), bright: node("analyze", "bright") }),
      registry,
    );
    expect(warning?.message).toContain('Depth "d1"');
    expect(warning?.message).toContain('Analyze "bright"');
    expect(warning?.message).toContain("waits for each frame");
    expect(warning?.message).toContain("latest completed readback");
  });

  it("names the two live devices nobody had written down: Audio In and Mouse", () => {
    const warning = nonReproducibleRenderWarning(
      graphWith({ mic: node("audioIn", "mic"), cursor: node("mouse", "cursor") }),
      registry,
    );
    expect(warning?.message).toContain('Audio In "mic"');
    expect(warning?.message).toContain('Mouse "cursor"');
    expect(warning?.message).toContain("read live devices");
  });

  it("says each thing ONCE, as one clause per cause rather than one sentence per node", () => {
    const warning = nonReproducibleRenderWarning(
      graphWith({ cam1: node("webcam", "cam1"), cam2: node("webcam", "cam2") }),
      registry,
    );
    // Both named, one sentence. Three free-run tracks should read as one statement about
    // free run, not as three identical paragraphs.
    expect(warning?.message).toContain('Webcam "cam1", Webcam "cam2"');
    expect(warning?.message?.match(/read live devices/g)).toHaveLength(1);
  });
});

/**
 * T586 — THE HONEST EDGE, asserted in BOTH directions.
 *
 * Moved here from `domain/media/transport.test.ts` with the function it exercises (T645).
 * The sentence is unchanged, word for word: T586's warning was not replaced, it became one
 * CLAUSE of a warning that also covers the class it could not see. What moved is where the
 * clause is assembled; what did not move is what the user reads.
 *
 * The flip's one real cost is that a free-run playhead is not a function of the frame, so
 * an offline render does not reproduce what was heard (§V44/§V47). The requirement is that
 * a project holding one SAYS SO at render time — and the test that only checks the warning
 * FIRES would pass on an implementation that warns about every project, which would be the
 * same as not warning at all. So the locked case is asserted just as hard as the free-run
 * one (§V461: the fixture must be able to distinguish what it asserts).
 */
describe("T586 — a free-run media node is named at render time, and a locked one is not", () => {
  it("a node that stores NOTHING is free-running, so it warns — the default IS the case", () => {
    // The case that matters: nobody opted into free run, they simply opened the app.
    const graph = graphWith({ track1: node("audioFileIn", "track1") });
    expect(nonReproducibleNodes(graph, registry).map((found) => found.label)).toEqual(["track1"]);

    const warning = nonReproducibleRenderWarning(graph, registry);
    expect(warning?.severity).toBe("warning");
    expect(warning?.code).toBe("export.nonReproducible");
    expect(warning?.nodeId).toBe("track1");
    // NAMED, not counted — §V338/§V403: the node, and the fix, in the text the user reads.
    expect(warning?.message).toContain('Audio File In "track1"');
    expect(warning?.suggestion).toContain('Audio File In "track1"');
    expect(warning?.suggestion).toContain("Locked to Timeline");
  });

  it("a node LOCKED to the timeline produces NO warning — the fix actually works", () => {
    const graph = graphWith({ track1: node("audioFileIn", "track1", { playMode: "timeline" }) });
    expect(nonReproducibleNodes(graph, registry)).toEqual([]);
    expect(nonReproducibleRenderWarning(graph, registry)).toBeNull();
  });

  it("a graph of only PURE nodes produces no warning — the half that keeps it worth reading", () => {
    // §V537's shape: a warning that fires on every project is a warning everybody ignores.
    const graph = graphWith({
      n1: node("noise", "n1"),
      b1: node("blur", "b1"),
      t1: node("timer", "t1"),
      l1: node("lfo", "l1"),
      f1: node("feedback", "f1"),
      o1: node("output", "o1"),
      c1: node("camera", "c1"),
      p1: node("pointGrid", "p1"),
      x1: node("text", "x1"),
      clip1: node("movieFileIn", "clip1", { playMode: "timeline" }),
    });
    expect(nonReproducibleRenderWarning(graph, registry)).toBeNull();
  });

  it("BOTH doors are covered, and a mixed graph names only the offender", () => {
    const graph = graphWith({
      clip1: node("movieFileIn", "clip1"),
      track1: node("audioFileIn", "track1", { playMode: "timeline" }),
    });
    const warning = nonReproducibleRenderWarning(graph, registry);
    expect(warning?.message).toContain('Movie File In "clip1"');
    // The half that stops it degenerating into "your project has media in it".
    expect(warning?.message).not.toContain("track1");
  });

  it("names EVERY free-run node, because fixing one of three is not fixing it", () => {
    const graph = graphWith({
      clip1: node("movieFileIn", "clip1"),
      track1: node("audioFileIn", "track1", { playMode: "freeRun" }),
    });
    const warning = nonReproducibleRenderWarning(graph, registry);
    expect(warning?.message).toContain('Movie File In "clip1"');
    expect(warning?.message).toContain('Audio File In "track1"');
    expect(warning?.message).toContain("are on Free Run");
  });

  it("a playMode reached by EXPRESSION is read the same way a typed one is (§V107)", () => {
    // The proof that this goes through `resolveParameters` rather than peeking at the
    // stored value: an expression resolving to the lock silences the warning.
    const graph = graphWith({
      track1: node("audioFileIn", "track1", {
        playMode: {
          mode: "expression",
          bindings: { expression: { kind: "expression", source: "0" } },
        },
      }),
    });
    // Enum by index (§V107's resolver rule): index 0 is "timeline".
    expect(nonReproducibleRenderWarning(graph, registry)).toBeNull();
  });

  it("a free-run movie and a webcam land in ONE warning, not two", () => {
    // §V109: one warning surface. Before T645 this document produced a warning that named
    // the movie and was silent about the camera, which read as "the camera is fine".
    const graph = graphWith({ clip1: node("movieFileIn", "clip1"), cam1: node("webcam", "cam1") });
    const warning = nonReproducibleRenderWarning(graph, registry);
    expect(warning?.message).toContain('Movie File In "clip1"');
    expect(warning?.message).toContain('Webcam "cam1"');
    expect(warning?.suggestion).toContain("Locked to Timeline");
    expect(warning?.suggestion).toContain("Record the input to a file");
  });
});
