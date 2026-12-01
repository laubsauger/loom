# A Point Kernel reads a second point set (T1582b)

2026-12-01. Consumer: the fur dancer (T1887b), which needs three reads on the GPU with no
readback: roots read the posed body, fibers read their guides, guides read joints.

## Decision

`pointKernel` and `pointKernelAdvanced` have one more optional input, **`lookup`** (a
pointset, any attributes, any capacity). A kernel reads it by slot:

```wgsl
struct Lookup {            // what this kernel asks of each lookup point
  position: vec3f,         // members are that point set's attributes, by name and type
  normal: vec3f,
}

let v = lookupAt(slot);    // -> Lookup, this frame's values
```

| Surface | Meaning |
| --- | --- |
| `struct Lookup { name: type, … }` | Declared by the author in the kernel. Only these attributes are bound and loaded. |
| `lookupAt(slot: u32) -> Lookup` | The point in that slot of the lookup input. A slot past the end reads the last point. |
| `ctx.lookup.count` | Points the lookup input has. |
| `ctx.lookup.cols`, `ctx.lookup.rows` | Present when the lookup edge claims a grid or strips. Slot = row × cols + column. For a grid of several sheets they are one sheet's. |
| `lookupTriangle(t: u32) -> vec3u` | Present when the lookup edge claims a mesh: the three vertex slots of triangle `t`. A triangle past the end reads the last one. |
| `ctx.lookup.triangles` | Triangle count of that mesh. |

What holds:

- **The kernel's capacity stays its own.** With no `in`, the kernel is a source of its own
  Capacity that reads another population (roots, fibers). With `in` wired too, `in` sets the
  population as before and the lookup is a table beside it (guides and joints).
- **It reads this frame.** The producer is upstream, so the compiler orders it first, and
  the kernel binds the half the edge names as holding this frame's data (V231). A cycle
  through the lookup is a cycle and is refused as one.
- **Under Substeps and Iterations every run reads the same data.** The loop region repeats
  the kernel's own dispatch and swap; the producer ran once, before it. A producer that
  itself steps is read after its last run.
- **It is read-only.** Nothing the kernel writes lands in that buffer, so there is no
  ordering question between threads (the reason `pointAt` reads the previous run does not
  arise).
- **It costs nothing unread** (V309). A wired lookup the kernel never calls binds nothing
  and leaves the generated WGSL byte-identical. No shipped kernel changes.

## Why a declared struct, not `Point` and not detection

`pointAt` returns `Point` because the neighbour has the kernel's own schema. The other
population has another schema, so the kernel has to say which attributes it wants.
Detecting `.normal` in the source cannot tell `lookupAt(i).normal` from `p.normal`, and it
cannot refuse a missing attribute by name. A struct the author writes can: each member is
checked against the edge, and a name it does not carry or a type that differs is refused
with the list of what it carries. This is the shape Material · WGSL already uses for
`struct Instance` (T1581b) and the kernel for `struct Params` (T900). The struct stays in
the kernel text; WGSL allows a module-scope declaration after its use.

## What it corresponds to

- **TouchDesigner Lookup Attribute POP**: reads attributes of a second input by an index
  attribute. Here the index is any `u32` expression and the read is a function call.
- **TouchDesigner GLSL POP, second input**: a shader over one point set with the other's
  buffers bound read-only. This is that, with typed accessors instead of raw buffers.
- **Notch Parent To Vertex**: a child takes the transform of a vertex of a deforming mesh.
  Read (1) below is the per-point form, with barycentric weights. Notch documents latency
  for GPU-sourced transforms (Transform Array, "Low Latency (Slower)"); here there is none,
  because reader and producer are passes of one frame.

## The three reads

### 1. Roots read the body

`lookup` = the skinned mesh (Mesh File In with a Clip). No `in`. Capacity = root count.
Each root keeps three vertex slots and weights in its own attributes
(`slots: vec4u`, `weights: vec3f`), written once by whatever scatters them.

```wgsl
struct Lookup {
  position: vec3f,
  normal: vec3f,
}
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  let a = lookupAt(p.slots.x);
  let b = lookupAt(p.slots.y);
  let c = lookupAt(p.slots.z);
  let w = p.weights;
  q.position = a.position * w.x + b.position * w.y + c.position * w.z;
  q.normal = normalize(a.normal * w.x + b.normal * w.y + c.normal * w.z);
  return q;
}
```

Seeding from triangles (`if (ctx.firstRun == 1u)`): `let t = lookupTriangle(tri);
q.slots = vec4u(t, 0u);` with `tri` below `ctx.lookup.triangles`.

### 2. Fibers read their guides

`lookup` = the guide strands (strips, G × S points). No `in`. Capacity = F × S.

```wgsl
struct Lookup { position: vec3f }
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  let station = ctx.index % ctx.lookup.cols;        // S stations per strand, both sets
  let guide = p.guide % ctx.lookup.rows;            // which strand this fiber follows
  q.position = lookupAt(guide * ctx.lookup.cols + station).position + p.offset;
  return q;
}
```

### 3. Guides read joints

`in` = the guides (their own state and capacity), `lookup` = the joint point set (20 to 70
points). The loop bound is the baked count.

```wgsl
struct Lookup {
  position: vec3f,
  radius: f32,
}
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  for (var j = 0u; j + 1u < ctx.lookup.count; j += 1u) {
    let a = lookupAt(j);
    let b = lookupAt(j + 1u);
    let ab = b.position - a.position;
    let t = clamp(dot(q.position - a.position, ab) / max(dot(ab, ab), 1e-8), 0.0, 1.0);
    let d = q.position - (a.position + ab * t);
    let r = mix(a.radius, b.radius, t);
    let len = length(d);
    if (len < r) { q.position += d * ((r - len) / max(len, 1e-6)); }
  }
  return q;
}
```

(Which joints form a capsule is the author's: a `parent: u32` attribute on the joints
replaces `j + 1u`.)

## The advanced kernel and its spawn hook (T1892b)

`pointKernelAdvanced` has the same `lookup` input, from the same port declaration and the
same resolver, and it reaches both of its generated modules:

- the **kernel** (`process`) reads it exactly as the plain kernel does;
- the **spawn hook** reads it too, with a `struct Lookup` declared in the hook's own text.
  The hook is a separate module (it already asks for its own `// @use`), so the kernel's
  struct does not reach it, and the two may ask for different attributes.

The hook refuses `pointAt` and `fieldAt`, and the lookup is allowed for a reason that
separates it from both: the buffer is another node's, finished for this frame before this
node ran, and nothing here writes it. So a grain born on a posed body is shaped from where
the body is on the frame of its birth:

```wgsl
// Kernel: a seed rides body vertex `p.id` and emits when the erosion front reaches it.
struct Lookup { position: vec3f, normal: vec3f }
// … q.position = lookupAt(seedSlot).position; q.spawnCount = 1u;

// Spawn hook: the newborn leaves along the posed normal.
struct Lookup { normal: vec3f }
fn spawn(child: Point, ctx: PointCtx) -> Point {
  var q = child;                      // arrives as its seed's copy: position is the surface
  q.velocity = lookupAt(child.slot).normal * ctx.params.launch;
  return q;
}
```

Bindings: the kernel spends 3 (own read, own write, live count), the hook 2 (own, counts),
each plus the lookup's. The compaction and spawn-copy passes bind nothing new.

## Is one lookup enough for the three consumers

Yes, on the condition that a reader's per-point RECORDS are its own attributes, which is
where they belong anyway (they are per reader, not per body vertex).

| Pass | Reads from the lookup | Carries itself |
| --- | --- | --- |
| Roots (anchors) | posed body: `position`, `normal` | triangle record: three vertex slots (`vec4u`), weights (`vec3f`), rest length, groom direction. Written once at scatter, by the kernel itself (`firstRun`) or by the scatter node on `in`. |
| Guides | joints or colliders: `position`, `radius` | their own strand state; their root, by one of the two routes below |
| Fibers | guides: `position` | guide id, offset in the root frame |
| Grains (advanced) | posed body: `position`, `normal` | seed slot, erosion value |

Two passes want a second population, and both have a route without a second socket:

- **Guides need joints AND their roots.** Take the roots on `in` (guide station 0 is the
  root: the roots kernel publishes a strips pointset of G × S with the root in station 0,
  or a kernel in between expands roots to strands) and the joints on `lookup`. This is
  case (3) as tested.
- **Fibers need guides AND roots.** Only if a fiber is placed relative to its own root
  rather than to its guide. A fiber that follows its guide station by station needs the
  guides alone, and its root offset is an attribute written at scatter. If the look later
  asks for per-fiber roots on the moving surface, the fiber kernel takes the body on
  `lookup` and a guide-following kernel before it supplies the guide position on `in`
  (two kernels, same capacity).

What one lookup cannot do in ONE pass is read two unrelated populations of two different
sizes, neither of which is the reader's own size (body and joints from a fiber, say). No
pass in the plan does. If one appears, the change is small and local: the port, the
resolver and the codegen helpers take a name, and the second is `lookup2` with
`struct Lookup2`. Not built, on purpose.

## Limits

- **Storage bindings.** WebGPU guarantees 8 per stage. A kernel spends 2 on its own state,
  1 per distinct producer buffer its `in` attributes come from, 1 per distinct producer
  buffer the `struct Lookup` members come from (1 for a kernel or a rest mesh; 2 for a Mesh
  File In with a Clip when the struct mixes posed and rest attributes), and 1 for the
  triangle list when `lookupTriangle` is called. A lookup that shares a producer and half
  with `in` shares its binding. Over 8 is refused by name by the existing check in
  `generateKernelModule` (V588).
- **Size.** The whole packed buffer of the producer is bound, so the lookup is bounded by
  what one producer may allocate: 128 MiB per binding (`compiler/bindings.ts` checks every
  pass against the device's limit). 18,439 vertices are far below it.
- **Counted point sets** (an advanced kernel's, with a GPU live count) are refused on the
  lookup input: slots past the live count hold dead points and a slot read cannot tell.
- **Positions are f32** from the producer's buffer to the reader's: the read is a `bitcast`
  of the stored words, with no texture and no 16-bit format on the way.
- **A producer that changes size or topology** recompiles the reader (capacity, grid and
  triangle count are literals in its shader) and rebinds the new buffer.
- **Cost.** Not measured. Each `lookupAt` loads every declared member; declare what is read.

## Left out, and why

- **Interpolated or nearest-point lookup** (TD Lookup Attribute's curve mode, a closest
  point query): this is the slot read only. Interpolation is the author's arithmetic.
- **Sheets** on `ctx.lookup`: `cols` and `rows` are one sheet's; the sheet count is not
  exposed. Add it when a consumer reads a multi-sheet grid by sheet.
- **A second lookup input.** One; see "Is one lookup enough" above.
- **Writing to the other population** (scatter): no atomics, V24.
- **The scatter node itself** (T1888b): `lookupTriangle` and `lookupAt` are enough for a
  kernel to pick a triangle and attach to it, but choosing triangles BY AREA needs a
  cumulative-area table, which is a prefix sum over triangles and belongs in that node.
