# A material's coverage reaches every pass (T1910b)

2026-12-01. The engine half of T1444b (alpha-tested cards). First consumer: `projects/pom-pom-mirror/looks/dust.loom.json` (T1892b), an eroding body. Next: leaf and petal cards, hair cards, shells and fins.

## 1. What was wrong, from the code

A Render draws a Surface (a grid or a mesh) and mesh instances through two families of program.

- **The passes that shade** come from one generator, `sceneSurfaceModule` (`src/nodes/shaders/scene-render.wgsl.ts`): the lit draw, and its variants for the Normal, Albedo and Shadow outputs (`gbuffer`). They share a vertex stage and a fragment head, and a Material · WGSL's `surface()` is called in that head. A `discard` written in `surface()` therefore already cut all four.
- **The passes that ask where a surface is** come from `emitDepthSweep` (`src/nodes/definitions/scene.ts`): one sweep per casting light (six for a point light's cube), the Light Depth output, one per projector with Occlusion, the occlusion prepass and the Depth output. Each geometry is drawn there by a depth program of its own: `shadowSurfaceWgsl` (grid), `shadowMeshWgsl` (mesh and mesh instances), `shadowLinesWgsl`, `shadowInstancesWgsl`. These bind the positions (and an instance's records) and nothing else. Their fragment stage returns the depth the vertex stage carried. They hold no material, so nothing an author writes can reach them.

That is the whole bug: the shadow map, the occlusion and the Depth output of a cut surface held the surface whole. `dust.loom.json` worked round it by writing not-a-number positions from a kernel so the GPU drops the triangles, which is vertex-granular and rests on what a device does with a NaN vertex.

The depth programs are bare on purpose. A fragment stage that cannot drop a fragment lets the GPU reject hidden fragments before any runs. The strands note measured the alternative (`docs/strands-hair-design-2026-12-01.md`, M2): a fragment `discard` costs Metal that rejection, about 2× on a dense draw. So the rule for this row: **coverage in a sweep is paid by a material that asks for it and by no other.**

## 2. Decisions

### D1. A material says it cuts by declaring a function: `fn coverage(s: SurfaceIn, p: Params) -> f32`

Found by name in the source, as `surface` is, as `struct Instance` and `// @texture` are. 1 where the surface is, 0 where it is not; the generator drops a fragment below 0.5.

| Option | Verdict |
|---|---|
| **A named function the generator calls (chosen)** | One declaration is both the opt-in and the code. It can be cheap, because it is separate from the shading. The generator calls it, so every pass asks the same question. |
| Detect `discard` in the source, run the whole `surface()` in the sweeps | No new name to learn, and a document that discards would start paying for its whole surface code in every sweep without having asked (one saved document does today, the consumer). `surface()` computes paint, normals and noise that a depth pass throws away, and it may read `s.eye`, which is the camera's in a pass drawn from a light. |
| A parameter on the node ("Cut-out: on") plus `surface()` in the sweeps | A second thing to keep in step with the code, and the same cost as above. |
| A returned alpha with a threshold parameter (the glTF `MASK` shape) | `SurfaceOut.albedo.a` already means the alpha written to the picture. Reading it as coverage would change what an existing material draws. |

A `coverage` with another signature is refused on the material node, by name: the generator's call would otherwise fail in a line no source map points at.

### D2. The generator calls it, in front of `surface()`, in every pass

The author does not call `coverage()` from `surface()`. The fragment head fills `SurfaceIn`, asks `coverage`, discards below 0.5, and only then calls `surface()`. The picture, the three layers and the sweeps then drop the same fragments by construction, and `surface()` is never run for a fragment that is not there.

A bare `discard` inside `surface()` keeps the meaning it had: it cuts the passes that shade and no sweep. Nothing saved changes. The node's description tells an author (and an agent) to write `coverage` for a cut that should cast.

### D3. A sweep of a cutting material is the surface generator's own depth variant

`SceneShadingOptions.depth` is a variant of `sceneSurfaceModule`, beside `gbuffer`: the lit draw's vertex stage, bindings and `SurfaceIn`, the coverage test, and a depth write in place of shading. `viewProjection` is the sweep's matrix. `emitDepthSweep` takes this branch for a geometry whose material declares coverage, and the old branches for every other.

| Option | Verdict |
|---|---|
| **A variant of the one surface generator (chosen)** | `SurfaceIn` has one implementation (§V349). Everything a coverage may read arrives because it is the same text and the same binding list: `world`, `local`, `uv` (a grid's own or a mesh's), `tint` (a Tint in Map mode, a mesh's colour, an instance's), `attr`, `instance` fields from the record, `instanceId`, the material's `Params` and the textures it names. |
| Teach the three depth programs to carry varyings and call `coverage` | Three more copies of "what a fragment knows", to drift from the lit draw the first time a member is added. |

What the variant writes follows the depth programs' three rules, read off the fragment's world position (clip depth and linear distance are affine in it): clip z for a directional light, fragment z for a projector, linear distance over the far plane for the camera's sweeps. For a face of a point light's cube the tile is folded into the matrix on the CPU (it is two row operations), the face's own matrix rides beside it for the frustum test, and radial distance over range is stored, as `cubeShadowVariant` does for the bare programs.

`s.eye` is the camera's eye in every pass. `s.footprint` and `s.curvature` are derivatives and are therefore in the pixels of the pass that runs: a coverage that reads them is cut differently in a shadow map than in the picture. The description says to keep a coverage independent of the eye.

**Mesh instances with a Shadow Mesh (T1689b):** a cutting material's sweeps draw the SHAPE, from a light too. A shadow mesh carries a silhouette and not the attributes a coverage reads.

### D4. A hard cut

`discard`, once a pixel. No alpha to coverage and no sample mask in this row.

- In a shadow map, the Depth output and the occlusion prepass a value is one depth: there is nothing partial to store.
- In the picture, under Antialias: MSAA 4x the test still runs once a pixel, so a cut inside a triangle has a pixel-sharp edge that multisampling does not smooth; SSAA 2x does, because it shades four times. That is the alpha-test look, and for cards seen at a distance it will shimmer.
- The fix that keeps exact tests is the one the strands note chose for thin lines: a sample mask written from the returned coverage by a per-pixel hash (D9 there), opaque and order-independent. `coverage` already returns an `f32` for that reason. It is a follow-up row, with cards as its consumer.

### D5. Stock materials are unchanged

Unlit, Lambert, Phong, PBR, Hair and Glass declare nothing and have no cut. An alpha-tested map on a stock material (Albedo's alpha with a threshold) is a small follow-up on top of this: the generator would emit the `coverage` an author writes today.

### D6. Cost when unused: none, and it is asserted

- With no `coverage` in the source, every pass's text is the text it was. Checked across every saved document in the repository (187 files under `examples/` and `projects/`, 11,195 passes): each pass id and shader text is identical before and after.
- `material-coverage.test.ts` holds both halves: a material that only discards in `surface()` is swept by `shadowSurfaceWgsl`'s text to the byte, and declaring `coverage` adds one test to each pass that shades and nothing else.

### D7. Lines

Not built. A line's sweeps are drawn by `shadowLinesWgsl`, which faces each sweep's own viewer and thins a sub-texel line by a hash; the surface generator's line vertex stage faces the camera. On Lines a `coverage` therefore cuts the picture (the head is shared) and no sweep, and the Render says so (`node.scene.coverageLines`, a warning). Follow-up row.

## 3. What an author writes

```wgsl
struct Params {
  progress: f32, // @default 0
};

fn coverage(s: SurfaceIn, p: Params) -> f32 {
  return select(0.0, 1.0, erosion(s.tint.xyz) >= p.progress);
}

fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {
  var o = surfaceDefaults(s);
  // paint; no discard
  return o;
}
```

A Shadow Only geometry of the same points wears the same material (and the same Tint map) to cast the cut shadow in a Render of its own.

## 4. Tests

- `src/nodes/definitions/material-coverage.gpu.test.ts` (Dawn): a card whose material keeps x >= 0, against half a card. The lit picture, the shadow on a wall from a Shadow Only card, the Depth output, the Shadow output and the occlusion are each the half card's, pixel for pixel; the cut follows `Params`, a Tint in Map mode and a texture input into the light's sweep; a point light's cube.
- `src/runtime/backend/vgpu/mesh-instances.gpu.test.ts` (Dawn): a mesh surface cut by `s.local`, and mesh instances cut by `s.instance.keep`.
- `src/nodes/definitions/material-coverage.test.ts`: the plan (D6, the signature refusal, the Lines warning).

## 5. Not done

| Item | Why not now |
|---|---|
| Lines (D7) | needs the line vertex stage to take a sweep's viewer inside the surface generator |
| Partial coverage as a sample mask (D4) | the consumer is cards; dust needs the hard cut |
| Alpha-tested maps on stock materials (D5) | falls out of D4's row |
| A Shadow Mesh under a cutting material (D3) | the proxy has no attributes to cut by |
| GPU cost of a cutting sweep against a bare one | not measured here: see the row's report |
