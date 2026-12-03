# Mesh SDF: a signed distance to the posed body for point kernels (T1955b)

**Date:** 2026-12-02. **Row:** §T1955b (history: §T1906b, §T1920b, §T1913b). **Consumer:** every simulated
look of `projects/pom-pom-mirror/pom-pom-mirror-show.loom.json`, first the ribbon strip solver
(`kernel_strips_ribbons`).

## The problem

Every simulated look collides with capsule stand-ins built from 14 landmarks. Where two capsules overlap
(raised arm and torso, forearms crossed on the chest, hand at the hip, the top of the thigh) a pinched strand or
cloth cell cannot be outside both, and sits 5 to 50 mm inside one; ribbons snag in the half-turn. The posed body
is already on the GPU every frame as a mesh pointset: the fixture (Mesh File In, a clip, 18,394 vertices,
36,784 triangles) and the live body (Body Mesh In, MHR, 18,439 vertices, 36,874 triangles). Both are closed
two-manifolds (every edge used by exactly two triangles, consistently wound, Euler characteristic 2, outward:
measured from the files on 2026-12-02).

## Decision

1. A new node, **Mesh SDF** (`meshSdf`, kind `sdf`, a node named `sdf_body`). Input `mesh`: any pointset that
   claims a mesh (`position` plus its triangle list). Output `out`: the field, a pointset that is a regular
   LATTICE of N × N × N cells carrying `distance: f32` (metres, negative inside), claimed as
   `grid:NxNxN` (sheets are z slices), plus the lattice frame (where it sits, its cell) which the GPU writes
   every frame and the edge names (`lattice`, below).
2. **A separate node, not a mode of Body Mesh In or Mesh File In.** It takes any mesh: the fixture, the live
   body, a kernel-deformed mesh, a set piece. A mode would be built twice and could serve only those two
   producers. Houdini (VDB from Polygons) and Unity (MeshToSDFBaker) make the same cut.
3. **Point Kernel and Point Kernel (Advanced) take it on a new optional input, `sdf`**, and a kernel that calls
   `sdfAt(p)`, `sdfGrad(p)`, `sdfPrevAt(p)`, `sdfPrevGrad(p)` or `sdfBand()` gets those helpers generated into
   its prelude. Unwired or unread, it binds nothing and changes no byte of any shipped kernel (§V309). The
   kernels' one `lookup` is already taken by every consumer (the strip solver reads its roots, the fur guides
   theirs), so the field cannot ride it; and a field is not read by slot, it is read by POSITION, so it gets
   its own input with its own helpers rather than a `lookup2`.
4. **The field is exact at every cell centre, clamped to a narrow band**: a cell stores
   `sign × min(|d|, Band)`, where `|d|` is the exact distance from its centre to the nearest triangle and Band
   is Band Cells × the cell. Queries interpolate trilinearly between the eight cells round the point.
5. **The box follows the body every frame**: the mesh's bounds, measured on the GPU this frame, made a cube,
   padded by Band Cells + 1 cells each side. The cell is the cube's side over Resolution, so it is derived from
   the parameter as the row asks.
6. **Sign is the winding number along a ray**, counted from signed crossings, so it stays right where two parts
   of the body interpenetrate (a hand pressed into the hip): a point inside both is inside (winding 2), where
   ray parity would call it outside.

## How the others do it

| | What the SDF is built from | Per frame for a deforming mesh | Structure | Sign | Beyond the band | Resolution |
| --- | --- | --- | --- | --- | --- | --- |
| **TouchDesigner** POPs | Field POP fields are analytic shapes (sphere, box, tube, plane) with a Signed Distance output; no POP builds an SDF from a mesh in the docs read (https://docs.derivative.ca/Field_POP) | not stated | not stated | analytic | analytic | not stated |
| **Notch** Mesh Distance Field Affector | a mesh, into a "signed distance field 3D voxel texture" | "Allow Animation: allow animation in the mesh to be accounted for" | dense 3D texture, SDF Width/Height/Depth | not stated | not stated (Radius limits the range) | three counts (https://manual.notch.one/2026.1/en/docs/reference/nodes/particles/affectors/mesh-distance-field-affector/) |
| **Houdini** VDB from Polygons, VDB Collider | polygons | VDB Collider "Animated (Deforming)" rebuilds a `surface` VDB and a `vel` VDB every frame and interpolates both across substeps | sparse VDB narrow band, Exterior and Interior Band in voxels | flood fill by default; "Preserve Holes" uses the generalized winding number | Fill Interior extends the inside, for "more accurate collision detection" | Voxel Size (https://www.sidefx.com/docs/houdini/nodes/sop/vdbfrompolygons.html, …/vdbcollider.html) |
| **OpenVDB** meshToVolume | triangles voxelised into a narrow band (default 3 voxels out and in), with an optional polygon-index grid | per call | sparse narrow band | flood fill, optional interior test; independent of polygon orientation | background value | voxel size (https://www.openvdb.org/documentation/doxygen/MeshToVolume_8h.html) |
| **PhysX 5** dynamic triangle meshes | the mesh, at cooking | not stated (baked) | sparse subgrids plus a coarse dense background; or dense | not stated | the coarse background SDF | spacing, subgrid size, band as a share of the diagonal (https://nvidia-omniverse.github.io/PhysX/physx/5.1.3/docs/RigidBodyCollision.html) |
| **Unity** VFX Graph SDF Bake Tool | the mesh, at run time; the documented example re-bakes a skinned mesh every frame at max resolution 64, "baking an SDF is a resource-intensive operation" | yes (`BakeMesh` + re-bake) | dense Texture3D | "refinement passes on the sign", method not named | dense, whole box | maxRes along the largest side (https://docs.unity3d.com/Packages/com.unity.visualeffectgraph@16.0/manual/sdf-bake-tool-api.html) |
| **SDFGen** (Batty), the textbook CPU method | triangles: exact distance in a band round each triangle's box | per call | dense | ray-crossing PARITY along x | fast sweeping in 8 directions | dx (https://github.com/christopherbatty/SDFGen, makelevelset3.cpp) |
| **Loom today** | capsules round 14 landmarks, inside each kernel | yes | none | per capsule | exact for capsules | none |
| **Loom (this)** | triangles: exact distance in a band round each triangle's box, on the GPU | yes, every frame, and last frame's is kept for substeps | dense cube, Resolution³ | signed ray crossings along z (winding number) | outside clamped to +Band, gradient zero; inside the way out through the band (Fill Interior, §T1963b) | Resolution along the cube's side, cell derived |

What carries over: the narrow band round each triangle's box is Batty's and OpenVDB's first step; the per-frame
rebuild with last frame's field kept for substeps is Houdini's VDB Collider; the resolution along the longest
side is Unity's; the dense grid is Notch's and Unity's. What is left out, and why, is below.

## Building it: four passes, every frame

1. **Frame** (one workgroup): min and max over the vertices, a tree reduction in workgroup memory. Writes the
   lattice frame: the cube round the bounds, `cell = longest side / (Resolution - 2 (Band Cells + 1))`, the
   origin (the centre of cell 0, 0, 0), Band in metres. One dispatch, no atomics.
2. **Clear** (one thread a cell): every cell's distance word to the bits of Band; every winding count to 0.
3. **Splat** (one thread a triangle): for each cell whose centre lies in the ball round the triangle that holds
   every point within Band of it, the exact point-triangle distance (Quilez's udTriangle: the plane inside the
   three edge planes, else the nearest edge, with every per-triangle term worked out once), lowered into the
   cell with `atomicMin` on the f32 bits. Non-negative f32 bit patterns order as u32, so the minimum is exact,
   and a cell starts at Band, so the result is already `min(|d|, Band)`. Every cell within Band of the surface
   is in the ball of its nearest triangle, so every such cell is exact. A cheap plane test skips cells further
   than Band from the triangle's plane. Then the WINDING: the triangle projected on the xy plane, each column centre
   (x, y) inside it (exact edge functions, below) adds ±1 (the sign of the projected area) to the first cell of
   that column above the crossing, with `atomicAdd`.
4. **Sign** (one thread a column, walking z): a running sum of the column's counts is the winding number at each
   centre; a centre whose winding is not 0 is inside, and its distance is negated in place. Walking z (the
   slowest axis of the lattice) makes neighbouring threads read neighbouring words.
5. **Fill** (Fill Interior, on by default, §T1963b; one thread a cell, one pass a jump): see below.

**Watertight crossings.** A column through a shared edge must be counted by exactly one of the two triangles
(by both, or neither, where the edge is a silhouette and the two crossings cancel). Each edge's function is
evaluated from its two vertices in INDEX order, so the two triangles that share it compute the same number and
flip its sign exactly; a point exactly on an edge goes to the triangle for which the edge is a top or left edge
(the rasterisation rule). This is exact for any column through an edge; a column through a VERTEX is exact as
long as the device does not fuse the edge function's two products differently for its two ends (an FMA
contraction can do that), which needs a column centre that coincides with a vertex exactly. The test meshes
keep their vertices off the column centres by construction; for a scanned body it is a measure-zero event that
would flip one column of one frame.

**Determinism.** §V74 bars atomics from the lifecycle path because their ORDER is nondeterministic. The two used
here cannot see order: a minimum of exact values and a sum of ±1 integers are the same whatever order the
threads arrive in, so the field is bit-identical from run to run and between devices that agree on f32
arithmetic. The Dawn test asserts two builds of the same mesh are equal word for word.

### The interior beyond the band (§T1963b)

Without it a point deeper inside than Band read −Band and a zero gradient, so it got no push: the pom-pom
suit and marshmallow have vertices well inside where pressed limbs put their goals, and every look fell back
to capsules there. Houdini's VDB from Polygons has the same step as a toggle, Fill Interior.

**What a cell beyond the band holds:** −min over the band's inside cells s of (|c − s| + |d(s)|), the way out
through the best cell of the band. By the triangle inequality it is never less than c's distance to the mesh,
so a point is never told it is shallower than it is. On the inward normal of c's nearest surface point, any
band cell within √3/2 cells of a point of that normal (inside the band, which Band Cells ≥ 2 leaves room for)
offers at most the distance plus √3 cells, so the best is within √3·h of exact. Where the nearest surface is
flat and a band cell lies on the normal (a box's face), it is exact. It is 1-Lipschitz like a distance, so the
gradient of its interpolant points out of the body and is continuous where the fill meets the band.

**How: jump flooding** (Rong and Tan 2006) of the band's inside cells, which here is cheap where it was not for
the whole field (below): only the cells beyond the band do any work, every other thread reads one word and
leaves. The sign pass seeds them with "none" in the winding buffer (its counts are spent by then); each jump,
from the largest down to 1, lets a cell take, of its own seed and the seeds of the 26 cells a jump away (a band
cell is its own seed), the one through which the way out is shortest; a resolve writes −max(way out, Band).
The jumps are derived: the mesh spans at most `N − 2 (Band Cells + 1)` cells along any axis and a cell inside
lies within half of that of the surface (a ray along an axis leaves the body inside the box both ways), so the
first jump is the smallest power of two whose jumps down to 1 cover it: 32, 16, 8, 4, 2, 1 at 96. Two seed
buffers alternate (the winding buffer and one more), so no thread reads a word another writes in the same pass
and the build stays bit-identical run to run (asserted).

Measured on Dawn (`mesh-sdf.gpu.test.ts`): a box's interior exact at every cell; an icosphere of radius 0.4 at
Resolution 48 within 0.12 of a cell of exact at every one of its 20,480 cells beyond the band (a CPU
simulation of the same algorithm gave 0.13 at Resolution 48 and 64: jump flooding misses the true minimum at
about half those cells, but only by up to 0.13 cells, far inside the √3 the bound allows); probes 0.14 to 0.28 m deep read their depth within 0.04 cells, their
gradient within 6° of the radius, and a push by −gradient × distance lands within 0.04 cells (0.8 mm) of the
sphere.

### Build Once (§T1966b)

A seats kernel wants the field of the REST pose (a canon body), to reject roots in creases instead of
hand-placed regions; rebuilding a field that never changes every frame would cost the whole build. **Build:
Once** builds it on the first frame and then encodes none of its passes, until something asks.

How Loom decides "something asks", by what its other once-run pieces already do:

- **A first run.** T510's `firstRun` (a kernel seeds itself when its storage was allocated or cleared since
  the last submitted frame) is the precedent: a build is due when a buffer it binds is fresh or cleared (a
  device rebuild, a seek), and when it has not run under the installed program (the first frame, any
  structural recompile, which may have changed what feeds it).
- **The input's own change, where the backend sees it.** A Mesh File In or Body Mesh In feeds its buffers
  from a media source with a frame id (T1353b); a build whose passes bind a buffer written from its source
  this frame rebuilds. So a mesh file that loads after the first frame, a new topology, or a fed pose is
  picked up without being asked. The splat binds the mesh's triangles, which are always fed, so this holds
  for a kernel-deformed mesh too whenever its triangles are re-fed.
- **A generation number.** Body Mesh In's `generation` channel rises on every discontinuity ("Reset a
  simulation or a binding when it changes"), and the show's kernels compare a `generation` parameter bound to
  it. The node's **Generation** parameter is the same idiom: a change rebuilds. Bound to
  `op('source_body').chan.generation`, a new person or a new reference capture rebuilds; typed by hand, it is
  the manual rebuild.

A Rebuild PULSE is not built: a pulse fires a bus command (§V125), and a per-node command that reaches the
backend (a scoped buffer reset; today `runtime.resetFeedback` with node ids resets textures only) is its own
row. Generation covers the manual case.

The mechanism is general: a dispatch pass can say `build: true` (`plan.ts`); the backend groups a node's
build passes, decides once per render whether that build is due (`decideBuilds`), and the encoder skips the
rest. The field is then one plain buffer, not a pair (a swap would alternate the halves under a field built
once), so `sdfPrevAt` reads the same field as `sdfAt`. Asserted on Dawn by the passes encoded per render
(none after the first frame, all of them on the rebuilding frame) and by what a kernel reads while the mesh
moves under a field that stands.

### Why not the alternatives

- **Jump flooding** (Rong and Tan 2006) spreads nearest seeds over the whole grid in log₂ N passes, each reading
  26 neighbours per cell: at N = 128, seven passes over 2.1 M cells, about 400 M reads a frame, for a result
  that is approximate, and it still needs a separate sign pass. Collision reads the band, which the splat makes
  exact directly. Unity's per-frame example runs at 64 because a whole-box rebuild costs that much.
- **Winding number per cell** (Jacobson et al. 2013): 37,000 terms per cell. Exact and robust to holes, but
  10¹¹ terms a frame at N = 96. The ray count gives the same integer for a closed mesh at one triangle pass.
- **Sign from the nearest triangle's normal** (angle-weighted pseudo-normals, Bærentzen and Aanæs 2005) needs the
  nearest triangle per cell and a closed mesh WITHOUT self-intersection. A pose that presses a hand into the hip
  is a self-intersection; it is exactly the case this row is about.
- **Ray parity** (SDFGen) calls a point inside both the forearm and the chest outside (parity 2). Signed
  crossings call it inside.
- **Sparse bricks** (VDB, PhysX): a narrow band in bricks needs an allocator per frame (atomics with an order,
  or a sort). The dense cube at the resolutions measured below is cheap enough; bricks become worth it above
  about 160³, recorded as a follow-up.
- **A 3D texture** (Notch, Unity) would give hardware trilinear filtering, but Loom has no 3D texture and an
  r32float texture is not filterable on Tier B. A storage buffer read with eight loads is the portable route,
  and it is what the kernel already binds.

## Reading it from a kernel

```wgsl
let d = sdfAt(x);                    // metres, negative inside, +sdfBand() outside beyond the band
if (d < margin) {
  x += sdfGrad(x) * (margin - d);    // out along the field to exactly `margin`
}
```

| Helper | Meaning |
| --- | --- |
| `sdfAt(p: vec3f) -> f32` | This frame's signed distance at p, trilinear between the eight cell centres round it. |
| `sdfGrad(p: vec3f) -> vec3f` | The unit gradient of that interpolant (out of the body), or zero where the field is flat (beyond the band, outside the box). |
| `sdfSample(p: vec3f) -> vec4f` | Both from one sampling (§T1965b): `vec4f(sdfGrad(p), sdfAt(p))`, bit for bit, from eight loads where calling the two takes sixteen. |
| `sdfPrevAt(p)`, `sdfPrevGrad(p)`, `sdfPrevSample(p)` | Last frame's field, the same way. On the first frame, or after the field was rebuilt from nothing, they read this frame's. |
| `sdfBand() -> f32` | This frame's band in metres: `sdfAt` never reads above +this; below −this only inside, with Fill Interior. |

`mix(sdfPrevAt(x), sdfAt(x), f)` at the substep's fraction f is the surface moving through the frame, the way
Houdini's VDB Collider interpolates its surface across substeps, so a fast arm pushes the cloth instead of
appearing inside it.

**Precision.** At a cell centre the value is the exact distance (f32). Between centres the interpolant is exact
where the distance is linear over the eight centres (a flat face) and otherwise errs by at most
`h² / 8 × (sum of the distance's second derivatives)`, which for a limb of radius R at its surface is about
`h² / (8 R)`: 1.25 mm on a 4 cm forearm at a 2 cm cell, 0.3 mm on the shoulder. The gradient is exactly the face
normal where the distance is linear.

**Outside the box** the read is clamped to the box: the outermost cells are further than Band from the mesh by
construction (the padding), so a point outside reads +Band and a zero gradient.

### The edge: a pointset with a lattice frame

The field rides an ordinary pointset edge: N³ points (the cells), one attribute `distance: f32`, a `grid:NxNxN`
claim, and one more optional fact on the edge, `lattice: { buffer, half, offset }`, naming the words where the
GPU wrote this frame's frame. This is the shape `count` already has (T322: a GPU-resident fact a pointset edge
carries beside its regions) and `bounds` (T1598b), and it costs every other consumer nothing: a node that
builds its own edge description drops it, which is the safe direction (the kernel refuses an `sdf` input that
carries no lattice, by name). The buffer is a pair, so its other half holds LAST frame's field and frame, which
is what `sdfPrev*` read; the §V22 swap after the last consumer makes that free.

Why not a new port kind: a `volume` kind would be the cleaner type, but it needs the compiler's output slots,
payload propagation, the compile context, port compatibility, the zod schemas, component sockets, the library
search and the editor's port colours, for one producer and one consumer. The pointset edge already carries all
of that, a lattice IS points on a grid (T1587b's sheets), and a kernel can still read the cells by slot on its
`lookup` if it wants the raw lattice. Recorded as a follow-up if a second volume producer appears.

Layout of one half (words): 0-2 origin (centre of cell 0, 0, 0), 3 cell, 4 band (m), 5 built (1 once
written), 8-10 the mesh's min, 12-14 its max; the cells from byte 256 (the 256-byte alignment that lets the
`distance` region be bound alone), cell (x, y, z) at `(z N + y) N + x`.

## Limits, derived

- **Resolution**: at least `2 (Band Cells + 1) + 1`, so the cube has room for the mesh. At most what one binding
  may hold: `256 + 4 N³` bytes against the device's `maxStorageBufferBindingSize` (the WebGPU baseline 128 MiB
  gives N ≤ 322); the compiler's byte budget checks it like every pointset.
- **Memory**: three N³ arrays of 4 bytes (the pair's two halves and the winding counts): 10.6 MB at 96, 25 MB
  at 128; four with Fill Interior (its second seed buffer): 14.2 MB at 96, 33.6 MB at 128.
- **Band Cells**: at least 1. Cost grows as (box of a triangle + 2 Band Cells)³ per triangle.
- **Bindings**: a kernel that reads the field spends 1 binding (`sdfAt`, `sdfGrad`, `sdfBand`) or 2 (with the
  `sdfPrev*` pair) against the baseline 8 (§V588); the existing check counts them.

## Costs

Measured 2026-12-02 on Dawn/Metal on the owner's machine (M-series, shared with other sessions),
headless, every variant alternated in one process beside a fixed reference compute pass
(262,144 points × 64 sines, 0.12 to 0.14 ms), 60 frames a block, three rounds, GPU timestamp
spans averaged (the timer ticks in 65 µs steps, so a mean over ~150 frames is the figure; a single
frame is not). Script: the session's scratchpad `sdf/bench.ts`.

**Build, fixture body (18,394 vertices, 36,784 triangles), ms per frame:**

| Resolution, Band Cells | cell on a 1.75 m body | frame | clear | splat | sign | build | build / reference |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 64, 3 | 3.1 cm | 0.04 | 0.05 | 0.29 | 0.02 | **0.39** | 3.0 |
| **96, 3 (default)** | 2.0 cm | 0.03 | 0.07 | 0.33 | 0.04 | **0.47** | 3.5 |
| 128, 3 | 1.4 cm | 0.03 | 0.10 | 0.39 | 0.05 | **0.56** | 4.5 |
| 160, 3 | 1.2 cm | 0.03 | 0.14 | 0.46 | 0.08 | **0.71** | 5.5 |
| 96, 2 | 2.0 cm | 0.04 | 0.07 | 0.17 | 0.03 | **0.30** | 2.0 |
| 96, 5 | 2.0 cm | 0.03 | 0.07 | 0.96 | 0.03 | **1.09** | 8.5 |

The live body's MHR mesh (18,439 vertices, 36,874 triangles, smaller triangles on the face and
hands) measures the same within a timer step (0.46 ms at 96, 3; 0.79 at 160, 3).

**Fill Interior (§T1963b), the same way (scratchpad `sdfnext/bench-fill.ts`), Band Cells 3:**

| Resolution | jumps | fill (all jumps) | resolve | build without | build with |
| --- | --- | --- | --- | --- | --- |
| 64 | 5 | 0.07 | 0.01 | | **0.47** |
| **96 (default)** | 6 | 0.14 | 0.02 | **0.47** | **0.62** |
| 128 | 6 | 0.25 | 0.02 | **0.58** | **0.87** |
| 160 | 7 | 0.44 | 0.04 | | **1.30** |

A jump costs about what the clear does: every cell's one word read, the few beyond the band doing the rest.

The splat is the cost, and it grows as the BAND cubed, not as the resolution: every triangle
visits the ball of cells within Band of it. The first version visited the box grown by Band and
computed Ericson's branchy closest point per cell: 0.79 ms at 96, 3. Walking only the ball's runs
of x and hoisting every per-triangle term out of the cell loop (Quilez's udTriangle) took it to
0.33 ms. The clear and the sign passes grow with Resolution³ (memory).

**Query**: 262,144 points × 128 positions each (33.5 M `sdfAt`, each followed by `sdfGrad` inside
the margin), against the same walk without the reads: 0.50 ms more, **about 15 ps a query**, the
eight loads cached because neighbouring points read neighbouring cells. The ribbon solver's
43,200 points × 24 substeps reading the field at the point and its two cell ends is about 3 M
reads a frame: a few hundredths of a millisecond.

**One read for both (§T1965b).** The ribbon solver's skin read took the distance and the
gradient of this frame's and last frame's field with four calls, four samplings. Rewritten to
`mix(sdfPrevSample(x), sdfSample(x), f)` on a scratch copy of the show (Ribbons recalled, 30 fps,
24 substeps, alternated in one process beside the reference pass, about 260 frames each, two
runs): the strip solver 0.202 and 0.212 ms a frame before, 0.179 and 0.196 after; with the
capsules alone (Collider 0) 0.175. The one read takes about half of what the skin added.

## On the pom-pom: the ribbons collide with the skin

A scratch copy of `pom-pom-mirror-show.loom.json` (the Ribbons look recalled) gets `sdf_body`
(Mesh SDF of `source_body`, 96, 3) on `kernel_strips_ribbons`'s SDF input, and the strip solver a
Collider parameter (0 capsules, 1 the skin, 2 both): the point and the quarter, half and
three-quarter points of its two cells along the strip are held Margin and the strip's layer off
the skin, ramping up from the root half as fast as the strip leaves it as the capsules did,
the surface moving through the 24 substeps from last frame's field to this frame's, friction
against the skin's motion along its normal, the rest-shape drape held off the skin too, and the
capsules only for a point deeper inside than the band. Measured on the fixture loop (1 to 16 s,
every second frame, 226 frames; points further than 8 cm from their root; against the field):

| | capsules (before) | skin (after) |
| --- | --- | --- |
| points more than 2 mm inside the skin, a frame | 967 (757 over 5 mm) | 0.1 |
| deepest | 52.9 mm | 36.5 mm (one frame) |
| cells through the skin, a frame | 965, in every frame | 0.15, in 20 of 226 frames |
| cells stretched over 1.5 ×, a frame | 2.4 | 32.8 |
| strand stretch, max / mean | 31.3 % / 0.51 % | 41.2 % / 0.61 % |
| GPU: strip solver / field build / whole frame | 2.86 / – / 6.96 ms | 3.00 / 0.41 / 7.00 ms |

The new stretch is where the skin closes on a strip the capsules let through: strips rooted at
the crotch (y 0.62 m) between the thighs, and on the torso's sides under a lowered arm during
the fast turn at 6.3 s. The cloth is pinched, as cloth would be; it was inside a limb before.
Keeping roots out of those creases is the look's call (its roots kernel), not the field's.

Found on the way and fixed in the compiler: a substepped kernel that read `sdfPrevAt` bound both
halves of the field's pair, so kernel steps saw two pairs read and written, took neither as the
one that steps, and ran the 24-substep solver once a frame. A node steps its OWN pair now
(`applyKernelSteps`, the owner of each pair recorded where it is declared).

## Left out, and named as follow-ups

- **Interior beyond the band.** Landed as Fill Interior (§T1963b, above). A kernel that kept its capsule as the
  fallback for `sdfAt(x) <= -sdfBand()` still takes it there until it drops that test.
- **Surface velocity.** Houdini's collider carries a `vel` VDB. Here only the motion of the surface along its
  normal can be read (`sdfAt` against `sdfPrevAt`); the skin's slide along itself, which friction against a
  turning limb wants, is not in the field.
- **Sparse bricks** above about 160³, and a non-cubic box.
- **A Rebuild pulse** for Build Once (above): needs a scoped buffer reset reachable from a bus command.
- **A `volume` port kind**, if a second volume producer appears (a fluid, a fog density).
- **Several bodies.** One node per body, one input per kernel: two dancers need two inputs or a merged mesh.
- **Parts** landed as the Part attribute (§T2006b, `docs/coat-contact-2026-12-03.md`): the nearest part per cell and
  the distance to the nearest other part, for coat against coat.
