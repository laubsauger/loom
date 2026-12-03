# Sprinkle: points on a mesh by area, bound to their triangles (T1888b part a)

**Date:** 2026-12-01. **Row:** T1888b (a). **Consumers:** T1887b (fur roots), T1892b (dust seeds), T1893b (leaves,
scales, lobes). **Reads with:** `docs/hair-stack-td-notch-houdini-2026-12-01.md` (recommendations 2 and 7, stage A
and B, question 1) and `docs/kernel-lookup-design-2026-12-01.md` (T1582b, the reader of this binding).

Code: `src/nodes/definitions/point-sprinkle.ts`, `src/nodes/shaders/sprinkle.wgsl.ts`, `src/points/sprinkle.ts`
(the CPU reference). Tests: `src/points/sprinkle.test.ts`, `src/nodes/definitions/point-sprinkle.test.ts`,
`src/nodes/definitions/point-sprinkle.gpu.test.ts`.

## What an author sees

Node type `pointSprinkle`, title Sprinkle, kind `sprinkle`. One input `points` (label Mesh), one output `out`.

| Parameter | Meaning |
|---|---|
| Method | Surface (the only option; the enum is there so Volume can be appended) |
| Count | points, 1 to 1,000,000, compile-time |
| Seed | whole number, compile-time |
| Density | in Map mode, a per-vertex f32 (or one channel of a float vector) that weights triangle area |
| Blend | mesh attributes carried onto the points, blended by the weights (`uv color`) |
| From Corner | mesh attributes carried whole from the heaviest corner (`surface`, `joints`) |

| Published | Type | What it is |
|---|---|---|
| `position`, `normal` | vec3f | the REFERENCE pose at the point |
| `prim` | vec4u | xyz: the triangle's three vertex slots; w: the triangle's number |
| `primuv` | vec3f | the weights of those three slots; multiples of 2⁻²⁴ that sum to 1 exactly |
| `id` | u32 | the point's number, which is also its slot |
| `seed` | f32 | a random number in [0, 1) that belongs to the point and the Seed |
| carried names | as on the mesh | Blend and From Corner |

The output is plain points: the triangles stay the mesh's.

## Decisions

**D1. The binding is three vertex slots plus three weights, not a triangle number plus two.** A reader then needs
no index buffer: `lookupAt(p.prim.x)`, `.y`, `.z` and `p.primuv` are the whole attach. The triangle number rides in
`prim.w` for anything that wants per-triangle data. The point schema has no vec3u (`POINT_ATTRIBUTE_TYPES`), so
vec4u it is, and the fourth lane is used rather than wasted. Houdini's Scatter writes a prim number and a prim UVW;
this is the same record with the indirection resolved once.

**D2. Sampling runs on the GPU, from buffers.** The triangles are reached the one way a mesh edge offers them: the
`mesh:` claim names the index buffer's resource id and both passes bind it whole (`meshIndices`, the name Geometry
and T1582b's `lookupTriangle` use). Positions are the edge's `position` region. Consequence: nothing needs a file,
so a mesh from a stream (T1891b) or out of a kernel is sprinkled the same way. The cost of that choice is limit L1.
*Alternative rejected:* sampling on the CPU in the loader. It would be exact on every device, and it would not see
a mesh a kernel produced or one that arrives from another process.

**D3. The binding is made when it is stale, not every frame.** Two dispatches a frame: BIND (one workgroup) reads
six state words and returns unless the storage is new or was cleared (`firstRun`, T510, which a rebuilt mesh buffer
also raises), the stamp moved, or nothing is bound yet. SAMPLE (one thread a point) returns unless BIND just ran.
The stamp is a hash, at compile, of the topology claim, the mesh's capacity, Count, Seed, the regions read, the
Density map and the carried list. A frame that binds nothing reads one word per invocation.
*Alternative rejected:* recompute every frame. A deforming input would reshuffle the roots every frame, and a
static one would pay the triangle walk sixty times a second for the same bytes.
*Not available:* a pass that runs once. The plan has no such thing; if it gets one, BIND and SAMPLE move to it and
the state words go away.

**D4. The reference pose is `rest` when the edge carries it, else `position` as wired.** Mesh File In now publishes
`rest` and `restNormal` while a Clip poses its `position` (two references to regions it already had; no copy), so a
sprinkle on a playing clip binds to the pose the file was authored in and is the same bytes whenever it binds. A
mesh moved by a kernel carries no `rest`: wire the Sprinkle to the mesh BEFORE the kernel (the reference) and the
kernel's output to the reader's lookup. The node's description says this loudly.

**D5. A point is a function of (Seed, its number) and nothing else, so prefixes hold.** The triangle draw is a
golden-ratio sequence, the two draws inside the triangle are Roberts' R2, each shifted by a hash of the Seed. Point
`i` does not know the Count: the first K of 2K are the K of K, to the bit (tested on the device). Stratification
and the prefix do not conflict here: the triangle draw is equidistributed at every prefix (measured: within 5
points of the exact share at every prefix up to 65,536, over 200 seeds; independent draws wander by about 110).
An R3 sequence for all three draws was measured first and was twice as far off (9), so the triangle draw got the
golden ratio.

**D6. Whole numbers until the lookup.** Draws are 24 bits of a wrapping u32. The fold into the triangle is the unit
square folded on its diagonal, in integers: no square root, no divide (B263). `primuv`, `id` and `seed` are
therefore the same bits on every device. See L1 for what is not.

**D7. Density is the existing Map mode, on one parameter.** A triangle weighs twice its area times the sum of its
corners' density; zero at all three corners gives it no point. A picture as a mask composes: Texture To Attribute
on the mesh, then map that attribute. No second masking mechanism.

**D8. Until a mesh with area arrives, the points are nowhere.** An unfed index list is zeros (§V1025), every
triangle without area, the total is 0, and every point is written at the origin with `primuv` 0,0,0. BIND runs
again each frame until a total above zero latches it.

## Correspondence

| | Scatter | Binding | Attach |
|---|---|---|---|
| Houdini | Scatter (Density Attribute, seed) | Prim Num + Prim UVW attributes | Attribute Interpolate |
| Unreal | groom asset | binding asset | per frame, from the binding |
| Notch | Spread Lines, Object To Points, Mesh Cloner | hidden behind Lock Distribution | inside the same node |
| TouchDesigner | Sprinkle POP (not per area) | none; Ray POP writes hit primitive + barycentrics | GLSL POP reading input 1 |
| Loom | **Sprinkle** (Surface, Density map, Seed) | `prim` + `primuv` + `id` | a Point Kernel's lookup (T1582b); a Lookup Attribute node later |

Sources: the research document's stage table rows A and B and its sections on each tool.

## Limits

- **L1. Same device, same bytes; across devices, the triangle choice can differ at a boundary.** The running sum
  is f32 arithmetic on positions (a cross product, a length). WGSL lets a device fuse a multiply and an add, so a
  draw within one rounding of a triangle's boundary can land on the neighbour on another GPU. The weights and ids
  cannot differ. Only tested on this Mac's GPU through Dawn. If a show needs one table on two machines, bake it:
  read the buffer once and feed it.
- **L2. One lane adds all the weights.** 256 lanes weigh the triangles side by side and one adds them up in order
  (T2004b, 2026-12-03: one invocation doing both took 9.6-16.6 ms of a switch-in frame on the 37,000-triangle body),
  so the sum is the reference's to the bit. A very large mesh (millions of triangles) still makes the bind frame long;
  a blocked scan would be a different sum, with other bits. The running sum is f32, so shares on a mesh of millions
  of triangles lose precision.
- **L3. A mesh fed again into the same buffers at the same size does not bind again.** The backend does not flag a
  feed as new storage, and the stamp cannot see bytes. This is also what makes a streamed, deforming mesh safe to
  wire. To bind again, change Seed or Count. A Rebind pulse needs a per-node buffer reset the backend does not have
  (§V126 covers feedback pairs and rings).
- **L4. Density is per triangle, not graded inside one,** and changing the attribute's VALUES does not rebind.
- **L5. Changing Density reshuffles everything.** The draw is looked up in a running sum; moving one weight moves
  every boundary after it. Only Count keeps points in place. A scheme that keeps them (per-triangle streams with
  rejection, Houdini's Primitive Seed Attribute) is a different sampler.
- **L6. Four source buffers.** The sample pass binds the mesh attributes it reads by buffer and has room for four.
- **L7. No relaxation.** Points are well spread by the sequence but not pushed apart; Houdini's Relax Iterations
  has no equivalent.

## What the reader needs (T1582b, landed)

A Point Kernel with `in` = the Sprinkle and `lookup` = the POSED mesh:

```wgsl
let w = p.primuv;
q.position = w.x * lookupAt(p.prim.x).position + w.y * lookupAt(p.prim.y).position + w.z * lookupAt(p.prim.z).position;
q.normal = normalize(w.x * lookupAt(p.prim.x).normal + w.y * lookupAt(p.prim.y).normal + w.z * lookupAt(p.prim.z).normal);
```

`prim` and `primuv` arrive as the kernel's own attributes, so its schema must declare them (`prim: vec4u`,
`primuv: vec3f`). Not verified in this worktree: T1582b landed on main after this branch was cut, so the pair has
not been run together. A Lookup Attribute node (Primitive + UV) would be this kernel as a stock node, plus the
tangent frame and a velocity (the difference of two lookups) the dust launch and the hinge both want.

The dust's "stable rest-space erosion value per sample" is not a separate output: it is a function of this node's
`position` (the rest pose) and `seed`, computed by the kernel that owns the erosion field, or a vertex attribute
carried with Blend.

## Left for later

- Volume method (points inside a closed mesh).
- Lookup Attribute as a node; tangent frame and velocity there.
- A bind that survives a re-fed mesh (L3) and a Rebind pulse.
- A blocked or parallel triangle walk (L2).
- Relaxation (L7), and a sampler stable under Density changes (L5).
