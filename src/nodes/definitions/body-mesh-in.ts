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
import { DEFAULT_ABSENT_AFTER_MS } from "../../devices/body-playout.ts";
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

/** T2028b: what the node shows when its person has left. The order is the pose pass's `lost` word. */
const LOST_OPTIONS = [
  { value: "hold", label: "Hold" },
  { value: "hide", label: "Hide" },
] as const;

/** The channels the Info port carries and `op('body_x').chan.<name>` reads (`devices/hmr-studio.ts` `BodyChannels`). */
export const BODY_MESH_CHANNELS: Readonly<Record<string, string>> = {
  connected: "The STREAM's, the same on every node that reads it: 1 while the socket to HMR Studio is open, else 0.",
  persons: "The STREAM's: people in the newest frame, in a slot or not.",
  tracked: "This node's SLOT (or Track Id): 1 while its person is in the newest frame. 0 means the pose is stale: the person left, the stream paused or the socket closed. It is HELD, or with Lost: Hide and a person who has left, not drawn.",
  present: "This node's SLOT (or Track Id), debounced: 1 while it has a person to draw, 0 before anyone has stood in it and once its person has been missing from every frame the stream sent for longer than Absent After. Unlike tracked it does not fall on a dropout of a few frames, and it is 1 again on the frame the picture shows the newcomer. A stream that stops holds it. A Geometry's Visible takes it (op('<name>').chan.present), so a look draws nothing for a body nobody is in.",
  trackId: "The slot's: HMR Studio's tracking id of the person it holds (the last one seen while held); -1 before anyone. Two nodes on two slots never read one id.",
  score: "The slot's: the detector's confidence in its person, 0 to 1.",
  ageMs: "The slot's: milliseconds since its person's newest sample arrived.",
  frames: "The STREAM's: mesh frames received since the node connected.",
  generation: "The slot's, so each node's chain resets on its own person. Rises by one on every discontinuity: another person (a slot takes one only when the person it holds has been gone more than three frames; another tracking id at the held pose is the same body and raises nothing), a person found again after a stall, a reconnect or more than nine frames, or farther from where they were than 3 m/s could carry them in the time they were missing (at least 40 cm: a shorter, nearer return glides across and raises nothing), a frame number that went back (a replay's loop), a change of topology or person, and every reference capture. It is the generation of the sample SHOWN, so it changes on the frame the picture does. Reset a simulation or a binding when it changes.",
  intervalMs: "The STREAM's period as this node fitted it: the cadence the arrivals are fitted to, in milliseconds (33.3 for a 30 Hz stream).",
  delayMs: "This node's playout delay in use: how far behind the presentation time the body is shown, in milliseconds (Delay, or two periods when Delay is 0).",
  playout: "This node's: what the frame shows: 1 between two samples (the normal case), 2 extrapolating past the newest because the next is late, 3 holding one sample (the stream stopped, the person left, or Interpolate is off), 0 nothing yet.",
  // T2030b: where the person stands, and where the body is drawn.
  roomX: "Where the chosen person stands in the room: the x of their hips' midpoint in HMR Studio's own floor frame, in metres (+x is right), before Recenter, Turn and Stage Point. It is the pose SHOWN, mixed between the two samples as the body is, so it moves on the frame the picture does and holds while the pose is held. 0 before anyone.",
  roomY: "The height of the chosen person's hips above HMR Studio's floor, in metres, before any placement.",
  roomZ: "The z of the chosen person's hips in HMR Studio's floor frame, in metres (minus forward), before any placement.",
  x: "Where the body is DRAWN: the x of the same hips' midpoint in the scene, after Recenter, Turn and Stage Point (with Follow it is Stage Point's x). Read by a value node (a widget, a Math), it is placed with the Stage Point of the frame before when another value node drives Stage Point; a parameter of the picture reads this frame's. 0 before anyone.",
  y: "The height the hips are drawn at: roomY plus Stage Point's y.",
  z: "The z the hips are drawn at in the scene, after Recenter, Turn and Stage Point.",
  // T2032b: where the body loses time. Measured outside the graph (devices/stream-timing.ts); 0 for a take and where nothing measures.
  arrivalMs: "TIMING, the STREAM's: the median time between one frame's arrival and the next over the last 120 arrivals, in milliseconds (33.3 for a steady 30 Hz stream). A stall is inside the interval it lengthened.",
  arrivalJitterMs: "TIMING, the STREAM's: how unevenly frames arrive: the 95th percentile of the arrival interval less its median, in milliseconds. Near 0 is steady; a few milliseconds is ordinary; tens of milliseconds is a sender or a socket that hiccups.",
  arrivalMaxMs: "TIMING, the STREAM's: the longest wait between two arrivals among the last 120, in milliseconds: the worst stall of about the last four seconds.",
  pullMs: "TIMING, the STREAM's: the median time from Loom asking for a frame to its bytes arriving, in milliseconds. HMR Studio answers with the NEXT frame, so this is mostly the wait for that frame: about one sender period while Loom keeps up, and well under it when frames are waiting for Loom.",
  decodeMs: "TIMING, the STREAM's: the median time Loom spends on an arrival, in milliseconds: reading the frame, deciding the slots, and every reading node's copy and smoothing, on the main thread.",
  skipped: "TIMING, the STREAM's: frame numbers missing between one arrival and the next, counted since the stream opened: source frames that never reached Loom. A frame number that goes back (a replay's loop) is not counted.",
  skippedPerSec: "TIMING, the STREAM's: skipped frames a second, over the last five whole seconds.",
  repeated: "TIMING, the STREAM's: arrivals that carried the same frame number as the one before, counted since the stream opened.",
  senderClock: "TIMING, the STREAM's: 1 while HMR Studio's timestamp on a frame reads within a minute of this machine's wall clock, so the two can be compared (HMR Studio on this machine, or on one whose clock is synchronised to it); 0 when it sends none or stamps with a clock of its own. transitMs and bodyAgeMs read 0 while this is 0.",
  transitMs: "TIMING, the STREAM's: AGE AT ARRIVAL: the median age of a frame when its bytes arrive, in milliseconds: the camera's capture time (HMR Studio's send or frame time when it sends no capture time, as on a replay) to arrival, so it holds the camera, HMR Studio's own work, the wait to be asked and the socket. Only while senderClock is 1; a clock offset between two machines is in it one for one.",
  transportMs: "TIMING, the STREAM's: TRANSPORT: the median time from HMR Studio writing a frame to its socket to Loom having its bytes, in milliseconds: the socket, and the page's turn to read it. Only while senderClock is 1 and HMR Studio sends its send time, else 0.",
  hmrQueueMs: "TIMING, the STREAM's: HMR QUEUE: the median time a finished frame waits in HMR Studio before it is sent, in milliseconds (its send time less its finish time, on its own clock): long when Loom asks late, near 0 when Loom is waiting for the frame. 0 when HMR Studio sends neither time.",
  heldFrames: "TIMING, this node's: frames of the stream that came without its person while it had a pose to hold, counted since it connected.",
  heldPerSec: "TIMING, this node's: those frames a second, over the last five whole seconds: 0 while its person is in every frame, the stream's rate while they are gone.",
  playedMs: "TIMING, this node's: how long before this frame's presentation the pose it shows arrived, in milliseconds: the playout delay as it was applied (about delayMs while it mixes between two samples), growing while a pose is held.",
  bodyAgeMs: "TIMING, this node's: how old the body on screen is at this frame's presentation, in milliseconds: playedMs plus the age the pose had when it arrived (transitMs for that pose). Only while senderClock is 1, else 0. It ends at the frame's presentation inside Loom: the render, an encoder and a projector come after it.",
};

export const bodyMeshInNode: NodeDefinition = {
  type: "bodyMeshIn",
  version: 1,
  title: "Body Mesh In",
  category: "input",
  description:
    `A live posed body from HMR Studio's bridge (${HMR_STUDIO_BRIDGE_URL}): one point per vertex of the person's mesh with position and normal as posed now, rest and restNormal of a captured reference pose, and the triangles riding the edge as mesh topology — the shape Mesh File In publishes for a playing clip, so a Sprinkle, a Geometry (Surface or Lines) and a kernel's lookup take it as they are. Each vertex's one-ring (its neighbours and triangles in fan order) rides with the triangles, for a Point Kernel's ringAt and a Geometry's Normals: From Triangles. Joints is a second pointset: the 70 MHR joints in order (their names are in Joints, index:name), position and rest, for a kernel to read a joint by index (lookupAt). HMR Studio sends about 30 samples a second, never in step with the picture, so the node PLAYS THE STREAM OUT like a jitter buffer: each sample is stamped where the source's steady cadence puts it (a late arrival does not move it), and a frame shows the body as it was Delay before its presentation time, mixed between the two samples that bracket that moment. The motion is as smooth as the picture's own frame rate, at any project rate, for a fixed latency of Delay (two periods, about 67 ms, by default). A late sample is extrapolated for half a period, then the newest is held; the playout channel says which. Interpolate off shows each sample as it lands. SMOOTHING (on by default) passes every joint and vertex through a speed-adaptive low-pass, the One Euro filter, on the samples' steady stamps before they are played out: HMR Studio's estimation jitter is taken out while the person holds still or moves slowly, and a fast move is hardly delayed (Min Cutoff, Beta, Speed Cutoff). Every point also carries its VELOCITY in metres per second, the smoothed stream's, mixed between the two samples as the pose is and zero while a pose is held: a kernel reads it for air, drag or a throw instead of differencing positions from frame to frame, which turns what jitter is left into flicker. A new person, a lost and found one, a reconnect or a new topology is never mixed across: the new pose shows whole. The same person (the same tracking id) missing for nine frames or fewer and found no farther from where they were than 3 m/s could carry them (at least 40 cm) is one motion: generation does not rise, and the body glides from the pose held on screen to the return, no faster than 3 m/s. A sample that comes while the pose is held because the stream fell behind is glided to the same way, and the playout's timing re-locks to the later arrivals at once. SEVERAL PEOPLE are several Body Mesh In nodes on one Address (or one Take), each the body of its own chain: they share one socket, and the stream keeps one table of SLOTS, a place for one body each. Person By Slot reads Slot k (0 is the first); the stream has as many slots as the highest Slot read plus one and asks HMR Studio for that many people. A slot follows the person it holds wherever they stand in the frame and under whatever tracking id HMR Studio sends them, so a second detection that scores above them does not take their place, and two slots never hold one person; it is free when they have been gone more than three frames, and then takes the next person who has been seen in four frames and is in no slot, lowest slot first. LOST says what a node shows when its person has left (missing from five frames in a row): Hold, the default, keeps their last pose where they stood; Hide draws no body until someone takes the slot. The tracked channel reads 0 either way. ABSENT: the present channel is 1 while the node has a person and 0 before anyone and once they have been missing longer than Absent After; a Geometry's Visible set to it draws nothing, whatever it draws (a Surface, instances, strands), for a body nobody is in. The reference is captured from the first good sample, again on Capture Reference, and after a topology change. Recenter places the body: Reference puts the hips of the reference capture on Stage Point at floor height and keeps the motion relative to it, Follow does that every sample, Off keeps HMR Studio's frame; Turn turns it about the vertical. Channels on Info and as op('<name>').chan.<channel>: connected, persons, frames (the stream's, the same on every node that reads it), tracked, present, trackId, score, ageMs, generation, intervalMs, delayMs, playout (this node's slot and playout), and the hips' midpoint of the pose shown: roomX, roomY, roomZ where the person stands in HMR Studio's floor frame (before Recenter), x, y, z where the body is drawn (after Recenter, Turn and Stage Point). TIMING, for a panel or a plot to show where the body loses time: arrivalMs, arrivalJitterMs, arrivalMaxMs, pullMs, decodeMs, skipped, skippedPerSec, repeated, senderClock, transitMs (age at arrival), transportMs, hmrQueueMs (the stream's, measured on arrival) and heldFrames, heldPerSec, playedMs, bodyAgeMs (this node's); they read 0 for a take. An XY Pad's Mark X and Mark Y take roomX and roomZ to show the person on the pad that sets Stage Point. Vertices, Triangles and Joints are measured from the stream. SOURCE: Live connects while the node is part of the picture (in the app and the headless helper; pnpm render has no socket, and Live draws nothing there). Take plays a recording of the stream (a .loomtake: Record on this node, or pnpm body:record <file> --seconds S from a terminal) at the frame clock, absTime × Take Speed + Take Offset, looped with Take Loop, every sample at the moment it arrived and through the same playout, so a take shows what the live body showed, in the app, in pnpm render, in the headless helper and in a test, and a frame of it is the same picture however it was reached. The channels follow the take as they followed the stream; generation keeps rising at each loop.`,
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
      description: "The stream's state as channels: connected, persons, tracked, present, trackId, score, ageMs, frames, generation, intervalMs, delayMs, playout, roomX, roomY, roomZ (where the person stands), x, y, z (where the body is drawn), and the timing channels (arrivalMs, arrivalJitterMs, arrivalMaxMs, pullMs, decodeMs, skipped, skippedPerSec, repeated, senderClock, transitMs, transportMs, hmrQueueMs, heldFrames, heldPerSec, playedMs, bodyAgeMs). Wire it to a Null to read or plot them.",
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
      description: "Live: HMR Studio's stream, now (the app and the headless helper). Take: a recording of that stream (Take), played at the frame clock; it renders the same in the app, pnpm render and the headless helper.",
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
        { value: "index", label: "By Slot" },
        { value: "track", label: "By Track Id" },
      ],
      description: "Which person. By Slot: the one in Slot of the stream's table, which every Body Mesh In on the same Address (or the same Take, Take Speed, Take Offset and Take Loop) shares, so two nodes on two slots show two people. A slot FOLLOWS the person it holds wherever they stand in the frame, until they have been gone more than three frames. By Track Id: the one with Track Id (HMR Studio's tracker) wherever it is in the frame, whoever the slots hold.",
    },
    personIndex: {
      type: "number",
      label: "Slot",
      default: 0,
      min: 0,
      step: 1,
      range: "floor",
      group: "Source",
      description: "The slot this node reads, from 0. The stream has as many slots as the highest Slot any node on it reads, plus one, and asks HMR Studio for that many people. A FREE slot takes a newcomer, lowest slot first: the first person in HMR Studio's frame (it orders them by the detector's score) who has been seen in four frames (a detection of one to three frames is not taken; whoever is in the first frame counts), is in no slot, and does not stand where a slot's body stands. A slot KEEPS its person while they are in the frame, wherever they come in its order, and while they are missing takes another tracking id at their pose (within 40 cm at the shoulders, hips and neck) as the same body. Gone more than three frames, the slot is free again: Lost says what the node shows meanwhile.",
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
      description: "The tracking id to follow (the trackId channel shows the current one). Absent from a frame: the pose is held; absent from five in a row, Lost decides.",
      inactiveWhen: (values) => (values["person"] === "track" ? null : "Person is By Slot."),
    },
    // T2028b: a performer of several who steps out is a state of the input, not a mode: no bank switches it.
    lost: {
      type: "enum",
      label: "Lost",
      default: "hold",
      group: "Source",
      options: [...LOST_OPTIONS],
      description: "What the node shows when its person has LEFT: missing from five frames in a row of a stream that keeps sending (the frame their slot is free; 167 ms at 30 Hz), with everything they sent played out. Hold: their last pose, where they stood. Hide: no body. Every vertex and joint sits at Stage Point, so no triangle has area and a Geometry's Surface draws nothing (one drawing Points draws them as a single point there); the body is back, whole, on the frame a person takes the slot or the Track Id returns. A shorter dropout is held and glided across under both, and a stream that STOPS (a stall, a closed socket, a take that ends without Take Loop) holds under both: nobody left. tracked reads 0 either way, and the chain behind the node still runs: for a performer who is not coming, switch their Layer or Geometry off.",
    },
    // T2034b: how long a missing person is still "here" for what draws on them (the present channel).
    absentAfter: {
      type: "number",
      label: "Absent After",
      default: DEFAULT_ABSENT_AFTER_MS / 1000,
      min: 0,
      range: "floor",
      step: 0.05,
      unit: "seconds",
      group: "Source",
      description: "How long the node's person may be MISSING before the present channel reads 0: missing from every frame of a stream that keeps sending, counted from their last sample. present is also 0 before anyone has stood in the slot, and 1 again on the frame the picture shows whoever takes it. Shorter clears a body nobody is in sooner; longer rides out a longer loss of tracking (someone crossing in front) without the look blinking. The node's own picture does not change: Lost says what the body shows meanwhile. To have a look draw nothing for an absent body, set Visible on each Geometry of the look to op('<this node>').chan.present; that covers a Surface, Lines, instances and points alike. A stream that STOPS (a stall, a closed socket, a take that ends) holds present where it was.",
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
      lost: readEnumIndex(parameters, "lost", LOST_OPTIONS, "hold"),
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
