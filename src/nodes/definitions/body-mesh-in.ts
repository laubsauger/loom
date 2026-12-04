import type { CompiledNodeDescription, NodeDefinition, PointsetAttributeRef } from "../../domain/types/node-definition.ts";
import type { DispatchPassDescriptor } from "../../runtime/backend/plan.ts";
import { scratchResourceId } from "../../compiler/resources.ts";
import { packAttributes, type PackedLayout } from "../../points/packing.ts";
import { formatTopology } from "../../points/topology.ts";
import {
  BODY_JOINT_ATTRIBUTES,
  BODY_POINT_ATTRIBUTES,
  BODY_SELECTOR_BYTES,
  bodyAdjacencyWords,
  bodySampleWords,
  bodySourceIdsFor,
} from "../../points/body-stream.ts";
// The address default and the bridge's name are constants of the protocol module, which
// holds no socket and no clock (§V11 stays untroubled).
import { HMR_STUDIO_BRIDGE_URL } from "../../devices/hmr-studio-protocol.ts";
import { DEFAULT_SMOOTHING } from "../../devices/body-smoothing.ts";
import { BODY_NORMALS_WGSL, BODY_POSE_WGSL } from "../shaders/body-mesh.wgsl.ts";
import { VALUE_PORT } from "./common-ports.ts";
import { readCompileInputs } from "./compile-context.ts";
import { DEGREES_TO_RADIANS, readEnumIndex, readNumber, readVector } from "./parameter-readers.ts";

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
 * and its app half (`app/use-body-mesh-sources.ts`). They fill six fed buffers
 * (`points/body-stream.ts`, §V1025) and publish the channels. T1922b: which two samples a
 * frame shows, and how far between them, is the playout buffer's decision
 * (`devices/body-playout.ts`), made outside the graph for the frame's presentation time and
 * handed over in a selector. This definition is a pure function of its parameters and those
 * buffers: two dispatches, and no time reaches it at all (§V44).
 *
 * ## Sizes are facts the stream measured
 *
 * As Mesh File In's: Vertices, Triangles and Joints are compile-time parameters the app writes
 * through the bus when the stream is first read (and again if it changes). Until then the node
 * is a one-vertex stand-in that draws nothing, and every consumer keeps compiling.
 */

const SLOT0_KEY = "bodySlot0";
const SLOT1_KEY = "bodySlot1";
const SELECTOR_KEY = "bodySelector";
const REFERENCE_KEY = "bodyReference";
const INDICES_KEY = "bodyIndices";
const ADJACENCY_KEY = "bodyAdjacency";
const POINTS_KEY = "bodyPoints";
const JOINTS_KEY = "bodyJoints";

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
  generation: "Rises by one on every discontinuity: another person (By Index takes one only when the person shown has been gone more than three frames; another tracking id at the held pose is the same body and raises nothing), a person found again after a stall, a reconnect or more than nine frames, or farther from where they were than 3 m/s could carry them in the time they were missing (at least 40 cm: a shorter, nearer return glides across and raises nothing), a frame number that went back (a replay's loop), a change of topology or person, and every reference capture. It is the generation of the sample SHOWN, so it changes on the frame the picture does. Reset a simulation or a binding when it changes.",
  intervalMs: "The source's period: the cadence the arrivals are fitted to, in milliseconds (33.3 for a 30 Hz stream).",
  delayMs: "The playout delay in use: how far behind the presentation time the body is shown, in milliseconds (Delay, or two periods when Delay is 0).",
  playout: "What the frame shows: 1 between two samples (the normal case), 2 extrapolating past the newest because the next is late, 3 holding one sample (the stream stopped, the person left, or Interpolate is off), 0 nothing yet.",
  // T2030b: where the person stands, and where the body is drawn.
  roomX: "Where the chosen person stands in the room: the x of their hips' midpoint in HMR Studio's own floor frame, in metres (+x is right), before Recenter, Turn and Stage Point. It is the pose SHOWN, mixed between the two samples as the body is, so it moves on the frame the picture does and holds while the pose is held. 0 before anyone.",
  roomY: "The height of the chosen person's hips above HMR Studio's floor, in metres, before any placement.",
  roomZ: "The z of the chosen person's hips in HMR Studio's floor frame, in metres (minus forward), before any placement.",
  x: "Where the body is DRAWN: the x of the same hips' midpoint in the scene, after Recenter, Turn and Stage Point (with Follow it is Stage Point's x). Read by a value node (a widget, a Math), it is placed with the Stage Point of the frame before when another value node drives Stage Point; a parameter of the picture reads this frame's. 0 before anyone.",
  y: "The height the hips are drawn at: roomY plus Stage Point's y.",
  z: "The z the hips are drawn at in the scene, after Recenter, Turn and Stage Point.",
};

export const bodyMeshInNode: NodeDefinition = {
  type: "bodyMeshIn",
  version: 1,
  title: "Body Mesh In",
  category: "input",
  description:
    `A live posed body from HMR Studio's bridge (${HMR_STUDIO_BRIDGE_URL}): one point per vertex of the person's mesh with position and normal as posed now, rest and restNormal of a captured reference pose, and the triangles riding the edge as mesh topology — the shape Mesh File In publishes for a playing clip, so a Sprinkle, a Geometry (Surface or Lines) and a kernel's lookup take it as they are. Each vertex's one-ring (its neighbours and triangles in fan order) rides with the triangles, for a Point Kernel's ringAt and a Geometry's Normals: From Triangles. Joints is a second pointset: the 70 MHR joints in order (their names are in Joints, index:name), position and rest, for a kernel to read a joint by index (lookupAt). HMR Studio sends about 30 samples a second, never in step with the picture, so the node PLAYS THE STREAM OUT like a jitter buffer: each sample is stamped where the source's steady cadence puts it (a late arrival does not move it), and a frame shows the body as it was Delay before its presentation time, mixed between the two samples that bracket that moment. The motion is as smooth as the picture's own frame rate, at any project rate, for a fixed latency of Delay (two periods, about 67 ms, by default). A late sample is extrapolated for half a period, then the newest is held; the playout channel says which. Interpolate off shows each sample as it lands. SMOOTHING (on by default) passes every joint and vertex through a speed-adaptive low-pass, the One Euro filter, on the samples' steady stamps before they are played out: HMR Studio's estimation jitter is taken out while the person holds still or moves slowly, and a fast move is hardly delayed (Min Cutoff, Beta, Speed Cutoff). Every point also carries its VELOCITY in metres per second, the smoothed stream's, mixed between the two samples as the pose is and zero while a pose is held: a kernel reads it for air, drag or a throw instead of differencing positions from frame to frame, which turns what jitter is left into flicker. A new person, a lost and found one, a reconnect or a new topology is never mixed across: the new pose shows whole. The same person (the same tracking id) missing for nine frames or fewer and found no farther from where they were than 3 m/s could carry them (at least 40 cm) is one motion: generation does not rise, and the body glides from the pose held on screen to the return, no faster than 3 m/s. A sample that comes while the pose is held because the stream fell behind is glided to the same way, and the playout's timing re-locks to the later arrivals at once. Person By Index follows the person it shows wherever they stand in the frame, so a second detection that scores above them does not take their place; it picks again only when they have been gone more than three frames, and then only among people seen in four frames. Nobody tracked: the last pose is held and the tracked channel reads 0. The reference is captured from the first good sample, again on Capture Reference, and after a topology change. Recenter places the body: Reference puts the hips of the reference capture on Stage Point at floor height and keeps the motion relative to it, Follow does that every sample, Off keeps HMR Studio's frame; Turn turns it about the vertical. Channels on Info and as op('<name>').chan.<channel>: connected, persons, tracked, trackId, score, ageMs, frames, generation, intervalMs, delayMs, playout, and the hips' midpoint of the pose shown: roomX, roomY, roomZ where the person stands in HMR Studio's floor frame (before Recenter), x, y, z where the body is drawn (after Recenter, Turn and Stage Point). An XY Pad's Mark X and Mark Y take roomX and roomZ to show the person on the pad that sets Stage Point. Vertices, Triangles and Joints are measured from the stream. SOURCE: Live connects while the node is part of the picture (in the app; the headless helper and pnpm render have no socket, and Live draws nothing there). Take plays a recording of the stream (a .loomtake: Record on this node, or pnpm body:record <file> --seconds S from a terminal) at the frame clock, absTime × Take Speed + Take Offset, looped with Take Loop, every sample at the moment it arrived and through the same playout, so a take shows what the live body showed, in the app, in pnpm render, in the headless helper and in a test, and a frame of it is the same picture however it was reached. The channels follow the take as they followed the stream; generation keeps rising at each loop.`,
  tags: ["body", "mesh", "live", "hmr", "pose", "skeleton", "joints", "tracking", "points", "person", "mocap"],
  inputs: [],
  outputs: [
    {
      id: "out",
      label: "Out",
      type: { kind: "pointset", requires: [{ name: "position", type: "vec3f" }, { name: "normal", type: "vec3f" }] },
      description: "One point per vertex: position, normal (posed, this frame), rest, restNormal (the reference capture), velocity (m/s, of the smoothed stream; zero while a pose is held); the triangles ride the edge.",
    },
    {
      id: "joints",
      label: "Joints",
      type: { kind: "pointset", requires: [{ name: "position", type: "vec3f" }] },
      description: "One point per joint in MHR order (names in Joints): position (posed, gliding with the mesh), rest (the reference capture) and velocity (m/s).",
    },
    {
      id: "info",
      label: "Info",
      type: VALUE_PORT,
      description: "The stream's state as channels: connected, persons, tracked, trackId, score, ageMs, frames, generation, intervalMs, delayMs, playout, roomX, roomY, roomZ (where the person stands), x, y, z (where the body is drawn). Wire it to a Null to read or plot them.",
    },
  ],
  measuredValueOutput: { port: "info", channels: BODY_MESH_CHANNELS },
  parameters: {
    source: {
      type: "enum",
      label: "Source",
      default: "live",
      group: "Source",
      options: [
        { value: "live", label: "Live" },
        { value: "take", label: "Take" },
      ],
      description: "Live: HMR Studio's stream, now (the app only). Take: a recording of that stream (Take), played at the frame clock; it renders the same in the app, pnpm render and the headless helper.",
    },
    url: {
      type: "string",
      label: "Address",
      default: HMR_STUDIO_BRIDGE_URL,
      group: "Source",
      description: "HMR Studio's bridge. The app connects while this node is part of the picture and dials again every second after the connection closes.",
      inactiveWhen: (values) => (values["source"] === "take" ? "Source is Take." : null),
    },
    take: {
      type: "asset",
      label: "Take",
      kind: "binary",
      group: "Source",
      description: "A recording of HMR Studio's stream (.loomtake), under public/media or beside the project: every frame with the time it arrived, the people in it, and the camera picture when recorded with one. Record makes one here; pnpm body:record makes one from a terminal.",
      inactiveWhen: (values) => (values["source"] === "take" ? null : "Source is Live."),
    },
    takeSpeed: {
      type: "number",
      label: "Take Speed",
      default: 1,
      group: "Source",
      description: "Seconds of take per second of the frame clock (absTime).",
      inactiveWhen: (values) => (values["source"] === "take" ? null : "Source is Live."),
    },
    takeOffset: {
      type: "number",
      label: "Take Offset",
      default: 0,
      unit: "seconds",
      group: "Source",
      description: "Take time at absTime 0.",
      inactiveWhen: (values) => (values["source"] === "take" ? null : "Source is Live."),
    },
    takeLoop: {
      type: "boolean",
      label: "Take Loop",
      default: true,
      group: "Source",
      description: "Play the take again from its start when it ends (the generation channel rises at the loop); off holds its last pose.",
      inactiveWhen: (values) => (values["source"] === "take" ? null : "Source is Live."),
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
      description: "Which person: By Index picks the one at Person Index and then FOLLOWS them (their tracking id) wherever they stand in the frame, until they have been gone more than three frames; By Track Id shows the one with Track Id (HMR Studio's tracker) wherever it is in the frame.",
    },
    personIndex: {
      type: "number",
      label: "Person Index",
      default: 0,
      min: 0,
      step: 1,
      range: "floor",
      group: "Source",
      description: "0 is the first person in HMR Studio's frame (it orders them by the detector's score), 1 the second, counting only people seen in four frames (a detection of one to three frames is not taken; whoever is in the first frame the node sees counts). Asked when nobody is followed: once a person is shown, the node keeps them while they are in the frame, at any index, and while they are missing another tracking id at their pose (within 40 cm) is taken as the same body. When they have been gone more than three frames, the index picks again.",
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
      description: "Takes the chosen person's next sample as the reference (rest, restNormal, the joints' rest) and raises generation. The first good sample is taken without asking. In a take it holds until the take loops.",
    },
    record: {
      type: "pulse",
      label: "Record",
      group: "Record",
      fires: "bodyMesh.record",
      input: { nodeIds: ["$node"] },
      description: "Records Record Seconds of the live stream, every person in every frame with the camera picture, and saves it as a .loomtake (the browser's download). Put the file under public/media and set Source to Take to play it.",
      inactiveWhen: (values) => (values["source"] === "take" ? "Source is Take: Record records the live stream." : null),
    },
    recordSeconds: {
      type: "number",
      label: "Record Seconds",
      default: 20,
      min: 0.1,
      range: "floor",
      unit: "seconds",
      group: "Record",
      description: "How long Record records.",
      inactiveWhen: (values) => (values["source"] === "take" ? "Source is Take: Record records the live stream." : null),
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
      min: -360,
      max: 360,
      range: "cyclic",
      unit: "degrees",
      group: "Placement",
      description: "Turns the body about the vertical through Stage Point, after recentering. 90 turns +X toward -Z.",
    },
    interpolate: {
      type: "boolean",
      label: "Interpolate",
      default: true,
      group: "Timing",
      description: "On: the stream is played out Delay behind each frame's presentation time, mixed between the two samples around that moment, so the motion is smooth at any frame rate. Off: each frame shows the newest sample as it landed (lowest latency, a staircase at the stream's rate).",
    },
    delay: {
      type: "number",
      label: "Delay",
      default: 0,
      min: 0,
      range: "floor",
      step: 0.001,
      unit: "seconds",
      group: "Timing",
      description: "How far behind each frame's presentation time the body is shown, in seconds. 0 (the default) is two periods of the measured cadence (delayMs reports it, about 0.067 s at 30 Hz): one to mix between, one of room for a sample that comes late. Lower is more immediate and extrapolates or holds more often (the playout channel); higher rides out a burstier stream.",
      inactiveWhen: (values) => (values["interpolate"] === false ? "Interpolate is off: each frame shows the newest sample." : null),
    },
    // T1996b: the One Euro filter (devices/body-smoothing.ts) each sample passes through.
    smoothing: {
      type: "boolean",
      label: "Smoothing",
      default: true,
      group: "Smoothing",
      description:
        "On: every joint and vertex passes through a speed-adaptive low-pass (the One Euro filter) before it is played out: steady while the person holds still, hardly delayed while they move fast (about 13 ms behind a point moving faster than 1 m/s with the defaults). It takes out HMR Studio's estimation jitter, which a look that reads the body's velocity (air, drag, a throw) turns into flicker. Off: the samples as they came.",
    },
    minCutoff: {
      type: "number",
      label: "Min Cutoff",
      default: DEFAULT_SMOOTHING.minCutoff,
      min: 0.01,
      range: "floor",
      unit: "hz",
      group: "Smoothing",
      description: "The cutoff of a point at rest. Lower holds a still body steadier and lags a slow move more.",
      inactiveWhen: (values) => (values["smoothing"] === false ? "Smoothing is off." : null),
    },
    beta: {
      type: "number",
      label: "Beta",
      default: DEFAULT_SMOOTHING.beta,
      min: 0,
      range: "floor",
      group: "Smoothing",
      description: "How much the cutoff rises with a point's speed, in Hz per metre a second. Higher lags a fast move less and lets more jitter through it.",
      inactiveWhen: (values) => (values["smoothing"] === false ? "Smoothing is off." : null),
    },
    dCutoff: {
      type: "number",
      label: "Speed Cutoff",
      default: DEFAULT_SMOOTHING.dCutoff,
      min: 0.01,
      range: "floor",
      unit: "hz",
      group: "Smoothing",
      description: "The cutoff of the speed estimate the cutoff follows. Higher follows the start of a move sooner and reads jitter as speed more.",
      inactiveWhen: (values) => (values["smoothing"] === false ? "Smoothing is off." : null),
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
      pointX: point[0] as number,
      pointY: point[1] as number,
      pointZ: point[2] as number,
      turnCos: Math.cos(turn),
      turnSin: Math.sin(turn),
      positionAt: vec4At(points, "position"),
      restAt: vec4At(points, "rest"),
      jointRestAt: vec4At(jointLayout, "rest"),
      velocityAt: vec4At(points, "velocity"),
      jointVelocityAt: vec4At(jointLayout, "velocity"),
    };
    const passes: DispatchPassDescriptor[] = [
      {
        kind: "dispatch",
        id: `${nodeId}:pose`,
        shader: BODY_POSE_WGSL,
        entryPoint: "main",
        workgroups: [Math.ceil((vertices + joints) / 64), 1, 1],
        buffers: [
          { binding: "slot0", resourceId: id(SLOT0_KEY) },
          { binding: "slot1", resourceId: id(SLOT1_KEY) },
          { binding: "selector", resourceId: id(SELECTOR_KEY) },
          { binding: "reference", resourceId: id(REFERENCE_KEY) },
          { binding: "points", resourceId: id(POINTS_KEY) },
          { binding: "joints", resourceId: id(JOINTS_KEY) },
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
        { kind: "buffer", key: SLOT0_KEY, stride: 4, capacity: bodySampleWords(vertices, joints), sourceId: sources.slot0 },
        { kind: "buffer", key: SLOT1_KEY, stride: 4, capacity: bodySampleWords(vertices, joints), sourceId: sources.slot1 },
        { kind: "buffer", key: SELECTOR_KEY, stride: 4, capacity: BODY_SELECTOR_BYTES / 4, sourceId: sources.selector },
        { kind: "buffer", key: REFERENCE_KEY, stride: 4, capacity: bodySampleWords(vertices, joints), sourceId: sources.reference },
        { kind: "buffer", key: INDICES_KEY, stride: 4, capacity: triangles * 3, sourceId: sources.indices },
        { kind: "buffer", key: ADJACENCY_KEY, stride: 4, capacity: bodyAdjacencyWords(vertices, triangles), sourceId: sources.adjacency },
        { kind: "buffer", key: POINTS_KEY, stride: 4, capacity: points.bytes / 4 },
        { kind: "buffer", key: JOINTS_KEY, stride: 4, capacity: jointLayout.bytes / 4 },
      ],
      pointsets: {
        out: {
          // A plain buffer this node writes each frame: its one half is "read" (Mesh File In's word for it).
          pairs: pairsOf(points, id(POINTS_KEY)),
          capacity: vertices,
          /* T1930b: the adjacency feed IS the one-ring table, so the claim names it as the ring. */
          topology: formatTopology({ kind: "mesh", triangles, indexBuffer: id(INDICES_KEY), ring: sources.adjacency }),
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
export const BODY_MESH_KEYS = { points: POINTS_KEY, joints: JOINTS_KEY } as const;
