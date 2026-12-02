# A neighbour grid a Point Kernel builds over its own points (T1946b)

**Date:** 2026-12-02. **Row:** §T1946b (history: §T1070 `pointAt`, §T1582b Lookup, §T819 Point Proximity).
**Consumers:** `kernel_spheres` of `projects/pom-pom-mirror/pom-pom-mirror-show.loom.json` first; strip-to-strip
and cable-to-cable contact (§T1932b, §T1960b), Balloons and Box Voxels after.

## The problem

A Point Kernel finds its neighbours by walking every point with `pointAt`. `kernel_spheres` takes each sphere's
12 nearest of its own layer on run 0 of every frame: 1,847 spheres on the fixture, about 3.4 M pair tests, 0.74
of the kernel's 0.92 ms a frame. Strip-to-strip contact for the ribbons (360 strips × 3 × 40 = 43,200 points,
24 substeps at 30 fps) would be 1.9 G pairs a substep. Point Proximity is brute force up to 4,096 by design, and
it cannot feed the kernel that moves the points (a node fed the kernel's output and feeding the kernel is a cycle).

## Decision

1. **The kernel builds it, over its own points.** A plain Point Kernel whose kernel (or group predicate) calls
   `nbrQuery`, `nbrNext`, `nbrCount` or `nbrCellSize` gets seven build passes in front of its own, once a frame,
   and the helpers in its prelude. Not a node: every consumer named above queries ITS OWN points, and Loom has no
   pointset feedback edge, so a separate node would need the kernel's output as its input and its output as the
   kernel's input. Unread, nothing is built, bound or shown, and the kernel's text is the text it was (§V309;
   every pass of the 189 shipped and project documents hashes the same before and after).
2. **The structure is Green's wrapped uniform grid, sorted by counting (Hoetzlein).** A point's cell is
   `floor(position / Cell)` per axis; its bucket is the cell modulo G on each axis, G a power of two: a torus of
   G³ buckets. Space is unbounded: no bounds to measure or set, no point outside. Two cells G apart share a
   bucket, which costs a query extra points to test and never a missed or a doubled one.
3. **The query is a walk, and the kernel tests the distance.**

   ```wgsl
   var it = nbrQuery(p.position, r);
   while (nbrNext(&it)) {
     let o = pointAt(it.slot);
     let d = o.position - p.position;
     if (dot(d, d) <= r * r) { … }
   }
   ```

   The walk is every point whose cell lies in the box of cells round [p − r, p + r]³, each exactly once: a
   superset of the ball. The kernel keeps the test because the radius is often per pair (spheres touch at the
   sum of their radii) and the walk does not know which attribute is a radius. TD's Neighbor POP fills a fixed
   Max Neighbors array and Houdini's `pcfind` returns a sorted array; WGSL has no closures or dynamic arrays, so
   a walk is what costs the kernel nothing it does not use (a K-nearest list is ten lines over it, below).
4. **Three parameters, shown on a kernel that calls the helpers:** Neighbour Cell (metres, a per-frame value, so
   it can follow a size), Neighbour Grid (16, 32, 64 or 128 buckets a side, compile-time: it sizes the buffers),
   Neighbour Mask (an f32 or u32 attribute; a point where it reads 0 is left out: empty slots, dead points,
   another layer). A fourth since §T1980b, **Neighbours** (On by default, compile-time): use is detected from
   the text, so a kernel whose queries sit behind a value at 0 still built the grid; Off drops the seven passes
   and both buffers from the plan, as Build Once drops a Mesh SDF's, and the helpers walk nothing (`nbrCount()`
   and `nbrCellSize()` read 0). A switch, not a cell of 0: the cell is a per-frame value, and a value that
   changed the plan at one point would recompile on every frame that crossed it. Driven by an expression it
   still works, at the price of a full compile every frame (the frame compiler names it).
5. **Deterministic:** each bucket's slots ascend, so the index is the same bits on every run (asserted on Dawn).

## How the others do it

| | Structure | What a query returns | Order | Bounds | Per frame |
| --- | --- | --- | --- | --- | --- |
| **TouchDesigner** Neighbor POP | "points are sorted into buckets by position", Num Hash Buckets (about the point count), "the hashing is unbounded" | a Max Neighbors array per point within Max Neighbors Distance, unfilled slots 4294967295; or their average | Distribution: Default "can rarely return duplicates", Unique, Closest (sorted, slowest), Random | none | an operator: a cook (https://docs.derivative.ca/Neighbor_POP) |
| **Houdini** `pcfind` | a point cloud of the geometry (the docs read do not say how it is built or cached) | point numbers within radius, at most maxpoints, optional ptgroup | "sorted by increasing distance" | none | per call (https://www.sidefx.com/docs/houdini/vex/functions/pcfind.html) |
| **Notch** Particle-Particle Collision Affector, Flocking Affector | not documented | collisions within Particle Collision Radius; flocking within Cohesion and Avoidance Radius | — | — | Simulation Steps (https://manual.notch.one/2026.1/en/docs/reference/nodes/particles/affectors/particle-particle-collision-affector/) |
| **Green 2010**, Particle Simulation using CUDA | uniform grid, cell coordinates wrapped to a power-of-two grid, cell hash per particle, radix sort by hash, cell start and end found after the sort | the 27 cells round a particle | sort order | none (wraps) | every step |
| **Hoetzlein 2014**, Fast Fixed-Radius Nearest Neighbors | uniform grid; COUNTING sort: an insert pass counts cells with atomicAdd (keeping each particle's offset in its cell), a prefix scan, a scatter | the cells round a particle | atomic arrival: not reproducible | a box | every step |
| **Loom (this)** | Green's wrapped grid, Hoetzlein's counting sort, and a rank pass that puts each bucket's slots in ascending order | a walk over the box of cells round p ± r, each point once | buckets x, y, z; slots ascending in a bucket | none (wraps) | once a frame, before run 0 |

What carries over: the wrap and the 27-cell neighbourhood are Green's; the counting sort is Hoetzlein's (cheaper
than a radix sort for one key). What is Loom's: the rank pass (determinism), the walk that cuts a box wider than
the grid to one turn (no doubles, where TD's default mode can return duplicates), the mask (Houdini's ptgroup as an
attribute), and use detection.

## Building it: seven passes, once a frame

Over the positions `pointAt` reads (the kernel's own read half: last frame's last run, or the upstream's region
of a position it shares with Points In), before the kernel's first run:

1. **clear** (one thread a bucket): every count to 0; the header (cell, its inverse, G).
2. **count** (one thread a slot): the cell, `floor(clamp(position × (1 / Cell), ±2^29))`, a correctly rounded
   product (never a division, which WGSL gives 2.5 ulp); the bucket; `atomicAdd` on the bucket's count, keeping
   the arrival. A masked-out slot gets no bucket.
3. **blocks** (a workgroup per 512 buckets), **top** (one workgroup), **add**: the exclusive scan of the counts,
   in place: each bucket's start.
4. **scatter** (one thread a slot): into its bucket's range at its arrival.
5. **rank** (one thread a slot): its place in its bucket is how many of the bucket's slots are lower than its own.

**Determinism.** §V74 bars atomics from the lifecycle path because their order shows. The counts are sums of 1,
which cannot show it. The arrival order does, and the scatter writes in it; but only the rank pass's list is bound
to a reader, and it is a function of the SET of slots in each bucket. Asserted: the index is the CPU's counting
sort word for word, and two builds are the same bits. Cost of the rank pass: k reads a slot for a bucket of k, so
k² a bucket: nothing for a cell the size of the radius, 4 M reads when 2,048 points share one cell (asserted
correct, and the price of a degenerate set).

**The layout** (`src/points/neighbours.ts`): header (4 words), `start[0..G³]` (G³ + 1 words, the last the number
of points in the grid), then the list (a word a slot). The build's work buffer holds three words a slot and one a
scan block. The kernel binds the index alone: one storage binding against the baseline 8 (§V588).

## Reading it from a kernel

| Helper | Meaning |
| --- | --- |
| `nbrQuery(p: vec3f, r: f32) -> NbrQuery` | Starts a walk over every point whose cell lies in the box round [p − r, p + r]³ (grown by (r + Cell)/4096 each side, so a point the kernel's own f32 distance puts within r is never one cell past the box). A box wider than G cells is cut to one turn of the torus. |
| `nbrNext(q: ptr<function, NbrQuery>) -> bool` | The next point's slot into `q.slot`; false at the end. Each row of the box is one or two runs of the list (two where it crosses the seam): a 3 × 3 × 3 box reads 9 to 18 pairs of starts. |
| `nbrCount() -> u32` | How many points are in the grid this frame (the mask's population). |
| `nbrCellSize() -> f32` | The cell the grid was built with this frame. |

**Substeps.** The grid is built once a frame, from where the points were at its start (that is the half `pointAt`
reads on run 0); on later runs `pointAt` reads where they are now. So on run s a point is found from the cell it
was in at the start of the frame. For contact on every run, grow r by the farthest any point moves in a frame
(both points move: twice a point's top speed × the frame), or take a neighbour list on run 0 with a margin and
resolve against it on every run (what `kernel_spheres` does; a Verlet list). Asserted: on run s of a four-substep
frame a point moved one cell a run is found from its old cell only.

**Self and another set.** The grid is over the kernel's own points, which is what every consumer above needs. A
second set (strands against the spheres, particles against a cloth) is the Lookup input's: the same seven passes
over the lookup's position region and a `lookupNbr*` family is a follow-up (below), not built.

## Limits, derived

- **Neighbour Grid** is a choice of four, not a limit: a power of two because the wrap is a mask; the cells repeat
  every G × Cell (a body at a 6 cm cell and G 32 every 1.9 m), and the clear and the scan grow with G³ (0.13 ms
  at 32, 0.23 at 128, below). Nothing in the passes stops at 128: the top pass walks any number of scan blocks,
  4,096 at 128 (16 a thread).
- **Neighbour Cell** at least 1 mm (its declared minimum); any radius is answered, the cell sets the cost.
- **Memory**: 4 (G³ + 5 + N) bytes for the index and 4 (3N + G³/512) for the work: at G 32, N 20,000,
  0.21 MB and 0.24 MB; at G 128, 8.5 MB and 0.25 MB.
- **Positions** beyond 2^29 cells from the origin land in the clamped cell; a NaN position in whichever cell the
  device makes of it, and a walk from a NaN position is empty.

## Costs

Measured 2026-12-02 on Dawn/Metal on the owner's machine (shared), headless, variants alternated in one process
beside a fixed reference compute pass (0.11 to 0.19 ms), 50 frames a block after 10, three rounds; GPU timestamp
spans averaged (65 µs ticks: a mean, never one frame). Points on a body-sized shell (a 2 cm layer round a
cylinder of radius 0.2 m, 1.6 m tall, about 2 m²). Script: the session's scratchpad `nbr/bench.ts`.

**Build, ms a frame (seven passes, about 10 µs each at the floor):**

| Points | G 32 | G 64 | G 128 |
| --- | --- | --- | --- |
| 1,847 | 0.12 | | |
| 10,800 | 0.13 | | |
| 20,000 | **0.13** | 0.14 | 0.23 |
| 43,200 | | 0.16 | 0.25 |

The clear and the scan grow with G³; the per-point passes are near the floor up to 43,200.

**Queries, ms a frame of the kernel above a kernel that queries nothing (24 substeps, radius and cell 2 cm,
G 128; the build on top):**

| Points | a query on every run | a query on run 0, 8 nearest kept for 24 runs |
| --- | --- | --- |
| 10,800 | +0.3 to +0.6 | ±0.1 (within the timer) |
| 43,200 | +4.2 to +5.0 (+1.8 to +2.3 at 1 cm) | +0.5 |

A cell of half the radius was slower (more rows for the same candidates). Brute force for comparison, one run:
10,800 points 1.14 ms (117 M pairs), the grid 0.10 build + under 0.05 query.

**For the ribbons** (43,200 points, 24 substeps): a query on every run is 4 to 5 ms, over budget; a list on run 0
is about 0.65 ms with the build, inside the "few ms" asked. **For the cables** (2,560 and 10,240 points) a query
on every run should cost no more than the 10,800 row (not measured on the cables themselves).

## On the pom-pom: `kernel_spheres` through the grid

A scratch copy of the show (Spheres recalled), patched by label (the session's scratchpad `nbr/apply.py`): the
walk over every sphere becomes `nbrQuery(q.position, margin + r + widest × size)` with `widest` 0.06 m (the seats
kernel's Big), Neighbour Mask `layer` (an empty slot has layer 0, and the walk in slot order stopped at the first
one: the live spheres are a prefix of the slots), Neighbour Cell 0.06 m, Grid 32. The insertion keeps the 12
smallest gaps with ties to the LOWER slot, which is what the walk in slot order gave, so the 12 are the same 12 in
the same order whatever order the grid hands them in.

Stepped from frame 0 over the fixture loop with animated values, every attribute of all 3,072 slots is identical
word for word at every probed frame (30 to 210, every 30th). `kernel_spheres` 0.92 ms a frame before, 0.61 after
(run 0, where the search is, 0.74 → 0.40; the build 0.03); cells of 0.045, 0.09, 0.12 and 0.17 m were 0.005 to
0.09 ms slower. The brute-force walk is cheaper per pair than it looks: every thread of a SIMD group reads the same
sphere at once, one broadcast; the grid's walk gathers a different sphere per thread. At 1,847 points that halves
the search; the grid's lead grows with the square of the count.

## Left out, and named as follow-ups

- **Another set** (`lookupNbr*` over the Lookup input): the same passes over the lookup's position region.
- **One point per key** (§T1948b): a bucket mixes the cells that wrap onto it, so "first point of my cell" is
  exact only where nothing wraps; it wants the rank pass to order a bucket by (exact cell, slot) and a per-cell
  run, or a bounded grid.
- **A population channel** (§T1947b): `nbrCount()` is the mask's population inside the kernel, not a channel.
- **A rebuild per substep**: a build is 0.13 ms; 24 of them would be 3 ms. A Verlet list is cheaper.
- **Coherent slots**: a kernel whose slots are spatially sorted (Morton order) would make the walk's gathers
  coherent; the spheres' slots follow the seats' packing.
- **Fewer passes**: clear could ride the previous frame's rank, and add the scatter; seven dispatches put the
  build's floor near 0.1 ms.
