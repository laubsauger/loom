# Switch-in cost: what a look switched on costs, and what was done about it (T2005b, T2004b)

**Date:** 2026-12-03. **Rows:** T2005b (pipelines built synchronously on a structural compile), T2004b (a pruned
Sprinkle re-binds in one GPU invocation). **Measured on:** `projects/pom-pom-mirror/pom-pom-mirror-show.loom.json`
(main at `f90b1596`), Dawn on Metal through `vgpu/node`, 1920 x 1080 at 30 fps, by a scratch harness that recalls
`presets_looks` through the real command bus, compiles the recalled graph (flatten + `compileGraph`) and hands it to
`backend.compile` against the installed program, with a 60 Hz loop stepping the installed plan meanwhile (the app's
order: `use-frame-loop.ts` keeps rendering the installed plan until `backend.compile` resolves). Device calls were
counted on the raw `GPUDevice`. The machine is shared, so GPU times carry its noise; two runs each.

## The problem

A look that is off is pruned (its geometry nodes are bank-switched, `node.@on`), so a GO that brings it back is a
structural compile that builds every pass the look brings. Measured before this change:

| Switch | Backend, calling thread (`lastBuild.syncMs`) | Of it: shader modules, pipelines (sync) | First frame GPU |
|---|---|---|---|
| Spheres → Voxels (first time) | 225-230 ms | 55-62 ms, 55-60 ms | 21-24 ms |
| Voxels → Long PomPom (first time) | 130-135 ms | 33-37 ms, 34-36 ms | 37 ms |
| Long PomPom → Dust (first time) | 193-199 ms | 45-50 ms, 45-47 ms | 22-24 ms |
| Suit → Marshmallow, Marshmallow → Snippets (first time) | 779 ms, 945 ms | 21 ms, 717 ms; 41 ms, 823 ms | 15 ms, 20 ms |
| back to a seen look, nothing else in between | 2-5 ms | none | 15-41 ms |
| back to a seen look after a round of all 18 looks | **60-135 ms** | **none** | 15-45 ms |

Three things stand out.

1. **A look seen before already builds nothing on the device.** vgpu 0.6.0 keeps one shader module per WGSL text,
   one pipeline layout per layout and one pipeline per module, layout and state, for the life of the device
   (`pipeline-store.js`: `createShaderModuleCache`, `createPipelineLayoutCache`, `DevicePipelineStore`). A plan swap
   drops Loom's consumers, never those stores. Option (a) of the row, a cache keyed by shader text and layout that
   survives plan swaps, is therefore vgpu's, and it works: the switch back created no module and no pipeline.
2. **But after a round of the show, every switch back reflected its shaders again.** vgpu 0.6.0 takes a PREPARED
   shader (parsed and reflected in JavaScript, `prepareShader`), and Loom kept those in a list of the last 128 sources
   (`prepared-shader.ts`). The show's 18 looks carry 287 pass ids and **243 distinct sources** (5.6 MB of WGSL;
   12 MB of prepared artifacts as JSON), so the list thrashed and a switch back paid 60-135 ms of reflection on the
   calling thread with the device asked for nothing. (The row's 9-14 ms a switch was read in the app; this harness
   measures the backend alone, in Node.)
3. **A first switch compiled every pipeline synchronously**, on the calling thread in Dawn and in the GPU process's
   command stream in a browser: 30-60 ms for an ordinary look, 700-800 ms for a look with a big draw.

And outside the backend, the recall plus flatten plus `compileGraph` of the recalled document cost 20-60 ms per
switch, every switch. That is the domain compile, not this row's; it is now the largest main-thread cost of a switch
to a seen look (see "Left").

## How others avoid the hitch

- **TouchDesigner** cooks on demand: an operator nothing pulls from does not cook, so a Switch TOP pointing at one
  input leaves the others idle, and the first pull of an idle branch cooks it then, compiling a GLSL TOP's program on
  that first cook. Shows avoid that hitch by keeping branches warm (cook them once at load, or keep them cooking at
  low cost) rather than relying on a runtime mechanism; compiled programs are cached and reused while the process
  runs, and its Vulkan builds keep a pipeline cache.
- **Notch** compiles a project's shaders when the project or block is loaded (the long first load in a media
  server), so a layer or node switched on during a show runs code that already exists; switching is a matter of
  which built nodes are evaluated.
- Both: **build at load, switch at run time, never compile in a show frame**. The equivalent here is (c), warming
  every switchable branch at load. The rest of this note is the part of that which costs least: never compile a
  pipeline on the frame path, and never forget what was built.

## What WebGPU and vgpu offer

- WebGPU: `createComputePipelineAsync` and `createRenderPipelineAsync` compile off the calling thread and resolve
  when the pipeline is usable (or reject with a `GPUPipelineError`). `createShaderModule` has no async form: Dawn
  parses and validates the WGSL on the calling thread; a browser forwards it to its GPU process. There is no
  persistent pipeline cache in the API.
- Measured on this machine (Dawn, Metal): 12 heavy compute pipelines took 1,397 ms on the calling thread built
  synchronously; asked asynchronously, the calls returned in 0.5 ms, all twelve resolved after 183 ms (Dawn compiles
  them in parallel on its workers), and the event loop ran 181 timer ticks meanwhile.
- vgpu 0.6.0: every consumer has `compile(target?)` beside `compileSync(target?)`, both keyed into the same store
  (`getAsync` / `getSync`), so a pipeline asked for asynchronously is the one the first encode finds. A failure
  rejects with the same `VGPU-COMPILE-FAILED` error `compileSync` reports through `gpu.onError` (with
  `where: "<pass id>.compile"`). The warm pool (§T1507b, `warm-effects.ts`) already used `Effect.compile` this way.

## Where the structural compile builds today

`backend.compile` (`vgpu-backend.ts`) → `buildResources` (`resources.ts`) builds every pass the carry-over does not
keep: a dispatch as `compute(…).compileSync()`, a draw as `draw(…).compileSync(target)`, an effect as
`effect(…).compileSync(target)` (or the warm pool's held Effect). Each takes `preparedShader(source, passId)`. The
build is synchronous up to `stats.syncMs`; after it the compile waits (`gpu.settled()`, the device's verdicts), and
the app's loop renders the installed plan during that wait.

## Decision

The smallest change that removes the hitch the backend owns:

- **(a) Keep what a switch built: a pass's prepared shader is held under its pass id** for as long as that pass
  builds those bytes (`preparedPassShader`). The bound is the documents' own passes, not a count: a pass that builds
  other bytes (an edit of a Custom WGSL node) lets the old ones go to the bounded list of 128, which still catches
  everything else. With vgpu's stores, a switch back to any look seen in the session now builds nothing and reflects
  nothing.
- **(b) Ask for every new pass's pipeline through the async path** (`buildResources(…, pipelines)`), and wait for
  them in the compile's existing wait, before the install. The installed program keeps rendering until they
  resolve: the swap is a few frames late at most instead of a stopped frame loop. Failures join the verdicts exactly
  as the `gpu.onError` path did (§V9 install refusal and §V27 attribution unchanged; `build-verdicts`, `error-net`,
  `compile-install` and the B9 mock test pass, the mock now failing an async pipeline the way Dawn does). Previews
  and the device-loss rebuild still build synchronously: nothing waits for them.
- **(c) is not done here.** A first switch still creates its shader modules and reflects its shaders on the calling
  thread (60-170 ms on Dawn for a pom-pom look). Warming every bank preset's plan at load, spread over idle
  frames, would remove that; it needs the warm plan to cover every preset (today `compileLayerWarmPlan` switches on at
  most 8 nodes and the pool holds at most 32 effects, no kernels and no draws). Proposed as its own row.
- **T2004b: the bind pass weighs triangles side by side.** One workgroup of 256 lanes (WebGPU's baseline) weighs a
  tile of 2,048 triangles in parallel into workgroup memory, lane 0 adds the tile up in triangle order, and the lanes
  write it out; tile after tile. The running sum is the CPU reference's to the bit (same operations, same order), so
  every scatter in every document is unchanged. Keeping a pruned Sprinkle's buffer was rejected: the backend would
  need a parked-resource policy that every other kernel (whose looks were tuned to start fresh) must not inherit.

## Results (same harness, after)

| Switch | Calling thread before → after | Pipelines on the calling thread | First frame GPU before → after | Sprinkle bind before → after |
|---|---|---|---|---|
| Spheres → Voxels (first time) | 225-230 → 164-171 ms | none (27 asked async) | 21-24 → 13-15 ms | 14.9-17.4 → 4.4-7.5 ms |
| Voxels → Long PomPom (first time) | 130-135 → 98-103 ms | none | 37 → 28-32 ms | 14.4-15.1 → 4.3-8.7 ms |
| Long PomPom → Dust (first time) | 193-199 → 145-154 ms | none | 22-24 → 17-18 ms | 14.8-17.0 → 5.5-9.4 ms |
| Suit → Marshmallow, → Snippets (first time) | 779, 945 → 62, 119 ms | none | | |
| Dust → Long PomPom (seen) | 4 → 4 ms | none | 26-34 → 23-24 ms | 9.8-16.6 → 5.3-5.6 ms |
| Long PomPom → Voxels (seen) | 2 → 2 ms | none | 15.4-15.7 → 8.6-8.8 ms | 9.6 → 2.6-2.8 ms |
| Voxels → Spheres (seen) | 5 → 5 ms | none | 41 → 34-40 ms | 9.6 → 2.8-6.8 ms |
| any seen look after a round of all 18 | 60-135 → 2.3-5.5 ms | none | | |

- Frames the installed look kept rendering while the new look's pipelines finished: 0-1 in these runs (Dawn
  compiles them in parallel while the build is still creating modules, so most are ready when it ends).
- Initial install of the show: 417-429 → 318-330 ms on the calling thread.
- Pixels: 27 frames captured over the seven switches (frames 1, 10 and 39 of each look, and the fifth frame after
  each switch), with the compile awaited before each step, are byte-identical before and after.
- The first-frame GPU times include the look's own first-frame work (Long PomPom's hair settles over several frames;
  Spheres' `kernel_spheres_anchors` costs 21-23 ms on its first frame), and Metal's clock is low after the compile
  stall, which is why the same 37,000-triangle bind reads 2.6 ms in one switch and 9.4 in another.

## Left

- First switch: shader modules and reflection still on the calling thread → warm every bank preset's plan at load.
- The domain compile of a recall (20-60 ms a switch, every switch) → its own row.
- `kernel_spheres_anchors`' first frame (21-23 ms of GPU) → the look's, not the engine's.
- Found while comparing pixels: the second frame after a cold install varies from run to run in both trees (two
  hashes, the same ones before and after this change; every later frame is identical). Likely the environment
  preparation's reuse, which is decided by whether the previous frame's `frame.done` has resolved.
