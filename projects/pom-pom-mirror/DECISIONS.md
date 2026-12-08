# Pom-pom mirror: decisions

A live mirror that shows a full-body humanoid covered in dense, simulated, individually lit filaments.
Reference: Major Lazer "Light It Up" (Remix), Method Studios. The brief is in [handoff/](handoff/README.md).

Each entry has its date. Arithmetic that was not measured is marked as such.

## Scope (owner, 2026-12-01)

- This Loom work is **Phase 1A only**: fixture, groom, simulation, lighting, the operator control for
  shedding and regrowth, stills, a clip, and frame timings labelled as fixture results.
- The two-player prototype and the installation concepts come later.
- Gate: 30 FPS or better at **1920 x 1080 landscape** on the owner's Mac.
- The network comes first. Engine work in Loom is fine where the network is blocked. Each engine change
  gets a SPEC row and its own worktree, and never runs under the live project.

## Who provides the body (owner, 2026-12-01)

- Loom does not implement human mesh recovery. A parallel agent builds it in
  `/Users/flo/work/code/hmr-studio`, with `/Users/flo/work/code/depthcam-studio` as the sensor server.
  Loom may read those repositories. Loom does not edit them.
- **HMR Studio sends posed vertices and joints. Loom attaches the roots, simulates and renders.**
  Loom does not decode the rig parameters. See [HMR-BOUNDARY.md](HMR-BOUNDARY.md) for the reasons and
  the costs.
- The Phase 1A fixture feeds the same boundary, so the groom work does not wait for HMR Studio.

## Transport (owner, 2026-12-01)

- For now everything runs locally on the owner's machine with plain 32-bit float vertices. No network
  work is planned.
- Production will most likely be wired, with the cameras and the services in one place. It is not yet
  certain that the data has to cross a network at all.
- The cheaper transports in [HMR-BOUNDARY.md](HMR-BOUNDARY.md) are options with known costs. They are
  not built until a measured problem asks for one.
- The priority is the art: fidelity, motion and lighting.

## Engine work (2026-12-01, after the capability survey)

- Stock nodes do not reach fur. [PLAN.md](PLAN.md) lists what is missing and the order of work.
- A version built only from workarounds inside the network was dropped: none of it would survive into
  the live version, and one of its steps carries positions through 16-bit floats.
- Rows: T1887b (this project), T1582b (a kernel reads a second pointset), T1888b (scatter on a mesh and
  attach), T1889b (strands and a hair lighting model), T1890b (guide colliders, in a kernel first),
  T1891b (live mesh input, Phase 2).

## Addendum (owner, 2026-12-01)

- The brief grew: [handoff/materials-addendum/](handoff/materials-addendum/LOOM-MATERIALS-ADDENDUM.md).
  One network and one operator panel carry several looks. The pom-pom is the first preset and the
  default. Crumble to Dust is next (T1892b), then the looks that share the attachment path, then the
  soft bodies (T1893b). [PLAN.md](PLAN.md) has the order.
- The owner asked for a look at how TouchDesigner builds this from general operators, "so that we don't
  make too bespoke of a node". Result: no Hair node. The pieces are general operators with
  TouchDesigner's names where one exists. See the names in [PLAN.md](PLAN.md).
- The reference sheets of both briefs are kept in the repository for this project. They are published
  Method Studios stills and have to come out before the repository is made public.

## Two performers (2026-12-05, T2029b)

- **Working offline.** The Body bank (`presets_source`) has a third preset, **Take**: as Live, with
  `body_live` and `body_b` on Source Take. Both name
  `media/pom-pom-mirror/takes/two-people-20261204-d.loomtake` (slots 0 and 1). The take shows real
  people, is git-ignored and lives only on the owner's machine; no frame of its camera picture goes into
  the repository. Fixture and Live put both nodes back on Source Live.
- `pnpm render` recalls no preset. To render a state, write a copy of the file with the presets' values
  and `on` maps applied to the nodes and render the copy.
- Checked: the stored file renders byte-identical to the commit before (2 s, Fixture); in the take state
  with performer 2 on Nobody the frames at 12 s and 40 s are byte-identical to the commit before with
  the take set by hand. Frame 0 of this file differs between two runs of the SAME file, so it is no
  reference; warmed frames repeat.
- Not checked: recalling Take in the app (the preset was applied by a script, not by `preset.recall`).
- **Structure for performer 2's looks: plain copies with suffix `_b`, for now.** Tested on Voxels in a
  scratch copy, nothing of it is in the file:
  - One component per look, two instances, the Renders naming `instance/geometry_voxels` in `scenes`:
    with both instances on it compiles and draws two figures (183 passes against 123), and a bypassed
    instance costs no pass (150 and 156 with one off). But a Render that names a geometry inside a
    BYPASSED instance does not compile: `compiler/source-reference-missing`, "a path that reaches no
    node". `flattenComponents` (`src/compiler/flatten.ts`, the muted/bypassed branch) does not inline a
    bypassed instance, so `synthesizeSourceReferenceEdges` (`src/compiler/source-reference-edges.ts`)
    finds nothing at the path. A look that is off would stop the show. Engine gap, not worked around.
  - A second shape does compile in all four on/off states with the same pass counts: the SIMULATION in
    the component with a points output, the Geometry at root, one per performer, switched by the bank.
    It was only compiled, not rendered. It pays off only when performer 1 moves into instances too:
    `presets_source`, `presets_blacklight`, `presets_voxels`, `presets_spheres` and the looks bank write
    parameters of nodes that would then sit inside a component, where a root bank cannot reach; each
    becomes a component parameter. That is a migration of 18 looks with its own pixel proof.
  - So each look performer 2 gets is a copy of its nodes down to the body and its field
    (`kernel_body_b`, `sdf_body_b`, `expression_generation_b`). Mesh files, materials and the look's
    sliders are shared with performer 1. The copies hold the Live values of `presets_source` (`body_b`
    is always a live body). A change to a look's kernel has to be made twice until the migration.
  - Performer 2's bank (`presets_looks_b`, group Performer 2 on the board) now reads Nobody,
    Combed_Fur, Long_PomPom, Velvet_Pile, Voxels, Sequins, Balloons, Marshmallow, Spheres. Passes
    compiled in the Take state, performer 2 on Nobody against on the look (performer 1's look in
    brackets): Velvet_Pile 108 to 140 (Voxels), Voxels 107 to 140 (Velvet_Pile), Sequins 108 to 142
    (Voxels), Balloons 109 to 152 (Sequins), Marshmallow 118 to 159 (Balloons), Spheres 116 to 181
    (Marshmallow). Counted by a compile without a device; frame times were not measured. The load
    warning's texture estimate rose from 6328 MB to 6803 MB against the 4096 MB budget.
  - Black Light and the variant banks for performer 2 followed the same day: next section.

## Scene controls act on every performer (owner, 2026-12-05, T2029b)

- The owner: "black light needs to affect both. all the stuff in the scene needs to work with 1-x no?"
  **Rule: a scene-level control acts on every performer.** A bank or control that writes a node of
  performer 1's body chain writes the `_b` twin too, in every preset. A new look copied for performer 2
  is not finished until every bank that names one of its nodes names the copy.
- What belongs to ONE performer is the look: `presets_looks` and `presets_looks_b`, and what only those
  write. Everything else is the scene.
- What each bank does for performer 2:
  - `presets_blacklight`: swaps the materials of performer 2's geometries as it does performer 1's
    (`geometry_body_b`, `geometry_coat_b`, `geometry_velvet_b`, `geometry_nap_b`, `geometry_voxels_b`,
    `geometry_marshmallow_b`, `geometry_sequins_body_b`, `geometry_balloons_body_b`,
    `geometry_spheres_glass_b` with its blend, `geometry_spheres_glint_b`) and sets `uv` on
    `kernel_hairs_b`, `kernel_voxels_b`, `kernel_sequins_b`, `kernel_balloons_b`, `kernel_spheres_b`.
    The materials whose `uv` it sets (`material_sequins`, `material_balloons`, `material_spheres`) are
    shared and reached both already.
  - Two black-light materials are per performer, because a look writes into them:
    `material_fur_uv_b` reads `material_fur_b`'s shadow absorption (as `material_fur_uv` reads
    `material_fur`'s), and `material_skin_uv_b` is performer 2's dark skin. `presets_looks` writes
    `material_skin_uv.color` (Scales makes it violet); with one shared material performer 2's skin would
    turn violet under performer 1's Scales. None of performer 2's looks changes that colour, so
    `material_skin_uv_b` holds it as a fixed value. A look for performer 2 that needs another one adds
    `material_skin_uv_b.color` to `presets_looks_b`.
  - `presets_density`: Full and Lite set `kernel_hairs_b.capacity` and `topology_strands_b.rows` to
    the same numbers as performer 1's.
  - `presets_source`: names `kernel_velvetskin_b.capacity`, `kernel_sequins_b.jumpSpeed` and
    `kernel_voxels_b.snap`, with the LIVE values in all three presets. This differs from performer 1 on
    purpose: Fixture replaces performer 1 by the mesh file (18,394 vertices, its motion tuning);
    `body_b` is a live body in every preset (18,439).
  - `presets_voxels` (Dressed, Plaster): one control, both performers. It writes the six colours of
    `kernel_voxels_b` too. It only writes values, and a scoped bank's values are not held back by the
    look, so it works whichever performer wears Voxels.
  - `presets_spheres` (Glass, Carnival) stays performer 1's, and performer 2 has `presets_spheres_b`
    (scope `presets_looks_b`), beside it in the board's Spheres group. Reason: this variant switches
    two geometries (glass, glint). A scoped bank switches a node on only where its ONE scope bank does
    (`src/domain/presets/bank-scope.ts`), so `geometry_spheres_glass_b` named in `presets_spheres`
    would be held off for good, and switched off again on every look change of performer 1. Leaving
    the empty glass on in Carnival would be an amount at 0. Engine gap, not worked around: a bank
    cannot be a mode of two look banks. `mesh_spheres_b` exists for the same reason: the variant picks
    the sphere mesh (80 or 320 triangles), and a shared mesh would give one performer the other's.
  - The sliders of a look (Voxels cell, Spheres size, Balloons, Marshmallow, Sequins, Dye share) were
    already read by both chains by name.
- Left per performer, on purpose:
  - The four Fur sliders (`slider_fur_length`, `_stiffness`, `_damping`, `_gravity`). `presets_looks`
    writes them, so they are part of performer 1's look; performer 2's guides get the same four numbers
    from `presets_looks_b`. Driving `kernel_guides_b` from the sliders would make performer 1's look
    change performer 2's fur. A hand on a Fur slider moves performer 1 only.
  - `render_stage.environmentIntensity`, `light_key.shadowSoftness` and `render_stage.mirrorExclude`
    are written by performer 1's look only. There is one room; performer 2's look does not relight it.
- Checked by render (Take, 12 s and 40 s, presets applied to scratch copies by script, every picture
  looked at):
  - Black Light with performer 2 in each of its seven looks beside a different look on performer 1
    (fur beside Voxels, Spheres beside Scales, Sequins beside Balloons, Velvet Pile beside
    Marshmallow, and three of them the other way round): both figures glow, and performer 2's skin
    stays dark under performer 1's violet Scales.
  - Fixture and Live with performer 2 in fur compile and render. With no body on its slot performer
    2's fur draws as a thin line at the origin; that was so before (an empty slot holds no pose,
    T2028b) and is not fixed here.
  - Density Lite thins both coats. Voxels Plaster turns both figures white. `presets_spheres` and
    `presets_spheres_b` set to opposite variants give one Glass and one Carnival figure, both ways.
  - With performer 2 on Nobody, the stored file and the Take state render byte-identical (`cmp`) to
    the commit before, in Room and in Black Light, at 12 s and 40 s (eight frames).
  - `never-effective.test.ts` and `node-names.test.ts` pass on the file.
- Not checked: recalling any of these presets in the app (`preset.recall`; the scope rule for
  `presets_spheres_b` was read in the source and applied by the script, not run), the Panel board
  with the second Spheres bank on a phone, pass counts and frame times.

## Performer 3 (2026-12-08, T2029b)

- Three people in the studio. Performer 3 has ONE look, Balloons, built the way performer 2's looks
  are: plain copies with suffix `_c`, the same stopgap until looks move into components.
- Copied, only what performer 2's Balloons reads: `body_c` (Body Mesh In, as `body_b`, Slot 2),
  `expression_generation_c`, `kernel_body_c`, `sdf_body_c`, `sprinkle_balloons_c`,
  `kernel_balloons_anchors_c`, `kernel_balloons_c`, `geometry_balloons_c`,
  `geometry_balloons_body_c`, and `material_skin_uv_c` (the dark skin under Black Light, a fixed
  value as performer 2's). The balloon meshes, `material_balloons`, `material_balloons_body` and
  the four Balloons sliders are shared by all three. No fur chain and no other look.
- `presets_looks_c` (group Performer 3 on the board, beside Performer 2, on every tab): Nobody,
  Balloons. It switches the two geometries. Performer 2's bank is three cells narrower for it.
- Scene banks: `presets_blacklight` swaps `geometry_balloons_body_c`'s material and sets
  `kernel_balloons_c.uv`; `presets_source` sets `body_c.source` (live in Fixture and Live, the take
  in Take). No other bank names a node that was copied (audited by script over every bank).
- `studio-mirror.start.json` recalls `presets_looks_c=Balloons`.
- Checked by render (Take, 12 s and 40 s, presets applied to scratch copies by script, pictures
  looked at):
  - With performer 3 on Nobody the frames are byte-identical (`cmp`) to the commit before, in Room
    and in Black Light, with Long_PomPom and Marshmallow on performers 1 and 2 and with the stored
    looks (eight frames).
  - In a scratch copy with `body_c` on Slot 1 and performer 2 on Nobody, a Balloons figure stands
    beside performer 1's fur in Room and glows under Black Light with its skin dark.
  - Passes, compiled without a device, Take, Long_PomPom and Marshmallow on: 164 with performer 3 on
    Nobody (as before), 207 on Balloons; under Black Light 98 and 135. The load warning's texture
    estimate rose from 6866 MB to 7040 MB.
  - `never-effective.test.ts` and `node-names.test.ts` pass on the file.
- **An empty Slot 2 draws a clump of balloons on the floor at Stage Point.** The take holds two
  people, so the file as stored shows it. Lost: Hide does not remove it (rendered): Hide puts every
  vertex at Stage Point, which empties a Surface but not instances seated on the body. `body_c`
  keeps Lost: Hold, as `body_b`. Until an input that is absent can switch a look off, the operator
  puts Performer 3 on Nobody while nobody is in the third slot.
- Not checked: a third person on the live stream, recalling the presets in the app, the board on a
  phone, frame times.

## A body nobody is in draws nothing (2026-12-08, T2034b)

- Owner: on tracking loss the character should stop rendering, so a stale figure does not stand
  frozen in front of the others.
- Every Geometry that hangs on a body (50: 35 on `body_live`, 13 on `body_b`, 2 on `body_c`; found
  from the wires by script) has Visible set to `op('<its body>').chan.present`. `present` is 0
  before anyone has stood in the slot and once its person has been missing from the stream for
  longer than Absent After; it does not fall on a dropout shorter than that. Absent After is 0.75 s
  on all three bodies: longer than the tracker loses someone who is crossed in front of, short
  enough that an empty figure is gone before it is read as one.
- Nothing else changed: no bank, no look parameter, no slot rule. Lost stays Hold (within Absent
  After the held pose is what should be seen). The stage, the floor and the cyc are not on a body.
- What the body shed and left in the room goes with it too (`geometry_dust`, `geometry_grains`,
  `geometry_leaves_fallen`, `geometry_fog`): they are wired to the body like the rest. Take their
  Visible back to on if a floor of leaves should outlast the performer.
- A hidden look's kernels still run (T2035b); its draws are not made. Nobody stays the cheaper
  state for a performer who is not coming.
- Checked by render (Take, 12 s, two people so Slot 2 is empty; Long_PomPom, Marshmallow and
  Balloons on performers 1, 2 and 3; pictures looked at): the clump of balloons on the floor is
  gone in Room and in Black Light, and each frame is byte-identical (`cmp`) to the frame with
  performer 3 on Nobody, which is byte-identical to the frame of the file before this change.
- Not checked: the live stream (a person walking out and back in the studio), a third person,
  frame times on the studio box.

## Open

- The list of fields HMR Studio does not yet provide has not been sent to that agent.
