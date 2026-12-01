# Loom live pom-pom mirror

## Phase 1A · Build the Loom visuals now

Build a Loom scene that turns a full-body humanoid into a dancer covered in dense, individually lit filaments. Use a rigged humanoid fixture with stable topology, posed surface vertices and a floor in scene space. Start with one production-quality material. The first handoff is a runnable Loom scene with an operator control for shedding and regrowth, stills, and a clip at presentation scale.

Create a deterministic loop with stillness, an overhead sweep, a quick half-turn and hard stop, a cross-arm pose, and a crouch with a lifted foot. Author it using a suitable existing rig or demo asset. Route the fixture through the same input boundary the live adapter will use. See [HMR-INPUT.md](HMR-INPUT.md) for what the scene consumes. Add a second fixture instance with a timing offset for profiling two grooms later.

**Visual baseline target: 30 FPS or better at the intended output size with the production groom and lighting active.** Capture timings in fixture mode. In Phase 2 the release gate applies to the complete live stack, including RGB/depth capture, HMR, stream handoff, GPU simulation, lighting and compositing. The visual and performance checks below apply together.

## Reference and visual target

[Major Lazer — Light It Up (Remix), Method Studios CGI version](https://www.youtube.com/watch?v=r2LpOUwca94) · [Method Studios' director's cut](https://vimeo.com/169599296) · [SideFX production breakdown](https://www.sidefx.com/community/method-aicp-reel/).

Use the reel to judge silhouette, material density, movement and lighting. Develop an original groom, palette and stage for Loom. At rest the full-body figure should read as a soft, dense coat. On a turn the outer fringe separates into distinct moving strands. On a hard stop, the body settles immediately while the coat swings through, overshoots and settles under gravity. The delayed swing is the main interaction. A visitor should be able to discover it through a single quick turn.

Use longer filaments around shoulders, forearms and hips, with shorter ones near hands and feet to retain readable gestures and floor contact. Start with one rich body color and controlled tip variation. Aim for fine, softly shiny fibers with some flattened strands that catch the key as they twist. Keep a dense root layer underneath the moving outer fibers so the body remains coherent under backlighting. Frame the full body and floor with room for wide gestures and fringe motion.

### Lighting and material acceptance

- Use Loom's existing shader, material, light, shadow and post-processing capabilities wherever they cover the required look. Set up a broad directional key, softer fill, and a distinct rim against a restrained backdrop. The key must reveal body volume. The rim must separate individual fibers without flattening the whole silhouette into a glow.
- Shade the fibers using a tangent-dependent highlight and a diffuse or wrapped component. Use a darker root layer and a controlled variation in roughness and color. The highlight must travel coherently as the strands move. Check side-lit stillness, a fast turn and an overhead arm sweep at presentation scale.
- Establish self-shadowing or an art-directed approximation that tracks groom density and body form. Add receiver shadows or soft contact occlusion at the floor with the actual calibrated floor plane. Inspect the stance, crouch and raised foot. Grounding and the directional response to light are required whether achieved with renderer features or shader techniques.
- Preserve silhouette stability under motion. Check strand aliasing, moiré, overdraw, bright-tip flicker, bald patches, exposed emitter triangles, clipping through the face or torso, and floor penetration. Use analytic edge coverage, suitable multisampling or existing stable antialiasing support as appropriate. Validate the final image at projection or display scale, including black level and highlight headroom.
- Real-time guide interpolation and lighting approximations are acceptable when they pass these concrete image checks. Debug lines, additive billboards that read as confetti, uniformly glowing fiber, and visible capsule or proxy boundaries fail the visual gate.

## Scene integration

Build the scene and controls with Loom's existing scene graph, GPU compute, post-processing and parameter conventions. Keep groom and gesture state per tracked body instance. Source both the fixture and the live adapter from the same boundary. Position the emitter, collision proxies and shadow receiver in a common stage space. Check the posed surface and calibrated floor in debug before diagnosing live groom behavior.

The fixture provides Phase 1A's pose timing, turn and floor data. In Phase 2, the adapter provides the calibrated live pose and tracking state. Drop stale samples, bound interpolation, and reset velocities after discontinuities. Keep subscription and GPU resource lifecycle in the scene's existing runtime paths. Verify the cooked material and pause/resume behavior during a source swap.

## Surface attachment, simulation and rendering

- Sample a consistent reference mesh by triangle area with a fixed seed and art-directed density and length masks. Store triangle indices, barycentric coordinates, rest length and local grooming direction per guide or render root. Keep topology stable within a tracked subject. Transform roots and local directions from posed triangles each frame. Build a robust frame from edges and normals, with a fallback for degenerate triangles. Use interpolated vertex normals if available and validate normal orientation under turns.
- Simulate pinned guide chains in GPU storage buffers with a fixed bounded timestep, damping, gravity, segment-length constraints and bend resistance. Suggested profiling seed is 512 guides with 6–8 segments, then raise or tune based on the look and the full-pipeline budget. Use a few joint-driven body capsules and the calibrated floor as a starting collision representation. Tune padding by body region, and prioritize shoulders, crossed arms, torso and crouches. Author gravity and filament stiffness so the coat visibly hangs at rest and has a convincing delay during rapid movement.
- Generate denser render fibers from guides in compatible surface neighborhoods. Keep their roots on their own triangles, carry stable offsets, and avoid blending across body parts that happen to be close in the current pose. Use tapered ribbon or strand geometry with stable tangent shading. Start with opaque or coverage-based rendering where feasible to keep overlaps solid. Profile render pass and overdraw separately from simulation. Keep buffers resident and avoid per-frame readbacks, shader recompilation or per-fiber CPU allocation.
- Render between incoming poses where timing allows. Use timestamped samples and bound any extrapolation. Keep smoothing latency low and reject large tracking spikes before they inject energy. Bound substeps after a scheduling stall. Use time-based decay and transition controls that behave consistently at different input and rendering rates.

## Phase 1A operator controls and Phase 2 gesture

Start with the full coat so the first visitor gets immediate feedback. In Phase 1A, use the operator control to trigger both transitions. In Phase 2 make **palms together in front of the chest** a deliberate toggle between full coat and a readable short-fiber base. Start with a roughly 650 ms hold, a brief visible gathering at the hands while arming, release to rearm, and a cooldown around 800 ms. Use confidence gating and thresholds relative to body size. With reliable hand orientation, check opposed palms. With wrists only, use chest-relative wrist proximity and space in front of the torso and expose that mode in debug. Clear arming progress when confidence drops or the active person changes.

Animate shedding as material contracting or loosening from the surface, then regrowth from the same roots. Keep a clear avatar throughout. Avoid rebuilding the groom on toggles. Add a direct operator toggle and reset for choreography and troubleshooting. A clap can become a separate short impulse through the coat after the hold gesture feels reliable. Validate it as approach, brief contact and separation at the actual stream rate before enabling it by default.

Expose practical controls in the existing Loom UI for groom length and density, stiffness, damping, gravity, transition timing, light/material preset and quality level. Include an operator-only mode showing tracked ID, floor, root points, capsule bounds, gesture state and performance.

## Gate the result in the studio

| Check | Pass condition |
|---|---|
| Surface fidelity | During a turn and cross-arm pose, the same patches stay on their body regions. The root layer stays dense and limbs read clearly. |
| Material motion | A quick turn followed by a stop shows follow-through, overshoot and settling. A crouch interacts with the floor without visible sinking or constant trembling. |
| Lighting | At full output size, a front hold, side turn and crouch show volume, fiber separation and stable contact shadow. Capture matching stills and a short motion clip for review against the frames below. |
| Gesture | Across two visitors, at least 9 of 10 intentional holds per visitor toggle once. Check 60 seconds of ordinary dancing per visitor for accidental triggers. Confirm loss/reacquisition clears the gesture state. |
| Live robustness | Walk out, walk back in, turn away, briefly occlude a limb and restart the stream. Verify continuity for short dropouts and clean recovery from real discontinuities. |
| Whole pipeline | On the actual show machine at show power settings, run the full stack on live RGB/depth with production lighting and groom enabled at the intended resolution. After warm-up, record at least 10 minutes with stillness, fast turns, crouches, gestures and re-entry. Target at least 30 presented FPS in each rolling 10-second window and a p95 presentation interval of at most 34 ms as a pacing check. Report p99 and hitches separately. Count actual new presented frames, excluding repeated frames inserted by display refresh. |
| Capture responsiveness | Report HMR input cadence, pose age at render, dropped input samples, and end-to-end gesture/motion latency via high-frame-rate camera if available. A faster compositor alone does not demonstrate responsive body tracking. |

Log GPU, browser, resolution, refresh rate, HMR cadence, CPU/GPU timings where supported, strand/guide counts and quality preset. Measure on the machine that runs the show, including concurrent capture and inference on whatever hardware normally hosts them. Reduce redundant guide work, coverage cost, or render density under profiling before lowering lighting quality. Compare the output again at viewing distance after any quality adjustment. If the gate fails, report the measured shortfall and bottleneck. Report unmeasured scenarios as such.

### Reference stills

![Four published Method Studios stills showing dense gray fur, colorful pom-pom silhouette, long filaments and close-up fiber detail](references/method-studios-stills.jpg)

Read the gray dancer for coherent body mass and floor grounding, the multicolor dancer for a fringe that expands the silhouette, the blue dancer for long visible tendrils, and the close-up for dense overlapping fibers and soft highlights. Use the reel for timing and follow-through. The stills give the target for material readability in a single frame.

Stills by Method Studios, published in [Metalocus' gallery](https://www.metalocus.es/en/news/light-it-feat-nyla-fuse-odg-major-lazer-music-video-remix-method-studios). Original files: [gray coat](https://www.metalocus.es/sites/default/files/metalocus_major_lazer_08.jpg), [pom-pom](https://www.metalocus.es/sites/default/files/metalocus_major_lazer_13.jpg), [filaments](https://www.metalocus.es/sites/default/files/metalocus_major_lazer_07.jpg), [fiber detail](https://www.metalocus.es/sites/default/files/metalocus_major_lazer_01.jpg).

### After the solo pass

Prototype a second-person tracked brush or fixed virtual light sheet that deposits a persistent local groom mask. Alter color and one tactile property, such as length, so the wearer can offer a shoulder and immediately swing the new material. Store strokes on the same mesh topology so they stay attached through a turn. Gate the two-person version on its own full live 30 FPS run. [TWO-PLAYER.md](TWO-PLAYER.md) covers the alternative room interactions.
