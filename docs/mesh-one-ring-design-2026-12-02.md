# A mesh's one-ring for kernels, and normals for a mesh a kernel deforms (T1930b)

2026-12-02. Consumer: the soft shells of `projects/pom-pom-mirror/NEXT-LOOKS.md` §9 (Inflated
Suit) and §10 (Marshmallow): `kernel_suit` takes the shell mesh on `in`, relaxes edges,
bending, area and pressure over each vertex's neighbours, and the Surface draws the moved
shell. Before this, the kernel found its edges by searching every triangle on its first run
(§T1913b (4)), and the Surface drew the file's normals.

## Decision

1. **A one-ring table per mesh, built on the CPU, fed to whoever reads it.** For every
   vertex: the triangles round it and the vertices it shares an edge with, both in fan order
   (`src/points/mesh-ring.ts`). Mesh File In builds it from the decoded triangles the first
   time a plan binds it (`PreparedMesh.ring()`, registered lazily by the loader). Body Mesh In's
   client already built a vertex-to-triangle table for its normals pass; that feed is now the
   ring table, whose first part is that table unchanged.
2. **The `mesh:` claim names the table's feed, not a buffer:**
   `mesh:{T}+ring@{source}@{indexBuffer}` (the source URI-escaped, so neither id can be taken
   for the other). Every node that passes its topology through (a kernel, Point Transform,
   Range, Rope, Curve Frames, Gather) carries the ring with no change of its own. A reader
   declares its own buffer fed from the source, so a mesh nobody rings costs no GPU memory
   and no CPU time.
3. **A kernel over a mesh on Points In reads the ring by slot**, use-detected (§V309):

   | WGSL | Meaning |
   | --- | --- |
   | `ringCount(v)` | vertices sharing an edge with vertex v |
   | `ringAt(v, k)` | the k-th, in fan order: a slot of the kernel's own points (`pointAt(ringAt(v, k))`) |
   | `ringTriangleCount(v)` | triangles with v as a corner |
   | `ringTriangle(v, k)` | the k-th, as `vec3u(v, next, prev)` in the triangle's winding |

   On an interior vertex of a closed surface, fan triangle k is (v, ringAt(v, k),
   ringAt(v, (k + 1) % ringCount(v))), so the fan's summed cross products are the outward
   area-weighted normal. A boundary vertex has one neighbour more than triangles. Unread:
   no binding, no scratch, byte-identical WGSL. Read with no mesh, or a mesh whose producer
   builds no ring: refused by name.
4. **Geometry · Normals: From Triangles** (Surface over a mesh). One dispatch a frame sums
   each vertex's triangles from the positions on the edge into a buffer the Geometry owns,
   which replaces `normal` on its payload. Every Render pass that shades by a normal reads a
   geometry's normals from its payload (colour, mirror plane, G-buffer Normal output, preview
   tile), so all of them draw the recomputed ones; depth and shadow sweeps read none. Object
   space, so the Transform turns them. A grid Surface already derives its normals from its
   positions and ignores the option.

## Layout and width

`2V + 1 + 9T` words, sized from the edge's capacity and the claim's triangle count alone:
`first[V+1]`, the triangles round each vertex (3T), neighbour slots (6T: vertex v's start at
`2 × first[v]`), valences (V). A vertex has at most two neighbours per triangle round it, so
the width is derived and nothing is ever cut: the SPEC row's "valence past the table's width"
cannot happen. A tighter `t + 1` width (15 words a vertex instead of 20) would hold every
manifold vertex and overflow only where two or more open fans meet. Rejected: it needs an
overflow report in two producers for a saving only ring readers pay.

Fan order: each triangle turned to start at v, (v, a, b); the next triangle is the one that
starts (v, b, …). Open fans first (a triangle no other precedes), then closed ones from their
lowest triangle; a tie takes the lower triangle number. A non-manifold vertex lists its fans
one after another, a shared neighbour once.

## Survey

| | One-ring | Normals after a deformation |
| --- | --- | --- |
| **Houdini** | `neighbours(pt)` (points sharing an edge, "in no particular order"), `neighbourcount`, `pointprims(pt)`; `polyneighbours` per primitive | Normal SOP: point normals from the primitives sharing a point, weighted by angle, area or equally; vertex normals split by a cusp angle |
| **TouchDesigner POPs** | Neighbor POP is spatial by default (closest points within a distance, Max Neighbors wide, unfilled slots 4294967295); Neighbors Type: Connected looks one step along edges. No fan order | Normal POP: point, vertex or primitive normals from triangles or quads; Average, Angle Weighted or Area Weighted; on the GPU with atomics, or "Loop over Primitives Per Point" with a Max Number of Primitives per Point (default 6) |
| **Notch** | No node exposes connectivity (Deformers list: Topology nodes edit polygons; Cloth and Rope deformers keep theirs inside) | "Generate Normals" is a shading node, not a deformer; how each deformer refreshes normals is not documented on the page read (unverified) |
| **Loom (this)** | Per vertex, fan-ordered neighbours and triangles, any valence; read by slot in a kernel | Geometry option, area-weighted, every frame, no atomics (each thread sums its own vertex's triangles) |

What differs from both references, on purpose: the order is a FAN, which Houdini does not
promise and TD's Connected mode cannot give; it is what lets a kernel take a vertex's
triangles, bending pairs and area normal from the neighbour list alone. The width is per
vertex, not a global Max (TD's six), so a pole of 40 triangles is not truncated.

## Left out

- **`lookupRing` on the Lookup input.** The suit's ring is its own mesh on `in`; the body on
  `lookup` needs none. The codegen helper takes a mesh request; a lookup variant is the same
  text over the lookup's claim (one more binding role).
- **Angle weighting and a cusp angle** (Houdini, TD): area weighting only, as Body Mesh In
  already does. Vertices the file split for UV or hard edges stay split: their fans are
  open at the seam and their normals are the half-fan's.
- **Normals for Instances' Shape Mesh**: the option is a Surface's; a deformed instance shape
  is a separate request.
- **A run-once pass** (§T1913b (4)) is not needed for this: the table is built on the CPU once
  per topology. Nearest-on-mesh binding (§T1931b) still is.

## Cost

Unread: nothing. Read by a kernel: one buffer of `2V + 1 + 9T` words fed once per topology,
plus the loads in the kernel. Normals: From Triangles: the same buffer, 16 bytes a vertex for
the normals and one dispatch a frame of V threads, each summing its own triangles (about 6 for
a closed mesh). Not timed on the suit's 10,000 vertices yet.
