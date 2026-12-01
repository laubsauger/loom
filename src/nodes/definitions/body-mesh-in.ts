import type { CompiledNodeDescription, NodeDefinition, PointsetAttributeRef } from "../../domain/types/node-definition.ts";
import type { DispatchPassDescriptor } from "../../runtime/backend/plan.ts";
import { scratchResourceId } from "../../compiler/resources.ts";
import { packAttributes, type PackedLayout } from "../../points/packing.ts";
import { formatTopology } from "../../points/topology.ts";
import {
  BODY_JOINT_ATTRIBUTES,
  BODY_POINT_ATTRIBUTES,
  bodyAdjacencyWords,
  bodySampleWords,
  bodySourceIdsFor,
} from "../../points/body-stream.ts";
// The address default and the bridge's name are constants of the protocol module, which
// holds no socket and no clock (§V11 stays untroubled).
import { HMR_STUDIO_BRIDGE_URL } from "../../devices/hmr-studio-protocol.ts";
import { BODY_ADVANCE_WGSL, BODY_NORMALS_WGSL, BODY_POSE_WGSL } from "../shaders/body-mesh.wgsl.ts";
import { VALUE_PORT } from "./common-ports.ts";
import { readCompileInputs } from "./compile-context.ts";
import { DEGREES_TO_RADIANS, readEnumIndex, readFlag, readNumber, readVector } from "./parameter-readers.ts";

/**
 * T1891b — BODY MESH IN: a posed body from HMR Studio, live, as a pointset. Design and the
 * TouchDesigner/Notch comparison: `docs/live-body-mesh-design-2026-12-01.md`.
 *
 * The boundary the owner agreed (`projects/pom-pom-mirror/HMR-BOUNDARY.md`): HMR Studio sends
 * posed vertices and joints; Loom grooms. This node decodes no rig. It publishes the shape
 * Mesh File In publishes for a playing clip — `position` and `normal` this frame, `rest` and
 * `restNormal` of a reference pose, the triangles riding the edge as a `mesh:` claim — so a
 * Sprinkle, a Geometry Surface or Lines and a kernel's lookup take it unchanged.
 *
 * ## No socket here
 *
 * The socket, the pull loop and the clock that times arrivals live in `devices/hmr-studio.ts`
 * and its app half (`app/use-body-mesh-sources.ts`). They fill four fed buffers
 * (`points/body-stream.ts`, §V1025) and publish the channels. This definition is a pure
 * function of its parameters: three dispatches that read those buffers and the frame's
 * absolute clock, which is the only time that reaches it (§V44).
 *
 * ## Sizes are facts the stream measured
 *
 * As Mesh File In's: Vertices, Triangles and Joints are compile-time parameters the app writes
 * through the bus when the stream is first read (and again if it changes). Until then the node
 * is a one-vertex stand-in that draws nothing, and every consumer keeps compiling.
 */

const SAMPLE_KEY = "bodySample";
const REFERENCE_KEY = "bodyReference";
const INDICES_KEY = "bodyIndices";
const ADJACENCY_KEY = "bodyAdjacency";
const POINTS_KEY = "bodyPoints";
const JOINTS_KEY = "bodyJoints";
const LATCHED_KEY = "bodyLatched";
const STATE_KEY = "bodyState";
/** seq seen, motion seen, glide start (f32 bits), one spare. */
const STATE_WORDS = 4;

const MEASURED = "Measured from the stream: the app writes it when HMR Studio is first read.";

const RECENTER_OPTIONS = [
  { value: "off", label: "Off" },
  { value: "reference", label: "Reference" },
  { value: "follow", label: "Follow" },
] as const;

/** The channels the Info port carries and `op('body_x').chan.<name>` reads (`devices/hmr-studio.ts` `BodyChannels`). */
export const BODY_MESH_CHANNELS: Readonly<Record<string, string>> = {
  connected: "1 while the socket to HMR Studio is open, else 0.",
  persons: "People in the newest frame.",
  tracked: "1 while the chosen person is in the newest frame. 0 means the shown pose is HELD (stale): the person left, the stream paused or the socket closed.",
  trackId: "HMR Studio's tracking id of the chosen person (the last one seen while held); -1 before anyone.",
  score: "The detector's confidence in the chosen person, 0 to 1.",
  ageMs: "Milliseconds since the chosen person's newest sample arrived.",
  frames: "Mesh frames received since the node connected.",
  generation: "Rises by one on every discontinuity: a new track, a person lost and found, a reconnect, a change of topology or person, and every reference capture. Reset a simulation or a binding when it changes.",
  intervalMs: "The glide time: the median of the last 15 intervals between samples, in milliseconds.",
};

export const bodyMeshInNode: NodeDefinition = {
  type: "bodyMeshIn",
  version: 1,
  title: "Body Mesh In",
  category: "input",
  description:
    `A live posed body from HMR Studio's bridge (${HMR_STUDIO_BRIDGE_URL}): one point per vertex of the person's mesh with position and normal as posed now, rest and restNormal of a captured reference pose, and the triangles riding the edge as mesh topology — the shape Mesh File In publishes for a playing clip, so a Sprinkle, a Geometry (Surface or Lines) and a kernel's lookup take it as they are. Joints is a second pointset: the 70 MHR joints in order (their names are in Joints, index:name), position and rest, for a kernel to read a joint by index (lookupAt). HMR Studio sends about 30 samples a second and the picture runs at 60, so each sample is reached by a GLIDE from the pose shown when it arrived, over the measured interval: no staircase, about one interval of added latency (35 ms on the replay); Interpolate off shows each sample as it lands. A new person, a lost and found one, a reconnect or a new topology snaps instead. Nobody tracked: the last pose is held and the tracked channel reads 0. The reference is captured from the first good sample, again on Capture Reference, and after a topology change. Recenter places the body: Reference puts the hips of the reference capture on Stage Point at floor height and keeps the motion relative to it, Follow does that every sample, Off keeps HMR Studio's frame; Turn turns it about the vertical. Channels on Info and as op('<name>').chan.<channel>: connected, persons, tracked, trackId, score, ageMs, frames, generation, intervalMs. Vertices, Triangles and Joints are measured from the stream. LIVE ONLY: the app connects while the node is part of the picture; a headless or offline render has no stream and draws nothing.`,
  tags: ["body", "mesh", "live", "hmr", "pose", "skeleton", "joints", "tracking", "points", "person", "mocap"],
  inputs: [],
  outputs: [
    {
      id: "out",
      label: "Out",
      type: { kind: "pointset", requires: [{ name: "position", type: "vec3f" }, { name: "normal", type: "vec3f" }] },
      description: "One point per vertex: position, normal (posed, this frame), rest, restNormal (the reference capture); the triangles ride the edge.",
    },
    {
      id: "joints",
      label: "Joints",
      type: { kind: "pointset", requires: [{ name: "position", type: "vec3f" }] },
      description: "One point per joint in MHR order (names in Joints): position (posed, gliding with the mesh) and rest (the reference capture).",
    },
    {
      id: "info",
      label: "Info",
      type: VALUE_PORT,
      description: "The stream's state as channels: connected, persons, tracked, trackId, score, ageMs, frames, generation, intervalMs. Wire it to a Null to read or plot them.",
    },
  ],
  measuredValueOutput: { port: "info", channels: BODY_MESH_CHANNELS },
  parameters: {
    url: {
      type: "string",
      label: "Address",
      default: HMR_STUDIO_BRIDGE_URL,
      group: "Source",
      description: "HMR Studio's bridge. The app connects while this node is part of the picture and dials again every second after the connection closes.",
    },
    person: {
      type: "enum",
      label: "Person",
      default: "index",
      group: "Source",
      options: [
        { value: "index", label: "By Index" },
        { value: "track", label: "By Track Id" },
      ],
      description: "Which person: the one at Person Index in each frame, or the one with Track Id (HMR Studio's tracker) wherever it is in the frame.",
    },
    personIndex: {
      type: "number",
      label: "Person Index",
      default: 0,
      min: 0,
      step: 1,
      range: "floor",
      group: "Source",
      description: "0 is the first person in HMR Studio's frame, 1 the second.",
      inactiveWhen: (values) => (values["person"] === "track" ? "Person is By Track Id." : null),
    },
    trackId: {
      type: "number",
      label: "Track Id",
      default: 1,
      min: 0,
      step: 1,
      range: "floor",
      group: "Source",
      description: "The tracking id to follow (the trackId channel shows the current one). Absent from a frame: the pose is held.",
      inactiveWhen: (values) => (values["person"] === "track" ? null : "Person is By Index."),
    },
    captureReference: {
      type: "pulse",
      label: "Capture Reference",
      group: "Source",
      fires: "bodyMesh.captureReference",
      input: { nodeIds: ["$node"] },
      description: "Takes the chosen person's next sample as the reference (rest, restNormal, the joints' rest) and raises generation. The first good sample is taken without asking.",
    },
    recenter: {
      type: "enum",
      label: "Recenter",
      default: "reference",
      group: "Placement",
      options: [...RECENTER_OPTIONS],
      description: "Reference: the hips' midpoint of the reference capture lands on Stage Point at floor height, and the body moves from there as the person moves. Follow: every sample's hips land there (the body stays on its mark). Off: HMR Studio's own frame (right, up, minus forward; floor at y = 0).",
    },
    stagePoint: {
      type: "vector",
      size: 3,
      label: "Stage Point",
      default: [0, 0, 0],
      group: "Placement",
      description: "Where the body stands, in scene units (metres). With Recenter Off it is an offset.",
    },
    turn: {
      type: "number",
      label: "Turn",
      default: 0,
      unit: "degrees",
      group: "Placement",
      description: "Turns the body about the vertical through Stage Point, after recentering. 90 turns +X toward -Z.",
    },
    interpolate: {
      type: "boolean",
      label: "Interpolate",
      default: true,
      group: "Timing",
      description: "On: each sample is reached by a glide from the pose shown when it arrived, over the measured interval (intervalMs), so motion has no 30 Hz staircase; it costs about one interval of latency. Off: each sample is shown the frame it lands.",
    },
    vertices: { type: "number", label: "Vertices", default: 0, min: 0, step: 1, range: "floor", group: "Stream", compileTime: true, inactiveWhen: () => MEASURED },
    triangles: { type: "number", label: "Triangles", default: 0, min: 0, step: 1, range: "floor", group: "Stream", compileTime: true, inactiveWhen: () => MEASURED },
    joints: {
      type: "string",
      label: "Joints",
      default: "",
      group: "Stream",
      compileTime: true,
      description: "The joint table, index:name, in the order the Joints output carries them (MHR70 for InstantHMR).",
      inactiveWhen: () => MEASURED,
    },
  },
  compile(context): CompiledNodeDescription {
    const { nodeId, parameters } = readCompileInputs(context as Parameters<typeof readCompileInputs>[0]);
    const measuredVertices = Math.max(0, Math.round(readNumber(parameters, "vertices", 0)));
    const measuredTriangles = Math.max(0, Math.round(readNumber(parameters, "triangles", 0)));
    const jointTable = typeof parameters["joints"] === "string" ? parameters["joints"].trim() : "";
    const measuredJoints = jointTable === "" ? 0 : jointTable.split(/\s+/).length;
    /* Nothing measured yet is a NORMAL state (Mesh File In's): a one-point stand-in that
       draws nothing, so the graph downstream compiles before the stream has been read. */
    const empty = measuredVertices === 0 || measuredTriangles === 0 || measuredJoints === 0;
    const vertices = empty ? 1 : measuredVertices;
    const triangles = empty ? 1 : measuredTriangles;
    const joints = empty ? 1 : measuredJoints;

    const points = packAttributes(BODY_POINT_ATTRIBUTES, vertices);
    const jointLayout = packAttributes(BODY_JOINT_ATTRIBUTES, joints);
    if (!points.ok || !jointLayout.ok) {
      return {
        passes: [],
        diagnostics: [...(points.ok ? [] : points.errors), ...(jointLayout.ok ? [] : jointLayout.errors)].map((error) => ({
          severity: "error" as const,
          code: "node.body.size",
          message: `Node "${nodeId}": ${error}`,
          nodeId,
        })),
      };
    }
    const sources = bodySourceIdsFor(nodeId);
    const id = (key: string): string => scratchResourceId(nodeId, key);
    const vec4At = (layout: PackedLayout, name: string): number => (layout.byName.get(name)?.offset ?? 0) / 16;
    const turn = readNumber(parameters, "turn", 0) * DEGREES_TO_RADIANS;
    const point = readVector(parameters, "stagePoint", [0, 0, 0]);
    const poseUniforms = {
      vertices,
      joints,
      recenter: readEnumIndex(parameters, "recenter", RECENTER_OPTIONS, "reference"),
      interpolate: readFlag(parameters, "interpolate", true),
      pointX: point[0] as number,
      pointY: point[1] as number,
      pointZ: point[2] as number,
      turnCos: Math.cos(turn),
      turnSin: Math.sin(turn),
      positionAt: vec4At(points, "position"),
      restAt: vec4At(points, "rest"),
      jointRestAt: vec4At(jointLayout, "rest"),
      // Declared so the backend writes the absolute clock here every frame (T489).
      absTimeSeconds: 0,
    };
    const passes: DispatchPassDescriptor[] = [
      {
        kind: "dispatch",
        id: `${nodeId}:pose`,
        shader: BODY_POSE_WGSL,
        entryPoint: "main",
        workgroups: [Math.ceil((vertices + joints) / 64), 1, 1],
        buffers: [
          { binding: "sample", resourceId: id(SAMPLE_KEY) },
          { binding: "reference", resourceId: id(REFERENCE_KEY) },
          { binding: "state", resourceId: id(STATE_KEY) },
          { binding: "latched", resourceId: id(LATCHED_KEY) },
          { binding: "points", resourceId: id(POINTS_KEY) },
          { binding: "joints", resourceId: id(JOINTS_KEY) },
        ],
        uniforms: poseUniforms,
        uniformBinding: "params",
        nodeId,
      },
      {
        kind: "dispatch",
        id: `${nodeId}:advance`,
        shader: BODY_ADVANCE_WGSL,
        entryPoint: "main",
        workgroups: [1, 1, 1],
        buffers: [
          { binding: "sample", resourceId: id(SAMPLE_KEY) },
          { binding: "state", resourceId: id(STATE_KEY) },
        ],
        uniforms: poseUniforms,
        uniformBinding: "params",
        nodeId,
      },
      {
        kind: "dispatch",
        id: `${nodeId}:normals`,
        shader: BODY_NORMALS_WGSL,
        entryPoint: "main",
        workgroups: [Math.ceil(vertices / 64), 1, 1],
        buffers: [
          { binding: "indices", resourceId: id(INDICES_KEY) },
          { binding: "adjacency", resourceId: id(ADJACENCY_KEY) },
          { binding: "points", resourceId: id(POINTS_KEY) },
        ],
        uniforms: {
          vertices,
          positionAt: vec4At(points, "position"),
          normalAt: vec4At(points, "normal"),
          restAt: vec4At(points, "rest"),
          restNormalAt: vec4At(points, "restNormal"),
        },
        uniformBinding: "params",
        nodeId,
      },
    ];
    const pairsOf = (layout: PackedLayout, buffer: string): Record<string, PointsetAttributeRef> =>
      Object.fromEntries(
        layout.regions.map((region) => [region.name, { buffer, half: "read" as const, offset: region.offset, bytes: region.bytes, type: region.type }]),
      );
    return {
      passes,
      scratch: [
        { kind: "buffer", key: SAMPLE_KEY, stride: 4, capacity: bodySampleWords(vertices, joints), sourceId: sources.sample },
        { kind: "buffer", key: REFERENCE_KEY, stride: 4, capacity: bodySampleWords(vertices, joints), sourceId: sources.reference },
        { kind: "buffer", key: INDICES_KEY, stride: 4, capacity: triangles * 3, sourceId: sources.indices },
        { kind: "buffer", key: ADJACENCY_KEY, stride: 4, capacity: bodyAdjacencyWords(vertices, triangles), sourceId: sources.adjacency },
        { kind: "buffer", key: POINTS_KEY, stride: 4, capacity: points.bytes / 4 },
        { kind: "buffer", key: JOINTS_KEY, stride: 4, capacity: jointLayout.bytes / 4 },
        { kind: "buffer", key: LATCHED_KEY, stride: 16, capacity: vertices + joints },
        { kind: "buffer", key: STATE_KEY, stride: 4, capacity: STATE_WORDS },
      ],
      pointsets: {
        out: {
          // A plain buffer this node writes each frame: its one half is "read" (Mesh File In's word for it).
          pairs: pairsOf(points, id(POINTS_KEY)),
          capacity: vertices,
          topology: formatTopology({ kind: "mesh", triangles, indexBuffer: id(INDICES_KEY) }),
        },
        joints: {
          pairs: pairsOf(jointLayout, id(JOINTS_KEY)),
          capacity: joints,
          topology: formatTopology({ kind: "points" }),
        },
      },
    };
  },
};

/** The scratch keys a test reads back. */
export const BODY_MESH_KEYS = { points: POINTS_KEY, joints: JOINTS_KEY, state: STATE_KEY, latched: LATCHED_KEY } as const;
