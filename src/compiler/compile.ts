import type { NodeId, PortId } from "../domain/types/ids.ts";
import type { FlatGraph, GraphNode } from "../domain/types/graph.ts";
import type { NodeRegistryView } from "../nodes/registry/registry.ts";
import { instanceShapeIndex } from "../nodes/definitions/render-instances.ts";
import { attributeBinding } from "../nodes/definitions/point-storage.ts";
import { lineStorage, lineUniforms } from "../nodes/definitions/line-draw.ts";
import { hairUniforms } from "../nodes/definitions/material-hair.ts";
import { bypassPassthroughPairs } from "../domain/graph/bypass.ts";
import { supportsChannelMask } from "../domain/graph/channel-mask.ts";
import { isDefaultChannelMask } from "../domain/types/graph.ts";
import { prepareChannelMask } from "./channel-mask.ts";
import { withChannelMaskBoundaries } from "./channel-mask-boundary.ts";
import { compareEdgeOrder } from "../domain/graph/edge-order.ts";
import type { ScenePayload } from "../domain/types/scene.ts";
import type { RuntimeDiagnostic } from "../domain/types/diagnostics.ts";
import type { LogicalExecutionPlan } from "../domain/types/backend.ts";
import type { CompiledNodeDescription, NodeDefinition, NodeValueFunction, PointsetAttributeRef, TextureFormat } from "../domain/types/node-definition.ts";
import { TEXTURE_FORMATS } from "../domain/types/node-definition.ts";
import type { PortType } from "../domain/types/ports.ts";
import type { DrawPassDescriptor, PassDescriptor } from "../runtime/backend/plan.ts";
import {
  estimateResourceBytes,
  planStructureKeys,
  planStructureSignature,
  readExecutionPlan,
  renderPassRuns,
} from "../runtime/backend/plan.ts";
import { describeError } from "../runtime/backend/diagnostics.ts";
// T675: orbit capability, and the stock framings it has to reproduce, decided in ONE
// place — a `satisfies Record<PreviewPayloadKind, …>` table rather than the two
// hand-maintained branches that used to live in this file.
import {
  pictureCameraControl,
  POINTS_PREVIEW_EYE,
  previewCameraControl,
  previewOrbitBasis,
  SCENE_PREVIEW_BALL_RIG,
} from "./preview-orbit.ts";
// T502: the BASE tile every preview is guaranteed (§V454). A synthesized preview and the
// tile it fills are one picture, so one constant sizes both halves.
import { MAX_TILE_SCALE } from "../runtime/previews/geometry.ts";
import { LINES_PER_TILE_PIXEL, POINTS_PER_TILE_PIXEL, capDensity, previewStride, type PreviewDensityCap } from "../runtime/previews/density.ts";
import type { ColorSpace } from "./color-space.ts";
import { colorSpaceForFormat, resolveColorSpace } from "./color-space.ts";
import { declaredColorSpace } from "../domain/graph/port-compat.ts";
import { colorPolicyOf, sinkTargetSpace } from "../domain/color/display.ts";
import { CompilerDiagnosticCode, compilerDiagnostic, hasError } from "./diagnostics.ts";
import { synthesizeSourceReferenceEdges } from "./source-reference-edges.ts";
import { lookCameraInputs, lookCloneId, withLookClones, type LookClone } from "./look.ts";
import {
  bindingOverflows,
  describeDispatchOverflow,
  describeOverflow,
  dispatchOverflows,
  storageVerdicts,
  type StorageClaim,
} from "./bindings.ts";
import { compiledWithoutCatalogue, flattenComponents, redirectSink, withSourcePath } from "./flatten.ts";
import type { ComponentSource } from "./flatten.ts";
import { wgsl } from "../runtime/backend/wgsl.ts";
import { resolveNodeFormat } from "./format.ts";
import { ownsSinkTarget, pruneToActiveSinks, resolveSinks } from "./prune.ts";
import { resolveNodeResolution } from "./resolution.ts";
import {
  SHARED_SAMPLER_ID,
  SINK_TARGET_PORT,
  pingPongResourceId,
  pointsPreviewResourceId,
  scenePreviewResourceId,
  scratchResourceId,
  swapPassId,
  targetResourceId,
  viewportPortId,
  viewportResourceId,
} from "./resources.ts";
// §T1311b(a): the view-camera contract — what a shader declares so the viewer can fly it.
import { viewCameraHome, viewCameraPassUniforms, viewCameraRow } from "../domain/geometry/view-camera.ts";
import {
  POINTS_PREVIEW_VERTEX_COUNT,
  pointSplatNdcExtent,
  pointsPreviewWgsl,
} from "../nodes/shaders/points-preview.wgsl.ts";
// T532: the geometry preview draws through the scene Render's OWN shader builders, so
// the preview and the render cannot drift about what a geometry looks like.
import { lightMetaUniform, sceneInstancesWgsl, sceneSurfaceWgsl } from "../nodes/shaders/scene-render.wgsl.ts";
import { gridPointCount, gridSheets, gridVertexCount, parseTopology } from "../points/topology.ts";
import {
  CAMERA_PREVIEW_VERTEX_COUNT,
  SCENE_PREVIEW_BALL_VERTEX_COUNT,
  cameraPreviewWgsl,
  scenePreviewBallWgsl,
} from "../nodes/shaders/scene-preview.wgsl.ts";
import { cameraPayloadMatrix, viewProjection , projectorMatrix } from "../domain/geometry/camera.ts";
import { identityMatrix } from "../domain/geometry/transform.ts";
import type { Mat4 } from "../domain/geometry/camera.ts";
import { DEFAULT_MATERIAL } from "../domain/types/scene.ts";
import { applyKernelSteps, applySubstepLoops, planSubstepLoops } from "./substeps.ts";
import { highHalfDivideWarnings } from "./wgsl-high-half.ts";
import { isParameterSlot } from "../domain/parameters/slots.ts";
import { fixedSwitchIndex, resolveSwitchIndex, switchNode } from "../nodes/definitions/switch.ts";
import { MAX_TEXTURE_INPUTS } from "../nodes/definitions/common-ports.ts";
import { scaleOutputPixels } from "./pixel-scale.ts";
import { timeProbeFor } from "./time-probe.ts";
import type { TimeProbe } from "./time-probe.ts";

/** T1421b: a context field that is absent, not undefined, when there is no frame. */
function withTimeProbe(probe: TimeProbe | undefined): { timeProbe?: TimeProbe } {
  return probe === undefined ? {} : { timeProbe: probe };
}

/**
 * T1721b — WHO PUBLISHES A MOTION SOMETHING READS.
 *
 * A camera resolves its parameters at two more moments to publish its path's derivative
 * (T1421b), and only an input declared `readsMotion` (Camera Blur's camera) ever reads it. The
 * edges here include the synthesized source-reference ones, so a camera named by a parameter
 * counts exactly as a wired one does.
 */
function motionReadSources(graph: FlatGraph, registry: NodeRegistryView): ReadonlySet<NodeId> {
  const read = new Set<NodeId>();
  for (const edge of Object.values(graph.edges)) {
    const target = graph.nodes[edge.target.nodeId];
    const port = target === undefined ? undefined : registry.get(target.type)?.inputs.find((input) => input.id === edge.target.portId);
    if (port?.readsMotion === true) read.add(edge.source.nodeId);
  }
  return read;
}
import { effectiveParameterSchema } from "../domain/parameters/resolve.ts";
import type { ParameterMorphs } from "../domain/parameters/resolve.ts";
import type { InstanceChannelSources, InstancePages } from "../domain/parameters/node-references.ts";
import { buildMorphIndex } from "../domain/presets/morph-index.ts";
import { timelineCueProblems } from "../domain/presets/timeline-cues.ts";
import { bankSwitchedNodes } from "../domain/presets/bank-switches.ts";
import { outputPixelScale } from "../domain/types/graph.ts";
import { orderNodes } from "./topology.ts";
import { isTemporalOutput, validateGraph, validateRequiredInputs } from "./validate.ts";
import type { ParameterResolution, ResolvedNode } from "./validate.ts";
import { outputKey } from "./types.ts";
import type {
  ActiveSink,
  CompileEdge,
  CompileRequest,
  CompiledGraph,
  CompiledInputBinding,
  PointsetEdgeInfo,
  CompiledOutputBinding,
  CompilerNodeContext,
  FeedbackPair,
  ResolvedOutput,
} from "./types.ts";

/**
 * The graph compiler (T24-T33).
 *
 * `compileGraph` is pure: the same document, settings, registry and capabilities always
 * produce the same plan, down to the order of passes and resources. That is not tidiness —
 * the plan's structural signature decides whether GPU resources are rebuilt, so an
 * unstable ordering would rebuild the world on every keystroke (§V5).
 *
 * The pipeline, in order:
 *   0. flatten component instances into the parent logical graph   (T134, T135, §V82, §V83)
 *   1. resolve definitions, validate parameters and connections   (T24, §V13, §V14)
 *   2. trace active sinks and prune                                (T26, §V25)
 *   3. split temporal edges, reject illegal cycles, order          (T25, §V4)
 *   4. propagate resolution and format                             (T27/T72/T28/T75, §V21)
 *   5. assign one persistent resource per materialized output      (T29, §V8, §V6)
 *   6. compile each node once, append ping-pong swaps              (T32, T33, §V22)
 *   7. emit the plan and its diagnostics                           (T30)
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Pass kinds a node definition is allowed to emit.
 *
 * `swap` is the compiler's alone (§V22 places it after every consumer, which a node cannot
 * know from inside its own compile). When the plan IR grows a `compute` kind this set and
 * `TARGETED_PASS_KINDS` are the two places that learn about it — scheduling, pruning and
 * ordering never look at a pass kind at all.
 *
 * T1623b: `write` is a node's table of rows as values (`BufferWritePassDescriptor`).
 */
const NODE_EMITTABLE_PASS_KINDS: ReadonlySet<string> = new Set(["effect", "dispatch", "draw", "write"]);

/**
 * The default framing every pointset preview shares (T373): an isometric-ish orbit at
 * the origin. One rig, not per-node state — the inspection camera (T561/T656) replaces
 * the VALUE later, never the structure (§V5, §V330).
 *
 * T663 — the ASPECT is the project's, not 1.
 *
 * Owner: "maybe we should render the previews for points in project aspect ratio instead
 * of square when the output is wide and vice versa... basically always according to
 * resolution settings and aspect etc which is auto by default so should be inherited."
 * A texture preview already inherits its texture's shape, so a project-resolution texture
 * previews at the project's aspect while a pointset previewed SQUARE — the two kinds of
 * preview disagreed about what the output looks like, and the synthesized one was the one
 * that was wrong. A preview exists to predict the output; a square one predicts a square
 * output nobody asked for. Taking the aspect here rather than at each call site is what
 * keeps the projection and the target agreeing (an orbited preview through a mismatched
 * projection renders STRETCHED, and T656's zoom would compound it).
 */
const pointsPreviewCamera = (aspect: number): Mat4 =>
  viewProjection(POINTS_PREVIEW_EYE, [0, 0, 0], { aspect });

/*
 * T952: the splat's disc size lives in `points-preview.wgsl.ts` now, as a DEVICE-PIXEL
 * diameter rather than the clip-space fraction that used to sit here. The value the two
 * sites below emit is derived from the NOMINAL target size, exactly like every other
 * number the compiler states about a synthesized preview (`previewTargetSize`): the
 * preview program owns the real target and restates this against the GRANTED tile, which
 * is the only size at which a pixel diameter means anything.
 */

/*
 * T462/T665: the stock rig every scene-payload preview shares lives in `preview-orbit.ts`
 * beside the ORBIT decision that has to reproduce it (T675) — the framing and "can this
 * kind be orbited" are one fact, and they were two. The camera looks straight down -z, so
 * the LIGHT stock's ball presents its centre texel to the viewer exactly, which is what
 * makes the §V147 pins arithmetic instead of screenshots. The fill light's direction has
 * no z component, so its lambert term is ZERO at that centre texel: the key alone sets the
 * pinned value, and the fill only models the terminator. The MATERIAL stock is a torus of
 * the same outer radius (0.72 + 0.28 = 1.0), so this framing is unchanged by it — but its
 * centre texel is the HOLE, i.e. background, which is gated as the difference.
 */
/** T663: the ball rig at the PROJECT's aspect — see `pointsPreviewCamera` for why. */
const scenePreviewCamera = (aspect: number): Mat4 =>
  viewProjection(SCENE_PREVIEW_BALL_RIG.eye, [0, 0, 0], {
    fovY: SCENE_PREVIEW_BALL_RIG.fovY,
    aspect,
    near: SCENE_PREVIEW_BALL_RIG.near,
    far: SCENE_PREVIEW_BALL_RIG.far,
  });
const SCENE_PREVIEW_EYE = [0, 0, 2.6, 0] as const;
const SCENE_PREVIEW_BACKGROUND = [0.055, 0.06, 0.075, 1] as const;
/** The eye `pointsPreviewCamera` looks from — the geometry preview's specular needs it. */
const GEOMETRY_PREVIEW_EYE = [1.7, 1.2, 2.4, 0] as const;
/**
 * T532/T444 (§V384): one full-target triangle pair at far depth, painting the backdrop.
 *
 * The ball and camera previews paint their own background inside the draw; the Render's
 * geometry shaders — which the geometry preview reuses verbatim — do not, so it gets the
 * Render's own backdrop pass instead. An unlit object on unpainted black is no preview.
 */
const SCENE_PREVIEW_BACKDROP_WGSL = wgsl`struct Backdrop { color: vec4f };
@group(0) @binding(0) var<uniform> backdrop: Backdrop;
@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  return vec4f(corners[v], 0.999, 1.0);
}
@fragment
fn fs() -> @location(0) vec4f { return backdrop.color; }`;
const SCENE_PREVIEW_AMBIENT = 0.08;
/** Straight down the preview axis: |N·L| = 1 at the ball's centre. */
const SCENE_PREVIEW_KEY = { direction: [0, 0, -1] as const, color: [1, 0.96, 0.9] as const, intensity: 0.85 };
/** No z component: contributes nothing at the centre texel, shapes the terminator. */
const SCENE_PREVIEW_FILL = { direction: [1, -0.4, 0] as const, color: [0.75, 0.85, 1] as const, intensity: 0.35 };

/** Pass kinds that render into a resource and therefore need a target. */
const TARGETED_PASS_KINDS: ReadonlySet<string> = new Set(["effect", "draw"]);

/**
 * Which resource kind an output materializes into, read off the port rather than assumed.
 *
 * Returning undefined means "this port carries no GPU resource in the current IR" — a
 * `buffer` output becomes a `buffer` resource once the plan descriptors have one; until
 * then it materializes nothing rather than pretending to be a texture.
 */
function resourceKindForOutput(
  portType: PortType,
  temporal: boolean,
): "target" | "pingPong" | "pointset" | undefined {
  // T121/T176: a pointset output materializes as a MARKER, not a texture resource — the
  // edge must survive propagation so consumers receive the producer's identity, but the
  // actual GPU storage is the per-attribute buffer pairs the node's scratch declares.
  if (portType.kind === "pointset") return "pointset";
  if (portType.kind !== "texture2d") return undefined;
  return temporal ? "pingPong" : "target";
}

interface OutputSlot {
  readonly portId: PortId;
  readonly resourceKind: "target" | "pingPong" | "pointset";
}

/**
 * The resources a node can materialize: one per declared output port that carries a GPU
 * resource, plus — for a declared sink with no output ports at all — the render target it
 * presents into. An Output node publishes no port, but it still has to render somewhere.
 */
function outputSlots(definition: NodeDefinition): OutputSlot[] {
  const slots: OutputSlot[] = [];
  for (const port of definition.outputs) {
    const resourceKind = resourceKindForOutput(port.type, isTemporalOutput(definition, port.id));
    if (resourceKind !== undefined) slots.push({ portId: port.id, resourceKind });
  }
  /* T1029 follow-up — `ownsSinkTarget` (was `presentsPicture`, split by §T1391b so a
     display sink draws without becoming the picture), not `isDeclaredSink`: the synthesized target
     exists so an OUTPUT has somewhere to render. Analyze (buffer writer) and Laser Out
     (DAC driver, no passes at all) got a full-size colour target no pass ever touched —
     `presentsPicture`'s own docblock recorded the waste, E14's black-frame hunt paid for
     it once, and the port-less data sink tripped the no-passes warning on every graph
     that wired one. The predicate that already knows who draws now decides who gets a
     canvas. */
  if (slots.length === 0 && ownsSinkTarget(definition)) {
    slots.push({ portId: SINK_TARGET_PORT, resourceKind: "target" });
  }
  return slots;
}

/**
 * T546 — WHICH RENDERERS FRAME THEMSELVES WITH THIS CAMERA.
 *
 * The owner's report: `cam1` previewed the T462 stock reference scene (checker ground,
 * axis-coloured box) while `shot1` — which NAMES cam1 — drew three copper cubes on grey.
 * "camera does not seem to show what the renderer sees here." T462's rationale was
 * defensible on its own (a camera is a THING with no scene of its own, so a stock scene
 * shows FRAMING independent of any renderer) but it loses to TD, where a Camera COMP's
 * viewer shows the real scene, and it loses to the owner's expectation.
 *
 * ## The link already existed
 *
 * This function does NOT re-derive the camera NAME. §V372/§V373 already resolve a
 * renderer's `camera` parameter into a SYNTHESIZED REAL EDGE before validation, and this
 * reads those edges back — so there is exactly ONE name resolution in the compiler and
 * this is a consumer of it, never a second copy of it (§V349). Everything the resolution
 * already refuses — a dangling name, a name that is not a camera, a MUTED camera — is
 * refused before an edge exists, so none of it can reach here.
 *
 * A "renderer" is not a node-type list, which would rot the moment a fourth renderer is
 * written: it is simply the target of an edge into an input port of kind `camera`.
 */
function renderersFramedByCamera(
  edges: ReadonlyArray<{ readonly source: { nodeId: NodeId; portId: PortId }; readonly target: { nodeId: NodeId; portId: PortId } }>,
  definitionOf: (nodeId: NodeId) => NodeDefinition | undefined,
): Map<string, NodeId[]> {
  const byCameraOutput = new Map<string, NodeId[]>();
  for (const edge of edges) {
    const definition = definitionOf(edge.target.nodeId);
    if (definition === undefined) continue;
    const port = definition.inputs.find((input) => input.id === edge.target.portId);
    if (port?.type.kind !== "camera") continue;
    const key = outputKey(edge.source.nodeId, edge.source.portId);
    const list = byCameraOutput.get(key);
    if (list === undefined) byCameraOutput.set(key, [edge.target.nodeId]);
    else if (!list.includes(edge.target.nodeId)) list.push(edge.target.nodeId);
  }
  // Deterministic, so N>1 is reported in a stable order rather than in edge-map order.
  for (const list of byCameraOutput.values()) list.sort();
  return byCameraOutput;
}

function declaresDepthOutput(definition: NodeDefinition): boolean {
  return definition.outputs.some(
    (port) => port.type.kind === "texture2d" && port.type.sample === "depth",
  );
}

interface PropagationResult {
  /** Materialized outputs keyed by `${nodeId}:${portId}`, inserted in execution order. */
  readonly outputs: ReadonlyMap<string, ResolvedOutput>;
  readonly diagnostics: ReadonlyArray<RuntimeDiagnostic>;
}

interface PropagationArgs {
  readonly order: ReadonlyArray<NodeId>;
  readonly nodes: ReadonlyMap<NodeId, ResolvedNode>;
  readonly incoming: ReadonlyMap<NodeId, ReadonlyArray<CompileEdge>>;
  readonly materialized: ReadonlySet<string>;
  readonly request: CompileRequest;
  /**
   * Result of a previous pass, consulted only for a temporal edge whose producer has not
   * been visited yet. A feedback loop is a cycle: its sizes cannot be known in one sweep,
   * so the walk runs twice and the second sweep inherits properly instead of falling back.
   */
  readonly seed: ReadonlyMap<string, ResolvedOutput> | undefined;
  /** Diagnostics are collected on the final sweep only, so the fixpoint is not reported twice. */
  readonly collectDiagnostics: boolean;
}

function propagate(args: PropagationArgs): PropagationResult {
  const { order, nodes, incoming, materialized, request, seed, collectDiagnostics } = args;
  const outputs = new Map<string, ResolvedOutput>();
  const diagnostics: RuntimeDiagnostic[] = [];

  for (const nodeId of order) {
    const resolved = nodes.get(nodeId);
    if (resolved === undefined) continue;
    const { node, definition } = resolved;

    const sizeByPort: Record<PortId, readonly [number, number] | undefined> = {};
    const formatByPort: Record<PortId, TextureFormat | undefined> = {};
    /** Every incoming binding, not one per port: a variadic port can mix spaces by itself. */
    const spaceBindings: Array<{ portId: PortId; space: ColorSpace }> = [];
    let primaryPort: PortId | undefined;

    for (const edge of incoming.get(nodeId) ?? []) {
      const key = outputKey(edge.source.nodeId, edge.source.portId);
      const upstream = outputs.get(key) ?? seed?.get(key);
      if (upstream === undefined) continue;
      // T83/B5: an input port DECLARING `space: "data"` reads its input as data no
      // matter what arrives — a Mask's mask input takes any channel as coverage, and
      // that is not a colour mismatch (§V57).
      const inputPortType = definition.inputs.find((port) => port.id === edge.target.portId)?.type;
      const readsAsData =
        inputPortType?.kind === "texture2d" && declaredColorSpace(inputPortType) === "data";
      spaceBindings.push({
        portId: edge.target.portId,
        space: readsAsData ? "data" : upstream.space,
      });
      if (sizeByPort[edge.target.portId] === undefined) {
        sizeByPort[edge.target.portId] = upstream.size;
        formatByPort[edge.target.portId] = upstream.format;
      }
    }
    // "Primary input" is the first DECLARED input that actually has something on it —
    // declaration order is the author's statement of which input matters most.
    for (const port of definition.inputs) {
      if (sizeByPort[port.id] !== undefined) {
        primaryPort = port.id;
        break;
      }
    }

    const resolution = resolveNodeResolution({
      nodeId,
      nodeType: node.type,
      override: node.resolution,
      policy: definition.resolutionPolicy,
      inputs: { byPort: sizeByPort, primaryPort },
      settings: request.settings,
      capabilities: request.capabilities,
      parameters: resolved.parameters,
    });

    const format = resolveNodeFormat({
      nodeId,
      nodeType: node.type,
      override: node.format,
      policy: definition.formatPolicy,
      inputs: { byPort: formatByPort, primaryPort },
      settings: request.settings,
      capabilities: request.capabilities,
      allowsDepth: declaresDepthOutput(definition),
    });

    // Colour space rides alongside format, with the same precedence: inherited when the
    // format was inherited, implied by the resolved format otherwise (doc §16.2).
    // T149: the space comes from the PORT the format precedence actually named — an
    // instance override in "input" mode, or the policy's inherit port — never from
    // whichever connected input happens to sort first in edge order.
    const inheritPort =
      node.format !== undefined && node.format.mode !== "auto"
        ? node.format.mode === "input"
          ? (node.format.input ?? primaryPort)
          : undefined
        : definition.formatPolicy?.kind === "inherit"
          ? definition.formatPolicy.input
          : undefined;
    const space = resolveColorSpace({
      nodeId,
      nodeType: node.type,
      inputs: spaceBindings,
      resolved: colorSpaceForFormat(format.format),
      inherited: inheritPort !== undefined,
      inheritPort,
    });

    if (collectDiagnostics) {
      diagnostics.push(...resolution.diagnostics, ...format.diagnostics, ...space.diagnostics);
    }

    for (const slot of outputSlots(definition)) {
      /* T722: a conditional output allocates nothing while its switch is off — the
         binding loop below and the sink-default site both self-heal on the absent row. */
      if (definition.outputWhen?.[slot.portId]?.(node.parameters ?? {}) === false) continue;
      const key = outputKey(nodeId, slot.portId);
      if (!materialized.has(key)) continue;
      // T83/B5: an EXPLICIT `space` on the output port is the author's claim and wins
      // over everything derived — a Mask's output declaring `data` stays data no matter
      // what formats flowed in. `declaredColorSpace` answers "did the author claim one"
      // (absence = no claim, derived space fills it); `colorSpaceOf` answers the §V13
      // comparison question and would erase that distinction.
      const portType = definition.outputs.find((port) => port.id === slot.portId)?.type;
      const declaredSpace =
        portType !== undefined && portType.kind === "texture2d" ? declaredColorSpace(portType) : undefined;
      // T375/B47 (§V56, §V57, §V70a): a declared SINK's target is what the viewer, the
      // preview tile and the exporter all look at, and the Output node applies the
      // project's display transform to it. The space it lands in is published HERE, from
      // the SAME function the node asks which shader to run, so the declaration and the
      // pixels are one decision rather than two that drift (B47 was exactly that drift).
      // A sink has no output PORT to carry `declaredColorSpace`, which is why this is not
      // the port-type mechanism above.
      const sinkSpace =
        slot.portId === SINK_TARGET_PORT
          ? sinkTargetSpace(colorPolicyOf(request.settings), format.format, space.space)
          : undefined;
      outputs.set(key, {
        nodeId,
        portId: slot.portId,
        resourceId:
          slot.resourceKind === "pingPong"
            ? pingPongResourceId(nodeId, slot.portId)
            : slot.resourceKind === "pointset"
              ? `points:${nodeId}:${slot.portId}`
              : targetResourceId(nodeId, slot.portId),
        resourceKind: slot.resourceKind,
        size: resolution.size,
        format: format.format,
        space: declaredSpace ?? sinkSpace ?? space.space,
        temporal: slot.resourceKind === "pingPong",
        // T299: only a plain target can carry a depth attachment in the current IR — a
        // ping-pong 3D history target would need depth on both halves (deferred until
        // something asks for it, loudly, rather than half-supported silently).
        ...(slot.resourceKind === "target" && definition.depthOutputs?.includes(slot.portId) === true
          ? { depth: true }
          : {}),
        // T939: multisampling, declared like depth (structural) but parameter-gated.
        ...(slot.resourceKind === "target" && definition.msaaWhen?.[slot.portId]?.(node.parameters ?? {}) === true
          ? { msaa: true }
          : {}),
      });
    }
  }

  return { outputs, diagnostics };
}

/**
 * One raw pass from a node description into the compiler's own shape: namespaced id,
 * defaulted target, `nodeId` stamped. Exported for the per-frame values-only path
 * (`frame-compile.ts`, T1182), which must produce EXACTLY the pass the full compile
 * would — the same normaliser is how "exactly" is not a claim.
 */
export function normalizePass(
  nodeId: NodeId,
  defaultTarget: string | undefined,
  index: number,
  raw: unknown,
  diagnostics: RuntimeDiagnostic[],
): Record<string, unknown> | undefined {
  const reject = (message: string, suggestion?: string): undefined => {
    diagnostics.push(
      compilerDiagnostic("error", CompilerDiagnosticCode.passInvalid, message, {
        nodeId,
        ...(suggestion === undefined ? {} : { suggestion }),
      }),
    );
    return undefined;
  };

  if (!isRecord(raw)) return reject(`Node "${nodeId}" emitted a pass that is not an object.`);

  const rawKind = raw["kind"];
  const kind = typeof rawKind === "string" ? rawKind : "effect";
  if (!NODE_EMITTABLE_PASS_KINDS.has(kind)) {
    return reject(
      `Node "${nodeId}" emitted a "${kind}" pass, which a node definition may not emit.`,
      `Emittable kinds: ${[...NODE_EMITTABLE_PASS_KINDS].join(", ")}. Ping-pong swaps are the compiler's, placed after all current-frame consumers (§V22).`,
    );
  }

  const rawId = raw["id"];
  const localId = typeof rawId === "string" && rawId !== "" ? rawId : String(index);
  const rawTarget = raw["target"];
  const target = typeof rawTarget === "string" && rawTarget !== "" ? rawTarget : defaultTarget;
  if (target === undefined && TARGETED_PASS_KINDS.has(kind)) {
    return reject(
      `Node "${nodeId}" emitted a pass with no target, and none of its outputs is materialized.`,
      "Connect the node's output to something that is rendered, or name a target on the pass.",
    );
  }

  const { id: _id, kind: _kind, target: _target, nodeId: _nodeId, ...rest } = raw;
  // Ids are namespaced by node so two definitions cannot collide, and stay stable across
  // recompiles so a pass signature only changes when that pass really changed.
  return {
    ...rest,
    kind,
    id: `${nodeId}#${localId}`,
    ...(target === undefined ? {} : { target }),
    nodeId,
  };
}

/**
 * One materialized output -> one resource descriptor. The switch is exhaustive on purpose:
 * a new resource kind must be handled here, and the compiler will not build until it is.
 */
function describeResource(output: ResolvedOutput): Record<string, unknown> {
  switch (output.resourceKind) {
    case "target":
    case "pingPong":
      return {
        kind: output.resourceKind,
        id: output.resourceId,
        size: output.size,
        format: output.format,
        label: `${output.nodeId}.${output.portId}`,
        ...(output.depth === true ? { depth: true } : {}),
        ...(output.msaa === true ? { msaa: true } : {}),
      };
    case "pointset":
      // The caller filters markers out before this point; reaching here is a bug.
      throw new Error(`pointset output "${output.resourceId}" materializes no resource (T121).`);
  }
}

// T144 (§V62d): one identity definition, not two. `resourceStructureKey` and
// `passStructureKey` from plan.ts are THE per-entry identity — the backend's T143
// carry-over diffs the same functions, so the compiler's recompile classifier and the
// backend's resource reuse can never disagree about "has this changed". (The exported
// keys fold the entry's id in; every consumer compares per-id, so that is inert.)

function emptyPlan(
  diagnostics: ReadonlyArray<RuntimeDiagnostic>,
  pruned: ReadonlyArray<NodeId>,
  sources: ReadonlyArray<ComponentSource> = [],
): CompiledGraph {
  return {
    passes: [],
    resources: [],
    diagnostics,
    ok: !hasError(diagnostics),
    order: [],
    pruned,
    outputs: [],
    feedback: [],
    sources,
    resourceSignatures: [],
    passSignatures: [],
    signature: planStructureSignature([], []),
    estimatedResourceBytes: 0,
  };
}

function feedbackResetSignature(
  definition: NodeDefinition,
  output: ResolvedOutput,
  passes: ReadonlyArray<PassDescriptor>,
): string {
  const resetOn = definition.temporal?.resetOn ?? [];
  const parts: unknown[] = [];
  if (resetOn.includes("resolution")) parts.push(["resolution", output.size[0], output.size[1]]);
  if (resetOn.includes("format")) parts.push(["format", output.format]);
  if (resetOn.includes("shader-interface")) {
    // The interface, deliberately not the shader body: rebinding or renaming a uniform
    // changes what the history buffer means, editing an expression does not.
    parts.push([
      "shader-interface",
      passes
        .filter((pass) => pass.kind === "effect" && pass.target === output.resourceId)
        .map((pass) =>
          pass.kind === "effect"
            ? [
                (pass.textures ?? []).map((texture) => [texture.binding, texture.resourceId]),
                (pass.samplers ?? []).map((sampler) => [sampler.binding, sampler.resourceId]),
                pass.uniformBinding ?? null,
                Object.keys(pass.uniforms ?? {}).sort(),
                pass.sharedBinding ?? null,
              ]
            : null,
        ),
    ]);
  }
  return JSON.stringify(parts);
}

interface PassthroughSplice {
  readonly nodes: ReadonlyMap<NodeId, ResolvedNode>;
  readonly edges: ReadonlyArray<CompileEdge>;
  /** Spliced output → the producer endpoint it aliases, for §V130 output resolution. */
  readonly aliases: ReadonlyArray<
    [{ nodeId: NodeId; portId: PortId }, { nodeId: NodeId; portId: PortId }]
  >;
  /** Null: the sink watched a wire that reaches no producer — there is nothing to watch. */
  readonly redirectSink: (sink: ActiveSink) => ActiveSink | null;
  readonly diagnostics: ReadonlyArray<RuntimeDiagnostic>;
}

/**
 * Splices passthrough nodes out of the compile graph (T223, §V130).
 *
 * A node whose definition declares `passthrough` is a wire: every edge leaving its
 * output is rewired to the producer feeding its input, the node and its inbound edge
 * disappear, and no pass or resource is ever emitted for it. Chains of wires resolve
 * transitively. An unconnected wire simply vanishes (its consumers lose the input and
 * report through the ordinary required-input path); a wire loop cannot happen — it
 * would need a graph cycle, which ordering rejects — but the walk still guards.
 *
 * Temporality follows the REAL producer: a Null after a Feedback output carries the
 * previous-frame semantics of that output, because the rewired edge recomputes
 * `temporal` from the endpoint it now reads.
 */
function splicePassthroughNodes(
  validated: {
    readonly nodes: ReadonlyMap<NodeId, ResolvedNode>;
    readonly edges: ReadonlyArray<CompileEdge>;
    readonly diagnostics: ReadonlyArray<RuntimeDiagnostic>;
  },
  /** Whether a preset morph is fading this parameter in this compile: then it is not a fixed value. */
  morphing: (nodeId: NodeId, key: string) => boolean = () => false,
  /** `CompileRequest.everySwitchInput`: no Switch is narrowed to the input it shows. */
  everySwitchInput = false,
  /** T1979b: whether a Presets bank switches this node on and off (`bankSwitchedNodes`). */
  switchedByBank: (nodeId: NodeId) => boolean = () => false,
): PassthroughSplice {
  // T250 (B16): a MUTED node is silence — it, and every edge touching it, leaves the
  // compile graph. Its consumers see a disconnected input, which is the honest signal;
  // the mute badge already explains why. Removed before wires resolve, so a wire fed
  // only by a muted producer correctly reads as unconnected.
  const muted = new Set<NodeId>();
  for (const [nodeId, resolved] of validated.nodes) {
    if (resolved.node.ui?.muted === true) muted.add(nodeId);
  }
  /** Wire node → output port → the input port it passes (B301: per PORT, `bypassPassthroughPairs`). */
  const wires = new Map<NodeId, ReadonlyMap<PortId, PortId>>();
  const bypassDiagnostics: RuntimeDiagnostic[] = [];
  for (const [nodeId, resolved] of validated.nodes) {
    if (muted.has(nodeId)) continue;
    if (resolved.definition.passthrough !== undefined) {
      wires.set(nodeId, new Map([[resolved.definition.passthrough.output, resolved.definition.passthrough.input]]));
      continue;
    }
    // T250 (B16): BYPASS makes any node a wire, TD-style — first input through to
    // first output. A bypassed source (no inputs) has nothing to pass and mutes
    // instead: its output reads disconnected, exactly what "temporarily off" means.
    //
    // T356: the wire must be TYPE-COHERENT. A converter (renderPoints: pointset in,
    // texture out) has no input a consumer of its output could bind — splicing one
    // handed downstream a pointset MARKER as a texture id and the plan exploded at
    // build (found by the cook oracle bypassing E9's renderPoints). The passthrough
    // is the first input whose port KIND matches the first output's; none matching
    // mutes instead, exactly like a source, with the reason said out loud.
    if (resolved.node.ui?.bypassed === true) {
      const output = resolved.definition.outputs[0];
      // T541: the rule itself lives in `domain/graph/bypass.ts` — the value graph asks
      // the same question and §V109 says it must not get a second answer.
      //
      // B301 (§V1035): asked per OUTPUT. Each output passes the input the rule pairs it
      // with, and one with no partner reads disconnected. Until then every edge leaving a
      // bypassed node took the FIRST output's producer whatever port and kind it left by,
      // so a pointset consumer of an instance's second output was handed a texture.
      const pairs = bypassPassthroughPairs(resolved.definition);
      if (pairs.size > 0) {
        wires.set(nodeId, pairs);
      } else {
        muted.add(nodeId);
        // T1979b: said only where the author could have expected a wire. A node a Presets
        // bank switches on and off (§T1770b ruling 9) is OFF when bypassed, and silence is
        // what off means for a node with nothing of its output's kind to pass (a geometry a
        // look switches off, like a source). The canvas shows that node as any bypass (B
        // pressed, dimmed) and says nothing more; a hand-set bypass still warns, as before.
        if (resolved.definition.inputs.length > 0 && output !== undefined && !switchedByBank(nodeId)) {
          bypassDiagnostics.push(
            compilerDiagnostic(
              "warning",
              CompilerDiagnosticCode.bypassIncoherent,
              `Node "${nodeId}" (${resolved.node.type}) is bypassed, but no input matches its "${output.type.kind}" output — it is muted instead of wired through.`,
              { nodeId, suggestion: "Un-bypass it, or disconnect it while you work." },
            ),
          );
        }
      }
    }
  }
  /*
   * T1882b — A SWITCH WITH A FIXED INDEX IS A WIRE TO THE INPUT IT SHOWS.
   *
   * Owner, 2026-11-29: "Switch should prune, yes." TouchDesigner's Switch TOP cooks the
   * input it shows; Loom's rendered every input whatever the index (measured in
   * dancer-mapping: pass count unchanged at any index). A show file that picks its scene
   * with a Switch then paid for every scene, always.
   *
   * Fixed means: crossfade stored off (a blend reads two inputs), and the index a stored
   * number, in static mode, that no preset morph is fading in this compile. An index that is
   * an expression, a bind, or mid-fade is a per-frame value: pruning by it would recompile
   * on every change, so every input stays. A Switch with fewer than two inputs has nothing
   * to prune and stays a node.
   *
   * It becomes a WIRE, as a bypassed node is, to the chosen input only. What changes with
   * it, on purpose: the output takes the shown input's own shape (a Switch that is a node
   * takes its first input's), and what fed only the other inputs is pruned, so a feedback
   * loop there starts empty when its input is chosen again.
   */
  const chosenInput = new Map<NodeId, CompileEdge["id"]>();
  for (const [nodeId, resolved] of validated.nodes) {
    if (everySwitchInput || resolved.node.type !== switchNode.type || muted.has(nodeId) || wires.has(nodeId)) continue;
    const stored = resolved.node.parameters;
    const index = fixedSwitchIndex(stored);
    if (index === undefined || morphing(nodeId, "crossfade") || morphing(nodeId, "index")) continue;
    const input = switchNode.inputs[0]?.id;
    const output = switchNode.outputs[0]?.id;
    if (input === undefined || output === undefined) continue;
    const inputs = validated.edges
      .filter((edge) => edge.target.nodeId === nodeId && edge.target.portId === input && !muted.has(edge.source.nodeId))
      .sort(compareEdgeOrder);
    const chosen = inputs[resolveSwitchIndex(index, inputs.length)];
    // More inputs than a Switch binds stays a node, so it is refused by name as before: a
    // file must not compile fixed and stop compiling the moment its index is driven.
    if (inputs.length < 2 || inputs.length > MAX_TEXTURE_INPUTS || chosen === undefined) continue;
    wires.set(nodeId, new Map([[output, input]]));
    chosenInput.set(nodeId, chosen.id);
  }
  if (wires.size === 0 && muted.size === 0) {
    return {
      nodes: validated.nodes,
      edges: validated.edges,
      aliases: [],
      redirectSink: (sink): ActiveSink | null => sink,
      diagnostics: bypassDiagnostics,
    };
  }

  const diagnostics: RuntimeDiagnostic[] = [...bypassDiagnostics];
  const edgesAfterMute =
    muted.size === 0
      ? validated.edges
      : validated.edges.filter(
          (edge) => !muted.has(edge.source.nodeId) && !muted.has(edge.target.nodeId),
        );
  const at = (nodeId: NodeId, portId: PortId): string => `${nodeId}\u0000${portId}`;
  /** First edge into each input a wire passes, keyed by `at(wire, input)`. */
  const feeding = new Map<string, { nodeId: NodeId; portId: PortId }>();
  for (const edge of edgesAfterMute) {
    const wire = wires.get(edge.target.nodeId);
    if (wire === undefined) continue;
    const key = at(edge.target.nodeId, edge.target.portId);
    // T1882b: a fixed Switch passes the input it shows, not the first one wired.
    const chosen = chosenInput.get(edge.target.nodeId);
    if (chosen !== undefined && chosen !== edge.id) continue;
    if ([...wire.values()].includes(edge.target.portId) && !feeding.has(key)) feeding.set(key, edge.source);
  }
  /** What feeds the input a wire's output passes; undefined when that output passes nothing, or nothing is wired. */
  const feedingOutput = (nodeId: NodeId, portId: PortId): { nodeId: NodeId; portId: PortId } | undefined => {
    const input = wires.get(nodeId)?.get(portId);
    return input === undefined ? undefined : feeding.get(at(nodeId, input));
  };

  /** The real (non-wire) producer behind a wire's output, or undefined for an unconnected chain. */
  const producerBehind = (wireId: NodeId, output: PortId): { nodeId: NodeId; portId: PortId } | undefined => {
    const seen = new Set<string>();
    let current = feedingOutput(wireId, output);
    while (current !== undefined && wires.has(current.nodeId)) {
      const key = at(current.nodeId, current.portId);
      if (seen.has(key)) return undefined; // defensive: a loop of wires
      seen.add(key);
      current = feedingOutput(current.nodeId, current.portId);
    }
    return current;
  };

  /** `at(wire, output)` → its producer. */
  const producers = new Map<string, { nodeId: NodeId; portId: PortId } | undefined>();
  for (const wireId of [...wires.keys()].sort()) {
    for (const [output, input] of wires.get(wireId) ?? []) {
      const producer = producerBehind(wireId, output);
      producers.set(at(wireId, output), producer);
      if (producer === undefined && feeding.has(at(wireId, input))) {
        diagnostics.push(
          compilerDiagnostic(
            "warning",
            CompilerDiagnosticCode.passthroughUnconnected,
            `"${wireId}" passes through a chain that reaches no producer; its output is disconnected.`,
            { nodeId: wireId },
          ),
        );
      }
    }
  }

  const temporalOf = (endpoint: { nodeId: NodeId; portId: PortId }): boolean => {
    const definition = validated.nodes.get(endpoint.nodeId)?.definition;
    return definition !== undefined && isTemporalOutput(definition, endpoint.portId);
  };

  const edges: CompileEdge[] = [];
  for (const edge of edgesAfterMute) {
    // Edges INTO a wire are consumed by the splice.
    if (wires.has(edge.target.nodeId)) continue;
    const sourceWire = wires.get(edge.source.nodeId);
    if (sourceWire === undefined) {
      edges.push(edge);
      continue;
    }
    // An output the wire does not pass, or an unconnected wire: the consumer loses the edge.
    const producer = producers.get(at(edge.source.nodeId, edge.source.portId));
    if (producer === undefined) continue;
    edges.push({ ...edge, source: producer, temporal: temporalOf(producer) });
  }

  const nodes = new Map<NodeId, ResolvedNode>();
  for (const [nodeId, resolved] of validated.nodes) {
    if (!wires.has(nodeId) && !muted.has(nodeId)) nodes.set(nodeId, resolved);
  }

  const aliases: Array<[{ nodeId: NodeId; portId: PortId }, { nodeId: NodeId; portId: PortId }]> = [];
  for (const [wireId, wire] of [...wires.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    for (const output of wire.keys()) {
      const producer = producers.get(at(wireId, output));
      if (producer !== undefined) aliases.push([{ nodeId: wireId, portId: output }, producer]);
    }
  }

  const redirectSink = (sink: ActiveSink): ActiveSink | null => {
    const wire = wires.get(sink.nodeId);
    if (wire === undefined) return sink;
    // A wire with ONE output is watched by whatever port the sink names (as it always was);
    // one with several is watched by the output named.
    const only = wire.size === 1 ? [...wire.keys()][0] : undefined;
    const watched = only ?? sink.portId ?? [...wire.keys()][0];
    const producer = watched === undefined ? undefined : producers.get(at(sink.nodeId, watched));
    /*
     * T607: DROPPED, not kept. This used to return the sink unchanged ("resolves to
     * nothing like any dangling sink") — but the wire node is spliced OUT of the
     * post-splice graph, so `resolveSinks` then warned `sink-unknown` about a node id
     * the user can see right there on the canvas. A watched wire with no producer has
     * NOTHING to watch, and with boundary In/Out nodes (unwired constantly while
     * authoring) the misleading warning fired on every freshly dropped node.
     */
    if (producer === undefined) return null;
    return { ...sink, nodeId: producer.nodeId, portId: producer.portId };
  };

  return { nodes, edges, aliases, redirectSink, diagnostics };
}

/**
 * What ONE compiled node leaves behind for the per-frame values-only path (T1182).
 *
 * The frame path re-runs `definition.compile` for the nodes whose parameters animate,
 * with this context and fresh parameter values, and splices the passes it emits over the
 * base plan's — so it needs the context as built here, which pass ids the node owns, and
 * the STRUCTURAL half of what it declared (scratch and pointsets) to prove the re-run
 * declared the same.
 */
export interface RetainedNodeCompile {
  readonly node: GraphNode;
  readonly definition: NodeDefinition;
  /** The context `definition.compile` was called with at the base resolution. */
  readonly context: CompilerNodeContext;
  /** Ids of the passes this node emitted, in emission order (namespaced, §V5-stable). */
  readonly passIds: ReadonlyArray<string>;
  /** `JSON.stringify` of the description's `scratch` and `pointsets` — the structural half. */
  readonly structureKey: string;
  /** T1719b: the description's value function, kept only when every one of its passes was emitted. */
  readonly values?: NodeValueFunction;
  /** T1721b: an input that reads motion takes this node's scene output, so its frames get a time probe. */
  readonly motionRead?: true;
  /** T1719b: the outputs this node published a scene payload on; a value function gives one on each. */
  readonly scenePorts?: ReadonlyArray<string>;
}

/** Everything `frame-compile.ts` needs from a full compile, besides the plan itself. */
export interface RetainedCompile {
  /**
   * The request this compile was built from — the compiler's own record, so a caller
   * handing the result to `prepareFrameCompiler` as a base cannot claim it was compiled
   * for a request it was not (T1254).
   */
  readonly request: CompileRequest;
  /** The flat graph with source-reference edges synthesized — what `op()` reads against. */
  readonly graph: FlatGraph;
  /** Kept nodes in topological order (spliced passthroughs excluded). */
  readonly order: ReadonlyArray<NodeId>;
  /** One record per node that compiled without throwing, by id. */
  readonly nodes: ReadonlyMap<NodeId, RetainedNodeCompile>;
  /** Scene payloads published at the base resolution, by `outputKey`. */
  readonly scenePayloads: ReadonlyMap<string, ScenePayload>;
  /**
   * T1497b: the preset morphs this compile resolved with — the request's own, else the
   * flattening's, else built from the document. Kept so every frame spliced over this
   * plan reads the SAME index the plan's "what animates" was classified from.
   */
  readonly morphs: ParameterMorphs;
  /** T1485b: the component instances this compile's `op()` reads could name, kept as `morphs` is. */
  readonly instances: InstanceChannelSources | undefined;
  /** VN36: and the instance pages its `op('<instance>').par` (and `parent()`) reads resolve. */
  readonly instancePages: InstancePages | undefined;
  /**
   * T1652b: what each node SAID about its own values in this compile, by id: the
   * diagnostics of resolving its parameters, then those its `compile` returned. Only
   * nodes that said something are in it. `rebaseOnValues` compares a node's new answer
   * against this one, so a value that changes what a diagnostic says is never spliced.
   */
  readonly said: ReadonlyMap<NodeId, ReadonlyArray<RuntimeDiagnostic>>;
  /** §T1732b: the look clones this compile drew, by clone id: re-run at every frame, camera moved by their look. */
  readonly looks: ReadonlyMap<NodeId, LookClone>;
}

export interface CompileGraphResult {
  readonly compiled: CompiledGraph;
  /** Null when the compile stopped early (recursion, cycle) and no node was compiled. */
  readonly retained: RetainedCompile | null;
}

export function compileGraph(request: CompileRequest): CompiledGraph {
  return compileGraphRetaining(request).compiled;
}

/**
 * `compileGraph`, keeping what the per-frame path needs (T1182). One function, not two
 * compiles: the retained records are taken from the very loop that built the plan, so
 * they cannot describe a different compile from the one whose plan they accompany.
 */
export function compileGraphRetaining(request: CompileRequest): CompileGraphResult {
  const { settings } = request;
  let registry = request.registry;
  const diagnostics: RuntimeDiagnostic[] = [];

  // 0. flatten component instances (T134, §V82). Everything after this point sees one
  // flat logical graph: pruning, ordering and resource assignment never learn what a
  // component is. Without a component registry there is nothing to flatten against, and
  // an instance falls through to the manifest's `component.notFlattened` tripwire.
  // T615: a flattening the caller ALREADY holds is reused rather than redone. It is a
  // pure function of `(graph, catalogue)` and costs 5–7× the value graph it feeds, so the
  // per-frame values-only compile recomputing it was the largest CPU cost in an animated
  // component document. Reusing it also means the CPU layer and the plan are looking at
  // the SAME flattening, which is what stops the two drifting apart (§V529, §V437).
  const flattened =
    request.flattened ??
    (request.components === undefined
      ? undefined
      : flattenComponents({ graph: request.graph, registry, components: request.components }));
  const sources = flattened?.sources ?? new Map<NodeId, ComponentSource>();
  registry = withChannelMaskBoundaries(registry, flattened?.compilerDefinitions);
  const sourceRows = [...sources.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  const stamp = (collected: ReadonlyArray<RuntimeDiagnostic>): RuntimeDiagnostic[] =>
    collected.map((diagnostic) => withSourcePath(diagnostic, sources));

  if (flattened !== undefined) {
    diagnostics.push(...flattened.diagnostics);
    // §V83: a recursive graph expands for ever. It stops here, with the cycle named.
    if (flattened.recursion !== null) {
      return { compiled: emptyPlan(stamp(diagnostics), [], sourceRows), retained: null };
    }
  }
  const flatGraph = flattened?.graph ?? compiledWithoutCatalogue(request.graph);

  /**
   * T1497b — THE PRESET MORPHS IN FLIGHT, derived HERE rather than asked of each caller.
   *
   * A recall with a morph commits its end state and a record; what is on screen until the
   * fade ends is the resolver's fold over that record (the design doc §5.3). Every
   * compiler entry point comes through this function, so supplying the index once means
   * no `compileGraph` caller can render a fading document at its destination by
   * forgetting an option — the reader's rule in `validateGraph`, one field over (§V61).
   *
   * The flattening already carries the index when there is one (it is where published
   * knobs are followed into a component). A caller's own wins, as its `nodes` does.
   * It does nothing without a frame that names an epoch: a structural compile, and every
   * export, resolve the destination.
   */
  const morphs =
    request.resolution?.morphs ?? flattened?.morphs ?? buildMorphIndex({ document: request.graph, registry });
  // T1485b: and the instances `op('<instance>').chan` can name, by the same precedence.
  const instances = request.resolution?.instances ?? flattened?.instanceChannels;
  // VN36: and the instance pages `op('<instance>').par` reads, by the same precedence.
  const instancePages = request.resolution?.instancePages ?? flattened?.instancePages;
  const reading: ParameterResolution = {
    ...(request.resolution ?? {}),
    morphs,
    ...(instances === undefined ? {} : { instances }),
    ...(instancePages === undefined ? {} : { instancePages }),
  };
  // §T1559b (2): what a cue list that follows the timeline cannot do as written (every
  // `cue.timeline.*` warning of its plan), where both roots read problems. A flattening
  // already carries them (`flattened.diagnostics`, above: once per flattening, not per frame
  // or segment compiled over it); with no catalogue there is none, and they are asked for here.
  if (flattened === undefined) diagnostics.push(...timelineCueProblems({ document: request.graph, registry: request.registry }));

  /**
   * T350 (§V285) / T447 (§V373): a SOURCE REFERENCE synthesizes the exact edge the wired
   * shape had. The document stays a DAG; everything downstream — V13 validation,
   * inheritance through the input, the temporal split, the pair, the swap — is the
   * machinery that already existed, so the ref and the wire compile to IDENTICAL plans by
   * construction. A dangling name and a ref-plus-wire ambiguity are both said here.
   *
   * T595: the resolution moved to its own module so `project.validate` runs THIS one.
   * While it lived inline, the bus command validated the raw document and reported
   * `feedback.in` as an unfilled required input on a loop that compiles — a defect no
   * legal edit could clear, because the port is filled by name.
   */
  const referenced = synthesizeSourceReferenceEdges(flatGraph, registry, flattened?.dormantReferences);
  diagnostics.push(...referenced.diagnostics);
  // §T1732b: a renderer a `look` sink names is compiled twice; the second is a clone in the
  // graph, wired as the renderer is, whose camera is substituted below (`compiler/look.ts`).
  const looking = withLookClones(referenced.graph, request.sinks, registry);
  const graph = looking.graph;
  /** §T1732b: whether a node is a look clone, which no surface shows as a node of its own. */
  const isLookClone = (nodeId: NodeId | undefined): boolean => nodeId !== undefined && looking.clones.has(nodeId);

  // A sink naming an instance has to follow it into the flattening (§V25, §V28).
  // §T1732b: a `look` sink keeps nothing alive; it asked for its clone above.
  const keepingSinks = request.sinks?.some((sink) => sink.kind === "look") === true ? request.sinks.filter((sink) => sink.kind !== "look") : request.sinks;
  const explicitSinks: ReadonlyArray<ActiveSink> | undefined =
    flattened === undefined
      ? keepingSinks
      : [
          ...(keepingSinks ?? []).map((sink) => redirectSink(sink, flattened.instanceOutputs)),
          ...flattened.sinks,
        ];

  // 1. definitions, parameters, connections (T24)
  const validatedRaw = validateGraph(graph, registry, reading);
  diagnostics.push(...validatedRaw.diagnostics);

  // 1b. splice passthrough nodes (T223, §V130): a Null is a WIRE. Its consumers bind
  // the producer feeding it, the node emits nothing, and everything downstream of this
  // point — pruning, ordering, resources, passes — never sees it. Its output stays
  // addressable through the alias map, so previewing a Null costs exactly nothing.
  // T1979b: read only when a bypass passes nothing, so a document without one parses no bank.
  let switched: ReadonlySet<NodeId> | undefined;
  const splice = splicePassthroughNodes(
    validatedRaw,
    (nodeId, key) => morphs.keysOf(nodeId)?.has(key) === true,
    request.everySwitchInput === true,
    // T2040b: or a published switch of its instance does, which is the same OFF one level in.
    (nodeId) => flattened?.switchedNodes?.has(nodeId) === true || (switched ??= bankSwitchedNodes(request.graph)).has(nodeId),
  );
  diagnostics.push(...splice.diagnostics);
  const validated = { nodes: splice.nodes, edges: splice.edges };
  const redirectedSinks = explicitSinks
    ?.map((sink) => splice.redirectSink(sink))
    .filter((sink): sink is ActiveSink => sink !== null);

  // 2. active sinks and pruning (T26, §V25)
  const sinkResolution = resolveSinks(validated.nodes, redirectedSinks);
  diagnostics.push(...sinkResolution.diagnostics);

  // T373: `${nodeId}:${portId}` of every resolved PREVIEW sink. A pointset output that
  // appears here gets a synthesized splat pass below — and one that does not gets
  // nothing, which is what makes an OFF preview cost zero (§V297, §V309).
  const previewSinkKeys = new Set<string>();
  for (const sink of sinkResolution.sinks) {
    if (sink.kind !== "preview") continue;
    const sinkDefinition = validated.nodes.get(sink.nodeId)?.definition;
    if (sinkDefinition === undefined) continue;
    const sinkPort = sink.portId ?? outputSlots(sinkDefinition)[0]?.portId;
    if (sinkPort !== undefined) previewSinkKeys.add(outputKey(sink.nodeId, sinkPort));
  }
  /**
   * T502 — the square edge, in device px, that a SYNTHESIZED preview renders at.
   *
   * ## Why this exists, and why it is a constant
   *
   * A texture preview's source is the node's own output, already at whatever resolution
   * the user set (§V21) — so when T490 let a zoomed-in tile grow to 1152 device px, a
   * texture preview had the pixels to answer with. A pointset has no texture anywhere in
   * it; the compiler SYNTHESIZES a target and splats into it. That target was
   * `previewLongEdge` — 192 — which is BELOW the base tile every preview is guaranteed
   * (384 at dpr 2), so a point preview was upscaled at rest on every retina display and
   * 6× upscaled when zoomed. The ladder was working; the picture it pointed at was not.
   *
   * The rule now is: A SYNTHESIZED PREVIEW RENDERS AT THE TILE IT IS GUARANTEED — the
   * BASE (§V454's reserved floor), which is `previewLongEdge × MAX_TILE_SCALE`. That
   * removes the upscale at rest entirely and halves it under a full boost.
   *
   * T563 moved the synthesis into the PREVIEW PROGRAM, which was always its real home:
   * the program owns the target (sized to the granted tile, so the boost now buys real
   * pixels), and it rebuilds outside the frame and refreshes on the preview cadence —
   * so the measured T502 failure (E16 at 4× zoom, paused: preview black until playback
   * resumed, because the splat lived in the main plan and the main plan does not run
   * while paused) cannot recur by construction. This edge is now only the NOMINAL size
   * the projection reports for a synthesized output.
   */
  const previewTargetLongEdge = (): number =>
    Math.max(1, Math.round(settings.previewLongEdge)) * MAX_TILE_SCALE;

  /**
   * §T1311b(a): the long edge of a VIEWPORT target.
   *
   * A viewport is an inspection surface, and the thing it re-renders is by definition the
   * expensive kind — a marcher pays per pixel, twice, for as long as an editor is watching
   * the node. Capping the long edge at 960 makes the second march 56% of the authored
   * pass's pixels at 1280×720 and a quarter of them at 1920×1080, while still being sharp
   * enough to fly a building around in. The presenter blits it with a linear sampler, so a
   * capped viewport fills a bigger pane rather than pillarboxing inside it.
   */
  const VIEWPORT_MAX_SIDE = 960;

  /**
   * T663 — and the LONG EDGE is still the rule above; only the SHORT one is new.
   *
   * Owner: "maybe we should render the previews for points in project aspect ratio
   * instead of square when the output is wide and vice versa? ... we do that for video
   * textures so probably would be good to do this for points and 3d and all the things
   * right? basically always according to resolution settings and aspect etc which is
   * auto by default so should be inherited."
   *
   * A texture preview's source IS the node's output, so it inherits the project's shape
   * for free; a synthesized one had no source to inherit from and was hard-coded square.
   * The two disagreed about what the output looks like — a 16:9 project previewed its
   * pointsets square, pillarboxed inside a 16:9 slot, and the framing shown was not the
   * framing that would be rendered. A preview exists to predict the output.
   *
   * INHERITED, never configured: there is no preview-aspect setting and there should not
   * be one. `outputResolution` is already the project's answer to "what shape is this",
   * and asking twice is how the two answers drift.
   *
   * The size is NOMINAL either way (T502/T563 — the preview program owns the real target
   * and sizes it to the granted tile), but it is what fixes the ASPECT all the way down:
   * `tileSizeFor` derives the tile from this source size, `fitInsideRegion` letterboxes
   * against it, and the projections below are built at the aspect this returns rather
   * than at 1 — the same number, so an orbited or zoomed preview cannot come out
   * stretched (§T561, §T656).
   */
  const previewTargetSize = (): [number, number] => {
    const long = previewTargetLongEdge();
    const { width, height } = settings.outputResolution;
    if (!(width > 0) || !(height > 0)) return [long, long];
    return width >= height
      ? [long, Math.max(1, Math.round((long * height) / width))]
      : [Math.max(1, Math.round((long * width) / height)), long];
  };

  /**
   * The aspect of the size above — taken from the ROUNDED target rather than from the
   * raw project resolution, so the projection matches the pixels it is drawn into
   * exactly. A projection built at the un-rounded aspect would stretch by a fraction of
   * a pixel, which is invisible and therefore the kind of thing that survives for years.
   */
  const previewTargetAspect = (): number => {
    const [width, height] = previewTargetSize();
    return width / height;
  };
  const pruning = pruneToActiveSinks(validated.nodes, validated.edges, sinkResolution.sinks, instancePages);
  /* §T1732b: a clone is kept exactly when its renderer is (its inputs are the renderer's, so
     they are kept already), and it is never reported pruned: it is not a node anybody made. */
  const kept: ReadonlySet<NodeId> =
    looking.clones.size === 0
      ? pruning.kept
      : new Set([...pruning.kept, ...[...looking.clones].flatMap(([clone, look]) => (pruning.kept.has(look.renderer) ? [clone] : []))]);
  const pruned = looking.clones.size === 0 ? pruning.pruned : pruning.pruned.filter((nodeId) => !isLookClone(nodeId));
  diagnostics.push(...validateRequiredInputs(validated.nodes, validated.edges, kept));

  // 3. temporal split, cycle rejection, ordering (T25, §V4)
  const topology = orderNodes(kept, validated.edges);
  diagnostics.push(...topology.diagnostics);
  if (topology.cycles.length > 0) {
    return { compiled: emptyPlan(stamp(diagnostics), pruned, sourceRows), retained: null };
  }

  const incoming = new Map<NodeId, CompileEdge[]>();
  // §V131: a variadic port's inputs arrive in the order the DOCUMENT declares, not in the
  // order their ids happen to sort — for Over, layer order is the operation. One
  // comparator, shared with the patch layer that writes the order (T225).
  for (const edge of [...topology.currentFrameEdges, ...topology.temporalEdges].sort(
    compareEdgeOrder,
  )) {
    const list = incoming.get(edge.target.nodeId);
    if (list === undefined) incoming.set(edge.target.nodeId, [edge]);
    else list.push(edge);
  }

  // Which outputs must exist as GPU resources: those a kept consumer reads, plus those an
  // active sink observes. Nothing else is allocated (§V8, §V25).
  const materialized = new Set<string>();
  for (const edge of [...topology.currentFrameEdges, ...topology.temporalEdges]) {
    materialized.add(outputKey(edge.source.nodeId, edge.source.portId));
  }
  for (const sink of sinkResolution.sinks) {
    if (!kept.has(sink.nodeId)) continue;
    const definition = validated.nodes.get(sink.nodeId)?.definition;
    if (definition === undefined) continue;
    // A sink observes a named port, or the node's first materializable slot — which for a
    // node with no output ports is the render target it presents into.
    const portId = sink.portId ?? outputSlots(definition)[0]?.portId;
    if (portId === undefined) continue;
    materialized.add(outputKey(sink.nodeId, portId));
  }
  // B226: a node whose outputs are drawn against one anchor target needs the anchor as soon
  // as any of them is read.
  const readNodes = new Set([
    ...[...topology.currentFrameEdges, ...topology.temporalEdges].map((edge) => edge.source.nodeId),
    ...sinkResolution.sinks.map((sink) => sink.nodeId),
  ]);
  for (const nodeId of readNodes) {
    const anchor = validated.nodes.get(nodeId)?.definition?.anchorOutput;
    if (anchor !== undefined && kept.has(nodeId)) materialized.add(outputKey(nodeId, anchor));
  }
  // §T1732b: a look clone has no reader and no sink: it draws what its renderer draws.
  for (const [clone, look] of looking.clones) {
    const definition = kept.has(clone) ? validated.nodes.get(clone)?.definition : undefined;
    for (const slot of definition === undefined ? [] : outputSlots(definition)) {
      if (materialized.has(outputKey(look.renderer, slot.portId))) materialized.add(outputKey(clone, slot.portId));
    }
  }

  // T546: read the §V372/§V373 synthesized camera edges back, so a camera's preview can
  // follow the link that already exists. KEPT edges only — a renderer the prune dropped
  // frames nothing this compile, so it cannot be the answer to "what does this see".
  const renderersByCamera = renderersFramedByCamera(
    // §T1732b: a look clone frames nothing a camera's tile could borrow.
    [...topology.currentFrameEdges, ...topology.temporalEdges].filter((edge) => !isLookClone(edge.target.nodeId)),
    (id) => validated.nodes.get(id)?.definition,
  );

  // 4. resolution and format propagation (T27, T72, T28, T75)
  const base: PropagationArgs = {
    order: topology.order,
    nodes: validated.nodes,
    incoming,
    materialized,
    request,
    seed: undefined,
    collectDiagnostics: false,
  };
  const firstSweep = propagate(base);
  const propagated = propagate({ ...base, seed: firstSweep.outputs, collectDiagnostics: true });
  diagnostics.push(...propagated.diagnostics);

  // 5. one persistent resource per materialized output (T29, §V6, §V8). Pointset
  // markers emit NO resource — their storage is the per-attribute pairs the producing
  // node's scratch declares (T121/T176).
  const resources: Array<Record<string, unknown>> = [];
  for (const output of propagated.outputs.values()) {
    if (output.resourceKind === "pointset") continue;
    resources.push(describeResource(output));
  }

  // 6. compile each node exactly once (T32, §V6)
  const passes: Array<Record<string, unknown>> = [];
  /** BufferPair scratch ids emitted this compile; each gets a swap after all consumers (§V22). */
  const scratchPairIds: string[] = [];
  /** T1955b: which node declared each bufferPair, for kernel steps (a node steps its OWN pair). */
  const pairOwners = new Map<string, NodeId>();
  /** Ring scratch ids (T237); each gets its rotation placed after its last reader. */
  const scratchRingIds: string[] = [];
  /** T1894b: every storage buffer a node declared, for the one byte budget below. */
  const storageClaims: StorageClaim[] = [];
  /** T296: what each pointset OUTPUT resolved to, published by the producing node's compile. */
  const pointsetInfoByOutput = new Map<string, PointsetEdgeInfo>();
  /** T1919b: what a tile draws of a splat of `count` points (`previews/density.ts`). */
  const pointsDensityCap = (passId: string, count: number): PreviewDensityCap => ({
    passId,
    count,
    perPixel: POINTS_PER_TILE_PIXEL,
    stride: { uniform: "stride", component: 0 },
  });
  /** T373: synthesized preview targets, later swapped into the outputs projection. */
  const pointsPreviewOutputs = new Map<string, ResolvedOutput>();
  /**
   * T373's splat row for ONE watched pointset port (the loop below says when): the address
   * the row answers to is `rowNodeId:portId`, the points it draws are `info`'s.
   *
   * T1823b (B305): a function, because a spliced points Null (and a bypassed point node)
   * needs the same row under ITS OWN address while drawing its PRODUCER's points. The §V130
   * alias hands a texture Null its producer's resource, which IS a picture; a pointset
   * producer's propagated row is a marker no preview can show, and borrowing the producer's
   * splat instead would put one target and one pass id in the preview program twice whenever
   * both tiles are on screen. So the alias gets a splat of its own, keyed on its own id.
   */
  const pointsPreviewRow = (rowNodeId: NodeId, portId: PortId, info: PointsetEdgeInfo): ResolvedOutput | undefined => {
    const position = info.pairs["position"];
    if (position === undefined) return undefined;
    // T502/T563: the size here is NOMINAL — the preview program owns the target now
    // and sizes it to the granted tile, so a zoom boost buys real pixels and a
    // ladder-crossing rebuild happens outside the frame, transport-independent.
    const previewSize = previewTargetSize();
    const previewAspect = previewTargetAspect();
    const previewId = pointsPreviewResourceId(rowNodeId, portId);
    const pointsOrbit = previewOrbitBasis("pointset", {
      aspect: previewAspect,
      passIds: [`${rowNodeId}#pointsPreview:${portId}`],
    });
    // T1919b: the tile draws every stride-th point, about four to a tile pixel.
    const pointsCap = pointsDensityCap(`${rowNodeId}#pointsPreview:${portId}`, info.capacity);
    return {
      nodeId: rowNodeId,
      portId,
      resourceId: previewId,
      resourceKind: "target",
      size: previewSize,
      format: "rgba8unorm",
      space: colorSpaceForFormat("rgba8unorm"),
      temporal: false,
      previewCamera: previewCameraControl("pointset", pointsOrbit),
      synthesis: {
        kind: "pointset",
        depth: false,
        // T561/T675: the stock framing's basis, so the inspection orbit reproduces it at
        // identity and replaces only the VALUE (§V5) — read from the ONE orbit table, so
        // the numbers cannot drift from `pointsPreviewCamera` above, and T663's same
        // ASPECT: an orbit through a projection the target does not share renders
        // stretched.
        // Spread, not assigned, for the same reason the scene site does it:
        // `exactOptionalPropertyTypes` refuses an `undefined` here, and a kind the table
        // declares un-orbitable must land as an ABSENT key — that is what "not
        // orbitable" means to every reader downstream (`types.ts`, `graph-pane.tsx`).
        ...(pointsOrbit === undefined ? {} : { orbit: pointsOrbit }),
        density: [pointsCap],
        passes: [
          capDensity({
            kind: "draw",
            id: `${rowNodeId}#pointsPreview:${portId}`,
            nodeId: rowNodeId,
            shader: pointsPreviewWgsl({ counted: info.count !== undefined }),
            target: previewId,
            topology: "triangle-list",
            // The whole set; `capDensity` below states what the tile draws of it.
            instances: info.capacity,
            vertexCount: POINTS_PREVIEW_VERTEX_COUNT,
            buffers: [
              // Half "read", not the in-plan half: the preview program runs BETWEEN
              // main frames, after the swap has landed the latest state on the read
              // half (T563; §V168 governs in-plan consumers only).
              attributeBinding("positions", position, "read"),
              ...(info.count === undefined
                ? []
                : [{ binding: "counts", resourceId: info.count.buffer }]),
            ],
            uniforms: {
              // Fixed default framing for now; T379's viewer camera can drive this as a
              // VALUE update — the uniform is data, never structure (§V5, §V330).
              viewProjection: Array.from(pointsPreviewCamera(previewAspect)),
              pointSize: pointSplatNdcExtent(previewSize),
              stride: 1,
            },
            uniformBinding: "params",
            blend: "alpha",
          }, pointsCap, previewSize),
        ],
      },
    };
  };
  /** T462: synthesized scene-payload preview targets, concatenated into the projection
   *  (a scene producer materializes no row of its own to replace). */
  const scenePreviewOutputs = new Map<string, ResolvedOutput>();
  /** §T1311b(a): viewport rows for outputs whose shader declares a view camera. ADDED to
   *  the projection, never replacing — the authored row is still the node's real output. */
  const viewportOutputs = new Map<string, ResolvedOutput>();
  /** T447: scene payloads (camera/light/geometry/material) per output — the pointsets
   *  channel's sibling, all CPU values, re-published on every animate recompile. */
  const sceneInfoByOutput = new Map<string, ScenePayload>();
  /** T1182: what each compiled node leaves for the per-frame values-only path. */
  const retainedNodes = new Map<NodeId, RetainedNodeCompile>();
  /** T1652b: what each node said about its values — resolving them here, compiling them below. */
  const said = new Map<NodeId, RuntimeDiagnostic[]>();
  for (const [nodeId, resolved] of validatedRaw.nodes) {
    if (resolved.said.length > 0) said.set(nodeId, [...resolved.said]);
  }
  /** T1432b: authored pixels -> output pixels, 1 when the project names no reference width. */
  const pixelScale = outputPixelScale(settings);
  /** T1721b: the nodes whose scene output an input that reads motion takes; only they get a time probe. */
  const motionRead = motionReadSources(graph, registry);
  /**
   * §T1732b: a clone's inputs with its camera moved by its look. The orbit is read only when
   * this compile resolves a FRAME: a structural compile draws the clone through the camera's
   * own pose, so it stays a pure function of its request.
   */
  const lookInputsOf = (nodeId: NodeId, inputs: Record<PortId, CompiledInputBinding[]>): Record<PortId, CompiledInputBinding[]> => {
    const clone = looking.clones.get(nodeId);
    if (clone === undefined || request.resolution?.frame === undefined) return inputs;
    return lookCameraInputs(inputs, clone, clone.orbit());
  };
  /** §T1732b: each renderer's camera pose as it arrived, for its rows' `look.basis`. */
  const lookBases = new Map<NodeId, { eye: readonly [number, number, number]; lookAt: readonly [number, number, number] }>();
  for (const nodeId of topology.order) {
    const resolved = validated.nodes.get(nodeId);
    if (resolved === undefined) continue;
    const { node, definition } = resolved;

    const inputs: Record<PortId, CompiledInputBinding[]> = {};
    for (const port of definition.inputs) inputs[port.id] = [];
    for (const edge of incoming.get(nodeId) ?? []) {
      const upstream = propagated.outputs.get(outputKey(edge.source.nodeId, edge.source.portId));
      const pointsetInfo = pointsetInfoByOutput.get(outputKey(edge.source.nodeId, edge.source.portId));
      const sceneInfo = sceneInfoByOutput.get(outputKey(edge.source.nodeId, edge.source.portId));
      if (upstream === undefined) {
        /*
         * T447: a scene producer (camera, light, geometry, material) materializes NO GPU
         * resource — its output is a CPU payload — so there is no ResolvedOutput to hand
         * over. The binding still exists: the payload IS the cargo, and the placeholder
         * resource fields are inert by construction (nothing binds a `scene:` id).
         */
        if (sceneInfo !== undefined) {
          inputs[edge.target.portId]?.push({
            portId: edge.target.portId,
            resourceId: `scene:${edge.source.nodeId}:${edge.source.portId}`,
            sampler: SHARED_SAMPLER_ID,
            sourceNodeId: edge.source.nodeId,
            sourcePortId: edge.source.portId,
            size: [1, 1],
            format: settings.workingFormat,
            space: colorSpaceForFormat(settings.workingFormat),
            temporal: false,
            scene: sceneInfo,
          });
        }
        continue;
      }
      inputs[edge.target.portId]?.push({
        portId: edge.target.portId,
        resourceId: upstream.resourceId,
        sampler: SHARED_SAMPLER_ID,
        sourceNodeId: edge.source.nodeId,
        sourcePortId: edge.source.portId,
        size: upstream.size,
        format: upstream.format,
        space: upstream.space,
        temporal: edge.temporal,
        ...(pointsetInfo === undefined ? {} : { pointset: pointsetInfo }),
        ...(sceneInfo === undefined ? {} : { scene: sceneInfo }),
      });
    }

    for (const port of definition.inputs) {
      if (port.type.kind !== "camera" || isLookClone(nodeId)) continue;
      const camera = inputs[port.id]?.[0]?.scene;
      if (camera?.kind === "camera") lookBases.set(nodeId, { eye: camera.eye, lookAt: camera.lookAt });
    }

    const outputBindings: Record<PortId, CompiledOutputBinding> = {};
    let target: string | undefined;
    let resolution: readonly [number, number] | undefined;
    let format: TextureFormat | undefined;
    let space: ColorSpace | undefined;
    for (const slot of outputSlots(definition)) {
      const output = propagated.outputs.get(outputKey(nodeId, slot.portId));
      if (output === undefined) continue;
      outputBindings[slot.portId] = {
        portId: slot.portId,
        resourceId: output.resourceId,
        size: output.size,
        format: output.format,
        space: output.space,
        temporal: output.temporal,
      };
      if (target === undefined && output.resourceKind !== "pointset") {
        target = output.resourceId;
        resolution = output.size;
        format = output.format;
        space = output.space;
      }
    }

    let context: CompilerNodeContext = {
      nodeId,
      nodeType: node.type,
      // T1432b: pixel-sized parameters at the project's reference width (identity without one).
      parameters: scaleOutputPixels(resolved.parameters, pixelScale === 1 ? {} : effectiveParameterSchema(definition, node.parameters), pixelScale),
      parameterMaps: resolved.parameterMaps,
      resolution: resolution ?? [settings.outputResolution.width, settings.outputResolution.height],
      format: format ?? settings.workingFormat,
      space: space ?? colorSpaceForFormat(format ?? settings.workingFormat),
      target,
      // §T1732b: a look clone sees its camera moved by the look, at a frame (`look.ts`).
      inputs: lookInputsOf(nodeId, inputs),
      outputs: outputBindings,
      sampler: SHARED_SAMPLER_ID,
      projectResolution: [settings.outputResolution.width, settings.outputResolution.height],
      // T375 (§V56): the project's colour commitments, so the ONE node §V56 puts the
      // display transform in can read them. T84 recorded `colorPolicy` and nothing ever
      // read it — the §V220 shape, and the whole of B47.
      colorPolicy: colorPolicyOf(settings),
      // T1421b: the node's parameters along its own path (the Camera's derivative), for a
      // node whose motion something reads (T1721b).
      ...withTimeProbe(motionRead.has(nodeId) ? timeProbeFor(node, definition, graph, registry, reading, settings) : undefined),
    };
    if (!isDefaultChannelMask(node.channelMask) && !supportsChannelMask(definition)) {
      diagnostics.push({ severity: "error", code: "node.channelMask.unsupported", nodeId,
        message: `Node "${nodeId}" does not produce a texture that supports channel processing.` });
      continue;
    }
    const channelProcessing = prepareChannelMask(context, definition, node.channelMask,
      outputSlots(definition).flatMap(slot => {
        const output = propagated.outputs.get(outputKey(nodeId, slot.portId));
        return output === undefined ? [] : [output];
      }));
    context = channelProcessing.context;

    let description: CompiledNodeDescription;
    try {
      description = definition.compile(context);
    } catch (error) {
      // A definition that throws is a bug in that definition, not a reason to lose the
      // rest of the graph (§V9).
      diagnostics.push(
        compilerDiagnostic(
          "error",
          CompilerDiagnosticCode.nodeCompileFailed,
          `Node "${nodeId}" (${node.type}) failed to compile: ${describeError(error)}.`,
          { nodeId },
        ),
      );
      continue;
    }
    diagnostics.push(...(description.diagnostics ?? []));
    if (description.diagnostics !== undefined && description.diagnostics.length > 0) {
      said.set(nodeId, [...(said.get(nodeId) ?? []), ...description.diagnostics]);
    }

    // T147: scratch targets — node-private intermediates for multi-pass work (a
    // separable blur's horizontal leg). Read structurally so the frozen
    // CompiledNodeDescription contract needs no change to start using them; the typed
    // field can land in the manifest types later without touching this code. Sized from
    // the node's resolved output (scale-relative, §V21 — never per frame), formatted
    // like it unless the entry says otherwise, and materialized as ordinary targets, so
    // T143 carry-over and the memory estimate cover them for free.
    // T296: the node's pointset OUTPUT map, published for downstream edges. Read
    // structurally like scratch, so the frozen contract needs no change to carry it.
    const pointsetsRaw = (description as { pointsets?: unknown }).pointsets;
    /* T1894b: the regions this node PUBLISHES, so the byte budget can name the schema of the
       buffer it owns (a region of an upstream buffer is passed by, below, by its buffer id). */
    const ownRegions: Array<{ buffer: string; name: string; stride: number; offset: number }> = [];
    let publishedCapacity = 0;
    if (isRecord(pointsetsRaw)) {
      for (const [portId, rawInfo] of Object.entries(pointsetsRaw)) {
        if (!isRecord(rawInfo) || !isRecord(rawInfo["pairs"])) continue;
        const capacity = rawInfo["capacity"];
        if (!(Number.isInteger(capacity) && (capacity as number) >= 1)) continue;
        publishedCapacity = Math.max(publishedCapacity, capacity as number);
        /* T322 (§V231): each entry names the half holding this frame's data. T1076: and
           the REGION — which packed buffer, at what byte offset, for how many bytes. An
           entry missing any of the three is DROPPED rather than defaulted: an offset
           taken as zero would bind the first attribute of the buffer under another
           attribute's name, which draws a plausible picture of the wrong data. */
        const pairs: Record<string, PointsetAttributeRef> = {};
        for (const [attribute, entry] of Object.entries(rawInfo["pairs"])) {
          if (!isRecord(entry)) continue;
          const buffer = entry["buffer"];
          const half = entry["half"];
          const offset = entry["offset"];
          const bytes = entry["bytes"];
          const attributeType = entry["type"];
          if (typeof buffer !== "string" || buffer.length === 0) continue;
          if (half !== "read" && half !== "write") continue;
          if (!Number.isInteger(offset) || (offset as number) < 0) continue;
          if (!Number.isInteger(bytes) || (bytes as number) < 1) continue;
          pairs[attribute] = {
            buffer,
            half,
            offset: offset as number,
            bytes: bytes as number,
            ...(typeof attributeType === "string" ? { type: attributeType } : {}),
          };
        }
        const topology = rawInfo["topology"];
        const countRaw = rawInfo["count"];
        const countBuffer = isRecord(countRaw) ? countRaw["buffer"] : undefined;
        /* T1598b: a bound is used to leave draws out, so a malformed one is DROPPED — an
           unbounded pointset is always drawn, a wrongly bounded one loses its shadow. */
        const boundsRaw = rawInfo["bounds"];
        const center = isRecord(boundsRaw) ? boundsRaw["center"] : undefined;
        const radius = isRecord(boundsRaw) ? boundsRaw["radius"] : undefined;
        const bounds =
          Array.isArray(center) && center.length === 3 && center.every((value) => typeof value === "number" && Number.isFinite(value)) &&
          typeof radius === "number" && Number.isFinite(radius) && radius >= 0
            ? { center: [center[0], center[1], center[2]] as [number, number, number], radius }
            : undefined;
        /* T1955b: a lattice frame names its words exactly; a malformed one is DROPPED, and a
           reader that needs one refuses the edge by name rather than read a guessed frame. */
        const latticeRaw = rawInfo["lattice"];
        const latticeBuffer = isRecord(latticeRaw) ? latticeRaw["buffer"] : undefined;
        const latticeHalf = isRecord(latticeRaw) ? latticeRaw["half"] : undefined;
        const latticeOffset = isRecord(latticeRaw) ? latticeRaw["offset"] : undefined;
        const lattice =
          typeof latticeBuffer === "string" && latticeBuffer.length > 0 &&
          (latticeHalf === "read" || latticeHalf === "write") &&
          Number.isInteger(latticeOffset) && (latticeOffset as number) >= 0
            ? { buffer: latticeBuffer, half: latticeHalf as "read" | "write", offset: latticeOffset as number }
            : undefined;
        for (const [attribute, pair] of Object.entries(pairs)) {
          ownRegions.push({ buffer: pair.buffer, name: attribute, stride: pair.bytes / (capacity as number), offset: pair.offset });
        }
        pointsetInfoByOutput.set(outputKey(nodeId, portId), {
          pairs,
          capacity: capacity as number,
          ...(typeof topology === "string" ? { topology } : {}),
          ...(typeof countBuffer === "string" && countBuffer.length > 0
            ? { count: { buffer: countBuffer } }
            : {}),
          ...(bounds === undefined ? {} : { bounds }),
          ...(lattice === undefined ? {} : { lattice }),
        });
      }
    }

    // T447: the scene channel — structural like `pointsets`, values-only in content.
    // Trusted as-is: producers are our own definitions, and a malformed payload fails
    // loudly at the consumer with the producer named (§V288).
    const sceneRaw = (description as { scene?: unknown }).scene;
    const scenePorts: string[] = [];
    if (isRecord(sceneRaw)) {
      for (const [portId, payload] of Object.entries(sceneRaw)) {
        if (isRecord(payload) && typeof payload["kind"] === "string") {
          sceneInfoByOutput.set(outputKey(nodeId, portId), payload as unknown as ScenePayload);
          scenePorts.push(portId);
        }
      }
    }

    const scratchRaw = (description as { scratch?: unknown }).scratch;
    if (scratchRaw !== undefined) {
      const baseSize = resolution ?? [settings.outputResolution.width, settings.outputResolution.height];
      const seenScratch = new Set<string>();
      const entries = Array.isArray(scratchRaw) ? scratchRaw : [];
      if (!Array.isArray(scratchRaw)) {
        diagnostics.push(
          compilerDiagnostic(
            "error",
            CompilerDiagnosticCode.scratchInvalid,
            `Node "${nodeId}" (${node.type}) declared a non-array scratch list.`,
            { nodeId },
          ),
        );
      }
      for (const raw of entries) {
        const entry = raw as { key?: unknown; scale?: unknown; format?: unknown; kind?: unknown; stride?: unknown; capacity?: unknown; sourceId?: unknown; frames?: unknown; layers?: unknown; swap?: unknown; usage?: unknown; depth?: unknown; msaa?: unknown };
        const key = typeof entry.key === "string" && entry.key !== "" ? entry.key : undefined;
        // T121/T176: a bufferPair scratch entry — SoA point storage. One identity per
        // attribute; the compiler appends its swap after all consumers (§V22), and T143
        // carry-over keeps its contents across unrelated edits.
        if (entry.kind === "bufferPair") {
          const stride = entry.stride;
          const bufferCapacity = entry.capacity;
          if (
            key === undefined ||
            seenScratch.has(key) ||
            !(Number.isInteger(stride) && (stride as number) >= 1) ||
            !(Number.isInteger(bufferCapacity) && (bufferCapacity as number) >= 1)
          ) {
            diagnostics.push(
              compilerDiagnostic(
                "error",
                CompilerDiagnosticCode.scratchInvalid,
                `Node "${nodeId}" (${node.type}) declared an invalid or duplicate bufferPair scratch entry ${JSON.stringify(raw)}.`,
                { nodeId, suggestion: 'A bufferPair entry is { key, kind: "bufferPair", stride >= 1, capacity >= 1 }.' },
              ),
            );
            continue;
          }
          seenScratch.add(key);
          const pairId = scratchResourceId(nodeId, key);
          resources.push({ kind: "bufferPair", id: pairId, stride, capacity: bufferCapacity, label: `${nodeId} points ${key}` });
          pairOwners.set(pairId, nodeId);
          {
            // The schema, in packing order and once per attribute (two outputs may publish one region).
            const regions = new Map(ownRegions.filter((region) => region.buffer === pairId).map((region) => [region.name, region]));
            const attributes = [...regions.values()].sort((a, b) => a.offset - b.offset).map(({ name, stride: bytes }) => ({ name, stride: bytes }));
            storageClaims.push({
              resourceId: pairId,
              nodeId,
              bytes: (stride as number) * (bufferCapacity as number),
              ...(attributes.length === 0 ? {} : { points: { capacity: publishedCapacity, attributes } }),
            });
          }
          // T322 (§V231): a compacted pair declares swap:false — this frame's data
          // lands in the READ half by scatter, so the appended swap would hand next
          // frame the stale half. The edge map names the half consumers bind.
          if (entry.swap !== false) scratchPairIds.push(pairId);
          continue;
        }
        // T262 (§V135, §V167): a CPU-fed texture. The node names its media SOURCE; the
        // backend's registry supplies the frames. Sized to the node's resolved output,
        // so the per-node resolution override governs media like everything else.
        if (entry.kind === "external") {
          const sourceId = entry.sourceId;
          const externalFormat =
            entry.format === undefined
              ? "rgba8unorm"
              : typeof entry.format === "string" && (TEXTURE_FORMATS as readonly string[]).includes(entry.format)
                ? (entry.format as TextureFormat)
                : undefined;
          if (
            key === undefined ||
            seenScratch.has(key) ||
            typeof sourceId !== "string" ||
            sourceId.length === 0 ||
            externalFormat === undefined
          ) {
            diagnostics.push(
              compilerDiagnostic(
                "error",
                CompilerDiagnosticCode.scratchInvalid,
                `Node "${nodeId}" (${node.type}) declared an invalid or duplicate external scratch entry ${JSON.stringify(raw)}.`,
                { nodeId, suggestion: 'An external entry is { key, kind: "external", sourceId, format? }.' },
              ),
            );
            continue;
          }
          seenScratch.add(key);
          resources.push({
            kind: "externalTexture",
            id: scratchResourceId(nodeId, key),
            size: baseSize,
            format: externalFormat,
            sourceId,
            label: `${nodeId} ${key}`,
          });
          continue;
        }
        // T237 (§V226): a frame ring — N slices, one written per frame, taps reading
        // back. Sized like a target scratch (scale x the node's resolved size) because
        // §V228 says the depth AND the resolution are the user's to spend.
        if (entry.kind === "ring") {
          const frames = entry.frames;
          const ringScale =
            entry.scale === undefined
              ? 1
              : typeof entry.scale === "number" && Number.isFinite(entry.scale) && entry.scale > 0
                ? entry.scale
                : undefined;
          const ringFormat =
            entry.format === undefined
              ? (format ?? settings.workingFormat)
              : typeof entry.format === "string" && (TEXTURE_FORMATS as readonly string[]).includes(entry.format)
                ? (entry.format as TextureFormat)
                : undefined;
          if (
            key === undefined ||
            seenScratch.has(key) ||
            ringScale === undefined ||
            ringFormat === undefined ||
            !(Number.isInteger(frames) && (frames as number) >= 2)
          ) {
            diagnostics.push(
              compilerDiagnostic(
                "error",
                CompilerDiagnosticCode.scratchInvalid,
                `Node "${nodeId}" (${node.type}) declared an invalid or duplicate ring scratch entry ${JSON.stringify(raw)}.`,
                { nodeId, suggestion: 'A ring entry is { key, kind: "ring", frames >= 2, scale?, format? }.' },
              ),
            );
            continue;
          }
          seenScratch.add(key);
          const ringId = scratchResourceId(nodeId, key);
          resources.push({
            kind: "ring",
            id: ringId,
            size: [
              Math.max(1, Math.round(baseSize[0] * ringScale)),
              Math.max(1, Math.round(baseSize[1] * ringScale)),
            ],
            format: ringFormat,
            frames: frames as number,
            label: `${nodeId} ring ${key}`,
          });
          scratchRingIds.push(ringId);
          continue;
        }
        // T1623b: a layered target — one texture of N layers, a draw a layer. Sized like a
        // target scratch.
        if (entry.kind === "layers") {
          const layers = entry.layers;
          const layersScale =
            entry.scale === undefined
              ? 1
              : typeof entry.scale === "number" && Number.isFinite(entry.scale) && entry.scale > 0
                ? entry.scale
                : undefined;
          const layersFormat =
            entry.format === undefined
              ? (format ?? settings.workingFormat)
              : typeof entry.format === "string" && (TEXTURE_FORMATS as readonly string[]).includes(entry.format)
                ? (entry.format as TextureFormat)
                : undefined;
          if (key === undefined || seenScratch.has(key) || layersScale === undefined || layersFormat === undefined || !(Number.isInteger(layers) && (layers as number) >= 1)) {
            diagnostics.push(
              compilerDiagnostic(
                "error",
                CompilerDiagnosticCode.scratchInvalid,
                `Node "${nodeId}" (${node.type}) declared an invalid or duplicate layers scratch entry ${JSON.stringify(raw)}.`,
                { nodeId, suggestion: 'A layers entry is { key, kind: "layers", layers >= 1, scale?, format?, depth? }.' },
              ),
            );
            continue;
          }
          seenScratch.add(key);
          resources.push({
            kind: "layers",
            id: scratchResourceId(nodeId, key),
            size: [Math.max(1, Math.round(baseSize[0] * layersScale)), Math.max(1, Math.round(baseSize[1] * layersScale))],
            format: layersFormat,
            layers: layers as number,
            ...(entry.depth === true ? { depth: true } : {}),
            label: `${nodeId} layers ${key}`,
          });
          continue;
        }
        // T236: a single storage buffer — a reduction result, a lookup table. No pair,
        // no swap; readable between frames via readBuffer (§V48).
        if (entry.kind === "buffer") {
          const stride = entry.stride;
          const bufferCapacity = entry.capacity;
          if (
            key === undefined ||
            seenScratch.has(key) ||
            !(Number.isInteger(stride) && (stride as number) >= 1) ||
            !(Number.isInteger(bufferCapacity) && (bufferCapacity as number) >= 1)
          ) {
            diagnostics.push(
              compilerDiagnostic(
                "error",
                CompilerDiagnosticCode.scratchInvalid,
                `Node "${nodeId}" (${node.type}) declared an invalid or duplicate buffer scratch entry ${JSON.stringify(raw)}.`,
                { nodeId, suggestion: 'A buffer entry is { key, kind: "buffer", stride >= 1, capacity >= 1 }.' },
              ),
            );
            continue;
          }
          seenScratch.add(key);
          storageClaims.push({ resourceId: scratchResourceId(nodeId, key), nodeId, bytes: (stride as number) * (bufferCapacity as number) });
          resources.push({
            kind: "buffer",
            id: scratchResourceId(nodeId, key),
            stride,
            capacity: bufferCapacity,
            // T322: "indirect" marks GPU-consumed dispatch/draw arguments.
            usage: entry.usage === "indirect" ? "indirect" : "storage",
            label: `${nodeId} ${key}`,
            // T1353b: a fed buffer — its bytes arrive from the source registry.
            ...(typeof entry.sourceId === "string" && entry.sourceId !== "" ? { sourceId: entry.sourceId } : {}),
          });
          continue;
        }
        const scale =
          entry.scale === undefined
            ? 1
            : typeof entry.scale === "number" && Number.isFinite(entry.scale) && entry.scale > 0
              ? entry.scale
              : undefined;
        const scratchFormat =
          entry.format === undefined
            ? (format ?? settings.workingFormat)
            : typeof entry.format === "string" && (TEXTURE_FORMATS as readonly string[]).includes(entry.format)
              ? (entry.format as TextureFormat)
              : undefined;
        if (key === undefined || scale === undefined || scratchFormat === undefined || seenScratch.has(key)) {
          diagnostics.push(
            compilerDiagnostic(
              "error",
              CompilerDiagnosticCode.scratchInvalid,
              `Node "${nodeId}" (${node.type}) declared an invalid or duplicate scratch entry ${JSON.stringify(raw)}.`,
              { nodeId, suggestion: 'A scratch entry is { key: string, scale?: number > 0, format?: TextureFormat }.' },
            ),
          );
          continue;
        }
        seenScratch.add(key);
        resources.push({
          kind: "target",
          id: scratchResourceId(nodeId, key),
          size: [
            Math.max(1, Math.round(baseSize[0] * scale)),
            Math.max(1, Math.round(baseSize[1] * scale)),
          ],
          format: scratchFormat,
          // T481: a scratch target may carry a depth attachment (structural, T295) —
          // the shadow map's draws are depth-tested like any scene draw.
          ...(entry.depth === true ? { depth: true } : {}),
          // T1915b: and be multisampled, as an output may (a Render's mirror picture).
          ...(entry.msaa === true ? { msaa: true } : {}),
          label: `${nodeId} scratch ${key}`,
        });
      }
    }

    let emitted = 0;
    const emittedPassIds: string[] = [];
    description.passes.forEach((raw, index) => {
      const pass = normalizePass(nodeId, context.target, index, raw, diagnostics);
      if (pass === undefined) return;
      passes.push(pass);
      emittedPassIds.push(pass["id"] as string);
      emitted += 1;
    });
    retainedNodes.set(nodeId, {
      node,
      definition,
      context,
      passIds: emittedPassIds,
      structureKey: descriptionStructureKey(description),
      ...(motionRead.has(nodeId) ? { motionRead: true } : {}),
      ...(description.values !== undefined && emitted === description.passes.length ? { values: description.values } : {}),
      ...(scenePorts.length === 0 ? {} : { scenePorts }),
    });
    for (const entry of channelProcessing.outputs) {
      if (!passes.some(pass => pass["nodeId"] === nodeId && pass["target"] === entry.processed)) {
        diagnostics.push({ severity: "error", code: "node.channelMask.unwritten", nodeId,
          message: `Node "${nodeId}" emitted no render pass for processed output "${entry.output.portId}".` });
        continue;
      }
      resources.push({ ...describeResource(entry.output), kind: "target", id: entry.processed,
        label: `${nodeId}.${entry.output.portId} processed channels` });
      passes.push({ ...entry.pass });
    }

    if (emitted === 0 && target !== undefined) {
      diagnostics.push(
        compilerDiagnostic(
          "warning",
          CompilerDiagnosticCode.nodeNoPasses,
          `Node "${nodeId}" (${node.type}) emitted no passes; its target "${target}" is left as-is.`,
          { nodeId },
        ),
      );
    }

    /*
     * §T1311b(a) — THE VIEWPORT: a SECOND render of a shader that declares a VIEW CAMERA.
     *
     * The owner's complaint is exact — "we're not just stuck viewing a video texture" — and
     * for the pieces they actually make it was literal. E55, E57, E68 and E70 are raymarched
     * `customWgsl`, a `customWgsl` output is a TEXTURE payload, `PREVIEW_ORBIT_RIGS` is keyed
     * by payload KIND, so those outputs declare no rig and the viewer refuses them. The rigs
     * cannot be extended to cover them either: a rig publishes a `viewProjection`, and a
     * MARCHER HAS NO VERTICES TO TRANSFORM — it builds a ray per pixel from an eye and a
     * direction. The contract is therefore a different uniform set, and it is one the SHADER
     * OPTS INTO rather than one the viewer imposes (`domain/geometry/view-camera.ts`).
     *
     * ⚑ NON-DESTRUCTIVE BY CONSTRUCTION, WHICH IS THE RULING AND NOT A PREFERENCE. What is
     * emitted here is a CLONE of the authored pass into a target NOTHING READS, with
     * `viewOverride` at 1. The authored pass, its uniforms and its target are untouched, so
     * the node's own output — the thing that is exported, thumbnailed, claimed, measured
     * against every look baseline and consumed downstream — is byte-identical whether a
     * viewport exists or not. There is no write path from the inspection camera to the
     * document, because the inspection camera has nowhere to write TO.
     *
     * ⚑ AND IT ONLY EXISTS WHILE AN EDITOR IS WATCHING. The gate is `previewSinkKeys`, the
     * same set that gates pointset synthesis and texture materialization, so a headless
     * render, an export, a thumbnail build and every claims run emit NO viewport pass and no
     * viewport row at all — which is what "separate from what renders at export" means when
     * it is a property of the plan rather than a promise.
     *
     * COST, stated rather than discovered (§V973): the marcher runs TWICE while its node is
     * a live preview sink. The viewport target is capped at `VIEWPORT_MAX_SIDE` on its long
     * edge, so for E68's 1280×720 the second march is 960×540 — 56% of the authored pass's
     * pixels, ≈2.0 ms against its measured 3.57 ms. Narrowing the gate further (a viewport
     * only while the viewport row is the PRESENTED output) needs the viewer mode that
     * §T1311b(b)/(c) bring, and is the obvious next cut.
     */
    for (const slot of outputSlots(definition)) {
      if (slot.resourceKind !== "target") continue;
      const key = outputKey(nodeId, slot.portId);
      if (!previewSinkKeys.has(key)) continue;
      const resolved = propagated.outputs.get(key);
      if (resolved === undefined) continue;
      const maskedOutput = channelProcessing.outputs.find(entry => entry.output.resourceId === resolved.resourceId);
      const authoredTarget = maskedOutput?.processed ?? resolved.resourceId;
      const emittedIds = new Set(emittedPassIds);
      // Keyed on the PASS'S OWN UNIFORMS, never on a list of node types (§V316, §V319):
      // any node that compiles a pass carrying the four contract names gets a viewport,
      // the day it compiles, and one that does not is untouched by construction.
      const authored = passes.find((pass) => {
        if (!emittedIds.has(pass["id"] as string)) return false;
        if (pass["target"] !== authoredTarget) return false;
        return viewCameraHome(pass["uniforms"] as Parameters<typeof viewCameraHome>[0]) !== undefined;
      });
      if (authored === undefined) continue;
      const home = viewCameraHome(authored["uniforms"] as Parameters<typeof viewCameraHome>[0]);
      if (home === undefined) continue;
      const longest = Math.max(resolved.size[0], resolved.size[1]);
      const scale = longest > VIEWPORT_MAX_SIDE ? VIEWPORT_MAX_SIDE / longest : 1;
      const viewportSize: [number, number] = [
        Math.max(1, Math.round(resolved.size[0] * scale)),
        Math.max(1, Math.round(resolved.size[1] * scale)),
      ];
      const viewportId = viewportResourceId(nodeId, slot.portId);
      const viewportDrawTarget = maskedOutput === undefined ? viewportId : `${viewportId}:channel-process`;
      const viewportPass = `${nodeId}#viewport:${slot.portId}`;
      resources.push({
        kind: "target",
        id: viewportId,
        size: viewportSize,
        format: resolved.format,
        label: `${nodeId} viewport ${slot.portId}`,
      });
      if (maskedOutput !== undefined) resources.push({
        kind: "target", id: viewportDrawTarget, size: viewportSize, format: resolved.format,
        label: `${nodeId} viewport processed channels ${slot.portId}`,
      });
      passes.push({
        ...authored,
        id: viewportPass,
        target: viewportDrawTarget,
        uniforms: { ...(authored["uniforms"] as Record<string, unknown>), ...viewCameraPassUniforms(home) },
        label: `${authored["label"] as string} viewport`,
      });
      if (maskedOutput !== undefined) passes.push({
        ...maskedOutput.pass, id: `${nodeId}#viewport-channels:${slot.portId}`, target: viewportId,
        textures: maskedOutput.pass.textures?.map(binding => binding.resourceId === maskedOutput.processed
          ? { ...binding, resourceId: viewportDrawTarget } : binding),
      });
      viewportOutputs.set(outputKey(nodeId, viewportPortId(slot.portId)), {
        nodeId,
        portId: viewportPortId(slot.portId),
        resourceId: viewportId,
        resourceKind: "target",
        size: viewportSize,
        format: resolved.format,
        space: resolved.space,
        temporal: false,
        // The HOME framing is the author's own stored numbers, read straight off the pass
        // (§V986: no invented rig for an eye nobody can measure). Identity deltas therefore
        // render exactly what the author nominated, which is what makes "home" honest.
        // Assembled by the CONTRACT, not here — the same rule `previewOrbitBasis` is under
        // and for the same reason (§T675: a basis built where somebody was working is how
        // two branches that must agree stop agreeing).
        viewCamera: viewCameraRow(home, {
          passId: viewportPass,
          aspect: viewportSize[0] / viewportSize[1],
        }),
      });
    }

    /*
     * T373 (§V85): a node whose OUTPUT is a pointset gets a preview of its OWN — a splat
     * of its points into a synthesized square target — whenever a preview sink watches
     * that output. Keyed on the PORT KIND, never the node type (§V316, §V319): every
     * generator, kernel or converter with a point output — present and future — is
     * covered by construction, not by a list. No sink means no pass, no target, no
     * bytes: the P switch's off-costs-nothing (§V297, §V309) holds because the
     * synthesis is gated on the same sink set that gates texture materialization.
     *
     * The pass is appended AFTER the producer's own passes and binds the half that
     * holds THIS frame's data (§V168 via the edge map), so it draws what a consumer
     * this frame would see; binding the pair also makes the §V22 swap placement count
     * it as a consumer. A counted pointset (GPU lifecycle) gets the count-gated shader
     * so dead capacity slots collapse instead of splatting stale positions.
     */
    for (const slot of outputSlots(definition)) {
      if (slot.resourceKind !== "pointset") continue;
      const key = outputKey(nodeId, slot.portId);
      if (!previewSinkKeys.has(key)) continue;
      const info = pointsetInfoByOutput.get(key);
      const row = info === undefined ? undefined : pointsPreviewRow(nodeId, slot.portId, info);
      if (row !== undefined) pointsPreviewOutputs.set(key, row);
    }

    /*
     * T462 (§V85): a SCENE PAYLOAD output — camera, light, geometry, material — previews
     * as its own payload in a tiny stock scene, whenever a preview sink watches it. Keyed
     * on the PAYLOAD KIND, never the node type (§V316/§V319), exactly as the pointset
     * splat above keys on the port kind. Gated on the same sink set (§V309): off costs
     * nothing — no pass, no target, no bytes.
     *
     * T532 added GEOMETRY, and the reason it was missing is the reason this comment now
     * names all four: T462 shipped three variants and stated the fourth as a decision —
     * "its shape is already the upstream splat, its material is the material node's ball"
     * — which was true of the PARTS and false of the THING. A geometry node's whole job
     * is the pairing plus how it is worn: the instance shape and scale, and the material
     * overrides it composes onto the referenced material. Neither is visible anywhere
     * upstream, so the node showed nothing and read as broken (§V437: a requirement
     * delivered kind-by-kind is not delivered; `SCENE_PAYLOAD_KINDS` is now iterable and
     * `scene-preview.test.ts` fails for kind N+1 until someone writes its variant).
     *
     * The first three are analytic (no buffers); a material's map textures bind because
     * they ARE its look, and the wires that carry them keep their producers alive.
     * Geometry binds its position pair, because a geometry with no points is not a
     * geometry. Payload values land as uniforms with the render's own field names, so an
     * orbiting light animates its preview as a value update (§V5) and never a rebuild.
     */
    for (const port of definition.outputs) {
      const key = outputKey(nodeId, port.id);
      if (!previewSinkKeys.has(key)) continue;
      const payload = sceneInfoByOutput.get(key);
      if (payload === undefined) continue;
      /*
       * T546 — A CAMERA PREVIEWS WHAT THE RENDERER SEES, and the N-renderer question is
       * answered HERE, once, by counting rather than by picking.
       *
       *   0 renderers name it → the T462 stock reference scene. This is the case T462 was
       *     really for: nothing frames anything through this camera, so a checker ground
       *     and an axis-coloured box show its fov and orientation, which is the only
       *     honest picture available.
       *   exactly 1        → THAT renderer's own output, aliased. The owner's case.
       *   more than 1      → the stock scene again, plus a diagnostic naming every
       *     renderer. There is no single answer, and inventing one by taking the first
       *     would be §V147's family: a plausible picture from a viewpoint nobody chose,
       *     that silently changes when a node is renamed. The camera node's description
       *     states this rule so it is readable without reading the compiler.
       *
       * The alias is §V130's mechanism exactly — same id, same pixels, zero cost. It is
       * not a re-render of the scene at preview size: it is the picture the renderer
       * already drew, which is what "what the renderer sees" literally means, and it adds
       * no pass, no target and no bytes to the plan.
       */
      if (payload.kind === "camera") {
        const framed = renderersByCamera.get(key) ?? [];
        if (framed.length > 1) {
          diagnostics.push(
            compilerDiagnostic(
              "info",
              CompilerDiagnosticCode.cameraPreviewAmbiguous,
              `Camera "${nodeId}" frames ${String(framed.length)} renderers (${framed.join(", ")}), so there is no single "what the renderer sees" — this preview shows the stock reference scene instead.`,
              {
                nodeId,
                suggestion:
                  "Preview one of the renderers directly to see its picture, or give each renderer its own camera.",
              },
            ),
          );
        }
        const only = framed.length === 1 ? framed[0] : undefined;
        /*
         * The renderer must actually PRODUCE this compile: aliasing a target nothing ever
         * drew into would show black and call it the render (§V147). TWO defences, and
         * both were measured to fire on their own, so neither is decoration:
         *  - the index is built from KEPT edges, so a pruned renderer never appears here;
         *  - and its output row must have RESOLVED, which a pruned node's never does.
         * A `materialized.has()` check sat here too and was removed: kept implies it, so
         * it could not fail, and an unfalsifiable guard reads as protection it is not.
         */
        const rendered =
          only === undefined
            ? undefined
            : (() => {
                const slot = outputSlots(validated.nodes.get(only)?.definition ?? definition)[0];
                if (slot === undefined) return undefined;
                return propagated.outputs.get(outputKey(only, slot.portId));
              })();
        if (rendered !== undefined) {
          // T1655b: the borrowed picture is drawn through THIS camera, so the row says what
          // a synthesized camera row says. It carries no `synthesis` to read a kind off.
          scenePreviewOutputs.set(key, {
            ...rendered,
            nodeId,
            portId: port.id,
            previewCamera: previewCameraControl("camera", undefined),
          });
          continue;
        }
      }
      // T502: same rule, same helper — a camera, light or material preview is synthesized
      // exactly like the splat, so it renders at the same size. This is the half of §V437
      // that matters: the policy reaches the NEXT preview kind by construction.
      const previewSize = previewTargetSize();
      const previewAspect = previewTargetAspect();
      const previewId = scenePreviewResourceId(nodeId, port.id);
      // T563: the target and these passes belong to the PREVIEW PROGRAM (see the
      // `synthesis` docblock in types.ts) — the main plan carries neither.
      const synthPasses: DrawPassDescriptor[] = [];
      /** T1919b: the per-element draws among them, and what a tile draws of each. */
      const synthDensity: PreviewDensityCap[] = [];
      const passBase = {
        kind: "draw" as const,
        id: `${nodeId}#scenePreview:${port.id}`,
        nodeId,
        target: previewId,
        topology: "triangle-list" as const,
        instances: 1,
        uniformBinding: "params",
        clear: true,
      };
      if (payload.kind === "camera") {
        synthPasses.push({
          ...passBase,
          shader: cameraPreviewWgsl(),
          vertexCount: CAMERA_PREVIEW_VERTEX_COUNT,
          uniforms: {
            // T663: the payload's OWN matrix (§T614) at the PROJECT's aspect — which is the
            // aspect the Render naming this camera uses, so the tile keeps predicting it.
            viewProjection: Array.from(cameraPayloadMatrix(payload, previewAspect)),
            background: [...SCENE_PREVIEW_BACKGROUND],
          },
        });
      } else if (payload.kind === "light") {
        // The stock ball in the DEFAULT material, lit by ONLY this light, zero
        // ambient: a light at zero intensity previews black — true, and the point.
        const light = payload.light;
        synthPasses.push({
          ...passBase,
          shader: scenePreviewBallWgsl({ stock: "ball", model: "lambert", lightCount: 1 }),
          vertexCount: SCENE_PREVIEW_BALL_VERTEX_COUNT,
          uniforms: {
            viewProjection: Array.from(scenePreviewCamera(previewAspect)),
            eye: [...SCENE_PREVIEW_EYE],
            ambientColor: [0, 0, 0, 0],
            baseColor: [...DEFAULT_MATERIAL.baseColor],
            specular: [...DEFAULT_MATERIAL.specularColor, DEFAULT_MATERIAL.shininess],
            material: [DEFAULT_MATERIAL.metallic, DEFAULT_MATERIAL.roughness, 0, 0],
            background: [...SCENE_PREVIEW_BACKGROUND],
            light0Meta: lightMetaUniform(light),
            light0Color: [...light.color, 0],
            light0Vector: [...(light.type === "point" ? light.position : light.direction), 0],
          },
        });
      } else if (payload.kind === "geometry") {
        /*
         * T532 — GEOMETRY: the object itself, in the pointset splat's three-quarter
         * framing, under the material preview's own key and fill.
         *
         * Two things had to be visible or this variant would exist and still fail the
         * owner: INSTANCING (the primitive worn per point, and its scale) and the
         * MATERIAL OVERRIDES the node composed onto its referenced material. Both come
         * from the payload, and both reach the picture because this reuses the scene
         * Render's OWN shader builders rather than a preview-shaped imitation — the
         * preview and the render cannot drift about what a geometry looks like.
         *
         * The backdrop is a separate first pass rather than the ball shader's built-in
         * one, for the same reason the Render has one (T444, §V384): these shaders paint
         * no background, and an unlit object on unpainted black is not a preview. It
         * writes at z = 0.999 and clears; the object draws over it without clearing.
         *
         * `points` mode gets the SPLAT, which is what "points" means and what the
         * pointset preview already draws — rather than the Render's refusal, which is
         * about a mode the scene render has no pipeline for. A preview that showed
         * nothing for one of three modes would be this task's own bug, one level down.
         */
        const position = payload.pairs["position"];
        if (position === undefined) continue;
        const material = payload.material;
        const geometryModel =
          material.model === "unlit"
            ? ("unlit" as const)
            // T1292: `pbr` is its OWN model here now, exactly as the Render maps it
            // (scene.ts). These preview passes are built with the RENDER's generators
            // (`sceneSurfaceWgsl`/`sceneInstancesWgsl`), which have carried a GGX branch
            // since T1284 — so this line was the whole of the disagreement on this path:
            // the tile shaded Blinn-Phong while the render shaded GGX.
            : material.model === "pbr"
              ? ("pbr" as const)
              // T725: GLASS previews as phong — a stand-in, stated on the node: there is
              // no rendered scene behind a preview rig to refract, and a shiny ball is
              // the honest picture of "this is a specular dielectric".
              : material.model === "phong" || material.model === "glass"
                ? ("phong" as const)
                : ("lambert" as const);
        // The metallic→specular tint, exactly as the Render maps it (scene.ts): it is the
        // F0 the GGX Fresnel reads. The shininess is unread by the pbr branch (roughness
        // drives alpha) and is kept only so a material switched back to phong is unchanged.
        const geometrySpecular =
          material.model === "pbr"
            ? ([
                1 + (material.baseColor[0] - 1) * material.metallic,
                1 + (material.baseColor[1] - 1) * material.metallic,
                1 + (material.baseColor[2] - 1) * material.metallic,
              ] as const)
            : material.specularColor;
        const geometryShininess = material.model === "pbr" ? 96 : material.shininess;
        synthPasses.push({
          kind: "draw",
          id: `${nodeId}#scenePreviewBackdrop:${port.id}`,
          nodeId,
          shader: SCENE_PREVIEW_BACKDROP_WGSL,
          target: previewId,
          topology: "triangle-list",
          instances: 1,
          vertexCount: 6,
          uniforms: { color: [...SCENE_PREVIEW_BACKGROUND] },
          uniformBinding: "backdrop",
          clear: true,
        });
        const geometryUniforms = {
          viewProjection: Array.from(pointsPreviewCamera(previewAspect)),
          eye: [...GEOMETRY_PREVIEW_EYE],
          ambientColor: [1, 1, 1, SCENE_PREVIEW_AMBIENT],
          baseColor: [...material.baseColor],
          specular: [...geometrySpecular, geometryShininess],
          material: [material.metallic, material.roughness, 0, 0],
          light0Meta: [0, SCENE_PREVIEW_KEY.intensity, 0, 0],
          light0Color: [...SCENE_PREVIEW_KEY.color, 0],
          light0Vector: [...SCENE_PREVIEW_KEY.direction, 0],
          light1Meta: [0, SCENE_PREVIEW_FILL.intensity, 0, 0],
          light1Color: [...SCENE_PREVIEW_FILL.color, 0],
          light1Vector: [...SCENE_PREVIEW_FILL.direction, 0],
        };
        const geometryBuffers = [
          // Half "read": the preview program runs between main frames, after the swap
          // (T563; §V168 governs in-plan consumers only).
          attributeBinding("positions", position, "read"),
        ];
        if (payload.mode === "points") {
          // T1919b: the pointset tile's own cap: every stride-th point, about four to a tile pixel.
          const cap = pointsDensityCap(passBase.id, payload.capacity);
          synthDensity.push(cap);
          synthPasses.push(capDensity({
            ...passBase,
            clear: false,
            shader: pointsPreviewWgsl({ counted: payload.count !== undefined }),
            vertexCount: POINTS_PREVIEW_VERTEX_COUNT,
            instances: payload.capacity,
            buffers: [
              ...geometryBuffers,
              ...(payload.count === undefined
                ? []
                : [{ binding: "counts", resourceId: payload.count.buffer }]),
            ],
            uniforms: {
              viewProjection: Array.from(pointsPreviewCamera(previewAspect)),
              pointSize: pointSplatNdcExtent(previewSize),
              stride: 1,
            },
            blend: "alpha",
          }, cap, previewSize));
        } else if (payload.instanceMesh !== undefined) {
          /* T1581b: MESH instances. The tile's object draw is slice D of that row; until it
             lands the tile is the backdrop alone — an honest empty frame, never the box
             the primitives' branch below would draw in the mesh's place. */
        } else if (payload.mode === "instances") {
          const instance = payload.instance ?? { shape: "box" as const, scale: 0.05 };
          synthPasses.push({
            ...passBase,
            clear: false,
            // Maps are refused on instances at the Render (no uv yet), so they are not
            // offered here either — the preview promises exactly what the render draws.
            shader: sceneInstancesWgsl({ model: geometryModel, lightCount: 2 }),
            vertexCount: 36,
            instances: Math.max(1, payload.capacity),
            buffers: geometryBuffers,
            uniforms: {
              ...geometryUniforms,
              instance: [
                instance.scale,
                instanceShapeIndex(instance.shape),
                0,
                0,
              ],
            },
          });
        } else if (payload.mode === "lines") {
          /* T1889b — LINES: the Render's own draw (same generator, same bindings, same
             rows), so the tile and the render cannot differ about what a line looks like.
             The ribbons face the tile's eye, which the orbit writes. No strips on the edge
             is the Geometry's own refusal: backdrop only. */
          /* T1919b: a set of more lines than the tile has room for (a coat of fur is 125,000)
             is drawn as every stride-th line, each wider by the stride so the area the set
             covers stays; at one piece a segment and under the primary lobe alone, because
             a curve inside a segment and a second lobe are detail no such tile resolves. A
             set that fits is the Render's draw as it was, to the byte. */
          const fits = lineStorage(payload, "read");
          const capped = fits !== undefined && previewStride(fits.strips.rows, previewSize, LINES_PER_TILE_PIXEL).stride > 1;
          const storage = capped && payload.lines !== undefined ? lineStorage({ ...payload, lines: { ...payload.lines, subdivisions: 1 } }, "read") : fits;
          if (storage !== undefined) {
            const lobes = !capped && material.model === "hair" && (material.hair?.lobes === "secondary" || material.hair?.lobes === "full") ? material.hair.lobes : undefined;
            const rows = lineUniforms(payload, storage.strips, previewSize[1], storage.subdivisions);
            const pass: DrawPassDescriptor = {
              ...passBase,
              clear: false,
              topology: "triangle-strip",
              ...(payload.blend === "additive" ? { blend: "additive" as const, depthWrite: false } : {}),
              shader: sceneSurfaceWgsl({
                /* T1889b: lines under a Material · Hair are lit by it in the tile too. */
                model: material.model === "hair" ? "hair" : geometryModel,
                ...(lobes === undefined ? {} : { hair: { lobes } }),
                lightCount: 2,
                lines: capped ? { ...storage.option, stride: true } : storage.option,
                ...(payload.blend === "additive" ? { additive: true } : {}),
                ...(payload.colorAttribute === undefined ? {} : { pointColor: true }),
              }),
              vertexCount: storage.vertexCount,
              instances: storage.strips.rows,
              buffers: storage.buffers,
              uniforms: {
                ...geometryUniforms,
                model: identityMatrix(),
                modelNormal: identityMatrix(),
                ...rows,
                ...(material.model === "hair" ? hairUniforms(material) : {}),
              },
            };
            if (capped) {
              const cap: PreviewDensityCap = {
                passId: pass.id,
                count: storage.strips.rows,
                perPixel: LINES_PER_TILE_PIXEL,
                stride: { uniform: "grid", component: 3 },
                widen: { uniform: "line", component: 0, base: rows["line"]?.[0] ?? 0 },
              };
              synthDensity.push(cap);
              synthPasses.push(capDensity(pass, cap, previewSize));
            } else {
              synthPasses.push(pass);
            }
          }
        } else if (payload.mode === "beam") {
          /*
           * T1020 — BEAM, the fourth mode, previously a silent hole: T532 shipped
           * points/instances/surface and beam (T680) fell into the surface `else`,
           * failed the grid parse and `continue`d — so E13's shaft/fan/core, cooking
           * and rendering in the shot, showed NO SIGNAL on their own tiles (the owner:
           * "they're still cooking obviously"; they were). §V316's shape at the MODE
           * axis — the kind sweep guarded payload kinds while modes had no sweep;
           * scene-preview.test.ts now iterates the mode enum so mode N+1 fails there.
           *
           * The pass mirrors the Render's own beam draw (same builder, same bindings,
           * same instance-uniform packing) so the preview and the render cannot drift
           * about what a beam looks like — including the per-point tint and width maps
           * (E13's spectrum IS its colour attribute; a white-beam preview would answer
           * a different question) and the group predicate (shaft draws its OWN role
           * band, not every segment in the cloud). Additive beams keep their blend and
           * stop writing depth, exactly as the Render's do (T917).
           */
          const endpoint = payload.endpoint;
          if (endpoint !== undefined) {
            synthPasses.push({
              ...passBase,
              clear: false,
              ...(payload.blend === "additive" ? { blend: "additive" as const, depthWrite: false } : {}),
              shader: sceneInstancesWgsl({
                model: geometryModel,
                lightCount: 2,
                beam: true,
                ...(payload.colorAttribute === undefined ? {} : { pointColor: true }),
                ...(payload.scaleAttribute === undefined
                  ? {}
                  : {
                      pointScale: {
                        type: payload.scaleAttribute.type,
                        ...(payload.scaleAttribute.channel === undefined
                          ? {}
                          : { channel: payload.scaleAttribute.channel }),
                      },
                    }),
                ...(payload.group === undefined ? {} : { group: payload.group }),
              }),
              vertexCount: 6,
              instances: Math.max(1, payload.capacity),
              buffers: [
                ...geometryBuffers,
                attributeBinding("endpoints", endpoint),
                ...(payload.colorAttribute === undefined
                  ? []
                  : [attributeBinding("pointColors", payload.colorAttribute)]),
                ...(payload.scaleAttribute === undefined
                  ? []
                  : [attributeBinding("pointScales", payload.scaleAttribute)]),
                ...(payload.group === undefined
                  ? []
                  : payload.group.binds.map((bind) => attributeBinding(`group_${bind.attribute}`, bind))),
              ],
              uniforms: {
                ...geometryUniforms,
                instance: [
                  payload.instance?.scale ?? 0.05,
                  0,
                  payload.instance?.taper ?? 0,
                  payload.instance?.soft ?? 0,
                ],
              },
            });
          }
          // No endpoint = the Render's own refusal-by-name case: backdrop only, an
          // honest empty frame rather than a missing row that reads as NO SIGNAL.
        } else {
          // Surface: the same grid the Render addresses. A payload whose topology is not
          // a grid, or whose grid overruns its capacity, is what the Render refuses by
          // name — so it gets the backdrop and no object, never a plausible wrong shape.
          //
          // T1020: the refusal FALLS THROUGH to the row-set now instead of `continue`ing
          // past it — the old code skipped the row entirely, so the "honest empty frame"
          // this comment promised was actually NO SIGNAL, indistinguishable from the
          // beam hole above. The backdrop pass is already in synthPasses.
          const parsed =
            typeof payload.topology === "string" ? parseTopology(payload.topology) : null;
          /* T1588b: the tile frames the OBJECT, not its place in the scene, so it draws by
             the identity whatever the node's Transform says. */
          const untransformed = { model: identityMatrix(), modelNormal: identityMatrix() };
          if (parsed !== null && parsed.kind === "grid" && gridPointCount(parsed) <= payload.capacity) {
            const topology = parsed;
            synthPasses.push({
              ...passBase,
              clear: false,
              // T1587b: a grid of several sheets is one draw of every sheet's cells, as in the Render.
              shader: sceneSurfaceWgsl({ model: geometryModel, lightCount: 2, ...(gridSheets(topology) > 1 ? { sheets: true } : {}) }),
              vertexCount: gridVertexCount(topology),
              buffers: geometryBuffers,
              uniforms: {
                ...geometryUniforms,
                ...untransformed,
                grid: [topology.cols, topology.rows, topology.wrapU ? 1 : 0, topology.wrapV ? 1 : 0],
              },
            });
          }
          /*
           * B247 — a MESH surface (Mesh File In, or anything downstream of one). T532 drew
           * grids only, so a loaded hull's tile was the backdrop and read as an empty node.
           * The Render's own mesh draw, with the same bindings: the index list, the file's
           * normals, and its colour, surface row and emissive where the edge carries them.
           * A mesh without a vec3f normal is what the Render refuses by name — backdrop only.
           */
          const meshNormal = payload.pairs["normal"];
          if (parsed !== null && parsed.kind === "mesh" && meshNormal !== undefined && meshNormal.type === "vec3f") {
            const typed = (name: string, type: string) => {
              const pair = payload.pairs[name];
              return pair !== undefined && pair.type === type ? pair : undefined;
            };
            const tint = payload.colorAttribute ?? typed("color", "vec4f");
            const uv = typed("uv", "vec2f");
            const surface = typed("surface", "vec4f");
            const emissive = typed("emissive", "vec3f");
            synthPasses.push({
              ...passBase,
              clear: false,
              shader: sceneSurfaceWgsl({
                model: geometryModel,
                lightCount: 2,
                ...(tint === undefined ? {} : { pointColor: true }),
                mesh: { uv: uv !== undefined, surface: surface !== undefined, emissive: emissive !== undefined },
              }),
              vertexCount: parsed.triangles * 3,
              buffers: [
                ...geometryBuffers,
                ...(tint === undefined ? [] : [attributeBinding("pointColors", tint, "read")]),
                { binding: "meshIndices", resourceId: parsed.indexBuffer },
                attributeBinding("meshNormals", meshNormal, "read"),
                ...(uv === undefined ? [] : [attributeBinding("meshUvs", uv, "read")]),
                ...(surface === undefined ? [] : [attributeBinding("meshSurface", surface, "read")]),
                ...(emissive === undefined ? [] : [attributeBinding("meshEmissive", emissive, "read")]),
              ],
              uniforms: { ...geometryUniforms, ...untransformed, grid: [0, 0, 0, 0] },
            });
          }
        }
      } else if (payload.kind === "projector") {
        // T704: the stock reference scene THROUGH THE THROW — the camera tile's own
        // idiom (§T614: the payload's matrix, so the tile shows the projector's truth):
        // where this frustum points, what its shift slides and its keystone warps. The
        // cookie itself is not composited here — the tile answers "where does it land",
        // and the Render answers "what does it look like".
        synthPasses.push({
          ...passBase,
          shader: cameraPreviewWgsl(),
          vertexCount: CAMERA_PREVIEW_VERTEX_COUNT,
          uniforms: {
            viewProjection: Array.from(
              projectorMatrix(payload, {
                throwRatio: payload.throwRatio,
                aspect: payload.aspect,
                shiftX: payload.shiftX,
                shiftY: payload.shiftY,
                keystoneH: payload.keystoneH,
                keystoneV: payload.keystoneV,
              }),
            ),
            background: [...SCENE_PREVIEW_BACKGROUND],
          },
        });
      } else {
        // Material: the tilted TORUS under the fixed warm key and cool fill (T665 —
        // the ball hid concavity, self-occlusion, silhouette and a map's tiling) — the
        // model/specular mapping is the scene Render's own.
        // T1292: `pbr` reaches the tile as `pbr`; the preview generator's lobe IS the
        // render's `ggxSpecularWgsl` (§V349), so the tile and the render cannot draw two
        // different highlights for one node.
        // T725: glass rides the phong stand-in here too — see the geometry site above.
        const model =
          payload.model === "unlit"
            ? "unlit"
            : payload.model === "pbr"
              ? "pbr"
              : payload.model === "phong" || payload.model === "glass"
                ? "phong"
                : "lambert";
        const specularColor =
          payload.model === "pbr"
            ? ([
                1 + (payload.baseColor[0] - 1) * payload.metallic,
                1 + (payload.baseColor[1] - 1) * payload.metallic,
                1 + (payload.baseColor[2] - 1) * payload.metallic,
              ] as const)
            : payload.specularColor;
        const shininess = payload.model === "pbr" ? 96 : payload.shininess;
        const maps = {
          ...(payload.maps.albedo === undefined ? {} : { albedo: true }),
          ...(payload.maps.roughness === undefined ? {} : { roughness: true }),
        };
        synthPasses.push({
          ...passBase,
          shader: scenePreviewBallWgsl({ stock: "torus", model, lightCount: 2, maps }),
          vertexCount: SCENE_PREVIEW_BALL_VERTEX_COUNT,
          ...(payload.maps.albedo === undefined && payload.maps.roughness === undefined
            ? {}
            : {
                textures: [
                  ...(payload.maps.albedo === undefined
                    ? []
                    : [{ binding: "albedoMap", resourceId: payload.maps.albedo, sampled: "unfiltered" as const }]),
                  ...(payload.maps.roughness === undefined
                    ? []
                    : [{ binding: "roughnessMap", resourceId: payload.maps.roughness, sampled: "unfiltered" as const }]),
                ],
              }),
          uniforms: {
            viewProjection: Array.from(scenePreviewCamera(previewAspect)),
            eye: [...SCENE_PREVIEW_EYE],
            ambientColor: [1, 1, 1, SCENE_PREVIEW_AMBIENT],
            baseColor: [...payload.baseColor],
            specular: [...specularColor, shininess],
            material: [payload.metallic, payload.roughness, 0, 0],
            background: [...SCENE_PREVIEW_BACKGROUND],
            light0Meta: [0, SCENE_PREVIEW_KEY.intensity, 0, 0],
            light0Color: [...SCENE_PREVIEW_KEY.color, 0],
            light0Vector: [...SCENE_PREVIEW_KEY.direction, 0],
            light1Meta: [0, SCENE_PREVIEW_FILL.intensity, 0, 0],
            light1Color: [...SCENE_PREVIEW_FILL.color, 0],
            light1Vector: [...SCENE_PREVIEW_FILL.direction, 0],
          },
        });
      }
      /*
       * T561/T675: the inspection orbit's basis, by PAYLOAD KIND, from the one table.
       *
       * This used to be a ternary here — camera excluded, geometry special-cased, and
       * every other kind inheriting the ball rig by falling off the end. That fall-through
       * is what made a new payload kind's orbit a silent default nobody chose, and it is
       * the "inherit from a common thing" the owner asked for, so it moved to
       * `preview-orbit.ts` where a missing kind fails to compile. `passIds` names only the
       * object pass — a geometry's backdrop has no camera to move.
       *
       * B250: and only when that pass was EMITTED. A Surface geometry whose topology could
       * not be used, a mesh-instance geometry (until T1581b's slice D draws its tile) and a
       * Beam with no endpoint push the backdrop alone, and an orbit naming the absent object
       * pass made the preview system refuse the tile, by throwing, on every tick. (An
       * imported mesh on a Surface was the common case, until B247 drew it.)
       */
      const objectPassId = `${nodeId}#scenePreview:${port.id}`;
      const orbit = previewOrbitBasis(payload.kind, {
        aspect: previewAspect,
        passIds: synthPasses.some((pass) => pass.id === objectPassId) ? [objectPassId] : [],
      });
      // A surface-mode geometry whose topology could not be used pushes only the
      // backdrop — the refusal-by-name case keeps its honest empty frame.
      scenePreviewOutputs.set(key, {
        nodeId,
        portId: port.id,
        resourceId: previewId,
        resourceKind: "target",
        size: previewSize,
        format: "rgba8unorm",
        space: colorSpaceForFormat("rgba8unorm"),
        temporal: false,
        previewCamera: previewCameraControl(payload.kind, orbit),
        synthesis: { kind: payload.kind, depth: true, passes: synthPasses, ...(orbit === undefined ? {} : { orbit }), ...(synthDensity.length === 0 ? {} : { density: synthDensity }) },
      });
    }
  }

  // §V22: the pair swaps only after every current-frame consumer has been encoded. Placing
  // every swap after every effect pass satisfies that for any number of pairs, without the
  // per-pair last-consumer bookkeeping that would have to be right for all of them.
  const feedbackOutputs = [...propagated.outputs.values()].filter((output) => output.temporal);
  for (const output of feedbackOutputs) {
    passes.push({ kind: "swap", id: swapPassId(output.resourceId), resourceId: output.resourceId });
  }
  // T297 (§V197, §V22): swap OWNERSHIP under copy-on-write. With by-reference reads, a
  // pair's consumers are found by WHO BINDS ITS ID — scanning every pass's buffer
  // bindings — never by graph reachability: a downstream node reading upstream's pair
  // by reference is invisible to reachability-from-the-owner, and swapping before it
  // would hand it next frame's half mid-frame, silently corrupting simulation state.
  // Each pair's swap is placed immediately after the LAST pass that binds it.
  const lastBinder = new Map<string, number>();
  passes.forEach((pass, index) => {
    const bindings = (pass as { buffers?: ReadonlyArray<{ resourceId?: unknown }> }).buffers ?? [];
    for (const binding of bindings) {
      if (typeof binding.resourceId === "string") lastBinder.set(binding.resourceId, index);
    }
  });
  // T237: a ring rotates under the SAME rule, because it has the same hazard — rotate
  // before a reader has run and its tap points one slice off, silently, for one frame per
  // rotation. Only the bindings differ: a ring's consumers bind it as a TEXTURE and its
  // producer names it as a render TARGET, where a buffer pair's do neither. The rule
  // (last pass that touches it, found by what passes bind rather than by reachability)
  // is the geometry track's, transferred rather than re-derived.
  const lastRingUser = new Map<string, number>();
  passes.forEach((pass, index) => {
    const textures = (pass as { textures?: ReadonlyArray<{ resourceId?: unknown }> }).textures ?? [];
    for (const binding of textures) {
      if (typeof binding.resourceId === "string") lastRingUser.set(binding.resourceId, index);
    }
    const target = (pass as { target?: unknown }).target;
    if (typeof target === "string") lastRingUser.set(target, index);
  });
  /*
   * T1916b: THE SWAP STANDS BEHIND THE RUN ITS LAST BINDER IS IN. A swap is not a draw, so
   * one standing between two draws of a run (`renderPassRuns`: one node's consecutive draws
   * into one target) ends the device render pass there. A Render of four pointsets drew its
   * colour in four passes for it, and into a multisampled target each pass loads, stores
   * and resolves every sample. The draws that follow in the run are, by the two maps above,
   * passes that do not bind the pair or the ring, so they cannot tell on which side of them
   * it swapped. The swap moves to the end of the run and nothing else moves; it is asked of
   * `renderPassRuns` itself, so the compiler and the encoder have one idea of a run.
   */
  const runEnd = new Map<number, number>();
  {
    const indexOf = new Map(passes.map((pass, index) => [pass["id"], index] as const));
    for (const run of renderPassRuns(passes as unknown as ReadonlyArray<PassDescriptor>)) {
      const end = indexOf.get(run.passIds[run.passIds.length - 1]) as number;
      for (const id of run.passIds) runEnd.set(indexOf.get(id) as number, end);
    }
  }
  const behindRun = (at: number): number => runEnd.get(at) ?? at;
  const swapsAt = new Map<number, string[]>();
  for (const pairId of scratchPairIds) {
    const at = behindRun(lastBinder.get(pairId) ?? passes.length - 1);
    const list = swapsAt.get(at) ?? [];
    list.push(pairId);
    swapsAt.set(at, list);
  }
  for (const ringId of scratchRingIds) {
    const at = behindRun(lastRingUser.get(ringId) ?? passes.length - 1);
    const list = swapsAt.get(at) ?? [];
    list.push(ringId);
    swapsAt.set(at, list);
  }
  for (const index of [...swapsAt.keys()].sort((a, b) => b - a)) {
    const swaps = (swapsAt.get(index) ?? []).sort();
    passes.splice(
      index + 1,
      0,
      ...swaps.map((pairId) => ({ kind: "swap", id: swapPassId(pairId), resourceId: pairId })),
    );
  }

  /*
   * 6b. SUBSTEPS (T387). Every pass and every swap now exists in topological order; this
   * step only says which of them run more than once per displayed frame, and moves them
   * together so a begin/end marker pair can say it. Nothing is allocated and nothing is
   * duplicated — `expandLoops` in the backend is what turns the region into iterations.
   *
   * It runs LAST, after swap placement, on purpose: §V22's rule (a pair swaps after its
   * last consumer) is what makes the region a complete iteration, so the region cannot be
   * worked out before the swaps are where they belong.
   */
  const substeps = planSubstepLoops({
    temporalOutputs: feedbackOutputs,
    nodes: validated.nodes,
    currentFrameEdges: topology.currentFrameEdges,
    temporalEdges: topology.temporalEdges,
  });
  diagnostics.push(...substeps.diagnostics);
  if (substeps.loops.length > 0) {
    const feeders = (bodyNodes: ReadonlySet<NodeId>): ReadonlySet<NodeId> => {
      const seen = new Set<NodeId>();
      const stack = [...bodyNodes];
      while (stack.length > 0) {
        const next = stack.pop() as NodeId;
        for (const edge of topology.currentFrameEdges) {
          if (edge.target.nodeId !== next) continue;
          const upstream = edge.source.nodeId;
          if (bodyNodes.has(upstream) || seen.has(upstream)) continue;
          seen.add(upstream);
          stack.push(upstream);
        }
      }
      return seen;
    };
    const reordered = applySubstepLoops(passes, substeps.loops, feeders, diagnostics);
    passes.length = 0;
    passes.push(...(reordered as ReadonlyArray<Record<string, unknown>>));
  }

  /*
   * 6c. KERNEL STEPS (T1583b). A node that declares `steps` has its one dispatch wrapped
   * in a loop region where it stands — at count 1 too (§V358). After 6b on purpose: a
   * kernel inside a region a feedback loop iterates is refused by name there instead of
   * being nested in it.
   */
  const stepped = applyKernelSteps(
    passes,
    {
      nodes: validated.nodes,
      pairs: pairOwners,
      // T1585b: a rate-driven count is stated for the frame this compile was asked at.
      deltaSeconds: request.resolution?.frame?.deltaSeconds ?? 0,
      // A slot in any mode but static can read the frame; a morph fades a plain value.
      moves: (nodeId, key) => {
        const stored = validated.nodes.get(nodeId)?.node.parameters[key];
        return (isParameterSlot(stored) && stored.mode !== "static") || morphs.keysOf(nodeId)?.has(key) === true;
      },
    },
    diagnostics,
  );
  if (stepped !== passes) {
    const wrapped = [...(stepped as ReadonlyArray<Record<string, unknown>>)];
    passes.length = 0;
    passes.push(...wrapped);
  }

  // One shared sampler for the plan. Emitted whenever anything renders: deciding per-plan
  // whether it is referenced would make the resource list depend on shader text, and a
  // sampler is the cheapest object the backend owns.
  if (passes.length > 0) {
    resources.unshift({ kind: "sampler", id: SHARED_SAMPLER_ID, filter: "linear", addressMode: "clamp-to-edge" });
  }

  // 7. emit (T30). The backend's own reader validates what we produced, so a shape
  // mismatch with `plan.ts` surfaces here as a diagnostic rather than at render time.
  const candidate: LogicalExecutionPlan = { passes, resources, diagnostics: [] };
  const read = readExecutionPlan(candidate);
  diagnostics.push(...read.diagnostics);
  // B263: a divide of a high half by a constant is valid WGSL and wrong on Apple GPUs. Said
  // here, once for every surface an author writes WGSL on, by the author's node and line.
  diagnostics.push(...highHalfDivideWarnings(read.passes));

  // T150/B5: a texture binding that SAMPLES an unfilterable format is refused here,
  // with the node named, instead of surfacing as a cryptic vgpu bind error at render
  // time. r32float is renderable everywhere; sampling it through a sampler needs the
  // float32-filterable feature — a data texture avoids the whole question by declaring
  // `sampled: "unfiltered"` and reading with textureLoad (§V57).
  const formatById = new Map<string, TextureFormat>();
  for (const resource of read.resources) {
    if (resource.kind === "target" || resource.kind === "pingPong") formatById.set(resource.id, resource.format);
  }
  const float32Filterable = request.capabilities.features.includes("float32-filterable");
  for (const pass of read.passes) {
    if (pass.kind === "swap" || pass.kind === "counter" || pass.kind === "loop" || pass.kind === "write") continue;
    for (const binding of pass.textures ?? []) {
      if (binding.sampled === "unfiltered") continue;
      if (formatById.get(binding.resourceId) !== "r32float" || float32Filterable) continue;
      diagnostics.push(
        compilerDiagnostic(
          "error",
          CompilerDiagnosticCode.bindingUnfilterable,
          `Pass "${pass.id}" samples "${binding.resourceId}" (r32float) through a sampler, but this device cannot filter 32-bit floats.`,
          {
            ...(pass.kind === "effect" && pass.nodeId !== undefined ? { nodeId: pass.nodeId } : {}),
            suggestion:
              "For a stock node: put a Level, Limit, Fit or Resolution in front (each reads r32float exactly), set that node's Format to rgba16float, and filter its output. In your own shader: read the texture with textureLoad and declare the binding { sampled: \"unfiltered\" }, or use a filterable format (§V57).",
          },
        ),
      );
    }
  }

  /**
   * T328/B33 — a pass that binds more than the device allows is refused HERE.
   *
   * The runtime net (T327) catches this too, and cannot catch it everywhere: a headless
   * render and a CI run have no session to report through, and the user on a stricter
   * device is exactly the person the author never reproduces. Nine storage buffers
   * against a limit of eight does not throw — pipeline creation fails, dispatches
   * silently no-op, and the plan compiles clean while frames keep "rendering". So this is
   * an ERROR: a plan the GPU will decline is not a plan.
   */
  /* T1894b: one storage buffer against the bytes this device GRANTS — the pointset's real
     ceiling, refused once for every producer; inside the grant and over the WebGPU baseline
     it is a warning that the project is not portable. A region of a refused buffer is not
     reported a second time by the per-binding row below. */
  const storage = storageVerdicts(storageClaims, request.capabilities);
  const storageRefused = new Set(storage.filter((verdict) => verdict.severity === "error").map((verdict) => verdict.resourceId));
  for (const verdict of storage) {
    diagnostics.push(
      compilerDiagnostic(verdict.severity, verdict.severity === "error" ? CompilerDiagnosticCode.storageBudget : CompilerDiagnosticCode.storageNotPortable, verdict.message, {
        ...(verdict.nodeId === undefined ? {} : { nodeId: verdict.nodeId as NodeId }),
        suggestion: verdict.suggestion,
      }),
    );
  }
  /* T1894b: a dispatch wider than one dimension allows does not run. Refused by the limit's name. */
  for (const overflow of dispatchOverflows(read.passes, request.capabilities)) {
    const refusal = describeDispatchOverflow(overflow);
    diagnostics.push(
      compilerDiagnostic("error", CompilerDiagnosticCode.dispatchBudget, refusal.message, {
        ...(overflow.nodeId === undefined ? {} : { nodeId: overflow.nodeId as NodeId }),
        suggestion: refusal.suggestion,
      }),
    );
  }
  for (const overflow of bindingOverflows(read.passes, request.capabilities)) {
    if (overflow.resourceId !== undefined && storageRefused.has(overflow.resourceId)) continue;
    diagnostics.push(
      compilerDiagnostic("error", CompilerDiagnosticCode.bindingBudget, describeOverflow(overflow), {
        ...(overflow.nodeId === undefined ? {} : { nodeId: overflow.nodeId as NodeId }),
        suggestion: overflow.remedy,
      }),
    );
  }

  // §V24: the project memory budget is REPORTED, not enforced — per-resource caps are
  // already clamped upstream (resolution.ts), so exceeding the budget is a warning the
  // user can act on, never a refusal to render.
  const estimatedResourceBytes = estimateResourceBytes(read.resources);
  if (estimatedResourceBytes > settings.limits.memoryBudgetBytes) {
    const budgetMb = (settings.limits.memoryBudgetBytes / (1024 * 1024)).toFixed(0);
    const estimateMb = (estimatedResourceBytes / (1024 * 1024)).toFixed(1);
    diagnostics.push(
      compilerDiagnostic(
        "warning",
        CompilerDiagnosticCode.memoryBudget,
        `Estimated texture memory ${estimateMb} MB exceeds the project budget of ${budgetMb} MB.`,
        { suggestion: "Lower node or project resolutions, or raise the budget in project settings." },
      ),
    );
  }

  const feedback: FeedbackPair[] = feedbackOutputs.map((output) => {
    const definition = validated.nodes.get(output.nodeId)?.definition;
    return {
      resourceId: output.resourceId,
      nodeId: output.nodeId,
      portId: output.portId,
      size: output.size,
      format: output.format,
      swapPassId: swapPassId(output.resourceId),
      resetSignature:
        definition === undefined ? "[]" : feedbackResetSignature(definition, output, read.passes),
    };
  });

  // §V130: a spliced Null's output resolves to its producer's resource — same id, same
  // pixels, zero cost — so previews and readbacks of the Null keep working.
  //
  // T1823b (B305): a POINTSET producer's propagated row is a marker, not a picture, so a
  // watched points Null (or bypassed point node) gets a splat of its own instead, drawing
  // its producer's points (`pointsPreviewRow`). Watched means a preview sink named the wire
  // itself: the splice redirected that sink to the producer, which is why the gate reads
  // the sinks as they were asked for.
  const watchedWires = new Set(
    (explicitSinks ?? []).filter((sink) => sink.kind === "preview").map((sink) => `${sink.nodeId}\u0000${sink.portId ?? ""}`),
  );
  const aliasOutputs: ResolvedOutput[] = [];
  for (const [alias, upstream] of splice.aliases) {
    const resolved = propagated.outputs.get(outputKey(upstream.nodeId, upstream.portId));
    if (resolved === undefined) continue;
    const watched =
      watchedWires.has(`${alias.nodeId}\u0000${alias.portId}`) || watchedWires.has(`${alias.nodeId}\u0000`);
    const points =
      resolved.resourceKind === "pointset" && watched
        ? pointsetInfoByOutput.get(outputKey(upstream.nodeId, upstream.portId))
        : undefined;
    const splat = points === undefined ? undefined : pointsPreviewRow(alias.nodeId, alias.portId, points);
    aliasOutputs.push(splat ?? { ...resolved, nodeId: alias.nodeId, portId: alias.portId });
  }
  // T373: a pointset output with a synthesized preview projects as that TARGET — a row
  // the preview system can bind — replacing the marker row for the same port. Without
  // the sink the marker row stands, exactly as before.
  /*
   * T1655b: a PICTURE OF 3D DATA (a Render, Render Surface, Render Instances, Render Points)
   * says whose camera it is taken through, or that it is drawn through its own Eye and Look
   * At. The camera is read off the same kept edges `renderersByCamera` is, by renderer.
   */
  const cameraByRenderer = new Map<NodeId, NodeId>();
  for (const edge of [...topology.currentFrameEdges, ...topology.temporalEdges]) {
    const port = validated.nodes.get(edge.target.nodeId)?.definition?.inputs.find((input) => input.id === edge.target.portId);
    if (port?.type.kind === "camera") cameraByRenderer.set(edge.target.nodeId, edge.source.nodeId);
  }
  const withPictureCamera = (output: ResolvedOutput): ResolvedOutput => {
    if (output.resourceKind === "pointset") return output;
    const resolved = validated.nodes.get(output.nodeId);
    const control =
      resolved === undefined
        ? undefined
        : pictureCameraControl(resolved.definition.inputs, resolved.parameters, cameraByRenderer.get(output.nodeId));
    return control === undefined ? output : { ...output, previewCamera: control };
  };
  /**
   * §T1732b: which pictures can be looked around, by the resource they show: a renderer's own
   * row, a camera's borrowed one (T546) and a Null's alias all show the renderer's target,
   * so all three answer to the renderer's look. `picture` is its clone's target, when kept.
   */
  const lookByResource = new Map<string, NonNullable<ResolvedOutput["look"]>>();
  for (const [renderer, basis] of lookBases) {
    const definition = validated.nodes.get(renderer)?.definition;
    if (definition === undefined) continue;
    const clone = lookCloneId(renderer);
    for (const slot of outputSlots(definition)) {
      const own = propagated.outputs.get(outputKey(renderer, slot.portId));
      if (own === undefined || own.resourceKind === "pointset") continue;
      const drawn = kept.has(clone) ? propagated.outputs.get(outputKey(clone, slot.portId)) : undefined;
      lookByResource.set(own.resourceId, {
        renderer,
        basis,
        ...(drawn === undefined
          ? {}
          : { picture: { resourceId: drawn.resourceId, size: drawn.size, format: drawn.format, space: drawn.space } }),
      });
    }
  }
  const outputs = [...propagated.outputs.values()]
    .map(withPictureCamera)
    .map((output) => pointsPreviewOutputs.get(outputKey(output.nodeId, output.portId)) ?? output)
    .concat(aliasOutputs)
    // T462: scene-payload previews ADD rows — camera/light/material outputs never had
    // a materialized row to replace.
    .concat([...scenePreviewOutputs.values()])
    // §T1311b(a): a viewport is an EXTRA way of looking at one output, so it is an extra
    // row under its own port id — never a replacement, because the authored row is still
    // what export, readback and every downstream consumer mean by this output.
    .concat([...viewportOutputs.values()])
    .filter((output) => !isLookClone(output.nodeId))
    .map((output) => {
      if (output.resourceKind === "pointset") return output;
      const look = lookByResource.get(output.resourceId);
      return look === undefined ? output : { ...output, look };
    })
    .sort((a, b) => outputKey(a.nodeId, a.portId).localeCompare(outputKey(b.nodeId, b.portId)));

  // §V82: every diagnostic that names a node inside a component carries its source path.
  // §T1732b: a look clone says what its renderer says, which the renderer has said already.
  const reported = stamp(looking.clones.size === 0 ? diagnostics : diagnostics.filter((diagnostic) => !isLookClone(diagnostic.nodeId)));

  // T1176: per-entry keys and the whole-plan signature from ONE pass. The signature is
  // derived from the very keys the per-entry rows carry, so computing them separately
  // keyed every resource and every pass twice on every commit.
  const structure = planStructureKeys(read.resources, read.passes);

  return {
    compiled: {
      passes: read.passes,
      resources: read.resources,
      diagnostics: reported,
      ok: !hasError(reported),
      order: topology.order,
      pruned,
      outputs,
      feedback,
      sources: sourceRows,
      resourceSignatures: structure.resourceSignatures,
      passSignatures: structure.passSignatures,
      signature: structure.signature,
      estimatedResourceBytes,
    },
    retained: { request, graph, order: topology.order, nodes: retainedNodes, scenePayloads: sceneInfoByOutput, morphs, instances, instancePages, said, looks: looking.clones },
  };
}

/**
 * The STRUCTURAL half of a node description, as one comparable string (T1182): what it
 * declared as scratch (resources) and as pointset outputs (downstream bindings). Passes
 * are compared per pass through `passStructureKey`; scene payloads are VALUES and travel.
 */
export function descriptionStructureKey(description: CompiledNodeDescription): string {
  return JSON.stringify([
    (description as { scratch?: unknown }).scratch ?? null,
    (description as { pointsets?: unknown }).pointsets ?? null,
  ]);
}
