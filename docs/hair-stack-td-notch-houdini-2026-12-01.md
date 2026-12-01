# The hair stack as general operators: TouchDesigner POPs, Notch, Houdini, Unreal

**Date:** 2026-12-01. **Why:** before the fur pieces for the pom-pom mirror (T1887b) are named and shaped, the owner
asked how the other tools decompose the same stack, "so that we don't make too bespoke of a node".
**Consumers of this file:** T1888b (scatter and attach), T1889b (strands and hair lighting), T1890b (guide solver and
fibers), T1582b (a kernel reads a second pointset), T953 (`pointScatter`), T1585b (Rope).

One read-only survey of the official documentation, 2026-12-01. Every external claim carries its URL. "Not stated"
means the page read does not say it; it is not proof of absence. *From memory* marks a claim no fetched page
confirmed. *Inference* marks the surveyor's reading. The section "Unconfirmed" at the end lists every name that
could not be verified.

URL shorthand: **D/** = https://docs.derivative.ca/ , **N/** = https://manual.notch.one/2026.2/en/docs/reference/nodes/ ,
**H/** = https://www.sidefx.com/docs/houdini/ , **U/** = https://dev.epicgames.com/documentation/en-us/unreal-engine/ ,
**F/** = https://forum.derivative.ca/t/ . "[staff]" marks a post by a Derivative staff account.

## Recommendations for Loom

This section proposes; the lead rules. The reasoning is in "Answers to the six questions" below.

1. **No Hair node, and no Fur node.** Neither TouchDesigner nor Notch ships one. Notch reaches fur with three
   general nodes in a row (lines spread on a mesh, a rope solver over any line geometry, lines drawn thick or
   turned into tubes). Houdini and Unreal have hair-specific operators only for the groom (guides to hairs).
2. **Scatter and attach are two operators with a binding between them.** The scatter publishes, per point, the
   source triangle and the barycentric weights (plus a stable id); a general reader evaluates any attribute of a
   second pointset at that binding every frame. Houdini does exactly this with Scatter and Attribute Interpolate.
   T1888b's parts (1) and (2) are already that cut; build them as two nodes, not one.
3. **The "line connector" already exists in Loom: it is Topology set to Strips.** TD's equivalents are Line Break
   POP (Every N Points) and Primitive POP (Groups of N Points). What Loom lacks is **Copy** (a pointset stamped at
   every point of another pointset, as real points), which is how TD puts an N-point line on every root.
4. **Strand simulation belongs to Rope.** Give Rope a colliders input and a floor, as Notch's Rope Deformer has
   (`Collision Nodes`). The kernel solver in T1890b is the right first step for measuring; its destination is Rope,
   not a Hair node.
5. **Guide to fiber interpolation stays a kernel for now.** It is a dedicated operator only in Houdini and Unreal.
   If it is promoted later, promote the general half: nearest-in-another-pointset with weights (TD Neighbor POP
   with a second input).
6. **The Geometry mode plus lighting model split is the right cut.** Name the mode for what it draws (line strips as
   camera-facing ribbons), not for hair, and merge it with the planned "Beam draws a strip" (T1586b D12): one mode.
   Strand position and strand id reach the material as ordinary point attributes, the way TD's Line Metrics POP
   writes them, not as special renderer outputs.
7. **Build the attachment path once; four looks share it** (scope widened 2026-12-01 by the materials addendum,
   T1892b and T1893b). Fur, leaves and scales, balloon lobes and dust all start from the same three general
   operators and differ only in what consumes them:
   - **Sprinkle** (Surface, by area, density mask, seed) is the one seed table: `prim`, `primuv`, `id`, plus any
     rest-space attribute a look bakes at bind time (region, length, the dust's erosion value).
   - **Lookup Attribute** (Primitive + UV, second pointset = the posed body) gives every look its per-frame position,
     normal and tangent frame. Velocity is the difference of two lookups, which the dust launch and the delayed
     hinge both need; publish it there once.
   - **A kernel's indexed read of a second pointset** (T1582b), reaching `pointKernelAdvanced` too, so a spawning
     kernel can read the seeds and the body.

   After that the looks diverge onto operators that already exist or are already planned: fur goes through Copy,
   Rope and Geometry Lines; leaves, scales and lobes go straight into Geometry Instances (Shape Mesh, Orient), with
   the hinge lag in a small stateful kernel; dust goes into the Advanced Point Kernel's spawn and kill. One more
   piece is shared by two looks: **colliders as a pointset** (capsules from joints, the floor) serve Rope, loose
   leaves, dust and a later cloth. No look needs a look-specific node. Cloth, pressure and soft volume (stage J)
   are a sibling solver to Rope, which is what Notch and Houdini both do; they are not part of the shared path.
8. **Row wording to correct:** T1888b cites "TD Sprinkle POP" and "Notch Clone To Mesh / hair roots"; T1889b cites a
   "Notch Hair renderer". Sprinkle POP does not sample by area and publishes no binding; Notch has no node named
   Clone To Mesh, Hair or Fur in the 2026.2 index. See "Where the evidence contradicts the plan".

## The stage table

| Stage | TD POPs | Notch | Houdini | Loom today | Proposed for Loom |
|---|---|---|---|---|---|
| A. Scatter on a mesh | Sprinkle POP (per primitive or volume; **not** per area; no binding output). Ray POP writes Hit Primitive Index + Barycentric Coordinates | Spread Lines, Object To Points, Mesh Cloner (`Spread Over Surface/Polygons`, weightmap density, `Seed`) | Scatter (density attribute, relax, `Prim Num Attribute`, `Prim UVW Attribute`) | none (`pointBox` shares by area over a box only) | **(i)** a Sprinkle node: Method Surface (by area) or Volume; density attribute or mask; seed; publishes `prim` (three vertex slots), `primuv`, `id` |
| B. Stay attached | no operator; Skin Deform POP then a GLSL POP reading input 1 by index, or re-run Sprinkle | `Lock Distribution`, `Use Undeformed Positions` (a toggle inside the scatter node) | Attribute Interpolate, every frame, from prim number + uvw | none; needs T1582b | **(i)** a Lookup Attribute node with a second pointset input: by Index (TD) or by Primitive + UV (Houdini). Position, normal, tangent frame are attributes it interpolates |
| C. Points to lines | Line Break POP, Primitive POP, Topology POP (connect); Copy POP with a Line POP source (grow); Trail POP (history) | Spread Lines (`Line Length`, `Subdivisions`, `Curl`), Object To Lines, Connect With Lines | curves are primitives; Hair Generate grows them | Topology (Strips), Curve, Resample | **(i)** Copy (source stamped per template point, `copyId`, `templateId`, claims strips). Direction, length and curl: **(iii)** a kernel |
| D. Simulate | Feedback POP + Particle POP + GLSL POP; no constraint POP; collisions "downstream" | Rope Deformer over line geometry (`Collision Nodes`, `Bend Springs`, anchors, fixed rate) | Vellum (constraint type Hair, Pin to Target) inside Guide Sim; Guide Collide With VDB | Rope (strips, anchors, bend limit; no colliders); Point Kernel with substeps | **(ii)** Rope gains Colliders (a pointset of capsules or spheres) and Floor. **(iii)** a kernel until measured |
| E. Fibers from guides | none; Neighbor POP (second input, weighted average) is the nearest general tool | none; Duplicate Splines offsets copies of a spline | Hair Generate, Guide Deform (`guides`, `weights`, Clump Crossover) | none | **(iii)** a kernel reading guides (T1582b). Later **(ii)**: Proximity takes a second pointset and publishes indices + weights |
| F. Draw and shade | Line MAT (flat, unlit, width near/far + `width` attribute); lit = real geometry (Extrude POP, Skin POP, Copy POP) + PBR MAT | 3D Object `Thick Lines`; Lines To Mesh (tubes, lit by the object's material) | curve primitive + width + hair shader (*from memory*) | Geometry: Surface, Instances, Points, Beam; Sweep | **(ii)** Geometry mode Lines (camera-facing ribbons over strips, per-point `width`, casts shadow) and **(ii)** lighting model Hair on the material |
| G. Read another population | Lookup Attribute POP (index), Neighbor POP and Proximity POP (second input), Ray POP (hit attribute scopes), GLSL `TDIn_X(input, element)` | Connect With Lines (Index, Near Poly, Near Vertex), Transfer Skin, Parent To Vertex | Attribute Interpolate, Attribute Transfer, `pcfind` (*from memory*) | Proximity + Gather (own population); kernel by slot | T1582b in the kernel; the Lookup Attribute node of row B; **(ii)** a second input on Proximity |
| H. Meshes on attached points, hinge frame, delayed response | Geometry COMP instancing from POP attributes (Euler rotate or Rotate to Vector + up; no quaternion input yet); Copy POP for real geometry (`rotateattr` takes quaternions); Time Filter POP for lag | Mesh Cloner (`Rotation Mode` Align To Normals, `Use Undeformed Positions`) + effectors (Spring, Smoothing) | Copy to Points with Pack and Instance; `orient`, `pscale` on the target points (*names partly from memory*) | Geometry: Instances with Shape Mesh and Orient | no new node. Roots from Sprinkle + Lookup Attribute; the hinge quaternion and its lag: **(iii)** a stateful kernel writing `orient` |
| I. Particles from an eroding surface + the cut-out | Particle POP born from input points (`birthattr`, `maxparticles`, `pointidreuse`, inherited input attributes); Delete POP by attribute compare for the cut | Mesh Emitter (`Emission Velocity`, `Min/Max Mesh Reveal Time`, `Max Particle Count`, vertex colours); Delete Polygons, Cull, Fertilize for the cut | POP Source (`Scatter onto Surfaces`, Emission Attribute, Inherit Attributes, Max Sim Points) | `pointKernelAdvanced` (kill, compaction, live count on GPU); E9, E41 | **(ii)** the Advanced kernel gets T1582b's second-pointset read. Seeds = the Sprinkle table with an `erosion` attribute. **(ii)** a cut-out on the material that also cuts depth and shadow (T1444b) |
| J. Cloth, pressure shell, soft volume | none (no constraint POP) | Cloth Deformer: one node, `Volumetric Pressure` on a closed mesh for soft bodies; shares its design with Rope Deformer | Vellum: one solver, constraint types Cloth, Pressure, Tetrahedral Volume, Struts, Shape Match | Rope only (cloth planned as its sibling) | later rows. One Cloth node beside Rope over grid topology, pressure as a parameter of it; shape match or tets as constraint types of the same node, not separate nodes |

Key: **(i)** a general operator that exists in TD under a similar name and shape; **(ii)** a parameter, mode or
input on an existing Loom node; **(iii)** left to a Point Kernel inside the network.

## TouchDesigner POPs (docs as read 2026-12-01)

The POP list is D/Category:POPs (108 pages). No POP is named for hair, fur or grass, and D/Learning_About_POPs
mentions none of the three.

### A. Scatter

- **Sprinkle POP** "creates points either on the surface of the input POP or within the volume of the input POP".
  `method`: Per Primitive | Volume (plus deterministic and non-deterministic volume variants); `numpoints`, `seed`,
  `createpointprim`; `pointattrscope`, `primattrscope`, `vertattribscope` name the input attributes to blend onto the
  new points (D/Sprinkle_POP).
- Per Primitive "keeps the distribution of points approximately constant per primitive no matter their size", and
  the page states: "There is currently no method to create points on a surface that is constant per-area"
  (D/Sprinkle_POP). So **TD has no area-weighted scatter today**.
- The page documents no density attribute, no id, and no output that records the source primitive or the position
  inside it. How the points behave on a deforming input is not stated.
- **Ray POP** is where TD exposes a surface binding: toggles for `hitprimindex` (Hit Primitive Index), `barycoords`
  (Barycentric Coordinates), `hitnormal`, `dist`, and `hitpointattrscope` / `hitprimattrscope` / `hitvertattrscope`
  to "sample on the collision geometry" (D/Ray_POP).
- A community fur tutorial starts from a Point Generator POP with "surface distribution" on a box
  (https://www.youtube.com/watch?v=Qaw_5O0Q2s8, description; the Point Generator POP page itself was not read).

### B. Attach to a deforming mesh

- No POP is documented as an attach or stick-to-surface operator. D/Category:POPs has no Attribute Transfer,
  Attribute Interpolate or Deform POP; skinning is **Skin Deform POP**, which deforms `P`, `N` and scoped attributes
  from `pCapt` weights (D/Skin_Deform_POP).
- The general route is a GLSL POP with the posed mesh as a second input: `TDIn_AttribName(uint inputIndex, uint
  elementId)` "reads any input at any element", and `TDInputPointIndex(inputIndex, vertIndex)` walks the index
  buffer from a primitive to its points (D/Write_GLSL_POPs). *Inference:* primitive index plus barycentrics from a
  Ray POP on the rest mesh, then a GLSL POP against the posed mesh, is the TD equivalent of Houdini's pair.
- Sprinkling the posed mesh every frame with a fixed seed is the other route; whether that keeps points on the
  same place of the surface is not stated.

### C. Points to line primitives (the "line connector")

"Line Strips can also be created from any point list that has a `LineBreak` attribute"; "There is no curve
primitive, but linestrips can contain curve attributes" (D/Learning_About_POPs). Four operators connect points:

| Operator | What it does | Source |
|---|---|---|
| Line Break POP | regroups a point list into line strips: `everyn` + `n` (a break every N points), `uselinebreak` (attribute `LineBreak`), `uselinestripindex` (points sharing an integer are one strip), `bydistancethreshold`; `linetype` Line Strip or Lines | D/Line_Break_POP |
| Primitive POP | "You can re-connect a set of existing points": `method` By Set (All Points, Groups of N Points, Skip Every Nth Point) or By Pattern; type Points, Lines, Triangles, Quads, Line Strip, Closed Line Strip | D/Primitive_POP |
| Topology POP | attaches topology from an unsigned-int index attribute plus counts per primitive type; made for buffers written by GLSL POPs | D/Topology_POP |
| Proximity POP | connects each point to nearby points (`maxdist`, `maxlinesperpoint`) as 2-point Lines; with a second input, links across the two inputs and copies `EndP`, `EndN`, … | D/Proximity_POP |

The owner's memory of "a line connector between points" matches Proximity POP (lines between neighbours) or Line
Break POP (a strip through every N points). Neither grows anything; they only connect what exists.

Growing a strand from a point is a copy:

- **Copy POP** "makes copies of its first input", "at each point of the template" (second input). The Template
  page names the per-point attributes: `transformattr`, `translateattr`, `rotateattr`, `scaleattrib`, `pivotattr`,
  `vecattr` (Rotate to Vector) + `upattr`. It outputs `CopyId` and `TemplateId`, combines template attributes into
  the copies (Copy, Multiply, Add, Subtract), and appends a dimension to the output (D/Copy_POP).
- **Line POP** generates the strip to copy: points from parameters, `interpmethod` Linear | Cardinal | BSpline |
  Bezier variants, divisions per strip or by distance, a `linewidth` attribute (D/Line_POP). Whether it can take
  its points from an input is not stated. **GLSL Copy POP** is the same copy with a shader per copy
  (D/GLSL_Copy_POP).
- **Trail POP** makes a strip per point through time, matched by an id attribute (D/Trail_POP): a history, not a
  strand.
- **Line Metrics POP** then writes what a strand shader needs as attributes: Vert Index Normalized, Distance from
  Start Normalized, Line Strip Index, Tangent, Normal, Binormal, Quaternion (D/Line_Metrics_POP). **Line Resample
  POP** and **Line Smooth POP** resample and smooth strips (D/Line_Smooth_POP). **Curve POP** is not a spline
  generator: it makes a 1-D lookup curve for Lookup Attribute POP (D/Curve_POP).

### D. Simulation

- **Feedback POP** takes "the output of a downstream target POP from the previous cook"; Initialize, Start, Play,
  Step, Pre-Roll; no iteration or substep parameter (D/Feedback_POP).
- **Particle POP** "works like a Feedback POP": it integrates `PartForce` into `PartVel` into `P`, with drag and
  damping, and creates `PartId`. Collisions, constraints and limits are "added by placing nodes downstream in the
  feedback loop"; springs and substeps are not mentioned (D/Particle_POP). Forces come from Force Radial POP or any
  POP that writes `PartForce` (D/Force_Radial_POP).
- **GLSL POP** has `npasses` with `prevpassoutput` (copy each pass's output to the next pass's input) and a
  Collisions page (an acceleration structure for ray queries) (D/GLSL_POP). "Alternately you can do all the
  simulation within one GLSL operator. There is currently not much example code in POPs to help with this"
  (D/Learning_About_POPs).
- **No constraint, spring, rope or hair POP exists** in D/Category:POPs. A third-party toolkit, POPX, sells that
  layer: a tutorial builds "hair-like strings attached to an FBX character mesh" with "a POPX Soft Body", "a POPX
  Constraint [that] pins each strand's root to the mesh" and "a POPX Sweep"
  (https://www.youtube.com/watch?v=UMRJmDtbCB4, description; POPX's own documentation was not read).

### E. Fibers from guides

No operator. The nearest general tool is **Neighbor POP**: with a second input "each point from the first input is
compared against the points of the second input"; `nebroutput` Neighbor indices (`Nebr`, `NumNebrs`) | Average |
inverse-distance Weighted Average of the neighbours' attributes (D/Neighbor_POP).

### F. Rendering lines

- **Line MAT** draws line segments, points and vectors. "The light model is flat-shaded (no affect from scene
  lighting)." Width: Width Near and Width Far with a depth curve, plus a per-point `width` attribute; caps and
  joints (round, miter, bevel) (D/Line_MAT). It cannot be textured (F/line-thick-pop-line-mat/962102).
- **Line Thick POP** "has been removed" (D/Line_Thick_POP). [staff] it was removed after the early alpha, the page
  is a leftover, a version may return "at some point"; taper is done "with a point attribute for line width"
  (F/line-thick-pop-line-mat/962102). There is no Sweep POP in D/Category:POPs.
- Lit strands are therefore **real geometry with a surface material**: Extrude POP turns line strips into ribbons
  (`distance`, `taper`, mappable per point) (D/Extrude_POP); Skin POP builds a surface between strips (D/Skin_POP);
  the community fur tutorial uses "a Mathmix POP and Skin POP to transition simple lines into smooth, tapered
  metallic meshes" (https://www.youtube.com/watch?v=Qaw_5O0Q2s8). None of these is camera-facing.
- No hair shading model is documented for any MAT (not searched exhaustively; none on the pages read).

### G. Reading one population from another

- **Lookup Attribute POP**: an attribute of input 0 is an index into input 1; `indexunit` Normalized (0-1) | Point
  Index; interpolates, including quaternions and matrices (D/Lookup_Attribute_POP). It is a 1-D read: it has no
  primitive-plus-barycentric mode.
- **Attribute Combine POP** copies attributes across inputs, paired by position (*inference* from its
  length-mismatch options) (D/Attribute_Combine_POP). Neighbor, Proximity and Ray POP are above.

## Notch (manual 2026.2)

**Notch has no hair or fur system.** The node index (N/, 27 categories), the Deformers index (N/deformers/), the
Materials index (N/materials/) and the 2026.2 feature list
(https://manual.notch.one/2026.2/en/docs/whats-new/everything/) contain no node named Hair, Fur, Strand or Grass.
Fur in Notch is three general nodes stacked on a mesh.

- **A + B + C in one node: Spread Lines** "generates lines on the surface of the parent mesh". `Spread Mode` {Vertex
  | Polygon | Spread Over Surface}, `Num Lines`, `Seed`, `Lock Distribution` ("so prior deformations do not affect
  the distribution"; undefined if the topology changes), `Line Length`, `Length Randomness`, `Subdivisions`, `Line
  Width`, `Curl`, `Curl Randomness`, `Orientation Randomness`. Inputs: `Line Length Weightmap`, `Generated
  Weightmap` (density) (N/deformers/splines-and-lines/spread-lines/).
- The same scatter without lines: **Object To Points** (`Spread Mode` Vertex | Polygon Centre | Spread Over
  Polygons, `Num Spread Points`, `Lock Distribution`, `Seed`, `Separation Distance`)
  (N/deformers/points/object-to-points/); **Mesh Cloner** (`Surface Spread Mode` Normalised | Fixed, `Use Undeformed
  Positions`, `Rotation Mode` Align To Normals, weightmap threshold) (N/cloning/mesh-cloner/); **Mesh Emitter**
  ("Deforming and animating objects are supported", `Distribution Weightmap Index`)
  (N/particles/emitters/mesh-emitter/). The binding is internal: Notch exposes a toggle, never the triangle and
  weights.
- **D: Rope Deformer** treats each edge of the connected line geometry as an independent piece of rope, "commonly
  used together with the Object to Lines node". `Frame Rate Mode` Free | Fixed, `Update Frame Rate`, `Min/Max Update
  Steps`, `Gravity`, `Dampening`; `Spring Model`, `Stretch Mode`, `Max Stretch`, `Rest Length Scale`, `Stiffness`,
  `Bend Springs`, `Bend Stiffness`, `Self Collisions`, `Collision Thickness`; `Anchor 1st/2nd/Last Vertices`,
  `Anchor Mode` Hard | Soft Weightmap | Soft Constant. Inputs: **`Collision Nodes`**, `Force Affectors`, `Reset`
  (N/deformers/physics/rope-deformer/). It is a deformer over any line geometry, so it stacks after Spread Lines.
- **E:** no guide interpolation. **Duplicate Splines** makes offset copies (`Splines X/Y`, `Spacing`, `Variation`,
  `Radial Spacing`, `Twist`, `Seed`) (N/deformers/splines-and-lines/duplicate-splines/): multiplication, not
  interpolation from neighbours.
- **F:** two routes. Line rendering on the object: `Thick Lines`, `Thick Line Width`, `Lock Width`, `Line Depth
  Bias`, colour and blend mode (N/3d/other/lines/, N/3d/3d-object/); whether thick lines are lit is not stated.
  Or **Lines To Mesh**, which "turns the edges or lines of the parent mesh into mesh tubes": `Edges Radius`, `Edge
  Segments`, inputs `Line Thickness Weightmap` and `Line Vertex Thickness Weightmap` (taper)
  (N/deformers/splines-and-lines/lines-to-mesh/). Tubes are ordinary lit, shadow-casting meshes. No anisotropic or
  hair material is in N/materials/.
- **G: Connect With Lines** joins the parent's vertices to a destination mesh by `Connection Mode` Index | Random |
  Polygon Normal | Near Poly | Near Vertex, with `Lock Distribution`
  (N/deformers/splines-and-lines/connect-with-lines/). **Transfer Skin** copies a rigged mesh's deformation to
  another by nearest match, with `Lock Skin` (N/deformers/vertex/transfer-skin/). **Parent To Vertex** follows one
  vertex or particle (N/modifiers/motion/parent-to-vertex/).

## Houdini, the canonical decomposition

| Stage | Operator | Data handed on | Source |
|---|---|---|---|
| A | Scatter: Density Attribute ("ideal with the Paint node"), Relax Iterations, Global Seed, Primitive Seed Attribute | `Prim Num Attribute` and `Prim UVW Attribute` per point (default names `sourceprim`, `sourceprimuv`, *from memory*) | H/nodes/sop/scatter.html |
| B | Attribute Interpolate: scatter once on the rest mesh, interpolate every frame against the deforming mesh | any source attribute at (primitive number, uvw); also arrays of element numbers + weights | H/nodes/sop/attribinterpolate.html |
| guides | Guide Groom, Guide Process (direction, length, clumping, frizz); "Grooming should always be done on the static mesh" | curves with `orient`, masks | H/fur/index.html , H/nodes/sop/guidegroom.html |
| D | Vellum Constraints, type Hair: distance constraints along edges plus bend constraints with twist; Pin Points with Pin Type Permanent, Stopped or Soft | `orient`, `restorient`; rest length (`restlength`, *from memory*) | H/nodes/sop/vellumconstraints.html |
| D | Guide Collide With VDB: pushes guides out of the skin's signed distance field | corrected guides | H/nodes/sop/guidecollidevdb.html |
| E | Hair Generate: inputs rest skin, rest guides, animated skin, animated guides; Influence Radius, Influence Decay, Maximum Guide Count, Max Guide Angle, Clump Crossover | "Create Guide & Weight Attribs": guide indices and weights as arrays on each hair | H/nodes/sop/hairgen.html |
| B + E per frame | Guide Deform: Surface Deform gives each curve "a rigid transform built from the skin's rest position, surface normal, and tangent at the point closest to the curve root"; Guide Weights reuses `guides` / `weights` | `rest`, `guides`, `weights`, `restorient` / `orient`, `clumppts` / `clumpdists` | H/nodes/sop/guidedeform.html |
| F | curve primitives with a width attribute and a hair shader | *from memory*; no page read | n/a |

The root-to-skin binding of a guide is a primitive index plus primitive UVW (Guide Skin Attribute Lookup reads "each
curve's existing primitive index and primitive UV attributes", H/nodes/sop/guideskinattriblookup.html; the default
names `skinprim` and `skinprimuv` are *from memory*). The Vellum hair overview page returned HTTP 404.

## Unreal Groom, the real-time reference

A groom holds **strands** (the curves that render) and **guides** (a smaller set that drives motion). Guides are
`Imported`, `Generated` from strands by `Hair to Guide Density`, or `Rigged`; each strand follows nearby guides
(`Interpolation Quality`, `Interpolation Distance` Parametric | Root | Index | Distance, `Randomize Guide` "to break
up clumps", `Use Unique Guide`) (U/groom-interpolation-in-unreal-engine). Attachment is a separate asset: a **Groom
Binding** links a groom to a skeletal mesh, and each strand root is bound to "the corresponding triangle on which
the root is bound"; the default deformation is the local rigid transform of that triangle, and `RBF Interpolation`
replaces it with a global radial-basis deformation over `Num Interpolation Points` samples ("100 samples or less
should be good enough") (U/setting-up-bindings-for-grooms-in-unreal-engine). Rendering is split from geometry: the
groom component expands strands, and the material "must use the Hair shading model"; per-strand data reaches the
material through the Hair Attributes expression (U/V, Length, Radius, Seed, Tangent, Root UV, Clump ID)
(U/groom-materials-in-unreal-engine). *From memory, no page read:* the root binding stores barycentric
coordinates, guides are simulated by a Niagara solver, and strand shadows use deep shadow maps and a voxel
structure.

## Stages H, I, J: the other performer looks (addendum, T1892b, T1893b)

Kept short on purpose; each solver gets its own design note when its row opens.

### The addendum's two operator boundaries, checked

- "Line Break POP groups ordered samples using an attribute or a fixed run length": confirmed (`uselinebreak`,
  `uselinestripindex`, `everyn`; also a distance threshold) (D/Line_Break_POP).
- "Convert POP changes primitive topology": confirmed. Its menu: Line Strips to Lines; Triangle, Quads and Lines to
  Line Strips; Quads to Triangles; Close or Open Line Strips; Points to Point Primitives; Keep Points, Delete
  Primitives (D/Convert_POP). It converts between primitive types; it does not build strips from loose points,
  which is Line Break POP's or Primitive POP's job.
- "Hair Generate consumes skin and guide curves to produce the visible hair": confirmed on the SOP page (inputs
  rest skin, rest guides, animated skin, animated guides) (H/nodes/sop/hairgen.html). The addendum links the
  object-level page, H/nodes/obj/hairgen.html, which was not read.
- Its conclusion (joining points into curves is separate from drawing them; the cloth and pressure solve is
  separate from the groom) matches every tool surveyed. Loom's fixed-count strips are the `everyn` case; a
  strip-index or `LineBreak` attribute mode on Topology is the generalisation to add when trails or uneven curves
  ask for it.

### H. Instanced meshes on attached points, with a hinge and a delayed response

- **TD.** Drawing: Geometry COMP instancing reads POP attributes per channel ("Geometry Instancing is done in the
  same way as SOPs/CHOPs/DATs, where POP attributes can be used on the Instancing pages", D/Learning_About_POPs);
  rotation is Euler or Rotate to Vector with an up attribute, and [staff] a quaternion or matrix instance input is
  "not possible out of the box" before 2026.20000 (F/instancing-with-transform-matrix-attribute/936448, from the
  October survey, not re-read). Real geometry: Copy POP, whose `rotateattr` takes "Euler angles or quaternions"
  and which has `pivotattr`, the hinge point (D/Copy_POP). Delay: Time Filter POP smooths any attribute over time
  with a filter pass and a lag pass (`lag0`/`lag1`, `overshoot0`/`overshoot1`) (D/Time_Filter_POP); a spring needs
  a Feedback POP loop.
- **Notch.** Mesh Cloner clones child meshes onto a source mesh: `Mode` (Vertex and surface modes), `Surface
  Spread Mode`, `Use Undeformed Positions` ("so the clones will animate correctly"), `Rotation Mode` Align To
  Normals, weightmap threshold and scale (N/cloning/mesh-cloner/). The delayed response is an effector on the
  clones: the family includes Spring and Smoothing effectors, time dependent by design (N/cloning/, from the
  October survey).
- **Houdini.** Copy to Points copies the first input onto the points of the second, with Pack and Instance so
  copies share geometry; per-copy transform comes from target point attributes (`pscale` on the page; `orient`,
  `N`, `up` *from memory*) (H/nodes/sop/copytopoints.html). The lag is a solver or a `pointdeform`-style follow,
  *from memory*.
- **Loom.** Geometry mode Instances with Shape Mesh and Orient already draws this. What is missing is upstream
  (the attached roots) and the hinge, which is a rotation about a base axis in the root's frame, lagged by a
  stateful kernel. No tool has a "leaf" operator; all three do attach, orient attribute, instance.

### I. Particles from a deforming surface at an erosion front, and the matching cut-out

- **TD.** Particle POP "creates particles from its input points": initial position from the input's `P`, the Map
  page pulls velocity, mass and life from input attributes, `emissionmode` Birth Attribute makes a per-point
  attribute the birth count, `maxparticles` bounds the pool, `pointidreuse` sets the reuse policy, and births and
  deaths happen only inside the Particle POP (D/Particle_POP). So "emit where the front is" is an attribute on the
  source points. The cut-out is a separate operator: Delete POP removes points or primitives by attribute
  comparison (`attr0inattr`, `attr0func`, `attr0value`) (D/Delete_POP). Nothing ties the two to one field except
  the artist feeding both the same attribute.
- **Notch.** Mesh Emitter: "Deforming and animating objects are supported"; `Spawn Mode` Vertices | Polygons |
  Edges; `Emission Velocity` ("how much of the motion from the source mesh is transferred"), `Emission Normal
  Direction Velocity`, `Use Vertex Colours`, `Bake Texture Colours`, `Distribution Weightmap Index`, `Polys To Emit
  From Amount`, `Min/Max Mesh Reveal Time`, `Max Particle Count`, `Respawn Enabled`
  (N/particles/emitters/mesh-emitter/). The source mesh is cut by a deformer: Delete Polygons ("according to
  different cull modes"), Cull (plane, box or sphere), or Fertilize's `Reveal Front` / `Reveal Back`
  (N/deformers/topology/). No single "dissolve" node was found; whether a weightmap can drive both the emitter and
  Delete Polygons from one field was not confirmed.
- **Houdini.** POP Source: Emission Type All Points | All Geometry | Points | Scatter onto Surfaces; Emission
  Attribute (relative chance per polygon); Impulse Count and Const. Birth Rate with activations; Inherit
  Attributes; Max Sim Points and Max Points per Frame as caps (H/nodes/dop/popsource.html). The usual pattern is
  one animated attribute on the surface driving both emission and a delete or alpha, *from memory*.
- **Loom.** `pointKernelAdvanced` has the lifecycle (kill, deterministic compaction, live count on the GPU), E9
  shows deterministic spawn and E41 a field-driven emitter with inherited colour. The gaps are T1892b's two: the
  Advanced kernel cannot yet read the posed body and the seed table (T1582b must reach it), and a `discard` in
  `surface()` does not cut depth or shadow. The evidence adds one design point: every tool keeps emission and
  cut-out as two operators reading one attribute, so in Loom the erosion value should be a seed attribute and a
  body attribute from the same source, not something either node owns.

### J. Cloth, pressure shell, soft volume

- **TD POPs.** Nothing: D/Category:POPs has no cloth, spring or soft-body operator. Outside POPs, Bullet is rigid
  only and Flex supports no cloth (D/Bullet_Solver_COMP, D/Nvidia_Flex_Solver_COMP, from the October survey).
- **Notch.** One node per geometry kind, same design: Cloth Deformer for meshes, Rope Deformer for lines. Cloth
  has `Spring Model`, `Stretch Mode`, `Bend Springs`, `Self Collisions`, anchors, `Collision Nodes`, and
  **`Volumetric Pressure`** with a `Pressure Weightmap`; "For soft bodies, best to use a closed mesh"
  (N/deformers/physics/cloth-deformer/). So the pressure shell is a parameter of cloth, not a separate solver.
  No tetrahedral or shape-matching soft body is in N/physics/ (rigid bodies only).
- **Houdini.** One solver, many constraint types on one Vellum Constraints node: Cloth (distance along edges +
  bend across triangles), Pressure (keeps each piece's volume, "much like a balloon"), Tetrahedral Volume (needs
  added distance constraints for a full softbody), Struts, Shape Match (H/nodes/sop/vellumconstraints.html). That
  one Vellum Solver solves them all is implied by the page, not stated on it.
- **For Loom, later.** The pattern is one solver shell with constraint kinds, which is what
  `docs/rope-solver-design-2026-10-05.md` already says ("Cloth is a sibling"). The inflated suit is cloth plus a
  pressure term; the marshmallow is shape matching or tets on a coarse cage with the render surface bound to it by
  the same Lookup Attribute binding as stage B.

## Answers to the six questions

**1. Scatter and attach: one node or two, and what carries the binding?** Two in Houdini (Scatter, then Attribute
Interpolate) and two in Unreal (the groom, then the Groom Binding). One in Notch, where attachment is a toggle on
the scattering node (`Lock Distribution`, `Use Undeformed Positions`) and the binding is never visible. TD has the
scatter only, and it is neither by area nor bound. Where the binding is visible it is always the same two values:
**the source primitive and the position inside it** (Houdini primitive number + uvw; TD Ray POP's Hit Primitive
Index + Barycentric Coordinates; Unreal's root triangle). Loom should make it two nodes, because the second one
(evaluate another pointset at a binding) is general and has other uses: decals, dust on a surface, any population
riding a mesh. T1888b's choice to publish the three vertex slots instead of a primitive number is sound: it needs
no index-buffer read in the consumer. Rest length and groom direction (T1888b part 3) are styling, which Houdini
keeps in Guide Process; they belong in a kernel after the attach, not in the scatter.

**2. How does TD turn points into lines, and is anything missing in Loom?** Connecting existing points: Line Break
POP (Every N Points, or a `LineBreak` / strip-index attribute), Primitive POP (Groups of N Points), Topology POP.
Loom's Topology with Connectivity Strips (Columns points per strip, Rows strips, in slot order) is the same
operator, already built. Proximity POP's 2-point lines are Loom's Proximity links. What is missing is the step
before: **Copy POP**. TD grows a strand by copying an N-point Line onto every root; the copy's appended dimension
is exactly Loom's `strips:{cols}x{rows}` claim. `docs/pop-gap-analysis.md` lists Copy under "Not gaps" as "that is
`renderInstances`", which holds for drawing only; TD's own guidance is "Instance where possible, but if you want to
do anything with data after a copy, like deform it, use Copy POP" (D/Learning_About_POPs). A strand that is then simulated is that case. Until Copy exists, a kernel with capacity
roots × N that reads its root through T1582b, followed by Topology, is the same thing by hand.

**3. Is strand simulation a dedicated solver?** It is a general line or constraint solver everywhere. Notch: Rope
Deformer over any line geometry, with colliders, bend springs, anchors and fixed-rate steps. Houdini: Vellum, a
general constraint solver with a Hair constraint type. TD: a general feedback loop with no constraints at all, so
artists write a GLSL POP or buy POPX. Only Unreal ties the solver to the groom. For Loom this says: extend Rope
with colliders and a floor (Notch's shape, and what T1585b's unbuilt slices already list); do not add a Hair
solver. Rope today has anchors, a Pin Attribute and a Bend Limit (a minimum bend radius, which is a limit and not
a bend spring). The kernel solver of T1890b is a fair way to learn the collider's cost first.

**4. Is guide to fiber interpolation a dedicated operator in TD or Notch?** No. It exists in Houdini (Hair
Generate, Guide Deform, with `guides` and `weights` arrays per hair) and Unreal (groom interpolation settings).
Notch has Duplicate Splines, which offsets copies; TD has Neighbor POP's weighted average against a second input.
Recommendation: keep it a kernel in the network (T1890b's plan). If the network proves the need, the stock form is
not a Fibers node but a second pointset input on Proximity that publishes neighbour indices and weights once,
after which the per-frame blend is an indexed read (T1582b) or the Lookup Attribute node.

**5. Is curve rendering a geometry concern or a material concern?** Both, split the same way in every tool that
lights its lines. Width, taper and camera facing are geometry: a per-point attribute (`LineWidth` in TD, the
thickness weightmaps in Notch, Radius in Unreal) consumed by whatever expands the line. Lighting is the material:
Unreal's Hair shading model reads Tangent and Root UV as attributes. TD's Line MAT folds both into one material
and is unlit for it; Notch's lit route goes through real tube geometry. So Loom's cut (a Geometry mode that expands
strips, a lighting model on the material) is right. Two refinements: the tangent, the position along the strand
and the strand id that T1889b part 2 wants should arrive as point attributes that any node may write (Curve Frames
already publishes tangents and distances; TD's Line Metrics POP is the precedent), and the mode should be the one
T1586b D12 called "Beam draws a strip", not a second mode beside it.

**6. Names.**

| Working name | Verdict | Proposed Loom name | Why |
|---|---|---|---|
| scatter | fine for Houdini users; TD's word is Sprinkle | **Sprinkle** (`pointSprinkle`, kind `sprinkle`), Method: Surface \| Volume; tag "scatter" | the catalogue follows TD. One node covers T953's volume scatter and T1888b's surface scatter, as Sprinkle POP does. Say in the description that Surface is by area, which TD's is not |
| attach | misleads: in Houdini "Attach to Geometry" is a Vellum constraint, in Notch attachment is parenting (Parent To Vertex) | **Lookup Attribute** (`pointLookup`), Index: Point Index \| Normalized \| Primitive + UV | TD's Lookup Attribute POP is the indexed read of a second input; the Primitive + UV mode is Houdini's Attribute Interpolate |
| (grow) | no working name yet | **Copy** (`pointCopy`), outputs `copyId`, `templateId` | TD Copy POP |
| strands | acceptable (Unreal: strands are the rendered hairs; Loom's Rope already labels its ports Strands) but hair-flavoured | Geometry mode **Lines**; width attribute `width` | TD Line MAT, Notch Thick Lines; the mode also draws grass, wires, trails and rope |
| hair lighting | fine | lighting model **Hair** | Unreal's shading model has the same name |
| fiber | misleads a Houdini user: "Tetrahedral Fiber" is a Vellum muscle constraint; nobody calls rendered hairs fibers | keep as the project's word; in a node or port say **hairs** or **strands** | Houdini: hair. Unreal: strands |
| guide | correct in Houdini and Unreal | a role name (`kernel_guides`), no node | universal |
| binding attributes | n/a | `prim` (three slots), `primuv`, `id`; later `guides`, `weights` | Houdini's names; TD Ray POP names the same pair |

## Where the evidence contradicts the plan

- **T1888b cites "TD Sprinkle POP"** as the comparison. Sprinkle POP is per primitive, not per area, and publishes
  no source primitive, no barycentrics and no id (D/Sprinkle_POP). The comparison for area sampling with a
  density attribute and a binding is Houdini's Scatter, and Notch's `Spread Over Surface` for the look.
- **T1888b cites "Notch Clone To Mesh / hair roots", T1889b cites a "Notch Hair renderer".** Neither name is in the
  2026.2 node index. The nodes are Mesh Cloner, Spread Lines and Object To Points for roots, and Thick Lines or
  Lines To Mesh for drawing.
- **T1888b's title reads as one node** ("scatter on a mesh and stay attached"). Its body already separates (1) and
  (2); the evidence says build them as two operators, and move part (3) to a kernel.
- **T1890b leaves "Rope colliders, or a Hair node" open.** No tool surveyed has a hair solver separate from its
  line solver except Unreal. The evidence points at Rope colliders. Its phrase "no bend stiffness" is slightly
  off: Rope has a Bend Limit; what it lacks is a bend spring and colliders.
- **T1889b says the mode "supersedes Beam draws a strip … for this consumer".** That leaves two strip-drawing
  modes planned. The other tools have one line renderer; merge them.
- **`docs/pop-gap-analysis.md` lists Copy under "Not gaps".** For geometry that is simulated after the copy it is
  a gap.
- **PLAN.md** itself is not contradicted: the keystone order (T1582b first), the kernel solver and the fibers
  kernel all match how TD artists must work today, and the fixture-first order matches Houdini's "groom on the
  static mesh".

## Unconfirmed

- **TD, names from the brief that are not POPs in D/Category:POPs:** Attribute Transfer POP, Connect POP, Deform POP
  (it is Skin Deform POP), Resample POP (it is Line Resample POP), Sweep POP, Force POP (named once on
  D/Force_Radial_POP as optional, but absent from the category list), Wireframe MAT for POPs (not checked), POP to
  SOP (not on the POP list; the SOP-side page was not read). Line Thick POP is documented but removed.
- **TD, behaviour not stated on the pages read:** whether Sprinkle POP keeps points in place on a deforming input;
  whether Line POP takes points from an input; Point Generator POP's surface mode (tutorial description only); how
  Attribute Combine POP pairs elements; whether Normal POP handles line strips (D/Normal_POP names triangles and
  quads only); any hair shading on a MAT.
- **TD community practice:** the two video tutorials were read by their descriptions only. No Derivative forum
  thread on hair, fur or grass built from POPs was found. POPX is third-party and its documentation was not read.
- **Notch:** whether Thick Lines are lit or cast shadows; self-shadowing options for lines. The earlier survey
  found 65 pages under `/reference/nodes/wip/` unreadable (HTTP 401); they were not retried, so a work-in-progress
  hair node cannot be ruled out.
- **Houdini:** default attribute names `sourceprim`, `sourceprimuv`, `skinprim`, `skinprimuv`, `restlength`; the
  hair shader and curve width attribute; H/vellum/hair.html returned 404.
- **Stages H to J:** Houdini's `orient`, `N`, `up` copy attributes and the one-attribute dissolve pattern (from
  memory); Notch's Spring and Smoothing effector pages and TD's instancing quaternion limit (taken from the October
  survey, not re-read); whether one Notch weightmap can drive Mesh Emitter and Delete Polygons together; that a
  single Vellum Solver solves every constraint type (implied, not stated); H/nodes/obj/hairgen.html (the page the
  addendum links) was not read.
- **Unreal:** barycentric storage in the binding, the Niagara groom solver, deep shadow maps and voxel shadows, and
  the number of guides per strand.
