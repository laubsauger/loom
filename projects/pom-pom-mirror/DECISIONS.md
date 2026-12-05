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

## Open

- The list of fields HMR Studio does not yet provide has not been sent to that agent.
