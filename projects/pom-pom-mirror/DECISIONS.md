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
  - Not done for performer 2: Black Light (the bank swaps performer 1's materials only, as it did for
    the fur), and the per-look variant banks (`presets_voxels`, `presets_spheres`).

## Open

- The list of fields HMR Studio does not yet provide has not been sent to that agent.
