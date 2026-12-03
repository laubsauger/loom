import { describe, expect, it } from "vitest";
import { SOURCE_REFERENCE_PARAMETERS } from "../../domain/graph/source-references.ts";
import { publishesValueChannels } from "../../domain/types/node-definition.ts";

import { createNodeRegistry } from "../registry/registry.ts";
import { allNodeDefinitions, coreNodeDefinitions, spikeNodeDefinitions } from "./index.ts";

import { codeParametersOf } from "../../domain/parameters/code.ts";

/**
 * T492 (§V437): code-valued parameters are a DECLARED KIND, and this is the census.
 *
 * Pinned by NAME, not by count: parameter #9 of a code kind must fail this list by
 * naming itself, so the author updating the pin is deciding "yes, this is code and the
 * editor serves it" — never hunting for which of nine a bare count meant. Everything
 * downstream — the inspector's control, the code pane's subject strip, per-language
 * highlighting — derives from `codeParametersOf`, so appearing here IS being served;
 * there is no second roster to also join.
 */
describe("the code-parameter census (T492)", () => {
  it("every code-valued parameter, by name and language", () => {
    const census = allNodeDefinitions
      .flatMap((definition) =>
        codeParametersOf(definition.parameters).map(
          (entry) => `${definition.type}.${entry.key}:${entry.definition.language}`,
        ),
      )
      .sort();
    expect(census).toEqual([
      // VN61: automation lanes, structured data the timeline edits.
      "automation.lanes:json",
      // T1500b: the cue list, hand-editable structured data like the bank.
      "cueList.cues:json",
      "customWgsl.source:wgsl",
      // T1365b: Custom WGSL with more inputs carries the same source parameter.
      "customWgslMulti.source:wgsl",
      // T1355b: a material whose surface is authored code.
      "materialWgsl.source:wgsl",
      // T942: the MIDI-learn table. Declared code/json for the same reason the attribute
      // schemas are (§V458) — it is hand-editable structured data, so it gets the JSON
      // editor and the code pane from the manifest rather than from a UI special case.
      "midiIn.mapping:json",
      // T1516b: a Panel's board — written by the Controls tab's edit mode, JSON like the bank.
      "panel.board:json",
      // T1586b: a Curve's own control points — hand-editable structured data, and what a
      // CPU reader of the curve parses.
      "pointCurve.points:json",
      "pointKernel.attributes:json",
      "pointKernel.group:wgsl",
      "pointKernel.kernel:wgsl",
      "pointKernelAdvanced.attributes:json",
      "pointKernelAdvanced.group:wgsl",
      "pointKernelAdvanced.kernel:wgsl",
      "pointKernelAdvanced.spawn:wgsl",
      // T1497b: the bank's fades in flight — written by Recall, inspectable, same reason.
      "presets.morphs:json",
      // T1496b: the preset bank, hand-editable structured data like the MIDI mapping.
      "presets.presets:json",
    ]);
  });

  it("prose stays prose: media text is a multiline STRING, the counter-example (T506)", () => {
    const text = allNodeDefinitions.find((definition) => definition.type === "text");
    const parameter = text?.parameters["text"];
    expect(parameter?.type).toBe("string");
  });
});

describe("Phase 0 spike catalogue (T15)", () => {
  it("registers all three definitions together in one registry with no collisions", () => {
    const registry = createNodeRegistry(spikeNodeDefinitions);
    expect(registry.list().map((definition) => definition.type)).toEqual([
      "customWgsl",
      "output",
      "solid",
    ]);
  });
});

describe("core catalogue (T70, T40)", () => {
  it("registers alongside the spike nodes with no type collisions", () => {
    const registry = createNodeRegistry(allNodeDefinitions);
    expect(registry.list()).toHaveLength(allNodeDefinitions.length);
    expect(new Set(allNodeDefinitions.map((definition) => definition.type)).size).toBe(
      allNodeDefinitions.length,
    );
  });

  /**
   * The vocabulary itself, pinned. §C makes the TD TOP family the reference for the core
   * set, so a rename is a compatibility decision (every saved `.loom.json` names these
   * strings) and has to be a deliberate edit here rather than a side effect.
   */
  it("uses the TD TOP vocabulary for its type strings", () => {
    expect(coreNodeDefinitions.map((definition) => definition.type)).toEqual([
      "noise",
      "ramp",
      "uv",
      "checker",
      "circle",
      "rectangle",
      "transform",
      "flip",
      "mirror",
      "crop",
      "tile",
      // T1824b/T1825b: TD's Fit and Resolution TOPs.
      "fit",
      "resolution",
      // T1491b: the 2D projection-mapping warp.
      "cornerPin",
      "gridWarp",
      "level",
      "hsv",
      "threshold",
      "limit",
      "lookup",
      "reorder",
      "premultiply",
      "blur",
      "edge",
      "convolve",
      "displace",
      "remap",
      "slope",
      "distance",
      // T1402b: the On Nothing project's optics and finish, as stock nodes.
      "streak",
      "halo",
      "lens",
      "flare",
      "filmGrade",
      "crt",
      "crtTube",
      "cameraBlur",
      "composite",
      "cross",
      "over",
      "add",
      "multiply",
      "screen",
      "difference",
      "mask",
      // T1498b: the performance stack's layer.
      "layer",
      "feedback",
      "cache",
      // T1402b: a trail that owns its history (a ring), so no Feedback wiring.
      "echo",
      "pointKernel",
      // T483: the Ray POP — one ray per point against a height field.
      "pointRay",
      "textureToAttribute",
      "renderPoints",
      "null",
      // T1822b: the Null of the points and value families, TD's Null POP and Null CHOP.
      "pointNull",
      "valueNull",
      // T607: the component boundary sockets — the TD In/Out idiom, one per wired
      // port kind (the deliberate scoping; a generic typed In is deferred, §V349).
      "componentIn",
      "componentOut",
      "componentInPoints",
      "componentOutPoints",
      "componentInValue",
      "componentOutValue",
      "switch",
      "lfo",
      "constant",
      "timer",
      "analyze",
      "depth",
      "pose",
      "matte",
      "personMask",
      "movieFileIn",
      "webcam",
      "text",
      // Photo mapping (SPEC §I "photo preparation for projection mapping"): a numerical
      // depth or mask map as a data texture.
      "floatMapIn",
      "screenIn",
      "syphonIn",
      "ndiIn",
      "syphonOut",
      "window",
      "ndiOut",
      "whipOut",
      "spoutIn",
      "spoutOut",
      "mouse",
      "channelIn",
      "valueMath",
      "valueLimit",
      // T1298: TD's Select CHOP — which channels, in which order — and the value lane's
      // Null at its default `*`. The matcher is `domain/channels/channel-patterns.ts`.
      "valueSelect",
      "valueSlope",
      "valueTrigger",
      "valueLag",
      "valueFilter",
      // T508: the value-graph twin of the texture Switch, and the only EXCLUSIVE join in
      // the CHOP set — wiring two sources to one port clobbers (§V457), by design.
      "valueSwitch",
      // T548: the phrase-length timescale — hold a pick for N counts of the input, then
      // step. Named Step rather than Hold because TD's Hold CHOP is gated by a second
      // input and stateful; this is a pure function of a count, so a scrub reproduces.
      "valueStep",
      // T1190: the answer to "a linear map wastes its range on the levels a signal
      // always occupies" — each channel's PERCENTILE within its own recent history, so
      // equal time maps to equal range. No TD analog; named for what it does.
      "valueNormalize",
      // T1190: TD's Speed CHOP, name and limit types both — the value family's only
      // accumulator, and the node that turns a level into MOTION rather than a position.
      "valueSpeed",
      // T1348b: the owner's reference chain, as nodes — Range is Math's Range with the
      // bounds as its whole face (clamp on), Tail an instant-attack shaped release, Beat a
      // Trigger with a hold-off and a tail. Same `rerange`/`decay` functions underneath.
      "valueRange",
      "valueTail",
      "valueBeat",
      // T1370b: the structure set — what a track does over seconds (trend, rate, novelty,
      // a cut counter with its clock, a frame delay), the director's parts.
      "valueTrend",
      "valueRate",
      "valueNovelty",
      "valueCount",
      "valueDelay",
      "valueExpression",
      // T1388b: live controls — hand-set values under a chosen channel name, and the Panel
      // that lays them out as a performance surface.
      "slider",
      "toggle",
      "button",
      "xyPad",
      "panel",
      // T1496b: the preset bank — Store/Recall a set of nodes' parameters as one step.
      "presets",
      // T1500b: the cue list — GO / BACK through an ordered list of preset recalls.
      "cueList",
      // T1787b: the project tempo and beat clock as channels; Tap and Resync as pulses.
      "tempo",
      // VN61: keyframed lanes over the playhead, each published as a channel.
      "automation",
      // T414: sound as channels — the value family's third input source after Mouse
      // and the trio. Deliberately named for what it IS, not a TD analog.
      "audioIn",
      "audioFileIn",
      "audioPattern",
      // T1751b: the tonal projections of the capture — which notes sound.
      "audioChroma",
      // T1753b: the chord and key.
      "audioChord",
      // T1755b: the lead pitch (and, from T1756b, the voices).
      "audioNotes",
      // T1757b: the tonal nodes' understudy.
      "tonePattern",
      "harmony",
      "noteField",
      // T942: the controller as channels. Page-native Web MIDI, learned bindings held in
      // the node's own `mapping` parameter, read through the `channels` seam analyze
      // already publishes into — no new port type and no compiler change.
      "midiIn",
      // T1762b: the keyboard as voices.
      "midiNotes",
      // T942 tier 3: OSC as channels, and OSC back out. Both need the local helper — a
      // page cannot speak UDP — and neither is a new port type or a compiler change.
      "oscIn",
      "oscOut",
      // T447: the scene family — assembly by NAME, data by wire (V372).
      "camera",
      "light",
      "projector",
      "geometry",
      "render",
      "materialUnlit",
      "materialPhong",
      "materialPbr",
      "materialGlass",
      "materialHair",
      "materialScatter",
      "materialWgsl",
      "pointGenerator",
      "pointGrid",
      "pointLine",
      "pointCircle",
      "pointSphere",
      "pointTube",
      "pointTorus",
      "pointBox",
      "pointsFromTexture",
      "renderInstances",
      "renderSurface",
      "pointTopology",
      "meshFileIn",
      "bodyMeshIn",
      // T1955b: a signed distance field of a posed mesh, read by a kernel on its sdf input.
      "meshSdf",
      "pointGather",
      "pointProximity",
      "pointRange",
      "pointTransform",
      // T1586b: the curve family — curves are strips of a pointset.
      "pointCurve",
      "pointCurveFrames",
      "pointResample",
      // T1587b: a profile swept along a strip into a grid the Render lights.
      "pointSweep",
      // T1585b: strips simulated as ropes that keep their length.
      "pointRope",
      // T1888b: points scattered on a mesh by area, each bound to its triangle.
      "pointSprinkle",
      // T947: the vector-display path planner — the laser and the scope share it.
      "laserPath",
      // T950: the transport sink — sideEffect "emits", the catalogue's second.
      "laserOut",
      "pointKernelAdvanced",
      "slitScan",
      // T1262: the annotation box — no ports, no passes, outside the plan by construction.
      "annotate",
    ]);
  });

  it("groups every node into a library category", () => {
    expect(new Set(coreNodeDefinitions.map((definition) => definition.category))).toEqual(
      new Set([
        // "input" is its own category rather than a kind of generator: a generator makes
        // pixels from parameters and is reproducible from the document alone, where an
        // input brings the OUTSIDE in — a camera, a file, later a capture or a network
        // stream — and carries permissions, availability and a source that may simply not
        // be there. Grouping them together would put "webcam" next to "circle" in the
        // library and imply they fail in the same ways.
        "input",
        "generator",
        "filter",
        "color",
        "composite",
        "temporal",
        "points",
        "utility",
        "value",
        // T438: the scene family — camera, light, material, geometry, render. These
        // lived on the "value" shelf, which was never true: they publish PAYLOADS, not
        // channels, and the shelf name was doubling as the plot gate (§V316's exact
        // failure). Rendering is its own aisle now, and the gate keys on declarations.
        "render",
        // T607: boundary sockets file beside component instances.
        "component",
        // T942 tier 3: the "output" shelf ALREADY EXISTS — `output` itself sits on it,
        // from the spike set — and `oscOut` is the first CORE node to join it. That is
        // the honest shelf for it: an output is where the graph LEAVES, and filing a
        // transmitter under "value" would put it next to Value Math and imply it is a
        // piece of arithmetic rather than a thing that reaches a network.
        "output",
      ]),
    );
  });

  /**
   * Every definition ships with a positive version and a description the library pane can
   * show. Version 1 was the assertion until Ramp grew a stop list (T270); a bumped
   * version is the §V10 mechanism working, and a node that bumps one must declare a
   * `migrate` — which is the part actually worth checking.
   */
  it("declares a version and a description for every node", () => {
    for (const definition of coreNodeDefinitions) {
      expect(definition.version, definition.type).toBeGreaterThanOrEqual(1);
      if (definition.version > 1) {
        expect(definition.migrate, `${definition.type} bumped its version`).toBeTypeOf("function");
      }
      expect(definition.description?.length ?? 0, definition.type).toBeGreaterThan(0);
      expect(definition.title.length, definition.type).toBeGreaterThan(0);
    }
  });
});

/**
 * §V123/T216 — a node declaring `stateful.reset` SHOULD expose a pulse that triggers it.
 *
 * The field has been declaring the capability with nothing wired to it. This test is the
 * enumeration that keeps the gap visible instead of silent: a new stateful node gets its
 * reset the day it is written, and the ones that still cannot have one are listed HERE,
 * with why, rather than being quietly absent (the shape of B12/B23/§V193).
 */
describe("reset is exposed where it is declared (§V123, T216)", () => {
  /**
   * Nodes whose runtime state nothing can currently clear. Not oversights — each is
   * blocked on machinery that does not exist yet, and a pulse pointing at a command that
   * cannot reach the state would be a button that lies.
   */
  const KNOWN_GAPS: Readonly<Record<string, string>> = {
    // `runtime.resetFeedback` resolves through `CompiledGraph.feedback`, whose entries
    // are TEXTURE pairs (they carry a `TextureFormat`). A point simulation's state lives
    // in `bufferPair` resources, which never appear in that table, so there is nothing
    // for a scoped reset to name.
    pointKernel: "point bufferPairs are not in the compiled feedback table",
    pointKernelAdvanced: "point bufferPairs are not in the compiled feedback table",
    // T1585b: the same gap for a pulse. The Rope does have the STATE half of Feedback's pair
    // — its Reset boolean, which the step reads and which holds the rope on its incoming
    // points for as long as it is on — so it can be reset; what it lacks is the event.
    pointRope: "point bufferPairs are not in the compiled feedback table; its Reset boolean is the state half",
    // The value graph's per-node state lives in `createValueGraphSession`, which has no
    // caller outside its own tests — there is no running session to reset.
    // (T318: the §V194 rename landed — `valueTrigger`/`valueLag` match their siblings.)
    valueSlope: "the value-graph session is not mounted in the app",
    valueTrigger: "the value-graph session is not mounted in the app",
    valueLag: "the value-graph session is not mounted in the app",
    valueFilter: "the value-graph session is not mounted in the app",
    /*
     * ⚠ T1190 — THE FOUR REASONS ABOVE ARE STALE, and this entry does not repeat them.
     * `createValueGraphSession` HAS been mounted since B27/T305 (`use-value-graph.ts`,
     * which exposes a `reset` the transport already calls). What is actually missing is a
     * per-node reset COMMAND: `runtime.resetFeedback` resolves through
     * `CompiledGraph.feedback`, whose entries are texture pairs, so a pulse pointing at it
     * could not name one value node's state — it would be a button that lies, which is
     * what this list exists to prevent. Correcting the other four is a change to four
     * shipped nodes' surface and is not this task's to make; it is recorded here so the
     * next reader does not inherit a reason that was true two hundred tasks ago.
     */
    valueNormalize: "no command can reach one value node's state; the feedback table holds textures",
    valueSpeed: "no command can reach one value node's state; the feedback table holds textures",
    valueTail: "no command can reach one value node's state; the feedback table holds textures",
    valueBeat: "no command can reach one value node's state; the feedback table holds textures",
    valueTrend: "no command can reach one value node's state; the feedback table holds textures",
    valueRate: "no command can reach one value node's state; the feedback table holds textures",
    valueNovelty: "no command can reach one value node's state; the feedback table holds textures",
    valueCount: "no command can reach one value node's state; the feedback table holds textures",
    valueDelay: "no command can reach one value node's state; the feedback table holds textures",
    // T1751b: its Attack/Release follower is value-node state like Lag's; the transport's reset clears it.
    audioChroma: "no command can reach one value node's state; the feedback table holds textures",
    // T1755b: its Glide and Hold are value-node state, as Chroma's follower is.
    audioNotes: "no command can reach one value node's state; the feedback table holds textures",
    // T1762b: the keyboard model (keys, pedals, voices) is value-node state; the transport's reset clears it.
    midiNotes: "no command can reach one value node's state; the feedback table holds textures",
  };

  it("every stateful node either fires a reset or is a listed gap", () => {
    const missing: string[] = [];
    for (const definition of coreNodeDefinitions) {
      if (definition.stateful?.reset !== true) continue;
      const pulses = Object.values(definition.parameters).filter(
        (parameter) => parameter.type === "pulse",
      );
      if (pulses.length > 0) continue;
      if (definition.type in KNOWN_GAPS) continue;
      missing.push(definition.type);
    }
    expect(missing).toEqual([]);
  });

  it("does not keep gap entries for nodes that have since grown a pulse", () => {
    // A stale exemption is how a list like this stops meaning anything.
    for (const type of Object.keys(KNOWN_GAPS)) {
      const definition = coreNodeDefinitions.find((entry) => entry.type === type);
      if (definition === undefined) continue;
      const hasPulse = Object.values(definition.parameters).some(
        (parameter) => parameter.type === "pulse",
      );
      expect(hasPulse, `${type} has a pulse now — drop its exemption`).toBe(false);
    }
  });
});

describe("source references: the table and the declarations agree (T350)", () => {
  it("every declaration is in the domain table, and the table names only declarations", () => {
    const declared = new Map(
      coreNodeDefinitions
        .filter((definition) => definition.sourceReferences !== undefined)
        .map((definition) => [definition.type, definition.sourceReferences]),
    );
    // Both directions: a declaration the table misses breaks the walk silently; a
    // table row with no declaration is a reference to nothing.
    expect(Object.keys(SOURCE_REFERENCE_PARAMETERS).sort()).toEqual([...declared.keys()].sort());
    for (const [type, specs] of Object.entries(SOURCE_REFERENCE_PARAMETERS)) {
      expect(declared.get(type), type).toEqual(specs);
    }
  });
});

describe("T438 (§V316) — the channel publishers are DECLARED, not a category", () => {
  it("publishesValueChannels answers from ports/hooks/measuredChannel, exactly", () => {
    // The exact publisher set. This pin is what makes a category move SAFE: recategorize
    // any of these (audio → input, T438) and this list does not move; drop one's
    // declaration and this fails loudly instead of its plot silently vanishing.
    const publishers = coreNodeDefinitions
      .filter((definition) => publishesValueChannels(definition))
      .map((definition) => definition.type)
      .sort();
    expect(publishers).toEqual(
      [
        "analyze", // measuredChannel: the one publisher with no port and no hook
        "audioChord", // T1753b
        "audioChroma", // T1751b
        "audioNotes", // T1755b
        "audioFileIn",
        "audioIn",
        "audioPattern",
        "harmony",
        "noteField",
        "automation",
        "channelIn",
        "componentInValue", // T822: the value boundary forwards a channel bag, so it publishes
        "componentOutValue",
        "constant",
        // T1388b: widgets publish their hand-set value; the Panel publishes nothing.
        "button",
        "slider",
        "toggle",
        "xyPad",
        "lfo",
        // T942: a controller's learned controls are a channel bag, so the node plots and
        // previews exactly as Mouse does — no special case anywhere for it being hardware.
        "midiIn",
        "midiNotes", // T1762b
        "mouse",
        "tempo", // T1787b: the project clock as a channel bag
        // T942 tier 3: oscIn publishes its learned addresses; oscOut publishes the bag it
        // is SENDING, so a plot on it shows exactly what left the machine.
        "oscIn",
        "oscOut",
        "timer",
        "tonePattern", // T1757b
        "valueFilter",
        "valueLag",
        "valueLimit",
        "valueMath",
        "valueNormalize",
        "valueRange",
        "valueSelect",
        "valueSpeed",
        "valueSlope",
        "valueTail",
        "valueBeat",
        "valueTrend",
        "valueRate",
        "valueNovelty",
        "valueCount",
        "valueDelay",
        "valueExpression",
        "valueStep",
        "valueSwitch",
        "valueTrigger",
        "valueNull", // T1822b: forwards its input bag under its own name
      ].sort(),
    );
    // And the shape that caused T438: a scene node is NOT a publisher, whatever shelf
    // it sits on — offering a camera a value plot is how "no signal yet" shipped.
    for (const type of ["camera", "light", "geometry", "materialPhong", "render"]) {
      const definition = coreNodeDefinitions.find((entry) => entry.type === type);
      expect(definition, type).toBeDefined();
      expect(publishesValueChannels(definition), type).toBe(false);
    }
  });
});
