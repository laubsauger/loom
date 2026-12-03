# Coat against coat: the parts of a Mesh SDF (T2006b)

**Date:** 2026-12-03. **Row:** §T2006b (history: §T1955b Mesh SDF, §T1946b neighbour grid, §T1975b strip contact
tried, §T1984b two skins at once, §T1889b strands). **Consumers:** `kernel_guides` (Long Pom-Pom, Combed Fur) and
`kernel_filaments` (Filaments) of `projects/pom-pom-mirror/pom-pom-mirror-show.loom.json`.

## The problem

Guide strands collide with the skin field only (`sdfSample`, §T1955b). The field says how far the nearest skin is,
never whose. So where two body parts' coats meet (a forearm crossed over the chest, the inner thighs, an armpit, a
hand by the thigh) a chest strand under the forearm is pushed off the skin and lies flat on the FOREARM's skin, in
the forearm's coat; the forearm's strands do the same on the chest; the two coats share one layer and read as fur
through the arm. Between two facing skins the field has a ridge with no way out, so Filaments strands pinched
between a hand and the hip are pushed out of one skin into the other's reach and back, every step.

Measured on the fixture loop (Long Pom-Pom recalled, independent of the engine: a per-part distance lattice built
on the CPU from the posed mesh at 1.5 cm, the parts being kernel_roots' own classification of each vertex's canon
place; script `measure.ts` in the session scratchpad): in the crossed-arm hold (10.8 s), 1,665 of 49,000 guide
points and 17,050 of 875,000 drawn hair points lie more than 1 cm inside another part's coat (defined below). A
push away from any other part's skin would act at rest too: 8,777 guide points lie within 3 cm of another part's
skin at 1.5 s, most of them in their own half of the gap (a hand's fur by the thigh, the head's on the shoulders).
So the mechanism must know whose coat a point is in.

**Inside another part's coat, the measure.** A point of part A at distance a from A's skin and b from the skin of a
part B that faces its root (B's way out against the root's normal, cosine below −0.5) is inside B's coat by
min(T, (a + b)/2) − b: B's coat ends T off B's skin (T = 6 cm here), or at the midway surface where the two skins
are closer than 2T. A point on its own side of the midway surface is never inside.

## How the others do it

| | Mechanism | Needs strand or part identity | Cost driver |
| --- | --- | --- | --- |
| **Houdini Vellum** (hair and cloth) | self collision on: points fattened by `pscale` spheres and tapered tubes along edges, with friction (Static Threshold, Dynamic Scale, per-point `friction`); `collisiongroup` / `collisionignore` exclude groups; cloth layers by a `layer` attribute and Layer Shock ("lower layers this many times heavier") | optional groups; layers by attribute | Collision Passes (https://www.sidefx.com/docs/houdini/vellum/vellumattributes.html, https://www.sidefx.com/docs/houdini/vellum/collisions.html, https://www.sidefx.com/docs/houdini/nodes/dop/vellumsolver.html) |
| **Houdini grooming** | Guide Collide With VDB: guides against a skin SDF (Push Range, Push Amount); no guide-guide collision in the groom tools | no | the VDB (https://www.sidefx.com/docs/houdini/nodes/sop/guidecollidevdb.html) |
| **TouchDesigner** | no hair or strand-dynamics POP; Neighbor POP gives neighbour indices within a distance, collision is built in a feedback loop | — | (https://docs.derivative.ca/Neighbor_POP, https://docs.derivative.ca/Particle_POP) |
| **Notch** | no hair node; Rope Deformer has Self Collisions with a Collision Thickness | no | not stated (https://manual.notch.one/2026.1/en/docs/reference/nodes/deformers/physics/rope-deformer/) |
| **Unreal Groom** (Niagara) | "self-collisions are computed based on an average velocity field": a grid (Grid Dimension) and Strand Viscosity; friction only against physics assets | no | the grid (https://dev.epicgames.com/documentation/en-us/unreal-engine/enabling-physics-simulation-on-grooms-in-unreal-engine) |
| **AMD TressFX 4/5** | an SDF of the skinned mesh built every frame (about 2 ms), vertices inside the margin projected out along its gradient; no hair-hair collision | no | SDFs per hair, hairs (https://gpuopen.com/download/GDC2017-Real-Time-Finite-Element-Method-And-TressFX-4.0.pdf) |
| **NVIDIA HairWorks** | Hair Interaction: links between hairs kept near their rest distance; not between assets | per asset | not documented (https://archive.docs.nvidia.com/gameworks/content/artisttools/hairworks/HairWorks_viewerReference_hairTab.html) |
| **Frostbite** (2019) | "strand-strand interactions calculated using a grid: friction, volume preservation, aerodynamics" | no | the grid (https://www.advances.realtimerendering.com/s2019/hair_presentation_final.pdf) |
| **Petrovic, Henne, Anderson 2005** (Pixar) | a density-weighted velocity splatted to a voxel grid and filtered; each particle drawn toward it (friction, "equivalent to second order Laplacian diffusion"); a density term steers hair toward a TARGET density taken from a shape: it directs, it does not repel | no | the grid (https://web.archive.org/web/2019/https://graphics.pixar.com/library/Hair/paper.pdf) |
| **McAdams et al. 2009** | a FLIP fluid for the bulk (divergence-free projection), Lagrangian self collision for detail | no | the grid, the pair tests (https://history.siggraph.org/?p=108820) |
| **Loom today** | the skin (Mesh SDF, §T1955b) and, for the hanging cables only, rope-to-rope capsules over the neighbour grid (§T1976b) | — | — |
| **Loom (this)** | the Mesh SDF keeps, per cell, the part of the nearest skin and the distance to the nearest skin of any OTHER part; a kernel keeps a point out of another part's coat and resolves a pinch between two parts | a part per vertex of the mesh, per root of the strand | one more pass over the triangles |

What the grids give is friction and volume: velocity smoothing stops coats from interpenetrating as they form but
does not part coats that already overlap, and a density push has no sense of side. None of them separates a coat
by the part it grows on; Vellum's layers come closest, by attribute.

## The options

1. **The neighbour grid between guides of different parts** (§T1946b). Guides stand about 3 cm apart across and 4
   cm along; a point keeps out of points, not out of a coat, and slips between them. §T1975b measured exactly this
   on ribbons and silk (worse on both). The grid is over a kernel's own points, and the hairs that are drawn are
   not simulated at all.
2. **A density grid** (Petrovic, Frostbite): splat the guide points into a lattice each frame (fixed-point atomic
   adds, deterministic), push down the density gradient. No identity needed, but in the overlap of two coats the
   gradient points out of the overlap both ways: a chest strand under the forearm is as likely to be pushed out
   through the forearm's coat as back toward the chest, which is the artefact. It acts everywhere at rest (a coat's
   own density falls away from the skin), so it needs a rest target per place, and it does not know the two skins
   of a pinch.
3. **Parts on the skin field (chosen).** The point needs to know two distances, to its own skin and to the nearest
   skin that is not its part's, and the way out of the second. A field that keeps the nearest part per cell and
   the distance to the nearest other part gives both: where the cell's nearest part is the asker's, the other
   distance; otherwise the cell's own. One string parameter on Mesh SDF, one pass, two arrays, three helpers, and
   nothing hair-specific: any labelled mesh (two dancers in one mesh, a set piece's parts) works the same way.
   OpenVDB's meshToVolume keeps an optional closest-polygon index grid for the same reason
   (https://www.openvdb.org/documentation/doxygen/MeshToVolume_8h.html).

## Decision: Mesh SDF Part

**Part** (`part`, a string, compile-time, empty by default): an f32 or u32 vertex attribute of the mesh naming each
vertex's part, 0 to 254; a triangle takes its first vertex's. Set, the field carries two more arrays in each half
(`src/points/mesh-sdf.ts`), each starting on a 256-byte boundary:

- **part**: the KEY of the nearest surface within the band, the distance's f32 bits with the low 8 cleared and the
  part in them, lowered by `atomicMin` in the splat. Its low byte is the part of the nearest triangle (ties within
  2^−15 of the distance go to the lower part); 255 where no surface is within the band.
- **other**: the distance to the nearest triangle of any part but that one, not signed, clamped to the band. A new
  pass, `sdf:other`, one thread a triangle, walks the splat's ball again once every key is final, skips a cell of
  its own part before any distance is worked out (most of them), and lowers its exact distance into the rest.
- With **Fill Interior** a cell beyond the band inside takes the part of its way out (its seed's), so a point deep in
  a forearm reads the forearm as its part.

Both are minima of exact values, so the build stays bit-identical run to run (asserted on Dawn, word for word). The
distance words are those of the field without parts (asserted). Unset, every pass's text and the buffer are what
they were.

### Reading it from a kernel

| Helper | Meaning |
| --- | --- |
| `sdfPart(p) -> u32` | The part of the surface nearest p, from the cell whose centre is nearest p (ids are not interpolated); 255 where no surface is within the band. |
| `sdfOtherSample(p, part) -> vec4f` | (unit way out, distance) of the surface nearest p among every part BUT `part`, trilinear like `sdfSample` with the interpolant's own gradient. At a cell whose nearest part is another, that cell's own signed distance (exact, negative inside it); at a cell of `part`, its other-part distance (exact, not signed). |
| `sdfPrevOtherSample(p, part)` | The same of last frame's field. |

A kernel that calls them on a field without a Part is refused by name; the Mesh SDF refuses a Part the mesh does
not carry, or one that is not f32 or u32, listing the ones it has.

**The coat rule** (`kernel_guides`): with `o = sdfOtherSample(x, myPart)`, where `o.w < Coat` and the other skin faces
the root (`dot(o.xyz, rootNormal) < −Facing`), move x along `o.xyz` by a quarter, a half, three quarters and all of
`Coat − o.w`, and keep the place where `min(sdfAt(y), Coat)` is largest. Before the ridge between the two skins the
nearest skin is the other part's, so that is the distance from it; past the ridge it is the point's own, which
falls. So the point goes to Coat off the other skin or to the ridge, whichever is nearer, and a point on its own
side of the ridge is never moved: the push acts only where two coats overlap. Facing keeps the coat whole across a
seam between two parts (an elbow, a shoulder), where the next part's skin faces the same way as the root.

**The pinch rule** (`kernel_filaments`, measured below, shipped off): with `P = sdfPart(x)` and `o =
sdfOtherSample(x, P)` the other skin; with `Q = sdfPart(x − o.xyz · o.w)` (the part at its foot) and `n =
sdfOtherSample(x, Q)` the near skin without the other: two clean fields where the body's own is one smeared ridge
across a gap of a cell or two. The point moves along `normalize(n.xyz − o.xyz)` out of the near skin's reach but never
into the other's, and midway where the two are closer than twice the reach: the same place read from either side.

## Costs

Measured 2026-12-03 on Dawn/Metal on the owner's machine (shared), headless, 1080p, the pom-pom show warmed to the
crossed-arm hold (10.8 s) at 30 fps, 90 frames a run, the variants alternated in three rounds; GPU timestamp spans
averaged per pass (scratchpad `coatcontact/bench.ts`, after `fog/bench.ts`):

| | without parts | with parts |
| --- | --- | --- |
| splat (the key's atomicMin besides the distance's) | 0.37 ms | 0.46 ms |
| other (new) | – | 0.34 ms |
| clear, sign, fill, resolve | 0.23 ms | 0.27 ms |
| **the field, Resolution 96, Band Cells 3, Fill Interior, the 36,784-triangle fixture** | **0.66 ms** | **1.12 ms** |

The new pass costs what the splat's walk does: it walks the same ball round every triangle to find the cells where
another part is nearest, and putting the plane test before the key's load did not change it (0.34 either way).
Memory: two more Resolution³ arrays of 4 bytes in each half, 14.2 MB more for the pair at 96.

On the show the field with parts is a second node, `sdf_coat`, read only by the kernels that use parts, so a look that
does not pays nothing and a look that reads only `sdf_coat` prunes `sdf_body`. Long Pom-Pom, per frame: the field
+0.46 ms, `kernel_guides` 0.111 to 0.156 ms (the coat rule), `kernel_bodyparts` 0.02 ms, and with `--hairs`
`kernel_hairs` 0.350 to 0.372 ms; about +0.5 ms of GPU in all (the frame's own median, spans overlapping, 16.0 to 16.4
ms, within its round-to-round spread).

## On the pom-pom (scratch copy, `apply.py`)

A scratch copy of the show, patched by label (the session scratchpad's `coatcontact/apply.py`): `kernel_bodyparts`
labels every vertex of `source_body.body` with kernel_roots' own classification (0 torso, 1 head, 2/3 upper arms,
4/5 forearms with the hands, 6/7 thighs, 8/9 shins with the feet); `sdf_coat`, a second Mesh SDF with sdf_body's
settings, reads it as its Part; `kernel_roots` hands each root's part on; `kernel_guides` reads `sdf_coat` and applies
the coat rule after every skin push, Coat `min(0.06, 0.25 × fur length)` (6 cm on Long Pom-Pom, 2 cm on Combed Fur),
Facing 0.3. With `--hairs` `kernel_hairs` also reads `sdf_coat` and applies the rule once to each placed hair point;
with `--pinch` `kernel_filaments` reads it and takes the pinch rule.

Long Pom-Pom, fixture loop, stepped from 0 on Dawn through the real stack, the measure above (guide points: 49,000
off the root; drawn hair points: 875,000 off the root):

| | before | coat rule on the guides | and on the drawn hairs |
| --- | --- | --- | --- |
| guide points > 1 cm inside another part's coat, rest 1.5 s | 718 | 118 | 118 |
| the same, crossed-arm hold 10.8 s | 1,665 | 527 | 527 |
| the same, crouch 12.8 s | 545 | 180 | 180 |
| drawn hair points > 1 cm inside another part's coat, rest | 6,921 | 2,049 | 1,717 |
| the same, crossed-arm hold | 17,050 | 6,009 | 4,847 |
| the same, crouch | 6,113 | 3,355 | 2,124 |
| drawn hair points > 5 mm inside the skin, crossed-arm hold | 7,222 | 6,833 | 5,339 |

What is left in the hold is mostly the head's fur between the chest and the crossed right forearm (215 of the 527
guide points): there the nearest other part is the chest, which does not face the head's roots, so the forearm is not
seen (Limits). The rest pose changes little (mean absolute difference over the figure, 8-bit grey: 0.59 at rest, 1.14
in the hold, 0.71 in the crouch), at the head's fur over the shoulders and the hands' over the thighs, where the coats
met before. Stills: `renders/pom-pom-mirror/coat-contact/` (before, guides, guides and hairs, a ×4 difference).

**Filaments, the pinch rule.** On the fixture loop (1 to 16 s, every frame) the strands whose points lie within 2 cm
of two parts' skins that face each other (32,272 point-frames, 547 strands) carry 13 % of all frame-to-frame reversal
(42 % in 10.5 to 11.5 s), and the frames where such a point's nearest part changes carry 32 % of theirs. But the two
skins there are 19 to 28 mm apart (p10 to p90, the sum of the point's two distances), the field holds the point at its
6 mm reach, and no pinched point has its skins closer than twice the reach (0 of them under 12 mm): it is not a
pinch the reach cannot fit. Neither the rule above nor a simpler one tried first (midway between the nearest skin and
the nearest other part's, only where the two are closer than twice the reach) measured better: the pinched points'
reversal 0.201 mm a frame before, 0.251 with the simpler rule, 0.262 with the rule above; the whole loop's 0.034
unchanged; `kernel_filaments` 0.68-0.75 to 1.00-1.06 ms. So the patch leaves Filaments alone unless asked
(`--pinch`).

## Limits

- **One other part.** `sdfOtherSample` reads the NEAREST other part. Where a third part is nearer than the facing one
  (head fur between the chest and a crossed forearm reads the chest), the facing one is not seen.
- **The band.** The other distance is clamped to the field's band (3 cells, 6 cm at 96 on the body): a Coat above it
  reaches no further.
- **255 parts**, a triangle's part its first vertex's, and the part a property of the cell: at 2 cm a seam between
  parts is placed to a cell.
- **Not signed where the asker's part is nearest**: a centre inside the asker's part and inside another at once
  (interpenetration) reads the other positive.

## Left out, and named as follow-ups

- The nearest FACING other part (rather than the nearest other part) needs a direction per query; the two nearest
  other parts per cell would double the arrays.
- The other pass's 0.34 ms is its walk: skipping whole triangles far from any cell of another part needs a
  per-triangle answer the splat cannot give in an order-free way; a coarser block mask (a bit per 4³ cells set in the
  splat when two parts reach it) would let the walk skip blocks.
- A live take (MHR body, 18,439 vertices): measured on the fixture only.
- Friction against the other coat's motion (Vellum's friction between strands; the coat rule takes friction against
  the strand's own root, as the skin did).
- The drawn hairs: they are placed round their guide, up to Radius × the spacing off it, so a hair can sit in the
  other coat though its guide does not; the same rule on the placed point is measured above (`--hairs`), a choice for
  the look.
- The Filaments' reversal near two facing skins: not a pinch on the fixture (above); its cause (a strand moving
  across a 2 cm gap from one skin's reach to the other's) is not found yet.
