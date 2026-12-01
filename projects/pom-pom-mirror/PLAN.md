# Pom-pom mirror: plan for Phase 1A

SPEC row: T1887b. Decisions: [DECISIONS.md](DECISIONS.md). Input boundary: [HMR-BOUNDARY.md](HMR-BOUNDARY.md).

## What the survey found (2026-12-01)

Stock nodes do not reach fur. The parts that are missing, each with its row:

| Need | State today | Row |
|---|---|---|
| A kernel reads a second pointset (roots read the posed body, fibers read their guides, guides read the joints) | A kernel has one pointset input and one field texture | T1582b, the keystone |
| Roots sampled by triangle area that stay on their triangles | No scatter on a mesh, no index access in a kernel | T1888b |
| Fibers drawn as camera-facing tapered ribbons with a tangent highlight, casting shadows | Sweep stops at 1,000,000 vertices and has no camera facing. Beam takes no Material · WGSL and casts no shadow. `surface()` has no tangent and no light direction | T1889b |
| Guides that collide with the body and the floor | The Rope has no colliders and no bend stiffness | T1890b, solved in a kernel inside the network first |
| A live posed mesh from another process | Nothing exists | T1891b, Phase 2 |
| A rigged figure with a motion loop | `on-nothing.glb` has no clip | The fixture below |

A version built only from workarounds was considered and dropped. It would carry positions through a
16-bit float render (the trembling described in HMR-BOUNDARY.md), bake the root table into shader source,
and fake the highlight through the tint. None of it would survive into the live version.

## Order of work

1. **Fixture** (no engine work). A CC0 MakeHuman body through MPFB, one skin, close to the live body's
   vertex count, with one authored loop: stillness, overhead sweep, quick half-turn and hard stop,
   cross-arm pose, crouch with a lifted foot. Exported as a GLB with a baked clip. A second instance
   with a clip offset stands in for a second body.
2. **T1582b**, in its own worktree. Everything else reads through it.
3. **T1889b**, design note first (comparison with TouchDesigner and Notch), then the build, in its own
   worktree.
4. **T1888b**, the scatter and the attach, after T1582b lands.
5. **The network** `projects/pom-pom-mirror/pom-pom-mirror-show.loom.json` (one file since 2026-12-01; all looks are branches of it):
   - input boundary: one named points node that the fixture feeds now and the live adapter feeds later
   - roots with length and density masks per body region (longer at shoulders, forearms and hips,
     shorter near hands and feet)
   - guide solver kernel: about 512 guides of 6 to 8 points, pinned roots, gravity, damping, length and
     bend, capsules from the joints, the floor
   - fibers from guides, kept in their own surface neighbourhood, with a dense dark root layer
   - key, fill and rim against a restrained backdrop, self-shadow, floor contact
   - shedding and regrowth as a preset bank with a Layer per state, an operator panel (length, density,
     stiffness, damping, gravity, transition time, look preset, quality) and a debug view
6. **Evidence**: stills (front hold, side turn, crouch), a clip through `pnpm render`, frame timings at
   1920 x 1080 labelled as fixture results, guide and fiber counts.

Engine work runs in worktrees and reaches the main checkout only when the network is saved.

## Addendum of 2026-12-01: one performer, many looks

The owner delivered [handoff/materials-addendum/](handoff/materials-addendum/LOOM-MATERIALS-ADDENDUM.md)
with [WEBGPU-RESEARCH.md](handoff/materials-addendum/WEBGPU-RESEARCH.md). The pom-pom stays the first
preset and the default. The same network becomes preset-driven: Look, Colorway, deformation controls and
Perform cues on one board, with the body input, stage, lights and exposure shared, and each heavy branch
pruned by a Layer.

Order after the pom-pom:

1. **Crumble to Dust** (T1892b), a scene mode on the same fixture: the body erodes at one front, grains
   leave the surface with its position, normal and velocity, fall and settle on the floor, and a reset
   reforms the figure. It uses the existing particle lifecycle (examples E9, E41).
2. Looks that share the attachment path (T1893b): Combed Fur, Leaves, Satin Ribbons, then Velvet Pile
   and Scales.
3. Soft bodies (T1893b): Balloon Cluster, then test shots of Inflated Suit and Marshmallow.

What this changes in the engine work:

- Sprinkle and Lookup Attribute (T1888b) feed every look, so they are built once and stay general.
- The second pointset (T1582b) must also reach the Advanced Point Kernel, for the dust emitter.
- The line renderer (T1889b) takes ordered centerlines with width, tangent and colour and knows nothing
  about the solver. A ribbon with its own orientation is a later option of the same mode.
- The 30 FPS gate applies to every preset that ships, and a look change is recalled at a frame boundary
  with the incoming branch seeded at the current pose.

## Names, after the comparison with TouchDesigner, Notch and Houdini

[docs/hair-stack-td-notch-houdini-2026-12-01.md](../../docs/hair-stack-td-notch-houdini-2026-12-01.md)
found no Hair or Fur node in TouchDesigner or Notch: both reach fur with general operators. Loom follows
that. Working names: **Sprinkle** (scatter on a surface by area), **Lookup Attribute** (the attach),
**Copy** (a line on every root, a kernel until the node exists), Geometry mode **Lines** (was
"Strands"), lighting model **Hair**. "Guide" is the right word everywhere. "Fiber" misleads a Houdini
user, so the visible ones are hairs or strands. The solver stays a kernel first; the stock answer is the
Rope gaining colliders, a floor and a bend spring.

## Not in Phase 1A

The palms-together gesture, the live adapter, the two-player scenes and the painting concepts. The looks
of the addendum follow the pom-pom preset in the order above.
