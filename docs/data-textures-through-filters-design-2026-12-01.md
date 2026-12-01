# Data textures through stock filters (T1905b)

2026-12-01. Design note, written before the build. The literal case: Render's `shadow`
output into `blur` is refused with `compiler/port-incompatible … connects
texture2d<float,4,data> to texture2d<float,4,linear>. Insert an explicit conversion node`
(§V13), and nothing in the library is named as that conversion.

## 1. Facts from the code

| Fact | Where |
| --- | --- |
| A texture port type is `{ kind: "texture2d", sample, channels?, space?, acceptsData? }`. `space` is `linear`, `encoded` or `data`; absent means `linear`. | `src/domain/types/ports.ts:39-62` |
| No stock port declares `encoded`. It is only ever the published space of a sink target. | inventory script; `src/domain/color/display.ts:166-175` |
| The connect gate is `arePortsCompatible(sourcePortType, targetPortType)`: same sample, same channels, then (a) a `data` input takes any space (§V57c, T768), (b) an `acceptsData` input takes `data` beside its own space (§V57d), (c) otherwise the spaces are equal. It reads the two DECLARED port types and nothing else. | `src/domain/graph/port-compat.ts:14-40` |
| The gate is asked at compile and at the patch, with the same suggestion text, and by six editor sites (canvas, drop, inspector, library). | `src/compiler/validate.ts:361-374`, `src/domain/commands/apply-patch.ts:654-665` |
| A node declares the space of a port as a constant on the port. There is no space policy beside `formatPolicy` and `resolutionPolicy`. | `src/domain/types/node-definition.ts:42-45, 547-548` |
| The COMPILER already hands a space on: an output's published space is the port's declared space, or else the space of the input the format was inherited from, or else what the format implies (`r32float` and depth are `data`). So a Blur's output row in the plan would already say `data` behind a data input. The gate never reads this. | `src/compiler/compile.ts:395-404, 441-459, 473-504`, `src/compiler/color-space.ts:29-32, 86-91` |
| T768 gave `uv.out`, `render.depth`, `displace.disp`, `remap.map`, `mask.mask` the type `data` in one commit and made a data INPUT accept any source (§V57c), because under exact match no assignment kept the catalogue connectable (§V757). The refusal it kept is data OUT into a colour input: the consumer would treat a depth map as light. | `SPEC-ARCHIVE.md` T768, `src/nodes/definitions/common-ports.ts:11-19` |
| §V57d (2026-10-12, widened 2026-11-22) added `acceptsData` on Level, Limit, Threshold, Fit and Resolution. Their output port stays declared `linear`, so at the gate their output connects to any colour input even when it carries data. | `src/nodes/definitions/common-ports.ts:21-24`, `color.ts:77,217,406`, `fit.ts:182,314` |
| A viewer or a tile shows any output with the preview shader chosen by the plan row's space: `data` is shown raw, without the display transform. An image export of a `data` row is written raw. | `src/runtime/previews/program.ts:135`, `src/runtime/export/image.ts:39` |
| The Output node's input is colour only (`linear`); a data output wired straight into it is refused. Its target is published `data` only when the format says so; otherwise it is display-encoded. | `src/nodes/definitions/output.ts:66`, `display.ts:166-175` |
| Custom WGSL · Multi reads data on `more` because that port is declared `data` (so §V57c lets anything in) and binds unfilterable for `textureLoad`. Its main `input` is colour only. | `src/nodes/definitions/custom-wgsl.ts:421-431` |
| Blur samples through a filtering sampler in both passes. A pass that samples an `r32float` resource through a sampler on a device without `float32-filterable` is refused by name (`compiler/binding-unfilterable`, §V57b). | `src/nodes/definitions/filters.ts:145-146,159-160`, `src/compiler/compile.ts:2744-2772` |
| Render's five data outputs take the PROJECT format (`rgba16float` or `rgba8unorm`), which every device filters. | `src/nodes/definitions/scene.ts:1997-2037` (`formatPolicy: project`) |

## 2. Inventory (derived from the definitions by script, 2026-12-01)

Stock outputs declared `data`: seven.

| Output | Format |
| --- | --- |
| `render.depth`, `render.normal`, `render.albedo`, `render.lightDepth`, `render.shadow` | project format |
| `uv.out` | `rgba16float` |
| `floatMapIn.out` | `r32float` |

Declared `linear` although they hold measurements (not changed here, see D8): `depth.out`
(the Depth estimator), `pose.out`, `matte.out`, `personMask.out`, `slope.out`,
`threshold.out`, `circle.out` in distance mode.

Stock texture nodes, by what their inputs take today (89 nodes with a texture port):

| Takes data today | Nodes |
| --- | --- |
| On a `data` input (any space, §V57c) | `displace.disp`, `remap.map`, `mask.mask`, `cameraBlur.depth`, `customWgslMulti.more`, `pointKernel.field` |
| On an `acceptsData` input (§V57d), output declared `linear` | `level`, `limit`, `threshold`, `fit`, `resolution` |
| Not at all (colour only) | every other input: all of blur, convolve, edge, slope, transform, crop, flip, tile, mirror, cornerPin, gridWarp, lens, crt, crtTube, flare, halo, streak, displace.source, remap.source, mask.input, cameraBlur.input, hsv, filmGrade, lookup, premultiply, reorder, the composite family, layer, null, switch, cache, feedback, echo, slitScan, customWgsl.input, depth, pose, matte, personMask, analyze, the six outputs, the material and projector texture inputs, `pointsFromTexture.texture`, `textureToAttribute.texture`, `pointRay.field`, `pointKernelAdvanced.field`, component In and Out |

So today a matte or a depth map can enter 11 of the stock texture inputs, and the five
§V57d nodes are, unannounced, the only stock way from data to a colour input.

## 3. What TouchDesigner and Notch do

TouchDesigner: a TOP is an image with a pixel format; every TOP takes every TOP. The
format is carried per operator ("Use Input" or a chosen format,
https://docs.derivative.ca/Blur_TOP, https://docs.derivative.ca/Pixel_Formats); neither
page describes an input restriction by content or a colour space on a connection. The
Pixel Formats page states that 32-bit float forces nearest filtering. Reorder builds each
output channel from any channel of up to four inputs, or one, zero or luminance
(https://docs.derivative.ca/Reorder_TOP). From memory, not fetched: depth is read with a
Depth TOP or a Render Select and then treated like any other TOP; Level, Math, Reorder and
Null are what people put between a measurement and a picture, by habit and not because
the wire requires it.

Notch, from memory, not fetched: video nodes are equally untyped between each other;
depth and other buffers come out of dedicated nodes (render layers, AOV style outputs)
and go into any post effect.

Neither product has a refusal on the wire. Loom keeps one, narrowed to the case it was
written for.

## 4. The rule

D1. A node whose arithmetic is the same for any numbers is SPACE-PRESERVING: it takes any
space on the inputs it names and its output carries the space those inputs carry. Declared
per node as `spacePolicy: { kind: "inherit", inputs: [...] }` beside `formatPolicy`, with
the named inputs typed `acceptsData` so every static reader of port types (canvas,
library, inspector) lets the wire be drawn. One mechanism, no node list in the compiler.

D2. The gate reads the CARRIED space of an output: its declared space, or for a
space-preserving node the carried space of what is wired into its named inputs, or
`linear`. This is the rule the compiler's own propagation already follows for the plan
rows; the gate now agrees with it (the T768 argument again). A loop is cut where it
closes: an output met a second time makes no claim.

D3. §V13 keeps refusing two things, both by name:
- data into a colour-only input, now also when the data arrives through space-preserving
  nodes (shadow → blur → hsv);
- two different spaces meeting on the named inputs of one space-preserving node (a Switch
  between a picture and a matte, a Reorder of a picture and a depth map). The first wired
  input leads; the other is refused.

D4. The bridge from data to colour is LEVEL (and its siblings Limit and Threshold). This
is what the code already does (§V57d: data in, a port every colour input accepts out),
what stored documents rely on, and TD's habit. At its defaults Level changes no value.
The diagnostic names it. No new node and no new parameter.

D5. No bridge from colour to data is needed for any connection: a data input reads any
space (§V57c), and a space-preserving node takes colour as it is. What is lost is only
the label (a viewer shows it with the display transform). Not built; row proposed if
someone wants the raw view.

D6. Fit and Resolution keep today's §V57d shape (data in, output connects anywhere). They
are resamplers and by D1 should preserve the space, but making them do so would refuse
`data → fit → colour input`, a wire that compiles today. Left alone; row proposed for the
owner to rule on.

D7. Classification.

| Space-preserving (converted) | Why |
| --- | --- |
| blur, convolve, edge | per-channel weighted sums of taps; alpha is one more channel |
| transform, crop, flip, tile, mirror, cornerPin, gridWarp | resampling only |
| displace (`source`), remap (`source`) | resample the source by a field; the field input is already data |
| null, switch, cache, feedback, echo | pass, select, mix or store frames with one weight on all channels |
| reorder (`in1`, `in2`) | channel routing; its luminance source is an option the author picks |

| Stays colour only | Why |
| --- | --- |
| over, add, multiply, screen, difference, composite, cross, layer, mask (`input`) | weight rgb by alpha as coverage (straight alpha algebra, `composite.wgsl.ts:9-28, 94-113`); on a matte whose alpha is a flag this is not the same arithmetic. Cross is a plain mix and could convert; left with its family (D9) |
| hsv, filmGrade, lookup, premultiply | colour maths, or alpha as coverage |
| lens, crt, crtTube, flare, halo, streak, cameraBlur (`input`) | optics on light: luminance weights, highlight response |
| slope | reads one channel (luminance by default) and writes a gradient; an input retype is D8's family |
| slitScan, customWgsl (`input`), depth, pose, matte, personMask, analyze | author code or a model reading a picture |
| the outputs | display transform and encode |
| level, limit, threshold, fit, resolution | unchanged: D4, D6 |

D8. Not in this slice, each a proposed row: the measuring producers still declared
`linear` (`depth.out`, `pose.out`, `matte.out`, `personMask.out`, `slope.out`); the
consumers that read numbers but are declared colour (`pointsFromTexture.texture`,
`textureToAttribute.texture`, `pointRay.field`, `pointKernelAdvanced.field`, a material's
`roughness`), which sit in files other sessions are editing; component In and Out, whose
outer port type is the component's own declaration.

D9. A stock per-channel maths node for two data textures (TD's Math and Composite on raw
numbers) does not exist. Today: Level on each, then the composite family. Row proposed.

## 5. Consequences checked

- Filtering. Space never changes sampling (§V57b stands). A blur of depth across an edge
  is legal and the author's business. Blur, Transform and the rest sample linearly; on a
  matte that is what is wanted.
- `r32float`. The Render mattes are in the project format and filter everywhere. A Float
  Map In (`r32float`) into a filtering node is refused by `compiler/binding-unfilterable`
  on a device without `float32-filterable`, as it is today for any filtered read. The way
  through, already stock: a Level, Limit, Fit or Resolution reads `r32float` exactly; set
  that node's Format to `rgba16float` and filter its output. The diagnostic's suggestion
  gains that sentence. Blur itself is not rewritten to filter in the shader (T1708b did
  that for Displace's field; row proposed if a 32-bit blur is wanted).
- Premultiplication. None of the converted nodes reads alpha as coverage.
- Viewer. Unchanged code: a plan row whose space is `data` is shown raw. The converted
  nodes inherit their format from the same input the policy names, so the row's space and
  the gate's carried space are the same value (asserted per node).
- Stored documents. Every converted input used to refuse data, so no document that
  compiles today has data on one; the carried space of every existing wire is its declared
  space and the gate answers as before. Nothing in the plan is written from a port type.
  Proof at the build: the plan of all 185 shipped `.loom.json` files (examples, starter
  components, projects) hashed before and after, identical; `sync.test.ts` for the
  generated example bytes.
- Editor. The six static sites still read declared types, so a wire from a
  space-preserving node into a colour input can be drawn and is then refused by the patch
  with the named reason. Row proposed for the in-flight label.

## 6. Slices, tests, files

One slice.

- `src/domain/types/node-definition.ts`: `SpacePolicy`, `spacePolicy?`.
- `src/domain/graph/port-space.ts` (new): the carried space and the two refusals, with
  their sentences. `port-compat.ts`: the suggestion for a declared data → colour refusal.
- `src/compiler/validate.ts`, `src/domain/commands/apply-patch.ts`: ask it; `compile.ts`:
  the `r32float` suggestion.
- Definitions: `filters.ts`, `transforms.ts`, `corner-pin.ts`, `grid-warp.ts`,
  `null-node.ts`, `switch.ts`, `cache.ts`, `feedback.ts`, `echo.ts`, `color.ts` (reorder,
  and Level's description), `common-ports.ts`.
- Tests: `port-space.test.ts` (carried space, loop, both refusals, the legitimate cases
  beside them); a table over every definition with a `spacePolicy` through `compileGraph`
  (data in → data out row, colour in → colour out row, then refused into hsv and accepted
  into Level); `data-through-filters.gpu.test.ts` on Dawn: Render shadow → Blur → Mask →
  Output, the blurred matte equal, texel for texel, to the box blur of the matte derived
  on the CPU; Float Map In → Blur refused by name on a device without
  `float32-filterable`, and compiling through a Level set to `rgba16float`.

## 7. As built (2026-12-01)

Built as designed, one slice. The rule is `carriedSpace` and `spaceRefusal` in
`src/domain/graph/port-space.ts`; the input type of a space-preserving node is
`ANY_SPACE_TEXTURE` (`src/nodes/definitions/common-ports.ts`). Eighteen nodes converted
(the D7 table). Proofs run: the plan of all 185 shipped `.loom.json` files hashed before
and after, identical; every generated example regenerated into a scratch directory,
identical to the shipped bytes; `data-through-filters.gpu.test.ts` red-verified by
restoring Blur's old input type (the owner's refusal comes back) and by skewing the
shader's normalisation (texels differ by one byte).
