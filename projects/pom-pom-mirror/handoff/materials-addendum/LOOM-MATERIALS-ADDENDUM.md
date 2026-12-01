# Loom performer materials and body-to-dust
**Addendum for the agent building the live pom-pom mirror · December 1, 2026**

Continue the approved pom-pom work as the first preset. Extend the same editable Loom project into a performer with selectable surfaces and deformation. Build **Crumble to Dust** next as a full scene mode inside that project. Use the same animated fixture now and the same calibrated HMR stream when it is ready. The original lighting and 30 FPS release criteria apply to every preset that ships.

## One network and one operator panel

Keep the performer input, pose timing, calibrated stage/floor, view, lights, exposure and operator cues shared. Reuse an existing posed-surface path, attachment tables and body colliders wherever two modes need the same data. The materials can have different GPU work. A long groom needs strand simulation, foliage needs attached objects, and a balloon shell needs deformation across a closed surface.

Use Loom's components, Point Kernel, Custom WGSL, materials and scene nodes for look authoring. Add the general-purpose engine capabilities already tracked by the implementation agent. Keep preset art, parameter values and scene wiring in an editable `.loom.json`. Treat the separate WebGPU and Three.js implementations in [WEBGPU-RESEARCH.md](WEBGPU-RESEARCH.md) as references for particular passes. Loom's own renderer uses vGPU. Begin by checking the agent's working project for its input and groom path. Preserve the actual HMR Studio contract in that checkout. [Loom README](https://github.com/laubsauger/loom/blob/main/README.md) · [Loom agent instructions](https://github.com/laubsauger/loom/blob/main/AGENTS.md).

| Operator control | Behavior |
|---|---|
| Look | Recall a named Preset Bank entry from one board. A preset can choose deformation, geometry/material and a starting colorway together. |
| Colorway | Independent palette recall or editable root/tip/base/accent colors. Keep chosen color and show timing usable without changing body input or scene layout. |
| Deformation and look controls | Expose the meaningful controls for the active look, such as strand length, ribbon width, clump, jiggle, leaf flutter, or dust wind and collapse speed. Select the deformation discretely. Smooth compatible numeric or color controls where useful. |
| Perform | Keep the baseline coat toggle. Add a Crumble cue and a reset. In the Crumble preset the figure opens intact, falls apart on cue and can reform for another visitor. A later cue can invoke the same dissolve from another look if that combination passes review. |

Use the Preset Bank for saved parameter targets and `node.@on` look switches. Use `set_preset_targets` and `update_preset` to edit the bank, and integer choices or `@choice` for discrete shader modes. Make inactive heavy branches prune with `layer` or node switches. A fixed-index Switch with crossfade disabled can prune unselected input on current main. A driven or crossfading Switch can evaluate every input. An opacity of zero leaves its GPU work active. Keep tracking and persistent input state above everything prunable, and unpin inactive operator viewers for performance tests. Check `compile_project` pass counts and per-node timings for each recall. [Preset tools](https://github.com/laubsauger/loom/blob/main/docs/agents.md#preset-banks) · [Loom multi-mode performance notes and subsequent Switch changes](https://github.com/laubsauger/loom/blob/main/docs/what-renders-in-a-multi-mode-network-2026-11-29.md).

For a look change, recall the new settings at a frame boundary. Initialize the incoming branch at the current pose and clear any previous velocity state before advancing. Use available Loom warm-up for heavy branches and profile it on the target machine. A short visible cut or masked beat is acceptable. Only overlap two heavy looks if the measured cost is acceptable. Test quick repeated recalls, reload, subject loss, re-entry and a topology reset. Confirm the latest selection wins and no previous coat or dust keeps spawning.

## Use the engine work already in progress

The table uses the local SPEC rows you supplied with commit `739acfd0`. The online repository check covered public `main`; use the active agent's worktrees for the latest implementation and timings.

| Existing row | Use in this project |
|---|---|
| T1582b · second pointset input | Keep indexed reads generic. Anchors read the body while looking up their own triangle records, generated fibers read guides, and guide collision reads joint/collider data as needed. Agree on which buffers each individual pass actually needs before adding more sockets. Keep position transport float32 and test same-frame producer/consumer ordering, unequal counts, out-of-bounds IDs and topology resets. |
| T1888b · triangle-area scatter and attachment | Keep stable triangle IDs, barycentric weights and seed/region attributes. This feeds hair, leaves, blue-scale instances, balloon lobes and dust. Bake density/mask at bind time and update from posed triangles. Allow authored tangent and handedness where twist matters. |
| T1889b · fiber rendering | Accept ordered centerlines with root-to-tip width, tangent and color data. Keep the renderer independent of the guide solver. The immediate coverage path is tapered, lit strips with shadows. A true twisting satin ribbon can use signed orientation or edge offsets as a distinct render option after the camera-facing path lands. |
| T1890b · collisions | Reuse the floor plane and joint-driven primitives across guide, loose leaf, cloth and dust kernels as their requirements overlap. Start with the guide collision implementation already planned in the network. |
| T1891b · live posed mesh | Keep the fixture and live inputs behind one boundary. The live adapter supplies one calibrated pose and matching topology/time for all presets. |

Two operator boundaries are worth preserving. First, separate **joining ordered points into curves** from **drawing those curves as lit fibers**. TouchDesigner's Line Break POP groups ordered samples using an attribute or a fixed run length, while Convert POP changes primitive topology. Houdini's Hair Generate consumes skin and guide curves to produce the visible hair. In Loom, a fixed-count guide/fiber representation can carry strand and segment IDs now. Generalize the primitive builder when another use such as trails, cables or nonuniform curves needs the same topology. Second, keep pressure/cloth and soft-body solve passes independent of the groom. Develop a reusable solver surface once you have a convincing pinned cloth or closed-shell test. [TouchDesigner Line Break POP](https://docs.derivative.ca/Line_Break_POP) · [TouchDesigner Convert POP](https://docs.derivative.ca/Convert_POP) · [Houdini Hair Generate](https://www.sidefx.com/docs/houdini/nodes/obj/hairgen.html).

## Reference looks and where to take them

Frames are from Method Studios' [2016 AICP director's cut](https://vimeo.com/169599296). Times refer to that cut. The [SideFX production breakdown](https://www.sidefx.com/community/method-aicp-reel/) attributes the gray and other fur looks to Houdini grooming, the marshmallow effect to a constrained tetrahedral FEM body, the blue clusters to individually inflated shapes, and the inflated human silhouette to a cloth shell with a pressure force. The material names below are visual descriptions where the breakdown does not identify a shot. Use them to set the bar for original Loom grooms, colors and stage art.

### Fur, filaments and cloth

![Director's cut stills of gray fur, pom-pom tufts, short blue pile, long filaments, metallic drape and tensioned trails](references/fur-and-cloth.jpg)

| Preset | Build path | What the image and motion must show |
|---|---|---|
| Long Pom-Pom | First preset. Layer a dense undercoat with longer clumped guide-driven strands. Recover per-attachment tangent frames, then render tapered fibers and wider twisting strands from GPU guide data. | Tufts separate under a rim light. A sharp turn throws them across the silhouette, followed by a soft return. Thin ends keep coverage in motion. [01:43](https://vimeo.com/169599296#t=103s) |
| Combed Fur | Same guide path with directed flow, shorter falloff, tighter clumps and tighter bend constraints. Compare fiber shadow attenuation and more neutral lighting. | Fur follows the contour around the shoulders, limbs and cheeks. A raking key reveals small locks of hair and darker roots without flat patches. [00:54](https://vimeo.com/169599296#t=54s) |
| Velvet Pile | Short, dense, directionally brushed fibers. Benchmark shells and silhouette fins against dense short strands at output scale. Use a short-fiber sheen or tangent shading. | Soft pile has directional color and specular variation. At grazing angles judge edge softness, layer banding and pixel shimmer. [02:19](https://vimeo.com/169599296#t=139s) |
| Long Filaments / Satin Ribbons | Start with the guide chain. For a broad ribbon that visibly twists, add oriented edges or a narrow triangulated strip with bend and shear constraints. Reserve true cloth for the broad drape. | Fibers or strips retain length, trail through a stop and show changing highlights when they twist. Wide cloth needs folds that travel across the surface and coherent specular normals. [00:22](https://vimeo.com/169599296#t=22s) · [02:14](https://vimeo.com/169599296#t=134s) · [02:23](https://vimeo.com/169599296#t=143s) |

### Leaves, overlapping scales and soft bodies

![Director's cut stills of green leaves, layered blue scales, blue balloons, gold inflated form, pastel marshmallow and a patterned shell](references/leaves-and-soft-bodies.jpg)

| Preset | Build path | What the image and motion must show |
|---|---|---|
| Leaves | GPU-instance authored curved leaf meshes with uneven silhouettes, a center vein and consistent base hinge. Use fixed surface anchors, per-region orientation, a delayed hinge response and low-amplitude gusts. Render two-sided lighting with controlled backlit transmission or wrap. | Layered leaves read at silhouette and inside the coat. Shoulder movement pushes a ripple across overlapping leaves. Edges survive motion and cast shadows. [00:45](https://vimeo.com/169599296#t=45s) |
| Scales / Petals | Use the same attachment and instancing path with shorter overlapping mesh shapes, shinier or papery materials, and distinct tilt/damping. | Ordered overlapping rows and a rolling highlight distinguish the preset from vegetation. Allow a few pieces to release using the particle lifecycle later. [00:14](https://vimeo.com/169599296#t=14s) |
| Balloon Cluster | Prepack varied, rounded lobes in rest space. Transport them on stable attachments and damped shape frames, with bounded local squash/recovery on bends or proximity. Add local contact only where silhouettes show obvious intersections. | Clustering reveals tension and size variation. Each lobe has smooth softbox highlights, some color transmitted through thin edges, and subtle asynchronous motion. [00:09](https://vimeo.com/169599296#t=9s) |
| Inflated Suit | Author a continuous, watertight low-resolution shell, bound to the fitted pose. Drive it with compliant constraints and a target volume or controlled outward pressure, plus body/floor contact. Transfer motion to the high-resolution render surface and recompute normals. Start with a visible closed suit before adding seams. | The full silhouette looks pressurized. Elbows and knees crease while the bulk holds, then rebound. Stable environment reflections should follow deformation as one skin. [00:27](https://vimeo.com/169599296#t=27s) · [02:32](https://vimeo.com/169599296#t=152s) |
| Marshmallow | Use a coarse pose-driven cage with soft shape matching or a tetrahedral simulation, then bind a smooth art-directed surface to it. Keep core anchors firm and the outer volume compliant. Use matte microtexture and broad scattering or wrapped lighting. | Squash travels through connected soft mass and rebounds at a slower tempo. It should look soft and dry under the same rig. Check the raised foot, crouch and hard stop against the inflated suit. [00:41](https://vimeo.com/169599296#t=41s) |

Other looks worth retaining as later variants are the granular coating with larger glossy bubbles at [01:30](https://vimeo.com/169599296#t=90s), hair or cables with beads transported on the same curves, the emissive wire figure at [02:01](https://vimeo.com/169599296#t=121s), and the reflective plates at [01:56](https://vimeo.com/169599296#t=116s). They can share, respectively, the instancing, curve, lighting and detached-fragment paths above.

## Crumble to Dust

![Director's cut sequence of a dancer shedding color and collapsing into powder, with powder and chunky fragment variants](references/body-to-dust.jpg)

Study [00:37–00:41](https://vimeo.com/169599296#t=37s) first. The dancer is legible while the surface sheds. The breakup consumes the body. Gravity carries the last visible material to the stage and leaves a low deposit. The [01:34](https://vimeo.com/169599296#t=94s) powder look and [02:26](https://vimeo.com/169599296#t=146s) larger fragments are alternate finishes. Start with dry colored powder and a little variation in grain size.

1. Bake deterministic, area-weighted emission seeds on the reference topology. Carry a triangle and barycentric weights, a seed, and a stable rest-space erosion value per sample. Match the body material's clipping/coverage and the point spawn to **one** progressing erosion field. Give the front width and noise so grains break away as the remaining body pulls into islands.
2. On each advancing step, emit only the seeds crossed since the previous step. Compute launch position, normal, local surface velocity and palette color from the current posed mesh. Use timed pose differences and suppress velocity on held poses or discontinuities. Let active grains continue independently in stage space after detach. Use a bounded pool and an explicit overflow policy. Clear masks and spawning state on reset or new performer.
3. Build on Loom's existing particle lifecycle and GPU drawing path. E9 supplies deterministic spawn, compaction and indirect counts. E41 supplies a model for a field-driven emitter with inherited color. Feed posed surface seeds through the available GPU point or field interface once its capabilities are verified in the working project. Keep the erosion mask and spawn front together. [E9 Ember](https://github.com/laubsauger/loom/blob/main/examples/E9-Ember.md) · [E41 Cinder](https://github.com/laubsauger/loom/blob/main/examples/E41-Cinder.md).
4. Render coarse grains as depth-tested lit instances; give fine dust softer coverage, drag and shared curl or gusts. Start with a shallow floor deposit via settled grains or a bounded accumulation layer, and clear it intentionally between takes. Give the dust some side/back light and shadows or coherent density attenuation. Test the cloud against the same key and stage floor as the intact body. Add depth-aware soft intersections and lower-resolution fine dust where Loom already supports those passes and edge quality survives.
5. The first shot passes when you can follow where the grains came from mid-turn, the body erodes at the same front, detached grains stop following the avatar, and the landing reads at projection scale. Look for an intact duplicate behind the effect, grain flicker across presets, and a hard cut between the last fragments and the deposit. Capture a run at rest and one during motion.

## Send to the implementation agent

> Continue Phase 1A under the existing SPEC rows. Use this addendum to make the same Loom graph preset-driven. Keep the approved pom-pom as the default. Start Crumble to Dust on the same fixture in parallel, using the existing GPU particle lifecycle. Add shared-attachment looks first, then test the two soft volumes. Keep stage, HMR input and operator controls common. Compare each preset against its motion and lighting references and measure whole-stack frame time at show resolution.

## Build order and review

| Work | What to hand off |
|---|---|
| Pom-pom in progress | Keep its stylistic and performance target. In the existing graph, show the full groom, a turn/stop and a manual shed/regrow in fixture mode. |
| Dust in parallel | Same fixture and stage. Deliver an intact-to-dust-to-floor take plus a repeatable reset. Use the existing particle engine. |
| Presets that share attachment work | Add Combed Fur, Leaves and satin ribbons first. Give them distinct silhouettes and movement. Add Velvet Pile and Scales as variants. |
| Soft body comparison | Balloon Cluster, then independent test shots for Inflated Suit and Marshmallow. Use the approaches that show legible compression and recovery at the target scale. |
| Live integration and release | Verify HMR swap and final operator recalls on the real output. Submit named presets, the editable project and required assets, output-scale stills/clips, and a performance record from the show machine. |

Use the original full-pipeline gate of **at least 30 presented FPS** at show resolution, with RGB/depth capture, HMR, Loom simulation, approved lighting and compositing active. Run the existing 10-minute live check for each shipping setup with the representative presets, dust burst and switches in the loop. Stress the worst preset separately, including a dense coat across the full frame and the maximum credible particle burst. Repeat with two tracked bodies and the final number of views where that mode is intended to ship. Record rolling 10-second FPS, p95/p99 and visible recall hitches separately, including the worst switch and first recall. Capture GPU time by pass when available, per-person pose age and cadence, particle and guide counts, graph pass counts and output size. A working demo or fixture GPU time is a reference measurement. Verify actual live performance on the studio machine.
