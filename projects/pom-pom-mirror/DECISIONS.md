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

## Four performers, one unit (owner, 2026-12-08, T2029b, engine T2040b)

Owner: "Need to be able to change through all available characters for all detected persons. I want
to prep for the 4 person max." This replaces the hand copies of the two sections above (`_b`, `_c`).

- **One component, `performer`, four instances** (`performer_1` to `performer_4`). It holds
  everything that hangs on one body: the 119 nodes downstream of the posed body (every look's
  kernels, topologies and geometries), `expression_generation`, and the four materials a look
  writes (`material_fur`, `material_fur_uv`, `material_skin`, `material_skin_uv`). Performer 1's
  nodes moved in with their ids, so its picture does not change; performers 2 to 4 are the same
  definition. The copies with `_b` and `_c` and their banks are gone.
- **What stays at the root, and why.**
  - The four Body Mesh In nodes: `body_live` (Slot 0), `body_b` (1), `body_c` (2), `body_d` (3), each
    with its posing kernel (`kernel_body_live` and `kernel_body_fixture` behind `source_body` for
    performer 1, `kernel_body_b`, `_c`, `_d`). The helper reads Body Mesh In off the root graph, so
    a body inside a component would not be served. Each is wired to its performer's `body` and
    `info` sockets.
  - The 17 mesh files, wired to 17 sockets of every instance: a mesh file is loaded off the root
    graph too.
  - Every shared material, slider, light and the room: one of each, read from inside by name.
  - The Dust motion sensor (`kernel_dust_motion`, `points_dust_motion`, `analyze_dust_motion`) and
    the crumble clock: one, on performer 1's body.
- **A look is a preset of the component's own bank** (`presets_wear`, Targets `parent`): the 18
  looks and Nobody, once. Each instance is its own look bank on the Panel. A look writes that
  instance's published keys and nothing else, so two performers never share a look value.
- **On and off are published switches (T2040b, new in the engine).** A published boolean whose
  target is a node's `@on` switches that node for its instance. Three kinds, and they AND on a
  geometry:
  - `show_<geometry>` (35): the look wears it.
  - `mode_<geometry>` (6): a mode bank holds it (Cables Hanging or Tethered, Fog body, Leaves
    fallen, Spheres glass and glint). This replaces the bank scope: the mode bank writes its switch
    on all four at any time, and the geometry draws only where the look also shows it.
  - `room` and `blacklight`: each of the 21 geometries Black Light re-dresses exists twice in the
    definition, once in its room material and once in its black-light material (suffix `_uv`).
    Black Light flips the pair and sets one number, `uv`, on the 17 kernels that dye or glow.
  A switched-off node costs no pass. The pass counts below are the same as before the change.
- **Scene banks write the same keys of all four instances.** `presets_blacklight` (3 keys each),
  `presets_density`, `presets_cables`, `presets_fog`, `presets_leaves`, `presets_ribbons`,
  `presets_silk`, `presets_spheres`, `presets_voxels`. The rows are generated by the build script
  from the one definition, so a bank cannot name three performers and miss the fourth. The engine
  has no target that means "every instance of this component" (filed as T2042b); until it has, the
  four rows per key are the stopgap, and they are generated, not typed.
- **`presets_source`.** Fixture is performer 1's alone (the definition holds a live body's vertex
  counts; Fixture writes the fixture's counts on `performer_1`). Live and Take set all four bodies.
- **`presets_looks` stays, as performer 1's bank with the room.** Each preset recalls the same
  look on `performer_1` and still carries what belongs to the room and to the Dust clock:
  `render_stage.environmentIntensity`, `light_key.shadowSoftness`, the skin and fur material
  values of the stage, the fur and Dust slider resets, the Dust switches, `presets_colour`. So the
  cue list, the start file and the operator's habit keep working, and it gains Nobody. Performers 2
  to 4 are recalled on their own instance and do not relight the room.
- **Sliders are shared.** A Fur, Voxels, Balloons (and so on) slider moves every performer that
  wears that look: the kernels read the slider by name from inside the unit.
  - **Fur length changed meaning.** Before, the look wrote `slider_fur_length` in metres (0.28,
    0.08, 0.045) and one slider could not serve Long Pom-Pom on one performer and Velvet Pile on
    another. Now each look holds its own length and the slider is a factor on it (1 = the look's
    length, 0.25 to 1.5). At 1 the lengths are the same numbers as before.
- **Mode banks are shared** (Spheres Glass or Carnival, Voxels Dressed or Plaster, ...): one bank,
  all four performers. `presets_spheres_b` is gone. Per-performer modes are possible later by
  moving a mode bank's keys into the look bank; nothing in the engine prevents it.
- **Dust on performers 2 to 4.** The grains and the body draw, and they follow the one crumble
  clock. That clock is armed by performer 1's Dust look (`presets_looks`), as before. With
  performer 1 in another look, another performer's Dust stands whole and does not crumble.
- **Draw order.** The renders list every geometry by path, performer by performer inside each
  former position (`performer_1/geometry_body performer_1/geometry_body_uv performer_2/...`).
- **Cost.** With performers 2 to 4 on Nobody a state compiles to the same pass count as before.
  The flattened graph is larger (four instances are inlined whether they draw or not). The
  flattener's rename of the second to fourth copy made every revision of the document five times
  slower to flatten; that is fixed in the engine (T2041b). Numbers are in the check list below.
- **A mapped parameter stays with the definition.** Velvet Pile wrote a second retained number
  under `geometry_coat.scale` (0.00248 beside 0.0022). The parameter is mapped to the strand's own
  width, a page cannot carry a map, and the retained number draws nothing: Velvet Pile renders
  byte-identical without it. The definition keeps the map with 0.0022.
- **The Panel.** The strip on every tab keeps Look (cue list and `presets_looks`, performer 1) and
  Body. A new first tab, Performers, holds `performer_2`, `performer_3`, `performer_4`, each a
  full-width bank of 19. The other tabs are unchanged.
- **How the file was made.** One script moved the nodes, published the keys and generated the bank
  rows from main's file; the stored state was then set by recalling the stored presets through
  `preset.recall`. Nothing was typed into the JSON.
- Checked (every state made from the file by `preset.recall`, rendered offline on the two-person
  take at 12 s and 40 s unless said; the pictures named here were looked at):
  - **Performer 1 does not change.** With performers 2 to 4 on Nobody, the frames are
    byte-identical (`cmp`) to main's file in Room and in Black Light for Long_PomPom, Combed_Fur,
    Marshmallow, Spheres, Fog, Voxels and Dust, and in Room for Velvet_Pile, Leaves and Suit
    (34 frames). Fixture with Long_PomPom at 12 s is byte-identical too.
  - **Performer 2 against its old copy** (Long_PomPom on performer 1, Room): Combed_Fur,
    Long_PomPom, Velvet_Pile, Voxels, Balloons, Marshmallow and Spheres are byte-identical at both
    times. Sequins differs in the last bit of a few pixels (PSNR 121 dB and 119 dB). Under Black
    Light, Voxels and Balloons are byte-identical; Combed_Fur at 40 s and Spheres at 12 s differ
    the same way (153 dB, 120 dB). Nothing is visible in a difference picture at eight times gain.
    The likely cause is draw order: performer 2's geometries now draw at each look's place in the
    list, not after all of performer 1's.
  - **Performers 3 and 4**, set to the take's two people in scratch copies (the take holds two):
    all 18 looks in Room, and Long_PomPom, Combed_Fur, Spheres, Voxels, Balloons, Marshmallow,
    Scales and Dust under Black Light. Long_PomPom on 3 beside Combed_Fur on 4 is byte-identical
    to main's performer 1 beside performer 2 in the same looks.
  - **All four at once**, 3 and 4 as shifted copies of the two people: Long_PomPom, Marshmallow,
    Balloons and Voxels in one frame, in Room and under Black Light. All four glow.
  - **Scene banks on four figures:** Density Lite thins all four coats, Voxels Plaster whitens all
    four, Spheres Carnival recolours all four (each figure's part of the frame differs; the empty
    part of the room does not). Fixture and Live compile and render with four looks on.
    The Fur length slider at 0.5 shortens Long_PomPom on performer 1 and Combed_Fur on
    performer 2 in one frame.
  - Dust on performer 2 beside Long_PomPom on performer 1 draws its painted body, whole.
  - **Passes**, compiled without a device, Take: every state is the count main's file gives.
    Performer 1 alone, Room and Black Light: Long_PomPom 123 and 60, Marshmallow 116 and 57,
    Spheres 140 and 67, Voxels 108 and 49, Dust 135 and 69, Leaves 121 and 59, Suit 140 and 79.
    With Long_PomPom on 1 and a look on 2: Combed_Fur 171, Velvet_Pile 155, Voxels 156, Sequins
    157, Balloons 166, Marshmallow 164, Spheres 188. All four on Nobody: 75. Four different looks:
    240, under Black Light 165.
  - **Size and time.** The file is 2.20 MB (was 2.41 MB). Root nodes 276 (were 446) and 162 in the
    definition. Flattened nodes 940 (were 466). Load 83 ms (was 45). Flatten about 50 ms (was 38;
    220 before the engine fix). Compile after it about 62 ms (was 50).
  - `never-effective.test.ts` and `node-names.test.ts` pass on the file.
- Not checked: any of this in the app (the Panel's Performers tab on a desk or a phone, a recall by
  a click, the start file's recalls, a morph), a third or fourth person on a live stream, frame
  times on the GPU, Dust's crumble on a performer other than 1.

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
- A hidden look's kernels still ran when this was written; since T2035b (below) they are held.
- Checked by render (Take, 12 s, two people so Slot 2 is empty; Long_PomPom, Marshmallow and
  Balloons on performers 1, 2 and 3; pictures looked at): the clump of balloons on the floor is
  gone in Room and in Black Light, and each frame is byte-identical (`cmp`) to the frame with
  performer 3 on Nobody, which is byte-identical to the frame of the file before this change.
- Not checked: the live stream (a person walking out and back in the studio), a third person,
  frame times on the studio box.

### In the four-performer file (2026-12-08, T2034b on T2029b)

The section above describes the file with three copies. The same rule is now in the one unit:

- All four bodies (`body_live`, `body_b`, `body_c`, `body_d`) have Absent After 0.75 s.
- All 56 Geometries of the Performer component (35 looks' draws and their 21 Black Light twins)
  have Visible set to `op('expression_generation').chan.present`. The unit already took its
  body's Info through the `info` socket for `generation`; `expression_generation` republishes
  `present` beside it. Each instance reads its own body: performer 1 `body_live`, 2 `body_b`,
  3 `body_c`, 4 `body_d`. It is a channel read on every frame, so a person walking in or out
  recompiles nothing.
- The relay's default for `present` is 1: with no stream at all (a render without a take, a
  process with no bridge) the looks draw, as the stored value `true` did in main's version.
- It combines with the look switches as it should: a look that is off has no passes (all four on
  Nobody is still 75); a look that is on over an empty slot keeps its passes and makes no draws
  (and since T2035b, below, runs none of them).
- Checked by render (Take, 12 s and 40 s, two people, so Slots 2 and 3 are empty; pictures
  looked at):
  - Long_PomPom, Marshmallow and Balloons on performers 1 to 3 is byte-identical to the same
    with performer 3 on Nobody, in Room and under Black Light, and both are byte-identical to
    main's file in those states. No clump of balloons.
  - Performer 4 on Balloons or on Long_PomPom, and performers 3 and 4 on Spheres and
    Combed_Fur together, are byte-identical to both of them on Nobody, in Room and Black Light.
  - Performer 1 alone against main's file after its T2034b: Long_PomPom, Combed_Fur,
    Marshmallow, Spheres and Fog, Room and Black Light, 12 s and 40 s: 20 frames, all
    byte-identical.
  - Performers 3 and 4 moved onto the take's two people (scratch copy): all four draw, and the
    frame is byte-identical to the one made before this change.
  - Pass counts are the ones in the list above, state by state.
- `never-effective.test.ts`: none of these reads waits at a frame, because the relay always
  publishes `present`. The ledger for this file is back to the Spot pad's one read.
- The nodes of the definition no longer lie on each other (98 moved down in their columns, 82
  overlapping pairs before, none now). Positions only.
- Times, headless, after the merge: load 38 ms, flatten 46 ms, compile 34 ms (main's file: 27, 6
  and 17). Main's B332 made its own file much faster; this one gained less because flatten here
  is mostly the instance copies (T2041b's remainder). Compile was 58 ms until T2043b.
- Not checked: the live stream (someone walking out and back), a third or fourth real person,
  Fixture with a live bridge connected (performer 1 reads `body_live`'s `present` in every
  Source, as in main's version, so a Fixture figure would hide while nobody stands in Slot 0).

### What feeds an absent performer is not run (2026-12-09, engine T2035b)

No change to the show file. The engine now holds every compute pass whose results reach nothing
but draws that are skipped this frame: an absent performer's body pose, its distance field, its
coats and their simulations. The plan and every pipeline stay as they are, so a person walking in
costs no rebuild.

- A held simulation keeps its state and goes on from it. A return after Absent After is always
  a new `generation` from Body Mesh In, and the looks start cold on that, as they did before.
- Measured headless at 1920x1080 on the two-person take at 12 s (medians of 120 frames, before
  and after): performers 3 and 4 in Balloons and Marshmallow on empty slots, 144 to 68 compute
  passes a frame, GPU 28.4 to 21.0 ms, CPU 10.6 to 6.3 ms, which is what the same two cost on
  Nobody (68 passes, about 22 ms, 6.5 ms). An empty room with looks on all four: 144 to 11
  passes, GPU 24.4 to 5.4 ms, CPU 9.0 to 2.6 ms; all four on Nobody is 11 passes and 3 to 5 ms.
- So a look left on an empty slot now costs what Nobody costs on the GPU. What it still costs is
  about 1 ms of CPU in an empty room (the frame compile reads its parameters, T2071b), and the
  memory of its buffers.
- Checked by render: 12 s and 40 s, Room and Black Light, performers 1 and 2 in Long_PomPom and
  Marshmallow with 3 and 4 on Nobody and with 3 and 4 in Balloons and Marshmallow, are
  byte-identical to the frames of the engine before the change and to each other. A clip from
  3.0 to 7.5 s, in which performer 2 walks in, is lost at 4.1 s and returns at 6.0 s, is
  byte-identical on all 135 frames; the return was looked at.
- Not checked: the live stream in the studio, frame times on the studio box.

### How long a lost body stays is a Panel slider (2026-12-09)

The owner found 0.75 s possibly too quick and asked for an easy way to change it. Slider
`slider_gone_after` (Panel, Body group, 0.25 to 5 s, default 0.75 s) drives Absent After on
all four bodies by expression. Checked on the two-person take, inside performer 2's 1.9 s
tracking gap: the slider at 0.75 s renders byte-identical to the plain 0.75 s the file had
before; at 3 s the body stays.

It was first a four-step bank, because Body Mesh In read this setting from its stored value
and ignored an expression. Engine row T2073b fixed that the same day, and the bank went.

## Open

- The list of fields HMR Studio does not yet provide has not been sent to that agent.

## The Room camera's angle is a Panel slider (2026-12-10)

The mirror stream is 960 x 936, a centre crop of the 16:9 render, so at the Room camera's composed
angle (34 degrees) the mirror shows only the middle 58 % of the picture's width and a performer near
the side is cut. `slider_view` ("View width", Panel group Body) drives `camera_stage`'s angle from
34 to 56 degrees; at 56 the mirror shows the full width the 16:9 picture had. Default 46. The render
stays 16:9: changing the project's output shape on a show day would touch every look.
