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

## Open

- The list of fields HMR Studio does not yet provide has not been sent to that agent.
