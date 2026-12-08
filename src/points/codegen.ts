import {
  ATTRIBUTE_STRIDES,
  COMPONENT_COUNTS,
  validateAttributes,
  type PointAttributeSchema,
  type PointAttributeType,
} from "./attributes.ts";
import { recall, remember } from "../nodes/definitions/params-reflection.ts";
import { MAX_SPAWN_PER_PARENT } from "./lifecycle.ts";
import { meshRingLayout } from "./mesh-ring.ts";
import { regionAccessorWgsl, regionStoreWgsl } from "./packing.ts";
import { SDF_NOW_REFERENCE, SDF_PART_REFERENCE, SDF_PREV_REFERENCE, meshSdfQueryWgsl } from "./mesh-sdf.ts";
import type { KernelSdfRequest } from "./mesh-sdf.ts";
import { NBR_REFERENCE, neighbourQueryWgsl } from "./neighbours.ts";
import type { KernelNeighbourRequest, KernelNeighboursOff } from "./neighbours.ts";
import type { EmittedWgsl } from "../runtime/backend/wgsl.ts";
import { generatedOnce, wgsl } from "../runtime/backend/wgsl.ts";
import type { WgslPosition } from "../runtime/backend/wgsl-source-map.ts";
import { advance, endOf } from "../runtime/backend/wgsl-source-map.ts";

/**
 * The attribute→WGSL codegen module (T117) — named the TOP RISK of the P3a slice, which
 * is why it is its own small, pure, heavily-tested unit instead of a side effect of the
 * first point node.
 *
 * Given an attribute schema and a per-point kernel, it generates the complete compute
 * module: the `Point` struct assembled from region loads out of the producer's PACKED
 * point buffer (T1076 — one binding per producer per half, never one per attribute; a
 * written attribute still reads its pre-frame value from the read half), the deterministic
 * RNG (§V74: every random
 * draw is `hash(seed, pointId, frameIndex, salt)` — same seed, same point, same frame,
 * same value, on every device), and the dispatch wrapper with its count guard.
 *
 * The kernel ABI (§V77, versioned below) is one pure function:
 *
 *     fn process(p: Point, ctx: PointCtx) -> Point { … }
 *
 * `ctx.index` is the SLOT — usable for addressing, never for identity (§V73: slots move
 * under compaction; identity is the id attribute's value). No raw buffer access exists
 * in the contract; neighbor iteration arrives later as an addition to `PointCtx`, which
 * is exactly why the wrapper owns all loads and stores.
 *
 * `ctx.pointer` (T367) is the first OPTIONAL member: present only in a kernel that names
 * it, so a graph that does not read the pointer generates exactly the text it generated
 * before the member existed (§V309). Its four numbers are the shared frame block's, byte
 * for byte — one publisher, one convention, §V182.
 *
 * `ctx.dim` (T472) is the second, and it exists to end B85: E20 hard-coded `64u` twice
 * inside its WGSL while `cols: 64` sat in two node parameters, so turning the visible
 * knob silently broke the kernel (§V349, with the extra sting that the reachable control
 * LIED). The grid is already travelling — the topology string rides the pointset edge
 * (T296/T302) — it was simply not reachable from inside a kernel. Same detection, same
 * zero cost when unused.
 *
 * `ctx.value1` … `ctx.value4` (T479) are the third, and they close the last absent
 * channel: `kernel`, `attributes` and `group` are all `compileTime`, so before this every
 * point animation's SHAPE lived in WGSL rather than in the graph — an LFO could drive a
 * kernel's uniforms but never its behaviour. Each slot is an ordinary DRIVABLE parameter
 * on the node, so the channel reference is stored where the value graph already stores
 * one and is rewritten by rename like every other (§V128/§V316, kind 2). See
 * `VALUE_REFERENCE` for why the name is NOT written inside the WGSL.
 *
 * `ctx.absTime` / `ctx.absFrame` (T489, B97) are the fourth, and the requirement they
 * serve is a PROPERTY rather than a feature: NOTHING RESETS AT THE LOOP. `ctx.time` is
 * timeline time and wraps at the out point (T455), so a kernel animating off it snapped its
 * whole population back once a lap and its author had nothing else to read. Expressions
 * were given the absolute pair at T461 and the shared frame block at T468; this channel was
 * missed both rounds (§V437). Same detection, same zero cost when unused, same determinism
 * — a frame COUNT at the timeline rate, never a wall clock (§V44, T467).
 *
 * `ctx.substep` / `ctx.substeps` / `ctx.iteration` / `ctx.iterations` (T1583b) are the
 * sixth: WHICH run of the kernel this is, when the node runs it several times per frame.
 * Nothing in this file repeats anything — the plan's loop region and the encoder do — so
 * the whole of the feature here is four numbers a kernel may read, detected like the rest.
 * `ctx.delta` needs no member: the backend writes the frame's step divided by the substep
 * count into the `deltaSeconds` every kernel already reads. See `STEP_REFERENCE`.
 */

/** Bumped when the generated Point/PointCtx/process signature changes shape (§V77). */
export const POINT_KERNEL_CONTRACT_VERSION = 1;

/**
 * Contract for the LIFECYCLE variant (T322/T323): same `process` signature, plus a
 * GPU-resident live-count guard and the packed flags word exposed as `alive` and
 * `spawnCount` Point fields (both write-only by construction).
 *
 * THE BINDING BUDGET, SETTLED (T1076). Baseline WebGPU guarantees 8 storage buffers per
 * compute STAGE, and bind GROUPS do not raise it. This kernel used to spend 2·(n−1)+2 for
 * n attributes incl. flags — the default schema landed exactly at 8 and one more attribute
 * busted it, silently (B33). Attributes are REGIONS of one packed buffer now, so the count
 * is 2 plus the live-count binding whatever n is, and the ceiling moved to the bytes one
 * binding may carry (`points/packing.ts`).
 *
 * The two escapes that used to be written here are therefore both retired: requesting a
 * higher `maxStorageBuffersPerShaderStage` at device creation would have widened the wrong
 * limit (and §V588's lesson is that a generous DEV device HIDES a baseline one), and the
 * TWO-PASS spawn hook no longer needs to be two passes to fit. It stays two on its own
 * merits: the child arrives as its parent's copy, so inheritance is the initial value
 * rather than something a one-pass hook would have to invent (T339, T287).
 */
export const ADVANCED_KERNEL_CONTRACT_VERSION = 2;

export const DEFAULT_WORKGROUP_SIZE = 64;

/**
 * WHERE one attribute lives, as the emitting NODE knows it (T1076).
 *
 * `group` is opaque to codegen: attributes carrying the same key share ONE storage
 * binding, and the node maps the key back to a resource id and a half. This is the seam
 * §V197's by-reference narrowing needs — a processor reads its UPSTREAM's regions for
 * shared attributes (T401), so the layout RIDES THE EDGE and codegen cannot compute its
 * own offsets.
 */
export interface KernelStorageRegion {
  readonly group: string;
  /** Byte offset of the attribute's region inside that group's buffer. */
  readonly offset: number;
}

/**
 * The full addressing table for one generated module: where each touched attribute is
 * READ from and where each written attribute is WRITTEN to. A group named by both is
 * bound once, `read_write` — which is exactly the spawn hook, editing in place.
 */
export interface KernelStorageMap {
  readonly reads: Readonly<Record<string, KernelStorageRegion>>;
  readonly writes: Readonly<Record<string, KernelStorageRegion>>;
}

export interface PointBufferBinding {
  /** WGSL variable name (`pk_0`, `pk_1`, `liveCount`). */
  readonly variable: string;
  readonly binding: number;
  readonly access: "read" | "read_write";
  /**
   * "storage" = a packed point group; "live" = the lifecycle count buffer (T322);
   * "indices" = the triangle list of the lookup input's mesh (T1582b); "ring" = the one-ring
   * table of the mesh the kernel runs over and "ringIndices" = that mesh's triangle list
   * (T1930b, `KernelModuleRequest.mesh`); "sdf" / "sdfPrev" = this frame's and last frame's
   * half of a Mesh SDF's field (T1955b); "neighbours" = the neighbour grid the kernel's own
   * build passes write over its points before its first run of the frame (T1946b).
   */
  readonly role: "storage" | "live" | "indices" | "ring" | "ringIndices" | "sdf" | "sdfPrev" | "neighbours";
  /** The group key the emitting node supplied. Absent on "live". */
  readonly group?: string;
}

export interface KernelModuleRequest {
  readonly attributes: ReadonlyArray<PointAttributeSchema>;
  /** Attribute names the kernel reads. Order irrelevant; must exist in the schema. */
  readonly reads: ReadonlyArray<string>;
  /** Attribute names the kernel writes. Implicitly read too (the Point struct carries them in). */
  readonly writes: ReadonlyArray<string>;
  /**
   * T1076: where every touched attribute lives — which packed buffer GROUP and at what
   * byte offset. Supplied by the emitting node because a processor reads its upstream's
   * regions (T401) and the layout therefore rides the EDGE, not this module.
   *
   * Every attribute in `touched` needs a `reads` entry (except a lifecycle flags word,
   * which is write-only by construction) and every written attribute needs a `writes`
   * one; a gap is refused by name rather than generating a module that cannot address
   * what its own `Point` declares.
   */
  readonly storage: KernelStorageMap;
  /** WGSL text containing `fn process(p: Point, ctx: PointCtx) -> Point`. */
  readonly kernel: string;
  readonly workgroupSize?: number;
  /**
   * T322/T323: generate the lifecycle variant. The named attribute (u32, in the
   * schema, written) is the PACKED flags word — the kernel ABI exposes it as two
   * Point fields, `alive: u32` and `spawnCount: u32`, and the generated store packs
   * `(min(spawnCount, cap) << 1) | (alive & 1)`. Both are write-only BY CONSTRUCTION:
   * inside the guard a slot is alive (compaction packed survivors below the count)
   * and last frame's spawnCount is meaningless — which is what keeps the default
   * schema inside the 8-storage-buffers-per-stage budget (§V24, B33). The module
   * gains a `liveCount` read binding and guards the dispatch by it; frame zero uses
   * the static count, the buffer being zero-initialised.
   */
  readonly lifecycle?: { readonly flagsAttribute: string };
  /**
   * T300: Houdini's Group field as a WGSL predicate over (p, ctx). Only matching
   * points run `process`; the rest pass through byte-identical. Evaluated in the
   * thread already running — no list is ever materialized.
   */
  readonly group?: string;
  /**
   * T472: the GRID this kernel runs over, when the pointset it processes publishes a
   * grid topology (T296/T302). Supplied by the emitting node from the EDGE — never a
   * parameter of the kernel node itself, because the dimensions belong to the producer
   * and a second copy is the bug (§V349, B85). Absent for a `points` topology or an
   * unwired processor port, and a kernel that then names `ctx.dim` is REFUSED by name
   * rather than handed zeros (§V288). T1586b: a STRIPS claim supplies the same pair —
   * `cols` slots per strip, `rows` strips — because it is the same index. T1587b: a grid of
   * several SHEETS supplies ONE sheet's pair and how many there are (`kernelDimOf`).
   */
  readonly dim?: { readonly cols: number; readonly rows: number; readonly sheets?: number };
  /**
   * T477: a texture FIELD is wired to the kernel node. When the kernel calls
   * `fieldAt(position)`, the module declares the texture binding and the helper; a
   * kernel that calls it with NO field wired is refused by name (§V288), and a wired
   * field an incurious kernel never samples costs nothing (§V309).
   */
  readonly field?: boolean;
  /**
   * T900: the kernel's OWN `struct Params`, reflected by the shared reflector the
   * `customWgsl` node uses (`params-reflection.ts`) and handed here as data.
   *
   * The direction matters: codegen stays a pure WGSL unit that knows nothing about node
   * manifests or parameter schemas, so the NODE reflects and this emits. `declaration` is
   * the author's own `struct Params { … }` text, lifted out of the kernel body because WGSL
   * requires declaration before use and the generated `PointCtx` carries a `params: Params`
   * member; `fields` is the same struct's members in declaration order, which is what makes
   * the positional `Params(…)` construction below correct.
   *
   * ⚠ THE INVALIDATION SPLIT (§V5 vs §V588): every field here becomes a UNIFORM member, so
   * turning one of these knobs is a buffer write and never a rebuild. The kernel TEXT that
   * declared them is `compileTime` — editing the struct is a structural change and does
   * rebuild. One reflection pass, two classes, and the class is decided by WHERE the value
   * lives (a parameter value vs. the shader text), not by what it looks like.
   */
  readonly params?: {
    readonly declaration: string;
    readonly fields: ReadonlyArray<{ readonly name: string; readonly wgsl: string }>;
  };
  /**
   * T1582b: a SECOND pointset is wired to the kernel node's lookup input. Supplied by the
   * emitting node from the EDGE, already checked against it. See `KernelLookupRequest`.
   */
  readonly lookup?: KernelLookupRequest;
  /**
   * T1930b: the MESH this kernel runs over, when the pointset on its processor input claims
   * one: its vertex count (the kernel's capacity), its triangle count, and whether its claim
   * names a one-ring. Supplied by the emitting node from the EDGE, as `dim` is. A kernel that
   * calls `ringAt` and its kin with no mesh, or a mesh without a ring, is refused by name; one
   * that calls none of them binds nothing (§V309).
   */
  readonly mesh?: { readonly vertices: number; readonly triangles: number; readonly ring: boolean };
  /**
   * T1955b: a Mesh SDF's field is wired to the kernel node's `sdf` input. When the kernel
   * calls `sdfAt`/`sdfGrad`/`sdfSample`/`sdfBand` the module binds this frame's half of the
   * field and writes the helpers; `sdfPrevAt`/`sdfPrevGrad`/`sdfPrevSample` bind last frame's
   * half too (T1965b: the two `Sample`s give gradient and distance from one read). A kernel that
   * calls them with nothing wired is refused by name (§V288); a wired field an incurious
   * kernel never reads binds nothing (§V309).
   */
  readonly sdf?: KernelSdfRequest;
  /**
   * T1946b: the node builds a NEIGHBOUR GRID over this kernel's own points when the kernel
   * calls `nbrQuery`/`nbrNext`/`nbrCount`/`nbrCellSize` (the plain Point Kernel offers it;
   * the advanced one, which offers no `pointAt`, does not). Called, the module binds the
   * grid as `nbrGrid` and writes the helpers (`src/points/neighbours.ts`) and says so in
   * `usesNeighbours`, which is what makes the node emit the build passes. Uncalled, nothing
   * is bound and the text is the text it was (§V309). T1980b: OFF, the helpers are written and
   * walk nothing, nothing is bound, and `usesNeighbours` is false, so nothing is built.
   */
  readonly neighbours?: KernelNeighbourRequest | KernelNeighboursOff;
}

/**
 * T1582b — THE LOOKUP: a second pointset a kernel reads BY SLOT, of any capacity.
 *
 * `fields` are the members of the kernel's own `struct Lookup { … }`, which stays in the
 * kernel text where its author wrote it (a WGSL module-scope declaration may follow its
 * use): what the kernel asks of each lookup point, the way a Material · WGSL's
 * `struct Instance` says what it asks of each instance (T1581b). The NODE reflects the
 * struct and resolves each member against the edge, so by the time a field is here it
 * exists upstream at that type and has a region. Only these are bound.
 *
 * The capacity, the grid and the triangle count are BAKED as literals for the reason
 * `ctx.dim` is (T472): they are structural facts of the edge, so a uniform would buy
 * nothing and would cost the by-name mirroring hazard.
 */
export interface KernelLookupRequest {
  /** Slots the lookup pointset has. `lookupAt` clamps to the last of them. */
  readonly capacity: number;
  readonly fields: ReadonlyArray<{
    readonly name: string;
    readonly type: PointAttributeType;
    readonly region: KernelStorageRegion;
  }>;
  /** The lookup edge's grid or strips (one sheet's columns and rows), when it claims one. */
  readonly dim?: { readonly cols: number; readonly rows: number };
  /** The lookup edge's mesh, when it claims one: `triangles × 3` vertex slots in a u32 buffer. */
  readonly triangles?: number;
}

/**
 * §V588, enforced where the arithmetic is. Baseline WebGPU guarantees 8 storage buffers per
 * compute STAGE, and B33 is what happens when a kernel walks past it: the pipeline fails
 * SILENTLY. Every kernel used to spend exactly 2n bindings for n attributes, so the ceiling
 * was four for a plain kernel and three plus the injected flags for the advanced one.
 *
 * T1076 made the count independent of n — attributes are regions of one packed buffer per
 * producer — so what this now catches is a kernel reading from too many distinct PRODUCERS
 * at once (§V197's by-reference chain), and the attribute ceiling became a SIZE bound in
 * `points/packing.ts`.
 *
 * Checked HERE rather than in the two node manifests because the count is the length of the
 * binding list this function just built — an arithmetic copy in a node is a second answer
 * that can drift from the bindings actually emitted (§V349), and the plain kernel proved it
 * by having no check at all while the advanced one did.
 */
export const MAX_KERNEL_STORAGE_BINDINGS = 8;

/** WGSL types a reflected `struct Params` field may declare (mirrors the reflector's controls). */
const PARAM_FIELD_TYPES = new Set(["f32", "i32", "u32", "vec2f", "vec3f", "vec4f"]);

/**
 * The `KernelFrame` member a reflected param rides in. PREFIXED on purpose: the params share
 * the ONE uniform block a dispatch pass is allowed, beside members the generator owns
 * (`seed`, `count`, `firstRun`, `value1`…), and an author's `struct Params { count: u32 }`
 * must not be able to collide with one of them — now or after the generator gains its next
 * member. The node's PARAMETER key stays the author's bare name; this is the wire name.
 */
export const KERNEL_PARAM_PREFIX = "p_";

export function kernelParamUniformKey(name: string): string {
  return `${KERNEL_PARAM_PREFIX}${name}`;
}

export interface KernelModule {
  readonly ok: true;
  /* §T1335b: the brand travels with the generated text, so a pass built from a module is
     branded without the definition site having to know that it was. */
  readonly wgsl: EmittedWgsl;
  /** Storage bindings in binding-index order. Binding 0 is always the uniforms block. */
  readonly buffers: ReadonlyArray<PointBufferBinding>;
  readonly contractVersion: number;
  readonly workgroupSize: number;
  /**
   * T367: whether this module's `KernelFrame` block carries the `pointer` member, i.e.
   * whether the kernel asked for it. The emitting node MUST mirror this in the pass's
   * `uniforms` record — vgpu writes uniform values BY NAME into the reflected layout, so
   * a member with no value silently reads zero and a value with no member is silently
   * dropped (the catalogue's uniform sweep is what holds the two together).
   */
  readonly usesPointer: boolean;
  /**
   * T479: the value slots this module declared, ascending. The emitting node MUST mirror
   * exactly these into the pass's `uniforms` record — same hazard as `usesPointer`, since
   * vgpu matches by name and a member with no value reads zero in silence.
   */
  readonly usesValues: ReadonlyArray<number>;
  /**
   * T489 (B97): whether this module's `KernelFrame` block carries the ABSOLUTE pair —
   * `absTimeSeconds`/`absFrameIndex`, the clock that does not wrap at a timeline lap. Same
   * mirroring contract as `usesPointer` above: the emitting node reserves the names in the
   * pass's `uniforms` record exactly when this is true, and the backend fills them every
   * frame from the same numbers the shared block gets (§V182).
   */
  readonly usesAbsClock: boolean;
  /** T510: the module names `ctx.firstRun`; the pass must reserve the uniform member. */
  readonly usesFirstRun: boolean;
  /**
   * T1583b: the module names a step member, so its `KernelFrame` carries all four. The
   * emitting node MUST reserve `substep`, `substeps`, `iteration` and `iterations` in the
   * pass's `uniforms` record exactly when this is true — same by-name hazard as above.
   */
  readonly usesSteps: boolean;
  /**
   * T477: the kernel samples `fieldAt(...)` and a field is wired. The emitting node
   * MUST bind the texture as `fieldTexture` exactly when this is true — vgpu matches
   * by name, and a declared texture with no binding fails loudly at pass build.
   */
  readonly usesField: boolean;
  /**
   * T900: the reflected `struct Params` members this module declared, in declaration order.
   * The emitting node MUST mirror exactly these into the pass's `uniforms` record under
   * `kernelParamUniformKey` — the same by-name hazard as `usesPointer`: a declared member
   * with no value reads zero in silence (§V288).
   */
  readonly usesParams: ReadonlyArray<{ readonly name: string; readonly wgsl: string }>;
  /**
   * T1946b: the module calls the neighbour grid's helpers and binds it as `nbrGrid`. The
   * emitting node MUST build the grid (its passes before this one) and bind it exactly when
   * this is true.
   */
  readonly usesNeighbours: boolean;
  /**
   * T587: advisories the emitting node turns into `info` diagnostics. NOT refusals — a
   * module carrying notices is a module that compiled. Today there is one: the kernel
   * reads the clock that wraps and has not declared itself timeline-anchored.
   */
  readonly notices: ReadonlyArray<KernelNotice>;
  /**
   * T1523b: where each request text starts in `wgsl` — the kernel body, the group predicate,
   * the hoisted `struct Params` declaration, the spawn hook. Codegen is the only party that
   * knows where it pasted them; the emitting node knows which parameter each came from and
   * what was cut out of it, so it turns these into the pass's `sourceMap`.
   */
  readonly placed: Readonly<Partial<Record<"kernel" | "group" | "params" | "hook", WgslPosition>>>;
}

export interface KernelModuleFailure {
  readonly ok: false;
  readonly errors: ReadonlyArray<string>;
}

export type KernelModuleResult = KernelModule | KernelModuleFailure;

const PROCESS_SIGNATURE = /fn\s+process\s*\(\s*\w+\s*:\s*Point\s*,\s*\w+\s*:\s*PointCtx\s*\)\s*->\s*Point/;

/**
 * T367 (§V182, §V309): the POINTER is an OPTIONAL member of `PointCtx`, and it is
 * optional for the reason every other stage on this family is — a member that appeared
 * unconditionally would rewrite the `KernelFrame` block and the ctx constructor of every
 * point graph that has ever shipped, structurally recompiling all of them for a field
 * they never read. "Costs nothing by existing" is a sustained property, so the sixth
 * stage keeps it too.
 *
 * DETECTED, not declared: the ctx parameter's NAME is the kernel author's (`ctx`, `c`,
 * anything), so what is recognisable is the field ACCESS. Over-detection is harmless —
 * non-comment code accessing `.pointer` on another struct gets a member it may not read, which costs one
 * vec4f. Under-detection is LOUD: the kernel names a member the struct does not declare
 * and Dawn refuses the module by name, which is the failure this codebase prefers over
 * a zero that looks like a pointer parked in the corner (§V288).
 */
const POINTER_REFERENCE = /\.\s*pointer\b/;

/**
 * T477: the advection FIELD, detected the way the pointer and the grid are — by use.
 * `fieldAt(p.position)` samples the wired texture with the SAME clip→uv mapping
 * `textureToAttribute` uses (T262/T417), so the bridge and the in-kernel read of one
 * field agree texel for texel; two mappings for one idea would be §V349's bug.
 */
const FIELD_REFERENCE = /\bfieldAt\s*\(/;

/**
 * ═════════════════════════════════════════════════════════════════════════════════════
 * T1070 — `pointAt(slot)`: THE NEIGHBOUR READ THIS FILE'S OWN DOCBLOCK PROMISED.
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * The module doc above has said since T117 that *"no raw buffer access exists in the
 * contract; neighbor iteration arrives later"*. This is later, and the shape of the gap is
 * worth stating because it was load-bearing: a point kernel was a PURE PER-POINT FUNCTION,
 * so no kernel could read another point at all. The catalogue's only neighbour query is
 * `pointProximity`, and its answer is a DRAWABLE LINK SET rather than data — a kernel
 * cannot consume it, and a kernel over the links cannot scatter back (no atomics, §V24).
 * ∴ every coupled system in the shipped set is an honest fake: E16's `MURMURATION_FLOCK_KERNEL`
 * is a *flock* whose birds never see each other (its own comment says so — a shared flow
 * field plus a spring home), E32's herd couples through a TEXTURE, E38's motes spring to a
 * target they read off a texture. There was no path to a spring network, a Laplacian, or a
 * boid that actually looks at a neighbour.
 *
 * IT IS THE POINT STRUCT, NOT A PER-ATTRIBUTE ACCESSOR, and that is the decision. One name
 * generalises over any schema, cannot name an attribute that is not bound (impossible by
 * construction, so there is no refusal path to get wrong), and mirrors `p` exactly: the same
 * struct, for a different slot. `pointAt(ctx.index)` is `p`, byte for byte.
 *
 * NAMED FOR WHAT IT DOES, NOT FOR WHAT THE AUTHOR WANTS IT TO MEAN. It is `pointAt`, not
 * `neighbor`: this function knows nothing about adjacency — it hands back the Point in a
 * SLOT (§V73's word: addressing, never identity). WHO is a neighbour is the kernel author's
 * predicate, which is the whole reason this is one primitive rather than a policy.
 *
 * ⚠ IT READS THE PRE-FRAME HALF, AND THAT IS A CORRECTNESS PROPERTY RATHER THAN AN
 * ARTEFACT. `in_*` is the half the wrapper already loads `p` from (that is what makes
 * `var q = p; q.x += …` compose), so every slot a kernel inspects carries LAST FRAME's
 * value — uniformly, for every reader, whatever order the workgroups happen to run in.
 * That makes a coupled update a JACOBI iteration: order-independent, device-independent,
 * reproducible, no atomics and no read-write hazard by construction. A helper reading
 * `out_*` would have been Gauss-Seidel with a scheduling-dependent answer, i.e. §V44's
 * determinism lost to a name that looked more current.
 *
 * T1583b: "last frame" is the one-run case. A kernel the node steps several times per
 * frame reads the PREVIOUS RUN's values here — still one half for every reader, so still
 * Jacobi and still order-independent, with the correction visible one run later.
 *
 * COSTS NOTHING BY EXISTING (§V309): no uniform member, no binding, no `PointCtx` change —
 * it is sugar over storage the wrapper had already bound, so a kernel that never names it
 * generates the text it generated before this existed, and one that does adds no resource
 * for the emitting node to mirror. The loads it performs are the Point's, so an author who
 * wants a lean O(N²) inner loop declares a lean schema.
 */
const NEIGHBOR_REFERENCE = /\bpointAt\s*\(/;

/**
 * T1582b — `lookupAt(slot)`: A POINT OF ANOTHER POPULATION. `pointAt` reads the kernel's
 * own points and could not read anything else, so a root could not read the mesh it sits
 * on, a fiber its guide, a strand the joints it collides with: every rig was closed-form
 * from uniforms or baked. This is TouchDesigner's Lookup Attribute POP and the second
 * input of its GLSL POP, and what Notch's Parent To Vertex does for one transform.
 *
 * WHAT DIFFERS FROM `pointAt`, and each difference is the design:
 *  - it returns `Lookup`, the kernel's OWN struct, not `Point`. The other population has
 *    another schema, and only the members the kernel declares are bound and loaded.
 *  - it reads THIS FRAME's values. The producer is another node, ordered before this one,
 *    and the edge names the half that holds this frame (§V231), so there is no Jacobi
 *    question: nothing this kernel writes is in that buffer. Under steps every run reads
 *    the same data, because the producer ran once.
 *  - the slot is CLAMPED to the last one. `pointAt` never needed a rule (its buffer is
 *    this kernel's own size); this buffer is not, and a slot computed from another
 *    population's attributes can be anything. A clamp is the rule a texture read has.
 *
 * `lookupTriangle(t)` is the three vertex slots of triangle `t` when the edge is a mesh,
 * and `ctx.lookup` carries the counts. All of it is detected by use (§V309): a wired
 * lookup an incurious kernel never reads binds nothing.
 */
const LOOKUP_AT_REFERENCE = /\blookupAt\s*\(/;
const LOOKUP_TRIANGLE_REFERENCE = /\blookupTriangle\s*\(/;
/** Over-detection is harmless and only ever acted on with a lookup wired: one baked struct. */
const LOOKUP_CTX_REFERENCE = /\.\s*lookup\b/;
const LOOKUP_GRID_REFERENCE = /\.\s*lookup\s*\.\s*(?:cols|rows)\b/;
const LOOKUP_TRIANGLES_REFERENCE = /\.\s*lookup\s*\.\s*triangles\b/;

/** What one generated module reads of the lookup input, decided from its own text. */
interface LookupUse {
  readonly errors: ReadonlyArray<string>;
  /** The `struct Lookup` members to bind and load: empty unless `lookupAt` is called. */
  readonly fields: KernelLookupRequest["fields"];
  /** The mesh's triangle count when `lookupTriangle` is called, else undefined. */
  readonly triangles: number | undefined;
  /** The module names `ctx.lookup` with a lookup wired. */
  readonly ctx: boolean;
}

/**
 * T1582b: ONE answer for the kernel and the spawn hook to "what does this text read of the
 * lookup, and can the edge answer it". `uses` tests a pattern against the module's own
 * code, comments stripped; `subject` is the word the message opens with. Every read the
 * edge cannot answer is refused BY NAME (§V288).
 */
function lookupUse(
  lookup: KernelLookupRequest | undefined,
  uses: (pattern: RegExp) => boolean,
  subject: string,
): LookupUse {
  const errors: string[] = [];
  const callsLookupAt = uses(LOOKUP_AT_REFERENCE);
  const callsLookupTriangle = uses(LOOKUP_TRIANGLE_REFERENCE);
  if (lookup === undefined) {
    if (callsLookupAt || callsLookupTriangle) {
      errors.push(
        `${subject} calls lookupAt(...) or lookupTriangle(...), but nothing is wired to the lookup input — ` +
          "they read a SECOND point set by slot (T1582b). Wire the point set to read to the lookup input.",
      );
    }
    return { errors, fields: [], triangles: undefined, ctx: false };
  }
  if (!Number.isInteger(lookup.capacity) || lookup.capacity < 1) {
    errors.push(`the lookup input needs a whole positive capacity; the edge published ${lookup.capacity}`);
  }
  if (callsLookupAt && lookup.fields.length === 0) {
    errors.push(
      `${subject} calls lookupAt(...), but declares no \`struct Lookup { … }\` — lookupAt returns that struct, ` +
        "and its members are the attributes read from the lookup input, by name and type " +
        "(T1582b). Declare, for example, `struct Lookup { position: vec3f }`.",
    );
  }
  if ((callsLookupTriangle || uses(LOOKUP_TRIANGLES_REFERENCE)) && lookup.triangles === undefined) {
    errors.push(
      `${subject} reads lookupTriangle(...) or ctx.lookup.triangles, but the point set on the lookup input ` +
        "claims no mesh — only a mesh carries triangles (T1582b). Wire a Mesh File In, or a node that " +
        "passes its topology through.",
    );
  }
  if (uses(LOOKUP_GRID_REFERENCE) && lookup.dim === undefined) {
    errors.push(
      `${subject} reads ctx.lookup.cols or ctx.lookup.rows, but the point set on the lookup input publishes ` +
        "no grid topology and no strips (T1582b). ctx.lookup.count is always there.",
    );
  }
  return {
    errors,
    fields: callsLookupAt ? lookup.fields : [],
    triangles: callsLookupTriangle ? lookup.triangles : undefined,
    ctx: uses(LOOKUP_CTX_REFERENCE),
  };
}

/**
 * T1582b: the WGSL one module needs for what `lookupUse` found — written once, so the
 * kernel's `lookupAt` and the spawn hook's cannot come to differ. `variableOf` maps a
 * region's group to the storage variable the module bound it as. Every string is empty
 * when the module reads nothing (§V309).
 */
function lookupWgsl(
  lookup: KernelLookupRequest | undefined,
  use: LookupUse,
  variableOf: (group: string) => string,
): { accessors: ReadonlyArray<string>; functions: string; struct: string; ctxMember: string; ctxArgument: string } {
  if (lookup === undefined) return { accessors: [], functions: "", struct: "", ctxMember: "", ctxArgument: "" };
  const accessors = use.fields.map((field) =>
    regionAccessorWgsl(`lookupLoad_${field.name}`, variableOf(field.region.group), {
      type: field.type,
      offset: field.region.offset,
      stride: ATTRIBUTE_STRIDES[field.type],
    }),
  );
  const at =
    use.fields.length > 0
      ? `/* T1582b: the point in a SLOT of the lookup input, THIS frame's values, the same for
   every run of a stepped frame. A slot past the end reads the last point. */
fn lookupAt(slot: u32) -> Lookup {
  let s = min(slot, ${lookup.capacity - 1}u);
  var n: Lookup;
${use.fields.map((field) => `  n.${field.name} = lookupLoad_${field.name}(s);`).join("\n")}
  return n;
}

`
      : "";
  const triangle =
    use.triangles !== undefined
      ? `/* T1582b: the three vertex slots of a triangle of the lookup input's mesh. A triangle
   past the end reads the last one. */
fn lookupTriangle(triangle: u32) -> vec3u {
  let o = min(triangle, ${use.triangles - 1}u) * 3u;
  return vec3u(lookupIndices[o], lookupIndices[o + 1u], lookupIndices[o + 2u]);
}

`
      : "";
  if (!use.ctx) return { accessors, functions: `${at}${triangle}`, struct: "", ctxMember: "", ctxArgument: "" };
  return {
    accessors,
    functions: `${at}${triangle}`,
    struct: `struct PointLookup {
  /* T1582b: how many points the lookup input has. */
  count: u32,${lookup.dim === undefined ? "" : "\n  /* Its grid or strips: slot = row * cols + column. */\n  cols: u32,\n  rows: u32,"}${lookup.triangles === undefined ? "" : "\n  /* Its mesh: lookupTriangle takes 0 to triangles-1. */\n  triangles: u32,"}
};

`,
    ctxMember: "\n  /* T1582b: the point set on the lookup input. */\n  lookup: PointLookup,",
    ctxArgument: `, PointLookup(${lookup.capacity}u${lookup.dim === undefined ? "" : `, ${lookup.dim.cols}u, ${lookup.dim.rows}u`}${lookup.triangles === undefined ? "" : `, ${lookup.triangles}u`})`,
  };
}

/**
 * T1930b — THE ONE-RING of the mesh the kernel runs over: for vertex `v` (a slot of this
 * kernel's own points, which ARE the mesh's vertices when Points In carries a mesh), the
 * vertices it shares an edge with and the triangles round it, both in fan order
 * (`points/mesh-ring.ts`). Houdini's `neighbours()`/`neighbourcount()` and `pointprims()`, read
 * per slot like `pointAt`, so a shell solver finds its edges without searching the triangles.
 *
 *  - `ringCount(v)` neighbours; `ringAt(v, k)` the k-th, a slot (k past the last reads the
 *    last; a vertex with none reads itself). Read its position with `pointAt(ringAt(v, k))`.
 *  - `ringTriangleCount(v)` triangles round v; `ringTriangle(v, k)` the k-th as three slots,
 *    v first, then the triangle's other two corners in its own winding — so
 *    cross(p1 - p0, p2 - p0) points out of a surface wound counter-clockwise from outside.
 *    On an interior vertex of a closed surface fan triangle k is (v, ringAt(v, k),
 *    ringAt(v, (k + 1) % ringCount(v))); on a boundary vertex there is one neighbour more
 *    than triangles.
 *
 * The table is a buffer this node feeds from the source the claim names, the triangle list
 * is the producer's index buffer; each is bound only when a function that reads it is called
 * (§V309). The vertex and triangle counts are baked, as `ctx.dim` is (T472).
 */
const RING_COUNT_REFERENCE = /\bringCount\s*\(/;
const RING_AT_REFERENCE = /\bringAt\s*\(/;
const RING_TRIANGLE_COUNT_REFERENCE = /\bringTriangleCount\s*\(/;
const RING_TRIANGLE_REFERENCE = /\bringTriangle\s*\(/;

/** Which ring functions one module calls, and what the edge could not answer. */
interface RingUse {
  readonly errors: ReadonlyArray<string>;
  readonly count: boolean;
  readonly at: boolean;
  readonly triangleCount: boolean;
  readonly triangle: boolean;
}

function ringUse(mesh: KernelModuleRequest["mesh"], uses: (pattern: RegExp) => boolean, subject: string): RingUse {
  const use = {
    count: uses(RING_COUNT_REFERENCE),
    at: uses(RING_AT_REFERENCE),
    triangleCount: uses(RING_TRIANGLE_COUNT_REFERENCE),
    triangle: uses(RING_TRIANGLE_REFERENCE),
  };
  const errors: string[] = [];
  if (use.count || use.at || use.triangleCount || use.triangle) {
    if (mesh === undefined) {
      errors.push(
        `${subject} calls ringCount, ringAt, ringTriangleCount or ringTriangle, which read the one-ring of the MESH ` +
          "the kernel runs over, and the point set on Points In claims no mesh (T1930b). Wire a Mesh File In or a " +
          "Body Mesh In, or a node that keeps their triangles, to Points In.",
      );
    } else if (!mesh.ring) {
      errors.push(
        `${subject} calls ringCount, ringAt, ringTriangleCount or ringTriangle, and the mesh on Points In publishes ` +
          "no one-ring: its producer builds none (T1930b). Mesh File In and Body Mesh In do.",
      );
    } else if (!Number.isInteger(mesh.vertices) || mesh.vertices < 1 || !Number.isInteger(mesh.triangles) || mesh.triangles < 1) {
      errors.push(`the mesh on Points In needs whole positive counts; the edge published ${mesh.vertices} vertices and ${mesh.triangles} triangles`);
    }
  }
  return { errors, ...use };
}

/** True when the module reads the ring table at all, which is what binds it. */
function readsRing(use: RingUse): boolean {
  return use.count || use.at || use.triangleCount || use.triangle;
}

/** The functions the module calls, and nothing else (§V309). `ringTable` and `ringIndices` are its bindings. */
function ringWgsl(mesh: KernelModuleRequest["mesh"], use: RingUse): string {
  if (mesh === undefined || !readsRing(use)) return "";
  const layout = meshRingLayout(mesh.vertices, mesh.triangles);
  const last = `${mesh.vertices - 1}u`;
  const parts: string[] = [];
  if (use.count) {
    parts.push(`/* T1930b: how many vertices share an edge with vertex v of the mesh this kernel runs over. */
fn ringCount(v: u32) -> u32 {
  return ringTable[${layout.valence}u + min(v, ${last})];
}
`);
  }
  if (use.at) {
    parts.push(`/* T1930b: the k-th of them, in fan order: a slot of this kernel's own points. k past the
   last reads the last; a vertex with none reads itself. */
fn ringAt(v: u32, k: u32) -> u32 {
  let s = min(v, ${last});
  let n = ringTable[${layout.valence}u + s];
  if (n == 0u) {
    return s;
  }
  return ringTable[${layout.neighbours}u + 2u * ringTable[s] + min(k, n - 1u)];
}
`);
  }
  if (use.triangleCount) {
    parts.push(`/* T1930b: how many triangles have vertex v as a corner. */
fn ringTriangleCount(v: u32) -> u32 {
  let s = min(v, ${last});
  return ringTable[s + 1u] - ringTable[s];
}
`);
  }
  if (use.triangle) {
    parts.push(`/* T1930b: the k-th of them in fan order, as three slots: v, then its other two corners in
   the triangle's own winding. k past the last reads the last; a vertex with none reads (v, v, v). */
fn ringTriangle(v: u32, k: u32) -> vec3u {
  let s = min(v, ${last});
  let first = ringTable[s];
  let count = ringTable[s + 1u] - first;
  if (count == 0u) {
    return vec3u(s, s, s);
  }
  let o = ringTable[${layout.triangles}u + first + min(k, count - 1u)] * 3u;
  let a = ringIndices[o];
  let b = ringIndices[o + 1u];
  let c = ringIndices[o + 2u];
  if (b == s) {
    return vec3u(b, c, a);
  }
  if (c == s) {
    return vec3u(c, a, b);
  }
  return vec3u(a, b, c);
}
`);
  }
  return `${parts.join("\n")}\n`;
}

/**
 * T472 (§V309, §V349): the GRID, detected exactly the way the pointer is, for exactly
 * the same reason — an unconditional member would rewrite the ctx struct and the ctx
 * constructor of every point graph ever saved.
 *
 * The dimensions are BAKED as literals rather than carried in `KernelFrame`, and that is
 * a decision worth stating: topology is already STRUCTURAL (the generator's `cols`/`rows`
 * are `compileTime`, and the string is on the edge payload the compiler resolves), so a
 * uniform would buy nothing and would cost the mirroring hazard `usesPointer` documents
 * above — a member with no value in the pass's `uniforms` record silently reads zero.
 * Nothing here can drift out of step with the edge because nothing here is written twice.
 *
 * WHAT IS DELIBERATELY ABSENT: `u`/`v`. The normalising divisor is a CHOICE, not a fact —
 * `i / cols` closes a wrapped seam, `i / (cols - 1)` closes an open one — and the wrap
 * flags on the INCOMING topology need not be the ones the author is targeting. E20 is
 * precisely that case: its sheet is an unwrapped `grid:64x64` and its kernel deliberately
 * divides by COLS because a `pointTopology` node DOWNSTREAM re-claims the edge with
 * `wrapU`. A `ctx.dim.u` derived from the input's flags would have quietly halved that
 * example's seam cell into a duplicated column — the plausible-wrong answer §V288 exists
 * to refuse. The kernel author writes the division; `ctx.dim` supplies the numbers.
 */
const DIM_REFERENCE = /\.\s*dim\b/;
/** T1587b: a kernel that names which sheet it is in, or how many there are. */
const DIM_SHEET_REFERENCE = /\.\s*dim\s*\.\s*sheets?\b/;

/**
 * T489 (B97, §V309, §V437): the ABSOLUTE CLOCK — `ctx.absTime` and `ctx.absFrame`, the
 * FOURTH optional member of this family and detected exactly like the other three.
 *
 * `ctx.time` is TIMELINE time and it WRAPS: once a piece is bounded (T455) every lap puts
 * it back to the in point, so a kernel animating off `ctx.time` snaps its whole population
 * back at the out point and its author had no other clock to reach for. Expressions got
 * the absolute pair at T461 and the shared frame block got it at T468; the kernel channel
 * was missed both rounds, which is the entire shape of §V437 — a PROPERTY (nothing resets
 * at the loop) delivered one SITE at a time is not delivered.
 *
 * Detected as ONE pair rather than two members, because they are one clock read two ways
 * and a kernel that names either wants the other available: the cost is two scalars in a
 * block that is already padded, against the confusion of `ctx.absFrame` compiling while
 * `ctx.absTime` does not. Byte-identical WGSL when neither is named (§V309), which is what
 * keeps every point graph ever saved on exactly the text it compiled with.
 *
 * Determinism is UNCHANGED and that is the design (§V44/§V47): what arrives here is a
 * frame COUNT since transport start divided by the timeline rate — never a wall reading —
 * and a render zeroes it first (T467), so the same project renders the same bytes.
 */
const ABS_CLOCK_REFERENCE = /\.\s*(?:absTime|absFrame)\b/;

/**
 * ═════════════════════════════════════════════════════════════════════════════════════
 * T587 — REACHABILITY IS NOT DISCOVERABILITY. The wrapping clock, named BY US.
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * T489 made the absolute pair above REACHABLE from every kernel and T497 got the shipped
 * surface onto it. Neither changed the fact that `time` is the OBVIOUS name and the wrong
 * one for anything that has to survive a lap: an author (or an agent) writes `ctx.time`,
 * the picture snaps at the out point, and nothing anywhere says why. An API whose default
 * is the trap has not been fixed, only made survivable.
 *
 * So codegen answers first, the way it already answers `fieldAt` with nothing wired and
 * `ctx.value9` (§V288): BY NAME, saying what the read does and what the alternative is.
 * The difference from those two is SEVERITY, and it is a decision rather than an oversight
 * — see `wrappingClockNotice`.
 *
 * The pairing lives here and nowhere else, so `time`→`absTime` cannot come to mean two
 * things. Written as a member NAME rather than an access (`ctx.` + name) on purpose: the
 * repo-wide clock audit counts `.time` occurrences in this file and a literal in a message
 * would inflate a count that is load-bearing (§V464(c), T582's freshness inference).
 */
const WRAPPING_CLOCK_REFERENCE = /\.\s*(time|frameIndex)\b/g;

const ABSOLUTE_COUNTERPART: Readonly<Record<string, string>> = {
  time: "absTime",
  frameIndex: "absFrame",
};

/**
 * §V453/§V464 one layer down, in the only text a USER'S kernel has: the kernel itself.
 *
 * A shipped node declares its clock in its description and the audit's table; a kernel
 * typed into a document has neither, so the declaration is the word in a comment — the
 * same word, in the artifact the person reads, which is §V464's rule. A Timer-shaped
 * kernel says `// timeline-anchored: the sweep IS the position in the piece` and the
 * notice stops; nothing else stops it, and there is deliberately no dismiss (the problems
 * panel has no acknowledged-state — nothing can be silenced while still true, T465).
 */
const TIMELINE_ANCHORED_DECLARATION = /timeline-anchored/i;

/**
 * §V443: a text scan reads comments too, and here that is backwards in both directions —
 * a kernel EXPLAINING which clock it took ("absTime, not time") would be reported as
 * reading the wrapping one, and a kernel declaring itself timeline-anchored says so IN a
 * comment. So the READ is looked for in stripped source and the DECLARATION in raw source.
 */
function stripWgslComments(source: string): string {
  const hit = recall(strippedBySource, source);
  if (hit !== undefined) return hit;
  return remember(strippedBySource, source, stripComments(source));
}

/**
 * ⚑ MEMOISED, AND THE NUMBER IS WHY: `stripWgslComments` WAS 24% OF ALL SCRIPT TIME.
 *
 * Measured on E32 Pasture (77 nodes, one `pointKernel`, five `renderPoints`) in the
 * PRODUCTION build, through a Chromium CPU profile mapped back to source: of the main
 * thread's script time, `stripWgslComments` took 24.2% at rest and 21.6% while the canvas
 * was being panned, with `referencedValueSlots` a further 10.5%. A third of every script
 * millisecond in that document went to rescanning kernel text that had not changed.
 *
 * The cause is structural rather than a slow loop: §T259 runs the whole compiler EVERY
 * FRAME for any animated document, `generateKernelModule` is called from a node's
 * `compile()`, and it strips the same kernel and group sources four times per call. The
 * character walk itself is correct and cheap per byte — it is paid sixty times a second
 * for an answer that is a pure function of bytes that are identical each time.
 *
 * The key IS the source string, so an edited kernel is a different key and a hit can only
 * be an answer about what was asked. `remember` is imported rather than re-written for the
 * reason its own docblock gives: a second copy of the eviction rule is how two caches drift
 * apart. That import points from `src/points` into `src/nodes/definitions`, which is the
 * opposite of the usual direction here — `params-reflection.ts` imports only domain types
 * and its own readers, so there is no module cycle, and one eviction rule is worth the
 * unusual edge.
 */
const strippedBySource = new Map<string, string>();

function stripComments(source: string): string {
  // WGSL block comments nest; a block opener inside a line comment is inert.
  // Keep token separators so `val/* note */ue1` never becomes `value1`.
  const visible: string[] = [];
  let depth = 0;
  let line = false;
  for (let index = 0; index < source.length; index++) {
    const character = source[index]!;
    const newline = "\n\r\v\f\u0085\u2028\u2029".includes(character);
    if (line) {
      if (!newline) continue;
      line = false;
    }
    const pair = source.slice(index, index + 2);
    if (pair === "/*") { depth++; visible.push(" "); index++; continue; }
    if (depth > 0) {
      if (pair === "*/") { depth--; index++; }
      else if (newline) visible.push(character);
      continue;
    }
    if (pair === "//") { line = true; visible.push(" "); index++; continue; }
    visible.push(character);
  }
  return visible.join("");
}

/** An advisory a generated module carries out with it — never a refusal. */
export interface KernelNotice {
  readonly code: string;
  readonly message: string;
  readonly suggestion: string;
}

/**
 * THE SEVERITY DECISION, stated where it is made.
 *
 * This is an `info`, not a warning and emphatically not a refusal, because `ctx.time` is
 * CORRECT for a whole class of kernel (§V436: a Timer, a scrubbed envelope, anything whose
 * position in the piece is the point). A refusal would be a lie about the API; a warning
 * would put a standing yellow on every legitimately timeline-anchored kernel, and a warning
 * that is usually wrong is a warning people stop reading. `info` is also what §V317 already
 * reserves for "legitimate, and you should know". The audience that most needs this reads
 * the LIST rather than the colour: `useAgentSurface` publishes every diagnostic regardless
 * of severity, so the agent that wrote `ctx.time` gets told either way.
 *
 * §V338: the message names what would make it go away — read the absolute member, or
 * declare the kernel timeline-anchored.
 */
function wrappingClockNotice(
  subject: "kernel" | "spawn hook",
  ...sources: ReadonlyArray<string>
): KernelNotice | undefined {
  if (sources.some((source) => TIMELINE_ANCHORED_DECLARATION.test(source))) return undefined;
  const members: string[] = [];
  for (const source of sources) {
    WRAPPING_CLOCK_REFERENCE.lastIndex = 0;
    for (const match of stripWgslComments(source).matchAll(WRAPPING_CLOCK_REFERENCE)) {
      const member = match[1] as string;
      if (!members.includes(member)) members.push(member);
    }
  }
  if (members.length === 0) return undefined;
  const wrapping = members.map((member) => `ctx.${member}`).join(" and ");
  const absolute = members.map((member) => `ctx.${ABSOLUTE_COUNTERPART[member] ?? ""}`).join(" and ");
  /* B119, told exactly where it bites: the reader has just been sent to `ctx.absFrame`,
     which is u32 here and f32 in a shader's block. Unconverted shader arithmetic on it is
     what produces Dawn's "no matching overload", which explains nothing. */
  const frameNote = members.includes("frameIndex")
    ? " — ctx.absFrame is u32 like the member it replaces, so float maths on it needs f32(...), where a texture shader's frameU.absFrame is already f32"
    : "";
  return {
    code: "node.points.clock",
    message:
      `${subject} reads ${wrapping} — the TIMELINE clock, which resets to the in point every ` +
      `time the loop comes round, so whatever it drives snaps back there. ${absolute} ` +
      `${members.length > 1 ? "keep" : "keeps"} counting straight through the lap (T489).`,
    suggestion:
      `Read ${absolute} instead${frameNote}. If where you are IN the piece is the point ` +
      `(a timer, a scrubbed envelope) that is a real choice — write "timeline-anchored" in a ` +
      `comment in the ${subject} and this stops.`,
  };
}

/**
 * T510 (§V309): FIRST RUN — `ctx.firstRun`, 1u on exactly the dispatches whose storage
 * was just created or cleared, 0u otherwise. The seeding signal the clocks cannot
 * carry: `frameIndex == 0` also fires at a timeline LAP (which is how E9's fountain
 * re-seeded at every loop), and `absFrame == 0` never fires again after a seek. One
 * token per meaning: the clocks say WHEN, this says "my buffers are fresh".
 */
const FIRST_RUN_REFERENCE = /\.\s*firstRun\b/;

/**
 * T1583b (§V309) — KERNEL STEPS: which run of the kernel this is.
 *
 * A Point Kernel node can run its kernel several times per displayed frame (its Substeps
 * and Iterations parameters), each run reading what the run before it wrote. Two counts,
 * because they mean different things:
 *
 *   - a SUBSTEP advances time: `ctx.delta` is the frame's step divided by `ctx.substeps`,
 *     so `position += velocity * ctx.delta` covers the same frame in smaller pieces;
 *   - an ITERATION repeats inside one substep at the same `ctx.delta` — the passes a
 *     constraint solver relaxes with. Red/black ordering is `ctx.iteration & 1u`, and
 *     "integrate on the first pass of the substep" is `ctx.iteration == 0u`.
 *
 * `ctx.substep` counts 0..substeps-1 and `ctx.iteration` 0..iterations-1 within it; the
 * run number in the frame is `ctx.substep * ctx.iterations + ctx.iteration`.
 *
 * ONE detection for all four, as the absolute clock is one for its pair: a kernel that
 * reads the index wants the count beside it, and four u32 in a padded block cost nothing
 * against `ctx.iteration` compiling while `ctx.iterations` does not. A kernel naming none
 * generates the text it generated before (§V309) — and still STEPS, because the count, the
 * divided delta and the per-run random stream all arrive as uniform VALUES, never as text.
 *
 * `pointAt` under steps: it reads the half the previous RUN wrote, so a coupled update is
 * Jacobi within a run and sees its neighbours' corrections on the next one.
 *
 * NOT `ctx.params.iterations`: `iterations` is a natural name for an author's own knob, and
 * a reflected param is always read through `params.` — so that spelling is left alone.
 */
const STEP_REFERENCE = /(?<!\bparams\s*)\.\s*(?:substeps?|iterations?)\b/;

/** The four `KernelFrame` members a stepping kernel reads, in declaration order. */
export const KERNEL_STEP_UNIFORMS = ["substep", "substeps", "iteration", "iterations"] as const;

/**
 * A step member read off a `PointCtx` — the PRECISE form, used only to refuse.
 *
 * Declaring the members on the loose access above over-detects harmlessly (a member a
 * kernel may not read). REFUSING on it would not be harmless: the lifecycle kernel and the
 * spawn hook do not step, and `solver.iterations` on an author's own struct in a working
 * advanced kernel must keep compiling. So a refusal needs the access to be on a name the
 * text itself declares as `PointCtx` (`extra` adds the generated wrapper's own `ctx`).
 * What this misses — a step member read through an alias — arrives as Dawn's "no member
 * named", on the author's line (T1523b).
 */
function readsStepMemberOfCtx(code: string, extra: ReadonlyArray<string> = []): boolean {
  const names = new Set<string>(extra);
  for (const match of code.matchAll(/(\w+)\s*:\s*PointCtx\b/g)) names.add(match[1] as string);
  if (names.size === 0) return false;
  return new RegExp(`\\b(?:${[...names].join("|")})\\s*\\.\\s*(?:substeps?|iterations?)\\b`).test(code);
}

/**
 * T479: how many live value-graph slots a point kernel can reach. Four is a judgement,
 * and it is stated rather than defaulted: one (the `customWgsl` precedent) is a wall for
 * anything with more than a single knob, and a dozen is inspector clutter on every kernel
 * in the catalogue. Unused slots cost nothing in the WGSL (§V309, per-slot) and are
 * `inactiveWhen`-hidden in the inspector by the SAME detection, so the visible surface is
 * exactly what the kernel asked for.
 */
export const POINT_KERNEL_VALUE_SLOTS = 4;

/**
 * T479 (§V309, §V316, B40) — the VALUE GRAPH in `PointCtx`, detected like the other two.
 *
 * THE DESIGN QUESTION, ANSWERED WHERE IT LIVES: how does a kernel NAME a channel?
 *
 * It does not, and that is the point. The name (`lfo1`, `mouse1:x`) is stored in an
 * ordinary DRIVEN parameter slot on the node — `value1` … `value4` — and the kernel reads
 * the slot, not the name. A name written inside the kernel's WGSL would be a FIFTH
 * reference currency (§V316), and the currency has five consumers today, not one: the
 * rename rewrite, the strand count on a label clear, `documentLiveness`'s producer walk
 * (B63), the editor's reference lines (T248), and the dangling-name refusal. Wiring four
 * of five is precisely B40 — where `driven` channels were a reference nobody rewrote, and
 * a rename silently froze every parameter naming the node, with no diagnostic because an
 * unattached channel is deliberately info-severity (§V317).
 *
 * A driven slot is already wired into all five. So the reference stays in the parameter,
 * where rename can reach it, and the WGSL holds an ORDINAL that no rename can orphan.
 *
 * The cost is honest and worth naming: the slot names carry no meaning, so a kernel's
 * comment has to say what `value2` is. The alternative buys that meaning with a class of
 * silent breakage we spent this morning removing.
 */
const VALUE_REFERENCE = /\.\s*value(\d+)\b/g;

/** Slot ordinals a kernel actually reads, ascending. Out-of-range ordinals come back too. */
function referencedValueSlots(...sources: ReadonlyArray<string>): number[] {
  const found = new Set<number>();
  for (const source of sources) for (const slot of slotsIn(source)) found.add(slot);
  return [...found].sort((a, b) => a - b);
}

/**
 * The same memo one level down, because the caller is VARIADIC and its callers pass
 * different groupings of the same strings: the kernel alone from `inactiveWhen`, the kernel
 * and the group together from `generateKernelModule`. Keyed per SOURCE, those are the same
 * two answers rather than two unrelated ones, and this is the 10.5% of script the scan above
 * does not cover. The returned array is remembered and therefore SHARED — the caller above
 * copies it into its own Set, which is what keeps that contract.
 */
const slotsBySource = new Map<string, readonly number[]>();

function slotsIn(source: string): readonly number[] {
  const hit = recall(slotsBySource, source);
  if (hit !== undefined) return hit;
  const found = new Set<number>();
  VALUE_REFERENCE.lastIndex = 0;
  for (const match of stripWgslComments(source).matchAll(VALUE_REFERENCE)) found.add(Number(match[1]));
  return remember(slotsBySource, source, [...found].sort((a, b) => a - b));
}

/**
 * The parameter key for slot `n`, and the only place the spelling is written. The node
 * manifest, the uniform mirror and the inspector's applicability all call this, so
 * `value1` cannot come to mean two different things.
 */
export function pointKernelValueKey(slot: number): string {
  return `value${slot}`;
}

/**
 * Whether a kernel/group/hook text reads slot `n` — exported because the node's
 * `inactiveWhen` must answer it with the SAME reader codegen uses. A second regex here
 * would be a parameter that looks active and is not, or vice versa (§V288).
 */
export function kernelReadsValueSlot(slot: number, ...sources: ReadonlyArray<string>): boolean {
  return referencedValueSlots(...sources).includes(slot);
}

/**
 * PCG-based hash, the deterministic core of §V74. Everything about it is fixed on
 * purpose: same constants on every device, no atomics, no scheduling dependence.
 */
const RNG_WGSL = `fn pointPcg(value: u32) -> u32 {
  var state = value * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

/* §V74: hash(seed, pointId, frameIndex, salt) — identity-keyed, never slot-keyed. */
fn pointHash(pointId: u32, salt: u32) -> u32 {
  return pointPcg(pointPcg(pointPcg(kernelFrame.seed ^ pointId) ^ kernelFrame.frameIndex) ^ salt);
}

/* Uniform in [0, 1). Distinct salts give independent draws for the same point+frame. */
fn pointRand(pointId: u32, salt: u32) -> f32 {
  return f32(pointHash(pointId, salt)) * (1.0 / 4294967296.0);
}`;

export const generateKernelModule = generatedOnce("generateKernelModule", buildGenerateKernelModule);
function buildGenerateKernelModule(request: KernelModuleRequest): KernelModuleResult {
  const { attributes, reads, writes, kernel } = request;
  const errors: string[] = [];

  const schemaCheck = validateAttributes(attributes);
  errors.push(...schemaCheck.errors);

  const byName = new Map(attributes.map((attribute) => [attribute.name, attribute]));
  for (const name of [...reads, ...writes]) {
    if (!byName.has(name)) errors.push(`kernel names attribute "${name}", which the schema does not declare`);
  }
  if (writes.length === 0) errors.push("a kernel that writes nothing does nothing; declare at least one write");
  if (!PROCESS_SIGNATURE.test(kernel)) {
    errors.push("kernel must define `fn process(p: Point, ctx: PointCtx) -> Point` (§V77 contract v1)");
  }
  const lifecycle = request.lifecycle;
  if (lifecycle !== undefined) {
    const flags = byName.get(lifecycle.flagsAttribute);
    if (flags === undefined) {
      errors.push(`lifecycle names flags attribute "${lifecycle.flagsAttribute}", which the schema does not declare`);
    } else if (flags.type !== "u32") {
      errors.push(`flags attribute "${lifecycle.flagsAttribute}" must be u32, not ${flags.type}`);
    } else if (!writes.includes(lifecycle.flagsAttribute)) {
      errors.push(`flags attribute "${lifecycle.flagsAttribute}" must be written, or nothing can die`);
    }
    for (const reserved of ["alive", "spawnCount"]) {
      if (byName.has(reserved) && reserved !== lifecycle.flagsAttribute) {
        errors.push(`"${reserved}" is a lifecycle Point field (contract v2); the schema must not declare it`);
      }
    }
  }

  const workgroupSize = request.workgroupSize ?? DEFAULT_WORKGROUP_SIZE;
  if (!Number.isInteger(workgroupSize) || workgroupSize < 1 || workgroupSize > 256) {
    errors.push(`workgroupSize ${String(request.workgroupSize)} is outside [1, 256]`);
  }

  /* T472/B85: the kernel asked for a grid the point set does not have. Refuse BY NAME —
     handing it zeros would divide by zero and put every point in cell (0, 0), which is a
     picture, and a plausible one (§V288). */
  const groupSource = typeof request.group === "string" ? request.group.trim() : "";
  const kernelCode = stripWgslComments(kernel);
  const groupCode = stripWgslComments(groupSource);
  const usesDim = DIM_REFERENCE.test(kernelCode) || DIM_REFERENCE.test(groupCode);
  const dim = request.dim;
  if (usesDim && dim === undefined) {
    errors.push(
      "kernel reads ctx.dim, but the point set it runs over publishes no grid topology and no strips — " +
        "ctx.dim is the cols×rows the kernel is running over (T296/T302, T1586b). Put a Point Grid, " +
        "Tube, Torus, Line or Circle upstream, or claim connectivity with a Topology node before this one.",
    );
  }
  if (usesDim && dim !== undefined && (!Number.isInteger(dim.cols) || dim.cols < 1 || !Number.isInteger(dim.rows) || dim.rows < 1)) {
    errors.push(`ctx.dim needs whole positive dimensions; the edge published ${dim.cols}×${dim.rows}`);
  }

  /* T477: the kernel samples a field nothing supplies. Refuse BY NAME — a helper that
     silently returned zeros would advect every point nowhere, which is a picture, and a
     plausible one (§V288). */
  const usesField = FIELD_REFERENCE.test(kernelCode) || FIELD_REFERENCE.test(groupCode);
  if (usesField && request.field !== true) {
    errors.push(
      "kernel calls fieldAt(...), but nothing is wired to the field input — " +
        "fieldAt samples that texture at a position, clip-space xy mapped to uv exactly as " +
        "Texture To Attribute maps it (T262). Wire a texture to the field input.",
    );
  }

  /* T1955b: the kernel reads a distance field nothing supplies. Refused by name: a helper
     that read zeros would put every point ON the surface, which pushes nothing, which looks
     like a collider that works (§V288). */
  const usesSdfPrev = SDF_PREV_REFERENCE.test(kernelCode) || SDF_PREV_REFERENCE.test(groupCode);
  const usesSdf = usesSdfPrev || SDF_NOW_REFERENCE.test(kernelCode) || SDF_NOW_REFERENCE.test(groupCode);
  if (usesSdf && request.sdf === undefined) {
    errors.push(
      "kernel calls sdfAt(...), sdfGrad(...), sdfSample(...), sdfBand() or sdfPrevAt/sdfPrevGrad/sdfPrevSample, but nothing is wired to the sdf input — " +
        "they read the signed distance field a Mesh SDF node builds of a posed mesh (T1955b). Wire a Mesh SDF to the sdf input.",
    );
  }
  /* T2006b: the part helpers read arrays only a field built with a Part attribute has. Refused by
     name: read off the distance alone they would call every surface another part's. */
  const usesSdfParts = SDF_PART_REFERENCE.test(kernelCode) || SDF_PART_REFERENCE.test(groupCode);
  if (usesSdfParts && request.sdf !== undefined && request.sdf.parts !== true) {
    errors.push(
      "kernel calls sdfPart(...), sdfOtherSample(...) or sdfPrevOtherSample(...), but the Mesh SDF on the sdf input has no Part attribute — " +
        "they read which part of the mesh is nearest and the distance to the nearest OTHER part (T2006b). Set the Mesh SDF's Part to a vertex attribute that names each vertex's part.",
    );
  }

  /* T1070: `pointAt` on a LIFECYCLE kernel is refused BY NAME (§V288), and the reason is
     the flags word rather than the population: `alive`/`spawnCount` are WRITE-ONLY by
     construction (they have no `in_` binding — that saved binding is what keeps the default
     schema inside §V588's budget), so a Point assembled for another slot could only fill
     them with an invention. A neighbour that always reads back "alive, bearing no children"
     is precisely the plausible-wrong answer this codebase refuses to hand over. */
  const usesNeighbor = NEIGHBOR_REFERENCE.test(kernelCode) || NEIGHBOR_REFERENCE.test(groupCode);
  if (usesNeighbor && lifecycle !== undefined) {
    errors.push(
      "kernel calls pointAt(...), which the advanced (lifecycle) kernel does not offer — the " +
        "packed flags word is write-only by construction (§V588), so another slot's alive and " +
        "spawnCount cannot be read, only invented (T1070). Read neighbours in a plain Point " +
        "Kernel, and carry what the population needs in an ordinary attribute.",
    );
  }

  /* T1946b: the neighbour grid indexes the kernel's OWN points and hands back their slots,
     which a kernel reads with pointAt: the lifecycle kernel offers neither (its slots move in
     compaction and its flags word cannot be read for another slot, T1070), so it is refused
     by name there, as pointAt is. A node that offers the grid passes `neighbours`; one that
     does not is refused the same way. */
  const usesNeighbours = NBR_REFERENCE.test(kernelCode) || NBR_REFERENCE.test(groupCode);
  if (usesNeighbours && lifecycle !== undefined) {
    errors.push(
      "kernel calls nbrQuery(...)/nbrNext(...), which the advanced (lifecycle) kernel does not offer — the " +
        "neighbour grid hands back slots of this kernel's own points to read with pointAt, which it does not " +
        "offer either (T1070, T1946b). Find neighbours in a plain Point Kernel.",
    );
  } else if (usesNeighbours && request.neighbours === undefined) {
    errors.push(
      "kernel calls nbrQuery(...)/nbrNext(...), but this node builds no neighbour grid (T1946b). " +
        "Call them in a Point Kernel, which builds one over its own points.",
    );
  }

  /* T1583b: the step members on a LIFECYCLE kernel are refused BY NAME (§V288). That node
     does not step — its kernel, scan, scatter, spawn and hook passes would have to repeat
     as a unit, and births would multiply against the per-parent cap — so the members could
     only ever read "run 0 of 1", which is a number that looks like an answer. It never
     DECLARES them either: nothing on that node would mirror the uniforms. */
  const usesSteps =
    lifecycle === undefined && (STEP_REFERENCE.test(kernelCode) || STEP_REFERENCE.test(groupCode));
  if (lifecycle !== undefined && (readsStepMemberOfCtx(kernelCode) || readsStepMemberOfCtx(groupCode, ["ctx"]))) {
    errors.push(
      "kernel reads ctx.substep / ctx.iteration, which the advanced (lifecycle) kernel does not " +
        "offer — it runs once per frame, because its lifecycle passes would have to repeat with " +
        "it (T1583b). Step a plain Point Kernel, which has Substeps and Iterations.",
    );
  }

  /* T1582b: what this module reads of the lookup input, refused by name where the edge
     cannot answer. The lifecycle kernel reads it exactly as the plain one does. */
  const lookup = request.lookup;
  const lookupRead = lookupUse(lookup, (pattern) => pattern.test(kernelCode) || pattern.test(groupCode), "kernel");
  errors.push(...lookupRead.errors);
  /* T1930b: what this module reads of its own mesh's one-ring, refused by name likewise. */
  const ringRead = ringUse(request.mesh, (pattern) => pattern.test(kernelCode) || pattern.test(groupCode), "kernel");
  errors.push(...ringRead.errors);

  /* T479: an ordinal outside the declared slots is refused BY NAME here rather than left
     to arrive as Dawn's "struct PointCtx has no member named 'value9'" (§V288). */
  const valueSlots = referencedValueSlots(kernel, groupSource);
  const outOfRange = valueSlots.filter((slot) => slot < 1 || slot > POINT_KERNEL_VALUE_SLOTS);
  if (outOfRange.length > 0) {
    errors.push(
      `kernel reads ctx.value${outOfRange.join(", ctx.value")}, but a point kernel has ${POINT_KERNEL_VALUE_SLOTS} value slots — ` +
        `ctx.value1 through ctx.value${POINT_KERNEL_VALUE_SLOTS}, each a drivable parameter on this node (T479).`,
    );
  }

  /* T900: a reflected param must be constructible POSITIONALLY (`Params(a, b, c)` below), so
     every declared field needs a type this generator can pull out of the uniform block. A
     field it cannot — a matrix, an array, a nested struct — is refused BY NAME rather than
     left to arrive as Dawn's "no matching constructor", and rather than silently skipped:
     a skipped member is a knob that is not there and a uniform that reads zero (§V288). */
  const paramFields = request.params?.fields ?? [];
  for (const field of paramFields) {
    if (!PARAM_FIELD_TYPES.has(field.wgsl)) {
      errors.push(
        `struct Params field "${field.name}" is ${field.wgsl}, which cannot become a node control — ` +
          `a kernel's Params may declare ${[...PARAM_FIELD_TYPES].join(", ")} (T900).`,
      );
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  // The Point struct carries every attribute the kernel touches — reads, plus writes
  // (a written attribute is loaded too, so `var q = p; q.x += …` composes). Schema
  // order keeps the generated text deterministic regardless of reads/writes order.
  const touched = attributes.filter(
    (attribute) => reads.includes(attribute.name) || writes.includes(attribute.name),
  );
  const written = attributes.filter((attribute) => writes.includes(attribute.name));

  /* T1076: the addressing table, resolved into GROUPS. Attributes sharing a group share
     ONE `array<u32>` binding — which is why the count below no longer grows with n. */
  const readAt = (name: string): KernelStorageRegion | undefined => request.storage.reads[name];
  const writeAt = (name: string): KernelStorageRegion | undefined => request.storage.writes[name];
  const missing: string[] = [];
  for (const attribute of touched) {
    if (attribute.name === lifecycle?.flagsAttribute) continue;
    if (readAt(attribute.name) === undefined) missing.push(`read of "${attribute.name}"`);
  }
  for (const attribute of written) {
    if (writeAt(attribute.name) === undefined) missing.push(`write of "${attribute.name}"`);
  }
  if (missing.length > 0) {
    /* A gap here means the NODE built a Point out of attributes it cannot address. Refused
       by name rather than emitting a module whose `Point` declares a field no load fills
       (§V288) — the exact silence T1076 replaced. */
    return {
      ok: false,
      errors: [
        `the storage map is missing the ${missing.join(", ")} — every touched attribute needs a ` +
          `region and every written one a destination (T1076).`,
      ],
    };
  }

  /* Groups in FIRST-APPEARANCE order over reads then writes, so the generated text is
     deterministic for a given schema. A group named by any write is bound `read_write` —
     which is how the spawn hook, editing the read halves in place, gets ONE binding. */
  const groupAccess = new Map<string, "read" | "read_write">();
  const noteGroup = (region: KernelStorageRegion | undefined, write: boolean): void => {
    if (region === undefined) return;
    const current = groupAccess.get(region.group);
    if (current === undefined) groupAccess.set(region.group, write ? "read_write" : "read");
    else if (write) groupAccess.set(region.group, "read_write");
  };
  for (const attribute of touched) noteGroup(readAt(attribute.name), false);
  for (const attribute of written) noteGroup(writeAt(attribute.name), true);
  /* T1582b: the lookup's regions, only when the kernel reads them (§V309). A lookup that
     shares a producer and a half with the processor input shares its binding. */
  const lookupFields = lookupRead.fields;
  for (const field of lookupFields) noteGroup(field.region, false);

  const groupVariable = new Map<string, string>();
  const bindings: PointBufferBinding[] = [];
  let nextBinding = 1; // binding 0 is the uniforms block
  for (const [group, access] of groupAccess) {
    const variable = `pk_${groupVariable.size}`;
    groupVariable.set(group, variable);
    bindings.push({ variable, binding: nextBinding, access, role: "storage", group });
    nextBinding += 1;
  }
  const lookupTriangles = lookupRead.triangles;
  if (lookupTriangles !== undefined) {
    bindings.push({ variable: "lookupIndices", binding: nextBinding, access: "read", role: "indices" });
    nextBinding += 1;
  }
  /* T1930b: the one-ring table, and the mesh's own triangle list for `ringTriangle`, each only
     when read — after the lookup's, so a kernel that reads no ring keeps its numbering. */
  if (readsRing(ringRead)) {
    bindings.push({ variable: "ringTable", binding: nextBinding, access: "read", role: "ring" });
    nextBinding += 1;
  }
  if (ringRead.triangle) {
    bindings.push({ variable: "ringIndices", binding: nextBinding, access: "read", role: "ringIndices" });
    nextBinding += 1;
  }
  /* T1955b: the field's halves, after the lookup's triangles and the ring, before the live count, so a
     kernel that does not read the field keeps every binding number it had. */
  const sdfRead = usesSdf && request.sdf !== undefined ? request.sdf : undefined;
  if (sdfRead !== undefined) {
    bindings.push({ variable: "sdfNow", binding: nextBinding, access: "read", role: "sdf" });
    nextBinding += 1;
    if (usesSdfPrev) {
      bindings.push({ variable: "sdfPrev", binding: nextBinding, access: "read", role: "sdfPrev" });
      nextBinding += 1;
    }
  }
  /* T1946b: the neighbour grid, after the field and before the live count, so a kernel that
     calls none of its helpers keeps every binding number it had. */
  const neighbourRead = usesNeighbours && lifecycle === undefined ? request.neighbours : undefined;
  /* T1980b: Neighbours Off writes the helpers over no binding. */
  const neighbourGrid = neighbourRead !== undefined && !("off" in neighbourRead) ? neighbourRead : undefined;
  if (neighbourGrid !== undefined) {
    bindings.push({ variable: "nbrGrid", binding: nextBinding, access: "read", role: "neighbours" });
    nextBinding += 1;
  }
  if (lifecycle !== undefined) {
    bindings.push({
      variable: "liveCount",
      binding: nextBinding,
      access: "read",
      role: "live",
    });
    nextBinding += 1;
  }

  /* §V588/B33: the budget, checked against the bindings actually built.
     T1076 changed what this catches. It used to be the ATTRIBUTE ceiling — 2n bindings
     against a baseline of 8, so four attributes and the fifth failed the pipeline in
     silence. Packing made the count independent of n, so what is left is the number of
     distinct PRODUCERS one kernel reads from: a chain of by-reference forwards (T401,
     §V197) can hand a kernel attributes owned by many upstream nodes, and each is one
     more buffer to bind. The SIZE bound that replaced the attribute ceiling lives in
     `points/packing.ts`, where the layout arithmetic is. */
  if (bindings.length > MAX_KERNEL_STORAGE_BINDINGS) {
    const producers = [...groupAccess.keys()].length;
    return {
      ok: false,
      errors: [
        `this kernel binds ${bindings.length} storage buffers — ${producers} packed point ` +
          `${producers === 1 ? "buffer" : "buffers"}${lifecycle === undefined ? "" : " plus the live count"}` +
          `${lookupTriangles === undefined ? "" : " plus the lookup's triangle list"}` +
          `${readsRing(ringRead) ? ` plus the mesh's one-ring${ringRead.triangle ? " and its triangle list" : ""}` : ""}` +
          `${sdfRead === undefined ? "" : usesSdfPrev ? " plus both halves of the sdf field" : " plus the sdf field"}` +
          `${neighbourGrid === undefined ? "" : " plus the neighbour grid"} — ` +
          `and the WebGPU baseline maxStorageBuffersPerShaderStage is ${MAX_KERNEL_STORAGE_BINDINGS} (§V588). ` +
          `Attribute COUNT is no longer the limit (T1076); this many buffers means the attributes ` +
          `arrive from ${producers} different upstream producers by reference${lookupFields.length === 0 ? "" : ", the lookup input's included"}. Collapse the chain — ` +
          `a kernel that WRITES an attribute owns it, and owned attributes share one buffer.`,
      ],
    };
  }

  /* T477: the field texture takes the next slot AFTER every storage binding, and the
     helper mirrors the bridge's mapping verbatim — clip [-1,1] → uv [0,1] → texel,
     clamped so an off-screen point still samples the edge. */
  const fieldDeclarations =
    usesField && request.field === true
      ? `@group(0) @binding(${nextBinding}) var fieldTexture: texture_2d<f32>;

/* T477: sample the wired field at a point's position — the SAME mapping
   Texture To Attribute uses (T262/T512), so the bridge and this read agree texel for
   texel. y INVERTED (T512): world +y is up, texel row 0 is the picture's top, so
   +1 maps to uv.y = 0 — the two sites moved together, or §V349's two-mappings bug
   returns wearing this fix. */
fn fieldAt(position: vec3f) -> vec4f {
  let dims = vec2f(textureDimensions(fieldTexture, 0));
  let uv = clamp(vec2f(position.x * 0.5 + 0.5, 0.5 - position.y * 0.5), vec2f(0.0), vec2f(1.0));
  return textureLoad(fieldTexture, vec2i(uv * (dims - vec2f(1.0))), 0);
}

`
      : "";

  const structFields = touched
    .map((attribute) =>
      attribute.name === lifecycle?.flagsAttribute
        ? "  alive: u32,\n  spawnCount: u32,"
        : `  ${attribute.name}: ${attribute.type},`,
    )
    .join("\n");

  /* T1076: one `array<u32>` per group. Every consumer reads its attribute out of a region
     of it, so the binding count is the number of PRODUCERS rather than of attributes. */
  const bufferDeclarations = bindings
    .map(
      (binding) =>
        `@group(0) @binding(${binding.binding}) var<storage, ${binding.access}> ${binding.variable}: array<u32>;`,
    )
    .join("\n");
  /* T1955b: the field's helpers, written over the bindings declared above (`sdfNow`, and
     `sdfPrev` when last frame's field is read). */
  const sdfDeclarations = sdfRead === undefined ? "" : `${meshSdfQueryWgsl(sdfRead, usesSdfPrev, usesSdfParts)}\n`;

  /* One accessor per attribute per direction, generated off the SAME region table the
     bindings came from — so `p`, `pointAt` and the stores cannot come to disagree about
     where an attribute is. `bitcast` because one binding cannot be two element types. */
  const loadName = (name: string): string => `pointLoad_${name}`;
  const storeName = (name: string): string => `pointStore_${name}`;
  const regionOfAttribute = (name: string, region: KernelStorageRegion): { type: PointAttributeType; offset: number; stride: number } => {
    const type = byName.get(name)?.type as PointAttributeType;
    return { type, offset: region.offset, stride: ATTRIBUTE_STRIDES[type] };
  };
  const lookupText = lookupWgsl(lookup, lookupRead, (group) => groupVariable.get(group) as string);
  const accessorDeclarations = [
    ...touched
      .filter((attribute) => attribute.name !== lifecycle?.flagsAttribute)
      .map((attribute) => {
        const region = readAt(attribute.name) as KernelStorageRegion;
        return regionAccessorWgsl(
          loadName(attribute.name),
          groupVariable.get(region.group) as string,
          regionOfAttribute(attribute.name, region),
        );
      }),
    ...written.map((attribute) => {
      const region = writeAt(attribute.name) as KernelStorageRegion;
      return regionStoreWgsl(
        storeName(attribute.name),
        groupVariable.get(region.group) as string,
        regionOfAttribute(attribute.name, region),
      );
    }),
    ...lookupText.accessors,
  ].join("\n\n");

  const loads = touched
    .map((attribute) =>
      attribute.name === lifecycle?.flagsAttribute
        ? "  p.alive = 1u; /* by construction inside the guard (T322) */\n" +
          "  p.spawnCount = 0u; /* last frame's births are not this frame's (T323) */"
        : `  p.${attribute.name} = ${loadName(attribute.name)}(index);`,
    )
    .join("\n");

  /* T1070: the same loads `main` performs for `index`, performed for a slot the kernel
     names. Written from `touched` so the accessor and `p` can never disagree about what a
     Point is — one list, read twice. Emitted only when the kernel says the word (§V309). */
  const neighborDeclaration = usesNeighbor
    ? `/* T1070: the Point in another SLOT, read from the PRE-FRAME half — the same half \`p\`
   itself was loaded from. ∴ every reader sees LAST frame's values whatever order the
   workgroups ran in: a Jacobi update, order- and device-independent (§V44), with no
   atomics and no read-write hazard. \`pointAt(ctx.index)\` is \`p\`.

   The SLOT is addressing, never identity (§V73) — and this function knows nothing about
   adjacency. Which slots are neighbours is the kernel's own predicate. */
fn pointAt(slot: u32) -> Point {
  var n: Point;
${touched.map((attribute) => `  n.${attribute.name} = ${loadName(attribute.name)}(slot);`).join("\n")}
  return n;
}

`
    : "";

  const stores = written
    .map((attribute) =>
      attribute.name === lifecycle?.flagsAttribute
        ? `  ${storeName(attribute.name)}(index, (min(q.spawnCount, ${MAX_SPAWN_PER_PARENT}u) << 1u) | (q.alive & 1u));`
        : `  ${storeName(attribute.name)}(index, q.${attribute.name});`,
    )
    .join("\n");

  /* T322: the lifecycle module is guarded by the LIVE count — frame zero uses the
     static count because the buffer is zero-initialised and nothing has counted yet —
     and forces the alive flag on frame zero for the same reason. */
  /* T300: a group predicate gates `process`; non-members pass through byte-identical.
     The no-group text stays EXACTLY what v1 generated, so existing plans' pass
     signatures do not change under this feature's mere existence. */
  const groupFunction = groupSource === "" ? "" : `${GROUP_OPEN}${groupSource});\n}\n`;
  const invoke =
    groupSource === ""
      ? "  let q = process(p, ctx);"
      : `  var q = p;
  if (groupMatch(p, ctx)) {
    q = process(p, ctx);
  }`;

  const liveExpression =
    lifecycle === undefined
      ? "kernelFrame.count"
      : "select(min(liveCount[0], kernelFrame.count), kernelFrame.count, kernelFrame.firstRun == 1u)";
  const guard =
    lifecycle === undefined
      ? `  if (index >= kernelFrame.count) {
    return;
  }`
      : `  let live = ${liveExpression};
  if (index >= live) {
    return;
  }`;

  /* T367: the pointer rides the same block the clock does, in the SAME packing the
     shared frame block uses (x, y, buttons, unused) so the two carry identical numbers
     (§V182). Appended last: `count` ends the block at 20 bytes and a vec4f aligns to
     32, so no member that existed before this moves. */
  const usesPointer = POINTER_REFERENCE.test(kernelCode) || POINTER_REFERENCE.test(groupCode);
  const framePointer = usesPointer ? "\n  pointer: vec4f," : "";
  const ctxPointer = usesPointer
    ? "\n  /* T367: viewer-normalised x, y (v DOWN, §V236), buttons, unused — the same\n     numbers the shared frame block hands every shader (§V182). */\n  pointer: vec4f,"
    : "";

  /* T472: the grid, appended after the pointer for the same reason the pointer was
     appended last — a member that moved would move every kernel that already reads the
     one before it. `cols`/`rows` are the EDGE's (T296/T302); `i`/`j` are this slot's
     cell, computed once here so no kernel repeats the modulo. */
  /* T1587b: a grid of several SHEETS. `cols`, `rows`, `i` and `j` are ONE sheet's, so `j`
     is the row within the slot's own sheet, and two members say which sheet and how many.
     The members exist only where the edge has more than one sheet or the kernel names
     them: a kernel over one sheet that names neither keeps the text it always had. */
  const dimSheets = dim?.sheets ?? 1;
  const sheeted = usesDim && dim !== undefined && (dimSheets > 1 || DIM_SHEET_REFERENCE.test(kernelCode) || DIM_SHEET_REFERENCE.test(groupCode));
  const dimStruct =
    usesDim && dim !== undefined
      ? `struct PointDim {
  /* T472 (B85, §V349): the grid the kernel is RUNNING OVER, taken from the topology the
     incoming pointset publishes — never a number retyped into the kernel. */
  cols: u32,
  rows: u32,
  /* This slot's cell: index % cols, index / cols. */
  i: u32,
  j: u32,${
    sheeted
      ? `
  /* T1587b: the sheet this slot is in, and how many the grid has. cols, rows, i and j
     above are ONE sheet's: j is (index / cols) % rows. */
  sheet: u32,
  sheets: u32,`
      : ""
  }
};

`
      : "";
  const ctxDim = usesDim && dim !== undefined ? "\n  /* T472: the grid this kernel runs over (T296/T302). */\n  dim: PointDim," : "";
  const dimArgument =
    usesDim && dim !== undefined
      ? sheeted
        ? `, PointDim(${dim.cols}u, ${dim.rows}u, index % ${dim.cols}u, (index / ${dim.cols}u) % ${dim.rows}u, index / ${dim.cols * dim.rows}u, ${dimSheets}u)`
        : `, PointDim(${dim.cols}u, ${dim.rows}u, index % ${dim.cols}u, index / ${dim.cols}u)`
      : "";

  /* T479: one f32 per slot the kernel actually named, appended last for the same reason
     the pointer was — nothing that existed before this moves. Per-SLOT, so a kernel
     reading only `ctx.value3` carries one member, not four (§V309 at its finest grain). */
  const frameValues = valueSlots.map((slot) => `\n  value${slot}: f32,`).join("");
  const ctxValues =
    valueSlots.length === 0
      ? ""
      : `\n  /* T479: live value-graph slots — each is a DRIVABLE parameter on this node, so\n     an LFO, the mouse or an audio channel changes what the kernel DOES, not just what\n     it is scaled by. The channel NAME lives in the parameter, where rename reaches it. */${valueSlots
          .map((slot) => `\n  value${slot}: f32,`)
          .join("")}`;
  const valueArguments = valueSlots.map((slot) => `, kernelFrame.value${slot}`).join("");

  /* T489 (B97): the absolute pair, appended LAST for the reason every member before it was
     — a member that moved would move every kernel already reading the one in front of it.
     The GROUP PREDICATE is scanned too: it is compiled against this same `PointCtx`, so a
     predicate reading `ctx.absTime` must be able to declare the member the kernel did not. */
  const usesAbsClock = ABS_CLOCK_REFERENCE.test(kernelCode) || ABS_CLOCK_REFERENCE.test(groupCode);
  /* T510: appended after the absolute pair, for the same nothing-moves reason. */
  /* T510: a LIFECYCLE kernel always declares firstRun — its own live-count guard needs
     it (below), whether or not the user's kernel names it. Inferring freshness from
     frameIndex == 0 opened the guard to full capacity at every timeline lap. */
  const usesFirstRun =
    lifecycle !== undefined ||
    FIRST_RUN_REFERENCE.test(kernelCode) ||
    FIRST_RUN_REFERENCE.test(groupCode);
  const frameFirstRun = usesFirstRun ? "\n  firstRun: u32," : "";
  const ctxFirstRun = usesFirstRun
    ? "\n  /* T510: 1u on exactly the dispatches whose storage was just created or cleared —\n     the seeding signal. A LAP is not this (frameIndex wraps, buffers keep); a seek and\n     a document load are (both clear, §V170/T519). */\n  firstRun: u32,"
    : "";
  const firstRunArgument = usesFirstRun ? ", kernelFrame.firstRun" : "";
  /* T900: the reflected params, appended LAST of all — after the absolute pair and firstRun —
     for the reason every member before them was: a member that moved would move every kernel
     already reading the one in front of it. The struct is the AUTHOR'S OWN TEXT, hoisted; the
     uniform members are prefixed (`kernelParamUniformKey`) so an author's field name can never
     collide with one this generator owns. */
  const paramsDeclaration = paramFields.length === 0 ? "" : `${request.params?.declaration ?? ""}\n\n`;
  const frameParams = paramFields
    .map((field) => `\n  ${kernelParamUniformKey(field.name)}: ${field.wgsl},`)
    .join("");
  const ctxParams =
    paramFields.length === 0
      ? ""
      : "\n  /* T900: this node's OWN `struct Params`, reflected into named typed controls — each\n     field is a real drivable parameter on this node, so `ctx.params.orbitSpeed` is a knob\n     with a name rather than `ctx.value2` with a comment. A uniform write, never a rebuild\n     (§V5); the STRUCT is compileTime, because editing it changes the module. */\n  params: Params,";
  const paramsArgument =
    paramFields.length === 0
      ? ""
      : `, Params(${paramFields.map((field) => `kernelFrame.${kernelParamUniformKey(field.name)}`).join(", ")})`;

  /* T1583b: the step members, appended after the params — the new last, for the reason
     every member before them was appended last. Unprefixed and safe: an author's fields
     ride under `kernelParamUniformKey`, so `struct Params { iterations: f32 }` cannot
     collide with these in the block. */
  const frameSteps = usesSteps ? KERNEL_STEP_UNIFORMS.map((name) => `\n  ${name}: u32,`).join("") : "";
  const ctxSteps = usesSteps
    ? "\n  /* T1583b: which run of the kernel this is. A SUBSTEP advances time — `delta` above is\n     the frame's step divided by `substeps`. An ITERATION repeats inside a substep at the\n     same `delta`. `substep` counts 0..substeps-1, `iteration` 0..iterations-1 within it. */" +
      KERNEL_STEP_UNIFORMS.map((name) => `\n  ${name}: u32,`).join("")
    : "";
  const stepArguments = usesSteps ? KERNEL_STEP_UNIFORMS.map((name) => `, kernelFrame.${name}`).join("") : "";

  const frameAbs = usesAbsClock ? "\n  absTimeSeconds: f32,\n  absFrameIndex: u32," : "";
  const ctxAbs = usesAbsClock
    ? "\n  /* T489: the clock that does NOT wrap at a timeline lap — `time` above restarts at\n     the in point, this keeps counting (T461). A frame COUNT at the timeline rate, never\n     a wall reading, so an offline take reproduces (§V44, T467).\n\n     B119 — THE ONE ASYMMETRY, said here because this is where it bites. `absFrame` is\n     u32 in THIS struct and f32 in a texture shader's `frameU` block. Each matches the\n     `frameIndex` beside it (u32 here, f32 there — that block is f32 throughout), so\n     neither side is wrong on its own and the two do not agree with each other. Float\n     maths on it wants `f32(ctx.absFrame)`; shader arithmetic pasted in unconverted is\n     what Dawn answers with \"no matching overload\". `absTime` is f32 on both sides. */\n  absTime: f32,\n  absFrame: u32,"
    : "";
  const absArguments = usesAbsClock ? ", kernelFrame.absTimeSeconds, kernelFrame.absFrameIndex" : "";

  /* T582, timeline-anchored: the kernelFrame.timeSeconds / kernelFrame.frameIndex reads
     below exist to BUILD `ctx.time` and `ctx.frameIndex`, which are the wrapping clock by
     contract (the salt keys randomness to the timeline frame so a replayed frame
     reproduces). What this file must never do is INFER storage freshness from
     frameIndex == 0 — that is `ctx.firstRun` (T510); the clock audit counts these reads. */
  /* T1523b: built in three cached pieces, byte-identical to the one template it was, so the
     line each author text starts on is read off the text in front of it (§T1335b: each
     piece is the `wgsl` tag's cached string, so the position memo hits on every frame). */
  const top = wgsl`// Generated point kernel (T117, contract v${POINT_KERNEL_CONTRACT_VERSION}). Do not edit by hand.
struct KernelFrame {
  timeSeconds: f32,
  deltaSeconds: f32,
  frameIndex: u32,
  seed: u32,
  count: u32,${framePointer}${frameValues}${frameAbs}${frameFirstRun}${frameParams}${frameSteps}
};

@group(0) @binding(0) var<uniform> kernelFrame: KernelFrame;

${bufferDeclarations}

${accessorDeclarations}

`;
  const head = wgsl`${top}${paramsDeclaration}struct Point {
${structFields}
};

${dimStruct}${lookupText.struct}struct PointCtx {
  /* Slot in the buffers — addressing, never identity (§V73). */
  index: u32,
  count: u32,
  time: f32,
  delta: f32,
  frameIndex: u32,${ctxPointer}${ctxDim}${ctxValues}${ctxAbs}${ctxFirstRun}${ctxParams}${ctxSteps}${lookupText.ctxMember}
};

${RNG_WGSL}

${fieldDeclarations}${sdfDeclarations}${neighborDeclaration}${lookupText.functions}${ringWgsl(request.mesh, ringRead)}${neighbourRead === undefined ? "" : neighbourQueryWgsl(neighbourRead)}`;
  const text = wgsl`${head}${kernel}
${groupFunction}
@compute @workgroup_size(${workgroupSize})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let index = gid.x;
${guard}
  var p: Point;
${loads}
  let ctx = PointCtx(index, ${lifecycle === undefined ? "kernelFrame.count" : "live"}, kernelFrame.timeSeconds, kernelFrame.deltaSeconds, kernelFrame.frameIndex${usesPointer ? ", kernelFrame.pointer" : ""}${dimArgument}${valueArguments}${absArguments}${firstRunArgument}${paramsArgument}${stepArguments}${lookupText.ctxArgument});
${invoke}
${stores}
}
`;

  return {
    ok: true,
    wgsl: text,
    buffers: bindings,
    contractVersion: lifecycle === undefined ? POINT_KERNEL_CONTRACT_VERSION : ADVANCED_KERNEL_CONTRACT_VERSION,
    workgroupSize,
    usesPointer,
    usesValues: valueSlots,
    usesAbsClock,
    usesField: usesField && request.field === true,
    usesFirstRun,
    usesSteps,
    usesParams: paramFields,
    usesNeighbours: neighbourGrid !== undefined,
    /* T587: the GROUP predicate is scanned with the kernel because it compiles against the
       same `PointCtx` — a predicate gating on `ctx.time` wraps exactly as loudly. */
    notices: noticesOf(wrappingClockNotice("kernel", kernel, groupSource)),
    placed: {
      kernel: endOf(head),
      ...(groupSource === "" ? {} : { group: advance(advance(endOf(head), kernel), `\n${GROUP_OPEN}`) }),
      ...(paramsDeclaration === "" ? {} : { params: endOf(top) }),
    },
  };
}

/** The group predicate's wrapper up to the predicate itself — one text, emitted and measured. */
const GROUP_OPEN = "\nfn groupMatch(p: Point, ctx: PointCtx) -> bool {\n  return (";

/** One place that turns "maybe a notice" into the list every module carries. */
function noticesOf(...found: ReadonlyArray<KernelNotice | undefined>): ReadonlyArray<KernelNotice> {
  return found.filter((notice): notice is KernelNotice => notice !== undefined);
}


/* ------------------------------------------------------------------------------------
 * T339: the spawn HOOK — pass two of the two-pass design the binding budget forces
 * (a one-pass hook needs 2n+4 storage bindings; Dawn/Metal grants 10).
 *
 * `fn spawn(child: Point, ctx: PointCtx) -> Point` runs IN PLACE over just the
 * newborn range, after the copy passes: the child ARRIVES as its parent's copy, so
 * inheritance is the initial value and the pass needs only the read halves
 * (read_write) plus the counts buffer — n+1 bindings.
 *
 * The hook's Point deliberately has NO alive/spawnCount fields: this frame's
 * lifecycle already ran, so a hook-written kill or birth would be silently lost next
 * frame (the kernel loads both by construction). A hook shapes ATTRIBUTES; the
 * lifecycle stays the kernel's. Omitting the fields makes the wrong program fail to
 * compile instead of quietly doing nothing.
 * ---------------------------------------------------------------------------------- */

const SPAWN_HOOK_SIGNATURE = /fn\s+spawn\s*\(\s*\w+\s*:\s*Point\s*,\s*\w+\s*:\s*PointCtx\s*\)\s*->\s*Point/;

export interface SpawnHookRequest {
  readonly attributes: ReadonlyArray<PointAttributeSchema>;
  /** The packed lifecycle word — excluded from the hook's Point and bindings. */
  readonly flagsAttribute: string;
  /**
   * T1076: where the shaped attributes live. The hook edits IN PLACE, so every attribute
   * names the same group in `reads` and `writes` — which is what makes it one
   * `read_write` binding instead of two.
   */
  readonly storage: KernelStorageMap;
  /** WGSL text containing `fn spawn(child: Point, ctx: PointCtx) -> Point`. */
  readonly hook: string;
  readonly workgroupSize?: number;
  /**
   * T900: the SAME reflected `struct Params` the kernel on this node declared. The hook is a
   * second pass on one node, so it reaches the same knobs — which is what makes "spawn with
   * the speed the slider says" expressible. ONE declaration site (the kernel text), two
   * modules, exactly as the value slots already work.
   */
  readonly params?: KernelModuleRequest["params"];
  /** T1582b: the lookup input, with the members of the HOOK's own `struct Lookup`. */
  readonly lookup?: KernelLookupRequest;
}

export const generateSpawnHookModule = generatedOnce("generateSpawnHookModule", buildGenerateSpawnHookModule);
function buildGenerateSpawnHookModule(request: SpawnHookRequest): KernelModuleResult {
  const hookCode = stripWgslComments(request.hook);
  const errors: string[] = [];
  const schemaCheck = validateAttributes(request.attributes);
  errors.push(...schemaCheck.errors);
  if (!SPAWN_HOOK_SIGNATURE.test(request.hook)) {
    errors.push("spawn hook must define `fn spawn(child: Point, ctx: PointCtx) -> Point` (§V77 contract v2)");
  }
  /* T472: the hook runs on the advanced kernel, whose pointset is a spawning population
     with no grid connectivity at all — so `ctx.dim` is refused HERE by name rather than
     left to surface as Dawn's "struct PointCtx has no member named 'dim'". */
  if (DIM_REFERENCE.test(hookCode)) {
    errors.push(
      "spawn hook reads ctx.dim, but a spawning population has no grid topology — points are " +
        "born and killed, so there are no fixed cols×rows to index (T472).",
    );
  }
  /* T1070: the hook runs IN PLACE over the newborn range, after the copy passes — so the
     buffers it sees are MID-UPDATE: some slots hold this frame's survivors, some hold
     children that have not been shaped yet, and the tail is last frame's dead. There is no
     coherent frame for a neighbour read to belong to, which is a worse failure than the
     lifecycle kernel's (there the answer is unreadable; here it would be READABLE AND
     MEANINGLESS). Refused by name (§V288). */
  if (NEIGHBOR_REFERENCE.test(hookCode)) {
    errors.push(
      "spawn hook calls pointAt(...), but it runs in place over just the newborn range after " +
        "the copy passes ∴ the buffers are mid-update and another slot holds no coherent " +
        "frame's value (T1070). Look at neighbours in the kernel that decides the birth and " +
        "stash what the child needs in an attribute; the child arrives as its parent's copy.",
    );
  }
  /* T744: the field reaches the KERNEL, deliberately not the hook — the child arrives
     as its parent's copy, so the kernel (which just sampled the field to decide the
     birth) stashes whatever the child needs in an attribute and the copy pass carries
     it. A hook binding the texture would be a second sampling site for one decision. */
  if (FIELD_REFERENCE.test(hookCode)) {
    errors.push(
      "spawn hook calls fieldAt(...), but the field input reaches the kernel only (T744) — " +
        "sample it in the kernel that decides the birth and stash what the child needs in an " +
        "attribute; the child arrives as its parent's copy.",
    );
  }
  /* T1955b: the distance field reaches the KERNEL, for the field's reason (T744): the kernel
     that decides a birth is where a child's place against the body is decided. */
  if (SDF_NOW_REFERENCE.test(hookCode) || SDF_PREV_REFERENCE.test(hookCode)) {
    errors.push(
      "spawn hook calls sdfAt(...) or another sdf helper, but the sdf input reaches the kernel only (T1955b) — " +
        "read the field in the kernel that decides the birth and stash what the child needs in an attribute; " +
        "the child arrives as its parent's copy.",
    );
  }
  /* T1946b: the neighbour grid is the kernel's, for pointAt's reason above: it hands back slots
     of a population the hook sees mid-update. */
  if (NBR_REFERENCE.test(hookCode)) {
    errors.push(
      "spawn hook calls nbrQuery(...)/nbrNext(...), but the neighbour grid is a plain Point Kernel's, over its " +
        "own points (T1946b) — find neighbours in the kernel and stash what the child needs in an attribute.",
    );
  }
  /* T1582b: the lookup input DOES reach the hook, unlike the two reads refused above, and
     the difference is whose buffer it is: another node's, finished for this frame before
     this node ran, never written here. A newborn on a posed body reads where the body is
     NOW. The hook is its own module, so it declares its own `struct Lookup`. */
  const hookLookup = lookupUse(request.lookup, (pattern) => pattern.test(hookCode), "spawn hook");
  errors.push(...hookLookup.errors);
  /* T1583b: the hook belongs to the lifecycle kernel, which does not step — refused HERE by
     name, like `ctx.dim` above, rather than left to Dawn's "no member named 'substep'". */
  if (readsStepMemberOfCtx(hookCode)) {
    errors.push(
      "spawn hook reads ctx.substep / ctx.iteration, but the advanced (lifecycle) kernel runs " +
        "once per frame — kernel steps are a plain Point Kernel's (T1583b).",
    );
  }
  /* T479: the hook is a second pass on the SAME node, so it reaches the same four slots —
     which is what makes "spawn with the speed the LFO says" expressible at all. */
  const hookValueSlots = referencedValueSlots(request.hook);
  const hookOutOfRange = hookValueSlots.filter((slot) => slot < 1 || slot > POINT_KERNEL_VALUE_SLOTS);
  if (hookOutOfRange.length > 0) {
    errors.push(
      `spawn hook reads ctx.value${hookOutOfRange.join(", ctx.value")}, but a point kernel has ${POINT_KERNEL_VALUE_SLOTS} value slots (T479).`,
    );
  }
  const workgroupSize = request.workgroupSize ?? DEFAULT_WORKGROUP_SIZE;
  if (errors.length > 0) return { ok: false, errors };

  /* T367, the hook's half: same optional member, same detection, same reason (§V309) —
     a hookless-then-hooked graph must not see its OTHER passes' text move either. */
  const usesPointer = POINTER_REFERENCE.test(hookCode);
  /* T489 (B97), the hook's half — and the hook is the surface where the absolute clock is
     LEAST optional: a spawn hook is the natural place to write "born with a phase taken
     from the clock", and on `ctx.time` every population born after a lap repeats the phases
     of the population born before it. Same detection, same optionality (§V309). */
  const usesAbsClock = ABS_CLOCK_REFERENCE.test(hookCode);
  const hookFrameAbs = usesAbsClock ? "\n  absTimeSeconds: f32,\n  absFrameIndex: u32," : "";
  const hookCtxAbs = usesAbsClock
    ? "\n  /* T489: the clock that does NOT wrap at a timeline lap (T461), same numbers the\n     kernel on this node reads. B119: `absFrame` is u32 here (matching the `frameIndex`\n     above) and f32 in a shader's `frameU` block — convert, do not paste. */\n  absTime: f32,\n  absFrame: u32,"
    : "";
  const hookAbsArguments = usesAbsClock ? ", kernelFrame.absTimeSeconds, kernelFrame.absFrameIndex" : "";

  /* T900: the kernel's params, on the hook's ctx too — one declaration, both passes. */
  const hookParamFields = request.params?.fields ?? [];
  const hookParamsDeclaration = hookParamFields.length === 0 ? "" : `${request.params?.declaration ?? ""}\n\n`;
  const hookFrameParams = hookParamFields
    .map((field) => `\n  ${kernelParamUniformKey(field.name)}: ${field.wgsl},`)
    .join("");
  const hookCtxParams =
    hookParamFields.length === 0
      ? ""
      : "\n  /* T900: the same reflected `struct Params` the kernel on this node reads. */\n  params: Params,";
  const hookParamsArgument =
    hookParamFields.length === 0
      ? ""
      : `, Params(${hookParamFields.map((field) => `kernelFrame.${kernelParamUniformKey(field.name)}`).join(", ")})`;

  const shaped = request.attributes.filter((attribute) => attribute.name !== request.flagsAttribute);
  /* T1076: in place on the read halves, where the copy passes left the newborns — one
     `read_write` binding per group rather than one per attribute. */
  const hookGroups: string[] = [];
  for (const attribute of shaped) {
    const region = request.storage.writes[attribute.name];
    if (region === undefined) {
      return {
        ok: false,
        errors: [`the spawn hook's storage map is missing a destination for "${attribute.name}" (T1076).`],
      };
    }
    if (!hookGroups.includes(region.group)) hookGroups.push(region.group);
  }
  const hookVariable = new Map(hookGroups.map((group, index) => [group, `pk_${index}`]));
  const bindings: PointBufferBinding[] = [
    ...hookGroups.map((group, index) => ({
      variable: hookVariable.get(group) as string,
      binding: index + 1,
      access: "read_write" as const,
      role: "storage" as const,
      group,
    })),
    { variable: "counts", binding: hookGroups.length + 1, access: "read" as const, role: "live" as const },
  ];
  /* T1582b: the lookup's buffers AFTER `counts`, so a hook that reads no lookup keeps the
     bindings and the text it had. Never one of the hook's own groups: those are this
     node's read halves, and a lookup is another node's buffer. */
  const hookLookupVariable = new Map<string, string>();
  for (const field of hookLookup.fields) {
    if (hookLookupVariable.has(field.region.group)) continue;
    const variable = `lk_${hookLookupVariable.size}`;
    hookLookupVariable.set(field.region.group, variable);
    bindings.push({ variable, binding: bindings.length + 1, access: "read", role: "storage", group: field.region.group });
  }
  if (hookLookup.triangles !== undefined) {
    bindings.push({ variable: "lookupIndices", binding: bindings.length + 1, access: "read", role: "indices" });
  }
  if (bindings.length > MAX_KERNEL_STORAGE_BINDINGS) {
    return {
      ok: false,
      errors: [
        `this spawn hook binds ${bindings.length} storage buffers and the WebGPU baseline ` +
          `maxStorageBuffersPerShaderStage is ${MAX_KERNEL_STORAGE_BINDINGS} (§V588). The struct Lookup members ` +
          `arrive from ${hookLookupVariable.size} different producers by reference; read fewer of them here.`,
      ],
    };
  }
  const hookLookupText = lookupWgsl(request.lookup, hookLookup, (group) => hookLookupVariable.get(group) as string);
  const hookLookupBindings = bindings
    .slice(hookGroups.length + 1)
    .map((binding) => `\n@group(0) @binding(${binding.binding}) var<storage, read> ${binding.variable}: array<u32>;`)
    .join("");
  const hookRegion = (attribute: PointAttributeSchema): { type: PointAttributeType; offset: number; stride: number } => ({
    type: attribute.type,
    offset: (request.storage.writes[attribute.name] as KernelStorageRegion).offset,
    stride: ATTRIBUTE_STRIDES[attribute.type],
  });
  const hookAccessors = [
    ...shaped.map((attribute) =>
      regionAccessorWgsl(
        `pointLoad_${attribute.name}`,
        hookVariable.get((request.storage.writes[attribute.name] as KernelStorageRegion).group) as string,
        hookRegion(attribute),
      ),
    ),
    ...shaped.map((attribute) =>
      regionStoreWgsl(
        `pointStore_${attribute.name}`,
        hookVariable.get((request.storage.writes[attribute.name] as KernelStorageRegion).group) as string,
        hookRegion(attribute),
      ),
    ),
    ...hookLookupText.accessors,
  ].join("\n\n");

  /* T1523b: split where the author texts are pasted, byte-identical to the one template. */
  const hookTop = wgsl`// Generated spawn hook (T339, contract v${ADVANCED_KERNEL_CONTRACT_VERSION}). Do not edit by hand.
struct KernelFrame {
  timeSeconds: f32,
  deltaSeconds: f32,
  frameIndex: u32,
  seed: u32,
  count: u32,${usesPointer ? "\n  pointer: vec4f," : ""}${hookValueSlots.map((slot) => `\n  value${slot}: f32,`).join("")}${hookFrameAbs}${hookFrameParams}
};

@group(0) @binding(0) var<uniform> kernelFrame: KernelFrame;

${hookGroups.map((group, index) => `@group(0) @binding(${index + 1}) var<storage, read_write> ${hookVariable.get(group) as string}: array<u32>;`).join("\n")}
@group(0) @binding(${hookGroups.length + 1}) var<storage, read> counts: array<u32>;${hookLookupBindings}

${hookAccessors}

`;
  const hookHead = wgsl`${hookTop}${hookParamsDeclaration}struct Point {
${shaped.map((attribute) => `  ${attribute.name}: ${attribute.type},`).join("\n")}
};

${hookLookupText.struct}struct PointCtx {
  /* Slot in the buffers — addressing, never identity (§V73). */
  index: u32,
  count: u32,
  time: f32,
  delta: f32,
  frameIndex: u32,${usesPointer ? "\n  /* T367: the same four numbers the shared frame block carries (§V182). */\n  pointer: vec4f," : ""}${hookValueSlots.length === 0 ? "" : `\n  /* T479: the same live value slots the kernel reads, on the same node. */${hookValueSlots.map((slot) => `\n  value${slot}: f32,`).join("")}`}${hookCtxAbs}${hookCtxParams}${hookLookupText.ctxMember}
};

${RNG_WGSL}

${hookLookupText.functions}`;
  const text = wgsl`${hookHead}${request.hook}

@compute @workgroup_size(${workgroupSize})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let index = gid.x;
  let live = counts[0u];
  let placed = counts[3u];
  /* Only the newborn range [live - placed, live): everyone else was shaped by the
     kernel this frame and must pass through untouched. */
  if (index + placed < live || index >= live) {
    return;
  }
  var p: Point;
${shaped.map((attribute) => `  p.${attribute.name} = pointLoad_${attribute.name}(index);`).join("\n")}
  let ctx = PointCtx(index, live, kernelFrame.timeSeconds, kernelFrame.deltaSeconds, kernelFrame.frameIndex${usesPointer ? ", kernelFrame.pointer" : ""}${hookValueSlots.map((slot) => `, kernelFrame.value${slot}`).join("")}${hookAbsArguments}${hookParamsArgument}${hookLookupText.ctxArgument});
  let q = spawn(p, ctx);
${shaped.map((attribute) => `  pointStore_${attribute.name}(index, q.${attribute.name});`).join("\n")}
}
`;

  // T510: the spawn hook runs on NEWBORNS mid-simulation; "my buffers are fresh" is a
  // kernel-level fact, so the hook never declares it.
  return {
    ok: true,
    wgsl: text,
    buffers: bindings,
    contractVersion: ADVANCED_KERNEL_CONTRACT_VERSION,
    workgroupSize,
    usesPointer,
    usesValues: hookValueSlots,
    usesAbsClock,
    usesField: false,
    usesFirstRun: false,
    usesSteps: false,
    usesParams: hookParamFields,
    usesNeighbours: false,
    /* T587: the hook is the surface where this matters MOST — "born with a phase off the
       clock" is the natural thing to write there, and on the wrapping one every generation
       born after a lap repeats the phases of the generation born before it. */
    notices: noticesOf(wrappingClockNotice("spawn hook", request.hook)),
    placed: {
      hook: endOf(hookHead),
      ...(hookParamsDeclaration === "" ? {} : { params: endOf(hookTop) }),
    },
  };
}

/**
 * T1946b: does this kernel text (or its group predicate) call the neighbour grid's helpers?
 * Comments stripped, as the module's own detection does, so the node's parameters appear for
 * exactly the kernels whose module builds a grid.
 */
export function kernelCallsNeighbours(...sources: ReadonlyArray<string>): boolean {
  return sources.some((source) => NBR_REFERENCE.test(stripWgslComments(source)));
}

/** Components a default value needs, re-exported so node manifests can validate cheaply. */
export { COMPONENT_COUNTS };
