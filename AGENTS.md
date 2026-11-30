# AGENTS.md

## Scope

These instructions apply to the entire repository. `SPEC.md` is the authoritative product and architecture contract; read the relevant section before changing behavior.

## Default task: author a Loom network

Requests to create or change a visual, scene, effect, composition, project or Loom network
are **network authoring** unless the user explicitly asks to develop Loom itself. The
deliverable is a `.loom.json` file, plus any required media assets. A code diff (`.patch`)
is a separate artefact; do not confuse it with a Loom network.

- Use the published Loom tools (MCP/WebMCP) and existing nodes, parameter expressions,
  components, Custom WGSL nodes and Point Kernel nodes. Store custom WGSL and kernels
  inside the network; they do not need TypeScript modules or custom node registrations.
- Discover the available tools, node definitions and worked examples before authoring.
  Inspect the current document and bridge state; verify that edits reach the intended
  network. Validate, compile, inspect diagnostics, preview when available, and save through
  the published interface. Reopen the saved file to check embedded components and assets.
  The tools for that: `set_project_settings` for the output size and frame rate,
  `serialize_project` for the `.loom.json` text (write it to the destination yourself; no
  tool writes a file for an agent), `open_project {text}` to load a file's text back, and
  `new_project` for an empty document. Open and New never discard unsaved edits on the
  caller's word: a tab asks the person, the headless helper refuses until the text is out.
- An input that takes several wires has an order, and `get_node` shows it: `incoming` is
  listed in input order and each edge carries its 0-based `order`. Swap one input with the
  `replaceInput {edgeId, source}` patch operation; `connect {order: N}` inserts and shifts.
  After a patch that rewires, read `inputOrders` in its result. A shader field that picks
  one of N (a scene, a mode) is a choice: declare it `i32`/`u32`, or mark an `f32` with
  `// @default 0 @choice`, and a preset morph cuts it instead of fading through the rest.
- Reads are small by default: `get_node` and `get_graph` withhold long values (shader source,
  preset banks, boards) and list them under `withheld`; ask with `include: ["source"]` or
  `parameters: [keys]`. `get_bindings` lists what every non-static parameter reads.
- Look with `render_preview`: a thumb by default, which works while the document plays;
  `region` for a detail, `frames` for a contact sheet of motion, `nodes` to compare stages,
  `difference` for what changed. `pause`, `seek` and `step` give a frame you can look at
  again; a seek leaves feedback state as it is.
- **A mode is a Layer or a switched node, never an amount at 0.** An amount (opacity, gain,
  a Level's brightness) is how much of a thing is seen; whether a thing exists at all is a
  switch. The compiler cannot know that a branch multiplied by 0 is invisible, so it renders
  it every frame. A `switch` renders every one of its inputs when its index is driven by an
  expression or crossfade is on; with a fixed index it renders only the input shown. What
  stops a branch: a `layer` node switched off (the stack passes, the picture's chain is
  pruned, and switching it on is pre-warmed), any node a bank switches with `node.@on`
  (`set_preset_targets` to add it, `update_preset {on: {node: false}}` per preset), or a
  switch tile on a Panel board. Check with `compile_project`: `passCount` must differ
  between a mode that is on and one that is off. Keep what has to remember (a tracker, a
  learned background, any Feedback that takes seconds to build) outside everything that can
  be switched off: a pruned feedback loop starts empty when it returns. A pinned viewer
  keeps its node and everything upstream rendering. Measured on one show file: 120 passes
  with every off state an amount at 0, 62 with three real switches
  (`docs/what-renders-in-a-multi-mode-network-2026-11-29.md`).
- Edit a preset bank with `update_preset`, `rename_preset`, `reorder_presets`, `copy_preset`
  and `set_preset_targets`; never rewrite the bank's `presets` parameter through
  `set_parameters`.
- Edit a shader by its parts: `set_shader_source {nodeId, edits: [{old, new}]}` (each `old`
  must occur exactly once) and read part of one with `get_shader_source {nodeId, range}` or
  `{grep}`. The edit's result says whether that node compiles now (`data.compile`), so read
  it instead of `get_diagnostics`, which can still list an error that was fixed.
- Keep ordinary user networks at the user's requested destination, or under `projects/`
  when they request an in-repo deliverable. Change only the network and required assets;
  do not add project builders, render scripts, tests, dependencies, launch configuration,
  or files under `src/projects/` or elsewhere in `src/` for a network request. To render a
  saved network offline (stills, clips, pre-rendered video), use `pnpm render` instead of a
  render script.
- If the published interface is unavailable, report the specific blocker. A file-only task
  may edit `.loom.json` using the existing versioned format and validation path; keep the
  work within the network and assets. Do not substitute repository code for missing tools.
- If a capability is genuinely missing or broken, identify it and ask before changing
  Loom's implementation. A request for a visual does not authorize engine development.

The non-negotiables below apply to both workflows. The implementation and validation rules
apply when the user explicitly requests Loom development. Existing TypeScript-built
projects are historical tooling, not the default authoring
workflow. Shipped examples and starter components remain generated executable
specifications with the source/regeneration rules below; change them only when requested.

## Non-negotiables

- Commit in deliberate batches (owner, 2026-11-28): one path-scoped commit per finished, tested topic (`git commit -m "…" -- <paths>`; a new file is added by name just before). Never `git add -A`, `git add .`, `git commit -a` or a bare `git commit`; never commit a file that was already dirty with someone else's work; never checkout files, reset, rebase, force push or otherwise rewrite or discard history. Push only when the owner asks. Full rule: CLAUDE.md, "Git rules".
- Preserve unrelated and uncommitted user changes. Inspect the worktree before editing.
- Fix root causes. Do not add silent catches, speculative compatibility paths, or fallback behavior for core functionality. Surface an explicit diagnostic or throw when an invariant cannot be satisfied.
- Use current stable APIs and verify time-sensitive assumptions instead of choosing legacy patterns by default.
- Use pnpm. Keep the exact package-manager version declared in `package.json` as the single source of truth.
- Do not introduce Tailwind; this project uses Radix primitives, CSS variables, and CSS Modules.
- If a shadcn component is explicitly required, install it with the official shadcn CLI. Never recreate one from memory.
- Never run `pnpm deploy` unless the user explicitly asks to deploy production.

## Architecture

- All graph and project mutations go through `src/domain/commands`; do not create a second mutation path.
- Keep direct `vgpu` access inside `src/runtime/backend`.
- Keep the local device bridge in `src/devices` (OSC, laser, Apple Vision, and the loopback transport they share). It is not an agent surface: `src/mcp` and `src/app/use-*-bridge.ts` import it, and nothing under `src/devices` may import `src/mcp`.
- The helper is one process with two doors. `pnpm helper` opens both; `pnpm helper --devices-only` opens the device door alone (no MCP server, no tool surface, no GPU) — `createDeviceHelper` in `src/mcp/serve.ts`, which builds `bridge-host` WITHOUT a `headless` surface so the agent roles cannot be served at all. The command is spelled once, in `src/devices/helper.ts`, and `helper.test.ts` fails if any other file under `src/` spells it. `mcp:serve` survives as a `package.json` alias for one release. The bridge port is one constant and the first helper to bind it holds it; `pnpm helper --force` (with any other flag) stops the Loom helper that holds it and refuses anything else (T1773b, `src/mcp/bridge-takeover.ts`). Never run it against the default port from an agent session: it ends another session's helper.
- Keep domain, compiler, and runtime code independent of the DOM except at an existing documented adapter boundary.
- Pass time through `FrameEvaluationInput`; do not read wall-clock time in nodes or shaders.
- Keep persisted projects versioned and validated. Use the existing serializer and migration paths.
- Treat IDs as opaque stable identifiers, never array positions.
- Treat `examples/*.loom.json` and `examples/components/*.loom.json` as generated executable specifications. Never hand-edit them. For an example, edit its TypeScript source under `src/examples/documents/`, then regenerate only that example with:

```bash
node --import ./src/tooling/alias-hooks.ts src/examples/build-examples.ts --only <Name>
```

An E-number argument (`--only E2`) matches that one example EXACTLY (T1267, after B197: it used to be a substring match, so `--only E2` also regenerated E20–E29 and swept seven sessions' in-flight documents). Any other argument is still a substring match — `--only Reaction` takes both files that carry the word. The same rule and the same flag apply to `build-thumbnails.ts`, and both scripts print the list they are about to overwrite before writing a byte; read it.

Starter components are authored in `src/examples/starter-components.ts` and regenerate through the same script and the same flag, addressed by the file name they ship under: `--only Bloom` writes `examples/components/Bloom.loom.json` — and, because that is the substring branch, also the two examples whose names carry "Bloom". One flag, one rule, both halves (T1221); the printed plan is what shows you the blast radius, and `--out <dir>` writes it somewhere harmless first. Regenerating a component no longer needs the unscoped run, which sweeps every peer's in-flight work.

## Working method

- Read nearby implementation and tests before editing; follow existing module boundaries and naming.
- Make the smallest coherent change that fully solves the problem. Avoid unrelated cleanup.
- Add or update tests for changed behavior, including the failure mode that motivated a bug fix.
- Run the narrowest relevant test while iterating, then validate the affected surface.
- Use the repository commands, not bare `tsc` or an ad hoc test configuration.

## Test scope and intent

- Test observable behavior, data integrity, accessibility and material performance regressions.
- Do not pin palette hexes, fonts, corner radii, CSS declaration spelling, class names or arbitrary visual dimensions. Review appearance visually unless a stable user-facing requirement warrants a focused layout check.
- Do not add per-source-file test cases for editorial or styling policy. A scanner is not one distinct behavior per file.
- Keep test discovery cheap: expensive compilation, rendering and motion sweeps belong inside selected test bodies, not module imports.
- Reuse a loaded/compiled fixture when assertions share it; use independent runs only when independence is what the test proves.

## Validation

For application or shared-library changes, run:

```bash
pnpm lint
pnpm typecheck
pnpm test        # Full suite only when explicitly requested; use the ladder below.
pnpm test:gates  # Required for the structural triggers below. Derived inventory, not a fixed file count; cap with --maxWorkers=2.
pnpm test:first-import  # every domain/compiler/runtime module as the first module of a fresh node (V1028)
pnpm build
```

To render a saved project offline on Dawn (T1738b), run `pnpm render <file.loom.json> --at 0,30` for 16-bit PNG stills or `--clip S --from T` for a ProRes 4444 / HEVC Main 10 clip, with `--spp N` (summed on the GPU, T1739b), `--warmup S` (default: from 0 s when the plan carries state, T1745b), `--quality final`, `--set label.param=json`; `--help` lists the rest. It is heavy: `tools/heavy.sh pnpm render …`.

**Tests follow the blast radius** (owner, 2026-10-05). Never run a directory-wide vitest (`src/examples`, `src/app`, …) or an every-example file (`runner.test.ts`, `examples.gpu.test.ts`, `catalogue-dawn.gpu.test.ts`, `cook-oracle.test.ts`) without a `-t` filter; run the examples that use what you changed. Run `pnpm test:gates` only when the change adds, moves or deletes files under `src/`, or changes a node definition's shape, a command, a factory, a shipped example or its `.md`, `package.json` or eslint config, and then once; a project-only edit under `src/projects/**` does not need it. **Scope your test runs.** Run `pnpm vitest run <paths>` for what you touched, then `pnpm test:gates` — these checks walk the source tree or the document set rather than importing what they check, so nothing else selects them (§V957) and they are what catch a factory you orphaned, a command you left uncovered, or two nodes drawn on top of each other in a shipped example. The list is derived rather than remembered: `gate-list.test.ts` fails when a tree-walking test is missing from the script (T1273). Do not run the full `pnpm test` unless the owner asks for it; after a change to a shared abstraction, a registry, a domain type, a generated artefact, or a file move, widen the scoped run to the directories the change reaches. Run anything heavy (GPU/Dawn tests, Playwright, `pnpm build`, `pnpm test:gates`, `pnpm render`, project render scripts, vitest over more than about twenty files) through `tools/heavy.sh <command…>`, a machine-wide queue with two slots that every session and worktree shares. `pnpm typecheck` always. `pnpm vitest related --run <changed files>` picks the first step off the module graph; it still cannot see the gates.

For backend, rendering, or WGSL changes, run the relevant headless/GPU test files with a feature/example filter. For browser interaction changes, run the relevant Playwright spec files when the environment supports them. Do not turn either step into a whole-lane sweep. Report commands that could not be run and why.

Playwright has two projects and neither opens a window (T1616b). `chromium` runs the headless shell, which resolves no WebGPU adapter, and carries the editor and domain specs. `chromium-gpu` runs the full browser headless on the machine's real GPU and carries the pixel specs named in `NEEDS_A_REAL_ADAPTER` in `playwright.config.ts`. A spec file runs in the one project that matches it, so naming the file is enough. Playwright's `--headed` puts the run in Chromium windows on the owner's desktop: use it to watch one spec, never for a gate run.

## Node names are `kind_role` (T1593b)

A node's name carries its kind as a prefix: `slider_lamp`, `light_lamp`, `blur_diffuse`, `kernel_joints`. The kind is one lowercase word per node type, declared in ONE table, `NODE_KINDS` in `src/domain/graph/node-kinds.ts` (`pointKernel` is `kernel`, `movieFileIn` is `movie`); then one underscore; then the role, which holds letters, digits and underscores only. A new node is auto-named kind plus a number (`blur1`), which already conforms. Full rule, the table and the phase 2 plan: `docs/node-naming-2026-10-05.md`.

- `conformsToKind(name, kind)` is the one answer to whether a name conforms. Do not write a second regex.
- A component instance is named for its COMPONENT: an instance of Bloom is `bloom1`, then `bloom_glow`. Its kind is the component's own name, lowercased, letters only, and it is not in the type string (a component's id is minted), so ask `kindOf(definition)`; `kindOfType(type)` refuses an instance type. A new instance is auto-named (from the library, an import or an `addNode`; the one a saved selection becomes follows with the phase 2 sweep, because it changes the shipped starter component files). Renaming a component renames no node.
- In a document source, `named(role, type, …)` (`src/examples/documents/builders.ts`) writes the name from the role alone, and `namedInstance(role, componentName, type, …)` does it for a component instance. New examples, projects, tests and fixtures use `kind_role`.
- A new node type needs a row in `NODE_KINDS`; sharing a kind with another type needs an entry in `KIND_FAMILIES`.
- `node.rename` puts the kind in front of a name that lacks it and says so; `exact: true` stores a name as given. A `label` inside a patch (`addNode`, `setNodeLabel`) is always stored exactly: write it in full. The agent tool `apply_graph_patch` stores it and WARNS when it lacks its kind (`data.unconformingLabels` gives the conforming form).
- Through the MCP tools: `add_node` with a `label` and `rename_node` add the kind when it is missing, and `data.name` in the result is the name that was stored. Write `op('…')` from that, not from the label you asked for. `list_node_definitions` gives each type's `kind`.
- Stored names never move. Changing a kind renames nothing in any document.
- `src/examples/node-names.test.ts` (on `test:gates`) fails a shipped node whose name lacks its kind. Files written before the rule are in its `NOT_YET_RENAMED` ledger with the exact count each still owes; the count must match, so it can only go down. A component's In and Out are exempt: their name is the socket's label.
- A surface with room for one word (a Panel board, the Layers list, the phone) captions a Presets bank, a Layer, a Cue List and an untitled Panel by the ROLE of the name: `presets_looks` reads `looks`. Use `surfaceNameOf(node, catalogue)` (`src/nodes/definitions/controls.ts`); it is a caption, never an address, and a name that does not carry its kind is shown whole.
- Below 70 % zoom every node carries a label, its kind and then the rest of its name, that does not shrink with the canvas (T1597b, `src/editor/nodes/kind-label.ts`). The canvas writes the zoom on each label element; never put it on an ancestor of the nodes as an inherited custom property (measured: twelve times the cost).
