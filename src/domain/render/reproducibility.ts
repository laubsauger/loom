import type { GraphDocument } from "../types/graph.ts";
import type { NodeId } from "../types/ids.ts";
import type { RuntimeDiagnostic } from "../types/diagnostics.ts";
import type { NodeRegistryView } from "../../nodes/registry/registry.ts";
import { freeRunMediaNodes } from "../media/transport.ts";

/**
 * §V329 AS A PROPERTY OVER THE WHOLE CATALOGUE (T645), not as a note about one node.
 *
 * §V329 has been on the record since the ML program was first sketched — "an async result
 * in a per-frame graph must expose its staleness, and an offline/seek render must not
 * depend on wall-clock arrival; same project, two renders, two outputs is not acceptable,
 * so block, or declare non-reproducible loudly." It had ZERO implementation sites: a grep
 * found it in two comments and in nothing that runs. Meanwhile two nodes that already ship
 * violate it, and one of them (Webcam) fell outside T586's render warning entirely, so a
 * take over a live camera produced a different file every time and said nothing at all
 * (T644).
 *
 * This file is the missing mechanism, and it is deliberately a PROPERTY rather than a
 * patch at the two known sites — §V437's whole lesson, learned three times over `absTime`:
 * a requirement delivered site-by-site is not delivered. So the map below is exhaustive
 * over the registry and the gate beside it fails when node #86 lands without a decision.
 *
 * ## Why this is not a second warning surface
 *
 * T586 already emits `export.freeRunMedia` at render time, and its precedent was decided
 * deliberately: the take PROCEEDS rather than being refused, because refusing would hand
 * the user back a different take from the one they approved on screen. Adding a second,
 * parallel "this graph is not reproducible" diagnostic would give a user two answers to
 * one question (§V109). So `nonReproducibleRenderWarning` below SUBSUMES T586's: the
 * free-run clause is word for word what T586 shipped, and the two new clauses join it in
 * the same sentence, under one code, from one call site.
 *
 * ## Why a node's CLASS and a node's PARAMETERS are both consulted
 *
 * They answer different questions and neither one covers the other. `movieFileIn` is
 * `pure` as a TYPE — locked to the timeline, its playhead is `f(frame)` and a take
 * reproduces exactly — and non-reproducible only when its `playMode` says so, which is a
 * document fact T586 already reads through `resolveParameters` (§V61/§V107). `webcam` is
 * non-reproducible as a TYPE: there is no parameter that makes a live camera replay. One
 * table cannot say both, and the version that tried would either exempt free-run movies
 * or condemn locked ones.
 */
export type Reproducibility =
  /**
   * A pure function of `FrameEvaluationInput` and the document. The same project, seed and
   * range render the same file twice — which is what `render-range.ts` already promises in
   * its header, and this is the enumeration that makes the promise checkable.
   */
  | "pure"
  /**
   * Reads a live external device. What it captures depends on WHEN the take runs, and no
   * parameter changes that — the only route to reproducibility is recording the device to
   * a file first and playing that back, which is what the suggestion says (§V403).
   */
  | "external-live"
  /**
   * Publishes the latest result of an asynchronous round trip, so its value depends on
   * when that result arrived rather than on the frame being rendered. §V329's first half
   * applies here and nowhere else: this is the class whose STALENESS must be visible.
   */
  | "async-cached";

/**
 * §V329's classification, DERIVED-AGAINST rather than hand-checked (§V437, and exactly the
 * shape `CLOCK_OWNERSHIP` proved in `loop-continuity.test.ts`).
 *
 * The gate in `reproducibility.test.ts` asks the REGISTRY for every node it can
 * instantiate and fails when one is missing here. So node #86 cannot land without its
 * author answering "does a take over this reproduce?" — which is the whole of B98, whose
 * LFO was put on the wrong clock by nobody deciding anything.
 *
 * MOST OF THE CATALOGUE IS PURE, and the exercise is finding the ones that are not. The
 * list below is the authority and deliberately carries no count in prose — it said "four"
 * while holding five for the whole of T654's life. Two of the originals were news:
 * `audioIn` and `mouse` are live devices in exactly the sense `webcam` is, and neither was
 * named anywhere as a reproducibility hazard.
 */
export const NODE_REPRODUCIBILITY: Readonly<Record<string, Reproducibility>> = {
  /*
   * EXTERNAL-LIVE — a live device, sampled at whatever moment the frame happened to run.
   *
   * A take steps frames as fast as they encode (T586's own sentence), so the device is
   * sampled at a rate that has nothing to do with the timeline. Two takes of the same
   * project see two different sets of samples. There is no parameter that fixes it.
   */
  // T644's shipping bug. `webcam` declares no transport parameters, so `hasMediaTransport`
  // is false, so `freeRunMediaNodes` never saw it and T586's warning returned null for a
  // document whose whole content was a live camera.
  webcam: "external-live",
  screenIn: "external-live",
  syphonIn: "external-live",
  ndiIn: "external-live",
  spoutIn: "external-live",
  syphonOut: "pure",
  // §T1391b: a function of its input like Output; the window it feeds is app-side.
  window: "pure",
  ndiOut: "pure",
  // §T1809b: a function of its input like Window Out; the stream it feeds is app-side.
  whipOut: "pure",
  spoutOut: "pure",
  // FOUND BY THIS EXERCISE, not by the brief. The session's microphone, read through
  // `valueEvaluate({ audio })`. §V353 makes the ABSENCE of a track deterministic — no
  // track replays all-zeros, the same silence every run — but a live mic during a take is
  // the webcam problem with a different sensor, and nothing said so anywhere. Note this is
  // NOT `audioFileIn`: a bound file under the lock is `f(frame)` and reproduces.
  audioIn: "external-live",
  // FOUND BY THIS EXERCISE. The pointer is a live device too, and the least obvious one
  // because it has no permission prompt and no hardware to think about. `valueEvaluate`
  // reads wherever the cursor is at that instant; during a take it is wherever the user
  // left it, or wherever they moved it while the take ran.
  mouse: "external-live",
  // T942. A MIDI controller, read through the same `channels` seam `analyze` publishes
  // into. `external-live` and NOT `async-cached`, and the difference is worth stating
  // because the seam it shares with `channelIn` argues for the other answer: a MIDI
  // message arrives on the event loop BETWEEN frames and is read at the next frame
  // boundary, so it is at most one frame old BY CONSTRUCTION — exactly the pointer's
  // latency, not analyze's readback schedule. So no age is published for it and none
  // should be: §V329's staleness half does not apply to a device that cannot be stale.
  // What DOES apply is the first half — a take samples whatever the performer happened
  // to be touching, twice takes are two performances, and no parameter changes that.
  midiIn: "external-live",
  // T1762b: the same live device, read as notes: what a take holds is what was played while it ran.
  midiNotes: "external-live",
  // T942 tier 3. OSC arriving over the device bridge, through the same `channels` seam.
  // `external-live` for `midiIn`'s reason and one extra: a reading crosses a loopback
  // socket, so it is at most one PUSH plus one frame old — still bounded, still not a
  // readback schedule, and still a different performance on every take.
  oscIn: "external-live",
  // T1891b. A body tracked live by HMR Studio: a take holds whatever the person did while it ran.
  bodyMeshIn: "external-live",

  /*
   * ASYNC-CACHED — a result that arrives on its own schedule, published latest-wins.
   *
   * §V144 decided Analyze's latency contract deliberately and correctly: the value visible
   * while frame N renders is the reduction of the last COMPLETED frame, because a stall in
   * the frame loop would be worse (§V184). What was never delivered is §V329's other half
   * — that the AGE be visible. Under load, or with a plan mid-swap, or with the device
   * recovering, "one frame late" quietly becomes "some number of frames late" and a driven
   * parameter shows a plausible, wrong number (§V147's family). `AnalyzeChannels` now
   * carries the age and the node info popup shows it.
   */
  analyze: "async-cached",
  // T654. `channelIn` reads whatever the composition PUBLISHES under a name — and its
  // canonical diet is an Analyze measurement, which arrives on the readback's own
  // schedule, one frame late by contract (§V144). The node itself is a pure lookup,
  // but what it looks up is async-cached, and a classification must answer for the
  // value a take actually renders, not for the machinery: a channelIn over analyze is
  // stale-by-frames, and a channelIn over a pure LFO channel should be WIRED instead
  // (its own docblock says external channels only). So: the cautious class, with
  // staleness visible, same as the thing it exists to read.
  channelIn: "async-cached",
  // T385/T715. Inference arrives LATE and at its own rate, and unlike Analyze its latency
  // is unbounded: a model slower than a frame is normal, not a fault. Live playback shows
  // the most recent result and reports its age; an offline render BLOCKS per frame
  // (§V586's `mode !== "realtime"`), so a take reproduces run to run on one machine. It
  // does NOT reproduce across MACHINES — different execution providers give different
  // numbers for the same input — which is why the gates replay a recorded result instead
  // of running a model, and why this is the cautious class rather than `pure`.
  depth: "async-cached",
  // T743. Same class and the same reason as depth: a result on the model's schedule, not
  // the frame's. Its unbounded latency is if anything more visible — a stale skeleton
  // lags a moving body, where a stale depth map merely lags a moving scene.
  pose: "async-cached",
  // T957. The third model node, the same class for the same reason — and the one with the
  // strongest claim to it: MODNet is per-frame, so the matte is additionally smoothed by a
  // temporal EMA held in the WORKER, which makes what it publishes depend on the sequence
  // of frames that reached it rather than on this frame alone. A take must replay a
  // recorded result, exactly as depth's and pose's gates do.
  matte: "async-cached",
  // T1029. The OS's Vision framework, reached over the device bridge — async-cached for
  // matte's reason (a result on its own schedule, published latest-wins, aged) with one
  // HONESTY CAVEAT stated here because this axis is where it belongs: the model is
  // whatever the OS shipped, so a take replays the RECORDED masks bit-for-bit, but two
  // MACHINES (or two OS versions) given the same input may cut differently. That is a
  // portability fact, not a scheduling one, and the node's own description carries it.
  personMask: "async-cached",

  /*
   * PURE — a function of the frame and the document, and the reason the other four are
   * worth naming. Grouped as the catalogue groups them.
   */
  // Generators: pixels from parameters.
  solid: "pure",
  noise: "pure",
  ramp: "pure",
  uv: "pure",
  checker: "pure",
  circle: "pure",
  rectangle: "pure",
  // `text` rasterizes through the browser's font stack, which is a MACHINE fact rather
  // than a wall-clock one: the same machine renders the same glyphs every time, and a
  // different machine is a different question from the one §V329 asks (§V47 is about the
  // same graph and the same compiler, not about font portability).
  text: "pure",
  customWgsl: "pure",
  // T1365b: Custom WGSL with more inputs — the same shader contract, the same clocks.
  customWgslMulti: "pure",
  // Geometry, colour, filters, composites: all sampled functions of their inputs.
  transform: "pure",
  flip: "pure",
  mirror: "pure",
  crop: "pure",
  tile: "pure",
  fit: "pure",
  resolution: "pure",
  cornerPin: "pure",
  gridWarp: "pure",
  level: "pure",
  hsv: "pure",
  threshold: "pure",
  limit: "pure",
  lookup: "pure",
  reorder: "pure",
  premultiply: "pure",
  blur: "pure",
  edge: "pure",
  convolve: "pure",
  displace: "pure",
  remap: "pure",
  slope: "pure",
  distance: "pure",
  // T1402b. Film Grade's grain and CRT's jitter and flicker read the frame clock, exactly
  // as Noise's Time Speed does — a function of the frame, not of the wall.
  streak: "pure",
  halo: "pure",
  lens: "pure",
  filmGrade: "pure",
  crt: "pure",
  // T1423b: the flare measures its own input each frame; the tube reads the frame clock.
  flare: "pure",
  crtTube: "pure",
  // T1421b: the camera's path at the frame's own clock, a per-frame jitter off the frame count.
  cameraBlur: "pure",
  composite: "pure",
  cross: "pure",
  over: "pure",
  add: "pure",
  multiply: "pure",
  screen: "pure",
  difference: "pure",
  mask: "pure",
  layer: "pure",
  // Temporal: history, not wall clock. A take seeks to the in point, which REPLAYS and
  // clears temporal state (§V170), so the take starts from the state that belongs to that
  // frame rather than from whatever was on screen.
  feedback: "pure",
  cache: "pure",
  slitScan: "pure",
  echo: "pure",
  // Points and their kernels: GPU compute with a seeded RNG (§V45).
  pointKernel: "pure",
  pointKernelAdvanced: "pure",
  pointRay: "pure",
  textureToAttribute: "pure",
  renderPoints: "pure",
  pointGenerator: "pure",
  // T743. PURE despite its usual diet being a Depth output. The distinction from
  // `channelIn` is the PORT: an input edge makes the dependency explicit and the upstream
  // node carries its own class, exactly as `blur` and `displace` do when fed by Depth.
  // `channelIn` reads a PUBLISHED CHANNEL with no port to trace, which is why it had to
  // wear its source's class. Classify by what the node itself does with what it is handed.
  pointsFromTexture: "pure",
  pointGrid: "pure",
  pointLine: "pure",
  pointCircle: "pure",
  pointSphere: "pure",
  pointTube: "pure",
  pointTorus: "pure",
  pointBox: "pure",
  renderInstances: "pure",
  renderSurface: "pure",
  pointTopology: "pure",
  // T1353b. PURE, for movieFileIn's reason: a file is part of the document, its bytes
  // upload once and never change with the frame, and the decode is deterministic.
  meshFileIn: "pure",
  // T819. PURE: one compute pass that scans a pointset for each point's K nearest
  // neighbours and writes them as links. It reads no clock and no channel, issues no
  // async, and touches no RNG at all — the output is a function of the input positions
  // and the two uniforms (radius, falloff) alone, so the same input renders the same
  // links on any device and any frame. The brute-force scan and the §V788 zero-length
  // parking are both deterministic by construction.
  pointProximity: "pure",
  // T1071. PURE: one dispatch per point that walks its K links at a fixed source-major
  // stride and reduces. It reads no clock, no channel and no RNG; every read is from an
  // input buffer and every output slot is written by exactly one invocation, so the answer
  // is order- and device-independent by construction (§V887 — nothing here can straddle a
  // before and an after, because nothing reads what this pass writes).
  pointGather: "pure",
  // T983. PURE: one dispatch that keeps or parks each point by an attribute range —
  // a function of the input buffers and the range uniforms, no clock, no RNG, no async.
  pointRange: "pure",
  // T1205. PURE, and the centroid reduction is the part that needs saying: it is a
  // workgroup tree plus a ONE-THREAD serial sum over the block partials, so the summation
  // order is fixed by the tree and by the loop rather than by the scheduler — no atomics
  // (§V74), same answer run to run and device to device. No clock, no RNG, no async.
  pointTransform: "pure",
  // T1955b. PURE, and the atomics are the part that needs saying: the splat lowers each
  // cell with atomicMin over exact f32 distances and counts crossings with atomicAdd of ±1,
  // and a minimum and an integer sum are the same whatever order the threads arrive in, so
  // the field is bit-identical run to run (`mesh-sdf.gpu.test.ts` asserts it). §V74 bars
  // atomics whose ORDER shows; these cannot show it. No clock, no RNG, no async.
  meshSdf: "pure",
  // T1586b. PURE: one invocation per strip walks its strip left to right — a running sum
  // of segment lengths and a frame carried from segment to segment. The order is the slot
  // order, fixed by the loop and never by the scheduler; strips share no slot, so no two
  // invocations write the same word (no atomics, §V74). No clock, no RNG, no state.
  pointCurveFrames: "pure",
  // T1586b. PURE: one thread per OUTPUT point, each from at most four control points of
  // its own span, so no point depends on another and there is no order to keep. The
  // Arc's solve is a fixed number of bisection steps — its length reads nothing. Control
  // points come from an input buffer or from this node's own uniforms. No clock, no RNG.
  pointCurve: "pure",
  // T1586b. PURE: a length walk per strip (the same left-to-right sum as Curve Frames),
  // then one thread per OUTPUT slot that computes its own station from its slot number —
  // a multiplication, never a running sum — and binary-searches its strip. Every output
  // word is written by exactly one invocation. No clock, no RNG, no state.
  pointResample: "pure",
  // T1587b. PURE: one thread per VERTEX of the swept grid, each from one path point and one
  // profile point of its own, so no vertex depends on another and there is no order to
  // keep. Every output word is written by exactly one invocation. No clock, no RNG, no state.
  pointSweep: "pure",
  // T1585b. PURE in this record's sense: a simulation with STATE, like the kernels above,
  // and a function of the frames it has been given and nothing else. One thread per strand
  // walks its strand in order and writes only its own points; no RNG, no atomics, and the
  // only clock it reads is the frame's own step, which also sets how many solver steps the
  // frame runs (`rateSubsteps`). A take seeks to its in point, which clears the state and
  // replays (§V170), so two takes of one project are the same bytes.
  pointRope: "pure",
  // T1888b. PURE, with its state named: the binding is written on the frame it is stale and
  // kept, and it is a function of the mesh's reference pose, Seed and Count alone (whole-number
  // draws from the slot number; no clock, no atomics, one invocation walks the triangles in
  // order). Whichever frame it binds on, a static reference gives the same bytes. A mesh that
  // moves and carries no `rest` is bound to the pose of the frame it arrived on: the node's
  // description says to wire the reference pose.
  pointSprinkle: "pure",
  // T947. PURE, and the frame clock is the reason that needs saying: the scan-window
  // cursor reads the SHARED FRAME TIME (timeSeconds/deltaSeconds through the T172
  // uniform merge), which is timeline state, not a wall clock — the same frame inputs
  // replan the same samples and light the same window, which is exactly what the
  // laser-path Dawn gates pin to exact values. The scan is deterministic by data order
  // (no atomics), and every count is a pure function of positions and params.
  laserPath: "pure",
  // T950. PURE, and the argument is the whole point of the twin ledgers (§V841): this
  // node has NO output and compiles to NO passes, so a render reproduces bit-for-bit
  // with or without it — the strongest "pure" there is. That answer says NOTHING about
  // the beam: whether a laser fires is NODE_SIDE_EFFECTS' question ("emits", argued
  // there), gated by emissionRefusal in the registered pump (§T1005). A reader who sees
  // only this row and concludes "safe to run headless" is EXACTLY right about pixels
  // and would be wrong about light — which is why the other row exists.
  laserOut: "pure",
  // Scene: a 3D pass is as deterministic as a 2D one.
  camera: "pure",
  // T704: a projector is geometry + a texture reference — a pure function of the
  // document and its cookie input, like the camera it shares a pose with.
  projector: "pure",
  light: "pure",
  geometry: "pure",
  render: "pure",
  materialUnlit: "pure",
  materialPhong: "pure",
  materialPbr: "pure",
  materialGlass: "pure",
  materialHair: "pure",
  materialScatter: "pure",
  // T1355b: authored surface code; its only clock is frameU (absTime), which offline is f(frame).
  materialWgsl: "pure",
  // Structure: no state, no clock, no device.
  output: "pure",
  null: "pure",
  // T1822b: the points and value Nulls are the same wire.
  pointNull: "pure",
  valueNull: "pure",
  // T1262: a note box — no ports, no passes; the plan is byte-identical with or without it.
  annotate: "pure",
  switch: "pure",
  componentIn: "pure",
  componentOut: "pure",
  componentInPoints: "pure",
  componentOutPoints: "pure",
  componentInValue: "pure",
  componentOutValue: "pure",
  /*
   * T942 tier 3 — `oscOut` is PURE, and this classification is a decision rather than an
   * oversight, so it is argued here.
   *
   * What this table classifies is whether the RENDER reproduces. `oscOut` publishes its
   * input bag unchanged and reads nothing external, so the same document at the same frame
   * gives the same numbers and the same pixels whether or not a helper is running or a
   * receiver exists. It is a wire.
   *
   * The transmission is not in `valueEvaluate` at all — it is pumped from the app's live
   * frame loop (`use-osc-bridge.ts`), which is the direct answer to §T950's "no
   * side-effect story for offline/headless": an offline or headless render installs no
   * pump and therefore transmits nothing. Had the send lived in the node, this row would
   * have to be `external-live` AND a headless export would fire UDP at a lighting rig.
   * Keeping the send out of the node is what buys BOTH.
   */
  oscOut: "pure",
  // Value nodes: every one of them reads `FrameEvaluationInput` or its own inputs and
  // nothing else (§V44, and `CLOCK_OWNERSHIP` is the table that pins WHICH clock).
  lfo: "pure",
  constant: "pure",
  timer: "pure",
  valueMath: "pure",
  valueLimit: "pure",
  valueSlope: "pure",
  valueTrigger: "pure",
  valueLag: "pure",
  valueFilter: "pure",
  valueSwitch: "pure",
  valueStep: "pure",
  // T1190: a function of (input, deltaSeconds, held history), where the history is itself
  // a function of the inputs already seen. Same shape as Lag — the state resets with the
  // transport and replays deterministically, so a render reproduces frame for frame.
  valueNormalize: "pure",
  // T1190: an INTEGRATOR, and still `pure` under this axis — its output is a function of
  // its inputs and its own state, the state clears on transport reset, and the replay from
  // a reset is deterministic. Random access is what it gives up, and that is `stateful`'s
  // `randomAccess: false` (§V181), not this axis's question.
  valueSpeed: "pure",
  // T1348b: Range is a map; Tail and Beat hold state that resets with the transport and
  // replays deterministically from a reset, Lag's shape exactly.
  valueRange: "pure",
  valueTail: "pure",
  // T1370b: the structure set — stateful, delta-driven, deterministic replay from a reset.
  valueTrend: "pure",
  valueRate: "pure",
  valueNovelty: "pure",
  valueCount: "pure",
  valueDelay: "pure",
  valueExpression: "pure",
  // T1388b: a control's value is a PARAMETER — what the document says, set by hand; replayed exactly.
  slider: "pure",
  toggle: "pure",
  button: "pure",
  xyPad: "pure",
  panel: "pure",
  // T1496b: a preset bank — no ports, no passes; a recall is a document edit, never a frame read.
  presets: "pure",
  // T1500b: a cue list — no ports, no passes; a GO is a document edit, never a frame read.
  cueList: "pure",
  // T1787b: reads `frame.tempo`. A render's transport stamps the document's BPM along the
  // frame's absolute time (§V1038), so a take's beats are a function of the frame.
  tempo: "pure",
  // VN61: curves of the frame index — no clock, no state, no device.
  automation: "pure",
  valueBeat: "pure",
  valueSelect: "pure",
  audioPattern: "pure",
  harmony: "pure",
  noteField: "pure",
  // MEDIA FILES ARE PURE AS TYPES, and this is the split the module note argues for. A
  // bound file locked to the timeline is `f(frame)`; free run is a PARAMETER fact and
  // `freeRunMediaNodes` reads it per document, per node, through `resolveParameters`.
  // Classifying them `external-live` here would condemn the locked case, which is the one
  // configuration in the whole catalogue that was built specifically to reproduce.
  movieFileIn: "pure",
  // A saved float map is fixed data; preparation never runs during rendering.
  floatMapIn: "pure",
  audioFileIn: "pure",
  // T1751b: a projection of the session's capture, which it cannot open by itself. Whatever
  // makes a take over it not reproduce is a SOURCE fact and is reported there: a microphone
  // needs an `audioIn` (external-live above), a free-running file is `freeRunMediaNodes`'.
  // Calling this external-live would condemn it over a locked file, where it is `f(frame)`.
  audioChroma: "pure",
  // T1753b: the same projection, of the chord and key the record claims.
  audioChord: "pure",
  audioNotes: "pure",
  // T1757b: a function of the frame clock and its parameters: no capture at all.
  tonePattern: "pure",
};

/** Why one node in the document will not reproduce. */
export type NonReproducibleCause =
  | "external-live"
  | "async-cached"
  | "free-run-media"
  /**
   * T747: an async node whose result the EXPORT PATH now waits for.
   *
   * Split from `async-cached` because after T747 the two are no longer true of the same
   * thing, and one warning covering both would be false about one of them. `analyze` and
   * `channelIn` still publish whatever landed — nothing settles their readbacks in a take.
   * A model node's lag is now a CONSTANT, and what remains is a different caveat entirely:
   * different inference backends produce different numbers for the same input, so the take
   * reproduces on this machine and not necessarily on another.
   */
  | "model-inference";

/**
 * Node types whose async result `renderFrameRange` settles per frame (T747).
 *
 * A list rather than a fifth `Reproducibility` value, deliberately: the CLASSIFICATION of
 * these nodes has not changed — they are still async-cached, still stale live, still on
 * the telemetry channel. What changed is only what the export path does about it, which is
 * a property of the render loop and not of the node.
 *
 * ⚠ IT HELD TWO AND THE EXPORT PATH SETTLED FOUR. `NODE_REPRODUCIBILITY` above is pinned
 * to the registry in both directions; this DERIVED SUBSET had no gate at all, so `matte`
 * (T828) and `personMask` (T1029) each landed without anyone being asked to update it and
 * each showed a take the WRONG caveat — "depends on when a result arrived", about a result
 * the take waits for. `ASYNC_NOT_SETTLED` below is the missing half, and the gate in
 * `reproducibility.test.ts` now forces every async-cached node into one list or the other.
 *
 * The truth this mirrors is `app.tsx`'s `onFrameRendered`, which awaits `depth.settle`
 * (every node type in `INFERENCE_KINDS` — depth, pose and matte) and `vision.settle`
 * (personMask). Four settle; the two below do not.
 */
export const SETTLED_BY_EXPORT: ReadonlySet<string> = new Set([
  "depth",
  "pose",
  "matte",
  "personMask",
]);

/**
 * The other half of the same question, so neither list can go stale quietly (§V855).
 *
 * An async-cached node belongs in exactly one of these two sets, and the gate fails when a
 * new one belongs to neither. The reason is recorded per node because "not settled" is a
 * claim about the export path, not a default.
 */
export const ASYNC_NOT_SETTLED: Readonly<Record<string, string>> = {
  analyze: "A readback published latest-wins; renderFrameRange never waits for one.",
  channelIn: "Reads whatever the external channel last delivered; nothing to settle.",
};

/** One node a take cannot promise to reproduce, and enough to name it to the user. */
export interface NonReproducibleNode {
  readonly nodeId: NodeId;
  /** The node's label if it has one, else its id — whatever the user sees in the graph. */
  readonly label: string;
  /** "Webcam" / "Analyze" — the definition's title, not the type key. */
  readonly title: string;
  readonly cause: NonReproducibleCause;
}

/**
 * Every node in the document a take cannot promise to reproduce, in document order.
 *
 * The union of the two derivations, and both halves are needed (see the module note): the
 * TYPE classification above, and T586's per-document `playMode` read. Nothing here is a
 * hand list — a node is covered because the registry knows it exists, or because it
 * declares the media transport, so there is no third place to remember to update.
 */
export function nonReproducibleNodes(
  graph: GraphDocument,
  registry: NodeRegistryView,
): readonly NonReproducibleNode[] {
  const found: NonReproducibleNode[] = [];
  for (const [nodeId, node] of Object.entries(graph.nodes)) {
    const definition = registry.get(node.type);
    if (definition === undefined) continue;
    const classification = NODE_REPRODUCIBILITY[definition.type];
    if (classification === undefined || classification === "pure") continue;
    found.push({
      nodeId: nodeId as NodeId,
      label: node.label !== undefined && node.label !== "" ? node.label : nodeId,
      title: definition.title,
      cause:
        classification === "async-cached" && SETTLED_BY_EXPORT.has(definition.type)
          ? "model-inference"
          : classification,
    });
  }
  for (const media of freeRunMediaNodes(graph, registry)) {
    found.push({ ...media, cause: "free-run-media" });
  }
  return found;
}

function named(nodes: readonly NonReproducibleNode[]): string {
  return nodes.map((node) => `${node.title} "${node.label}"`).join(", ");
}

/**
 * T586's SENTENCE, extended to cover the class it could not see (T645, §V329, §V338).
 *
 * One clause per CAUSE rather than one sentence per node: a project with three free-run
 * tracks should read as one statement about free run, not as three. And every offending
 * node is named in the clause that applies to it, because "one media node is free-running"
 * is the useless half of the warning and "your project is not reproducible" is worse.
 *
 * WARNING, not error, and deliberately — T586's ruling, unchanged: the take is fine, it is
 * simply not reproducible, which was the user's own choice in two of the three cases and
 * unavoidable in the third. Returning `null` for a clean document is what lets the caller
 * assert BOTH directions, which §V461 requires and §V537 explains the cost of skipping: a
 * warning that fires on every project is a warning nobody reads.
 */
export function nonReproducibleRenderWarning(
  graph: GraphDocument,
  registry: NodeRegistryView,
): RuntimeDiagnostic | null {
  const nodes = nonReproducibleNodes(graph, registry);
  const first = nodes[0];
  if (first === undefined) return null;

  const freeRun = nodes.filter((node) => node.cause === "free-run-media");
  const live = nodes.filter((node) => node.cause === "external-live");
  const async_ = nodes.filter((node) => node.cause === "async-cached");
  const models = nodes.filter((node) => node.cause === "model-inference");

  const clauses: string[] = [];
  const fixes: string[] = [];

  if (freeRun.length > 0) {
    const one = freeRun.length === 1;
    clauses.push(
      `${named(freeRun)} ${one ? "is" : "are"} on Free Run, so ${one ? "its playhead does" : "their playheads do"} ` +
        `not derive from the frame. A take is rendered as fast as the frames encode rather than in ` +
        `real time, so the media in this file will not line up with what you saw and heard live.`,
    );
    fixes.push(
      `Set Play Mode to "Locked to Timeline" on ${named(freeRun)} and render again — the position then ` +
        `derives from the frame, so the take reproduces exactly. Leave Free Run on if the live ` +
        `performance is what you wanted and this render is a rough.`,
    );
  }
  if (live.length > 0) {
    const one = live.length === 1;
    clauses.push(
      `${named(live)} ${one ? "reads a live device" : "read live devices"}, so what ` +
        `${one ? "it captures depends" : "they capture depends"} on when the take runs rather than on ` +
        `the frame. Rendering the same range twice gives two different files.`,
    );
    // §V403: name the ROUTE, not just the absence. There is no parameter that makes a
    // live device replay, so the honest fix is to record it once and play the recording.
    fixes.push(
      `A live device cannot replay, so ${named(live)} has no setting that fixes this. Record the ` +
        `input to a file and play that back through Movie File In or Audio File In on ` +
        `"Locked to Timeline" if the take needs to reproduce.`,
    );
  }
  if (models.length > 0) {
    const one = models.length === 1;
    clauses.push(
      `${named(models)} ${one ? "runs a model" : "run models"}. The take waits for each frame's ` +
        `result, so ${one ? "it lags" : "they lag"} by exactly one frame every time rather than by ` +
        `however far behind the model happened to be — but a different machine's inference backend ` +
        `produces different numbers for the same picture.`,
    );
    // §V403: name the route, and do not overstate the problem. This take DOES reproduce
    // here — the caveat is about another machine, so the fix is about comparison, not
    // about the document.
    fixes.push(
      `Nothing in the document to change: rendering this range again on this machine gives the same ` +
        `file. If it has to match a render from another machine, render both on the same one.`,
    );
  }
  if (async_.length > 0) {
    const one = async_.length === 1;
    clauses.push(
      `${named(async_)} ${one ? "publishes its" : "publish their"} latest completed readback, so ` +
        `${one ? "its value" : "their values"} depend on when a result arrived rather than on the frame ` +
        `being rendered.`,
    );
    // Honest about there being no fix today rather than inventing one (§V403's other half:
    // an absence we report must name what would make it present).
    fixes.push(
      `${named(async_)} cannot be made reproducible from the document today — the offline path that ` +
        `would wait for each readback is not built. Check the result age in the node info popup to ` +
        `see how far behind the value actually is.`,
    );
  }

  return {
    severity: "warning",
    code: "export.nonReproducible",
    message: clauses.join(" "),
    // The pane can point at one node; the message names every one of them.
    nodeId: first.nodeId,
    // §V338/§V403: the caveat names what would make it go away, per cause, per node.
    suggestion: fixes.join(" "),
  };
}
