import type { CompiledNodeDescription, NodeDefinition, PointsetAttributeRef } from "../../domain/types/node-definition.ts";
import type { BufferBindingDescriptor, DispatchPassDescriptor } from "../../runtime/backend/plan.ts";
import { scratchResourceId } from "../../compiler/resources.ts";
import { ATTRIBUTE_STRIDES, COMPONENT_COUNTS, POINT_ATTRIBUTE_TYPES, type PointAttributeSchema, type PointAttributeType } from "../../points/attributes.ts";
import { sprinkleOffsets } from "../../points/sprinkle.ts";
import { MAX_POINT_COUNT } from "../../points/packing.ts";
import { parseTopology } from "../../points/topology.ts";
import { sprinkleBindWgsl, sprinkleSampleWgsl, type SprinkleCarried, type SprinkleSource } from "../shaders/sprinkle.wgsl.ts";
import { missingCompileResource, readCompileInputs } from "./compile-context.ts";
import { readNumber } from "./parameter-readers.ts";
import { packedPointStorage, POINT_COUNT_RANGE } from "./point-storage.ts";
import { resolveScalarMap } from "./points.ts";

/**
 * T1888b (a) — SPRINKLE: points scattered on a mesh by triangle area, each BOUND to its
 * triangle. Houdini's Scatter with its Prim Num and Prim UVW outputs; the node TouchDesigner's
 * Sprinkle POP is not (its page: no method constant per area, no binding output). Design,
 * alternatives and limits: `docs/sprinkle-design-2026-12-01.md`.
 *
 * ## One seed table, many readers
 *
 * A point is a place ON A TOPOLOGY, not a place in space: three vertex slots (`prim.xyz`)
 * and their weights (`primuv`). Hair roots, leaves, scales, lobes and dust grains all read
 * the same table, and a Point Kernel with the POSED mesh on its Lookup input turns the
 * binding into this frame's position (§T1582b). This node never follows a moving mesh; the
 * `position` and `normal` it publishes are the reference pose's.
 *
 * ## Where the work runs, and when
 *
 * On the GPU, from the buffers the mesh edge names: the index list the `mesh:` claim
 * carries and the position region of the pointset. Nothing here knows a file, so a mesh
 * that arrives from a stream (§T1891b) or out of a kernel is sprinkled the same way.
 *
 * The binding is computed when it is stale and otherwise left alone: see the two passes in
 * `nodes/shaders/sprinkle.wgsl.ts`. Stale means the storage is new (which is what a change
 * of topology, Count or any other compile-time parameter does to it), the stamp below
 * moved, or the mesh had not arrived yet. The stamp is a hash of everything the binding is
 * a function of that this node can see at compile.
 *
 * ## The reference pose
 *
 * `rest` (and `restNormal`) when the edge carries them, else `position` (and `normal`) as
 * they are on the frame the bind runs. Mesh File In publishes `rest` while a Clip poses its
 * `position`, so a sprinkle on a playing clip is bound to the rest pose and is the same
 * bytes whenever it binds.
 */

/** notYet: true once a mesh, or a mesh carrying the attribute, is wired. */
const CODE = "node.points.sprinkle";
/** never: what is written cannot be carried, whatever is wired. */
const CARRY = "node.points.sprinkle.carry";
/** The engine's pointset ceiling, as every producer's Capacity states it. */
/** A stage holds eight storage buffers; the sample pass keeps four for itself. */
const MAX_SOURCE_BUFFERS = 4;

const IDENTIFIER = /^[a-zA-Z][a-zA-Z0-9_]*$/;

/** What every Sprinkle publishes, in the order its packed buffer lays them out. */
const OWN_ATTRIBUTES: ReadonlyArray<PointAttributeSchema> = [
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "normal", type: "vec3f", qualifier: "direction", default: [0, 1, 0] },
  { name: "prim", type: "vec4u", default: [0, 0, 0, 0] },
  { name: "primuv", type: "vec3f", default: [0, 0, 0] },
  { name: "id", type: "u32", semantic: "id", default: [0] },
  { name: "seed", type: "f32", default: [0] },
];

/**
 * The attributes a Sprinkle owns: its six, then the carried ones by name. Exported because a
 * reader of the buffer must slice it with the layout the node allocated (§V349).
 */
export function sprinkleAttributes(carried: ReadonlyArray<{ readonly name: string; readonly type: PointAttributeType }>): ReadonlyArray<PointAttributeSchema> {
  const others = carried.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return [...OWN_ATTRIBUTES, ...others.map((attribute) => ({ name: attribute.name, type: attribute.type, default: Array<number>(COMPONENT_COUNTS[attribute.type]).fill(0) }))];
}

/** Scratch keys: the running sum of weighted areas per triangle, and the six state words. */
export const SPRINKLE_CUMULATIVE_KEY = "cumulative";
export const SPRINKLE_STATE_KEY = "bindState";
const STATE_WORDS = 8;

/** FNV-1a over the text of everything the binding depends on. */
function stampOf(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

const names = (value: unknown): string[] => (typeof value === "string" ? value.split(/[\s,]+/).filter((entry) => entry !== "") : []);

export const pointSprinkleNode: NodeDefinition = {
  type: "pointSprinkle",
  version: 1,
  title: "Sprinkle",
  category: "points",
  description:
    "Scatters Count points over the surface of a mesh, the same number per AREA everywhere, and binds each one to its triangle: prim (vec4u: the triangle's three vertex slots in xyz, the triangle's number in w), primuv (vec3f: the weights of those three slots, summing to 1), id (u32, the point's number), seed (f32, a random number from 0 to 1 that belongs to the point) plus position and normal. One seed table for hair roots, leaves, scales and dust. THIS NODE DOES NOT FOLLOW A MOVING MESH: position and normal are the reference pose (rest when the mesh carries it, as Mesh File In does while a Clip plays; else the mesh as wired when the binding is made), and the binding is made once per topology, Count and Seed, not every frame. To ride the posed body, wire this node into a Point Kernel's in and the posed mesh into its lookup, and read it through the binding: `let w = p.primuv;` `q.position = w.x * lookupAt(p.prim.x).position + w.y * lookupAt(p.prim.y).position + w.z * lookupAt(p.prim.z).position;` (the same line for normal, normalized). The first K points of any Count are the same K points, so drawing a prefix is a density control. Density in Map mode weights each triangle by a per-vertex attribute (0 at all three corners: no points). Needs a pointset with mesh topology: a Mesh File In, or one behind kernels that keep its triangles.",
  tags: ["points", "scatter", "sprinkle", "mesh", "surface", "area", "roots", "hair", "fur", "attach", "barycentric", "seeds"],
  inputs: [
    {
      id: "points",
      label: "Mesh",
      type: { kind: "pointset" as const, requires: [{ name: "position", type: "vec3f" as const }] },
      description:
        "A pointset whose edge claims mesh topology (triangles): a Mesh File In, or anything behind it that keeps the triangles. Wire the REFERENCE pose here, not a deforming one, unless the mesh carries rest.",
    },
  ],
  outputs: [
    {
      id: "out",
      label: "Points",
      type: { kind: "pointset" as const, requires: [{ name: "position", type: "vec3f" as const }, { name: "normal", type: "vec3f" as const }] },
      description:
        "Count plain points (no topology): position, normal, prim (vec4u), primuv (vec3f), id (u32), seed (f32), and the attributes named in Blend and From Corner under their own names. Until a mesh with area has arrived every point sits at the origin with primuv 0,0,0.",
    },
  ],
  parameters: {
    method: {
      type: "enum",
      label: "Method",
      default: "surface",
      compileTime: true,
      // §V831: APPEND only. Volume (points inside a closed mesh) is not built: T1888b.
      options: [{ value: "surface", label: "Surface" }],
      description: "Surface: on the triangles, the same number of points per area everywhere (a triangle without area gets none).",
    },
    count: {
      type: "number",
      label: "Count",
      default: 1024,
      min: 1,
      ...POINT_COUNT_RANGE,
      step: 1,
      compileTime: true,
      description:
        "How many points. Point number i lands in the same place whatever the Count, so a Count of 2000 is a Count of 1000 plus a thousand more; changing it makes the binding again.",
    },
    seed: {
      type: "number",
      label: "Seed",
      default: 1,
      min: 0,
      step: 1,
      range: "floor",
      compileTime: true,
      description: "A whole number. The same mesh, Seed and Count give the same binding on every run; another Seed gives another scatter and other seed values.",
    },
    density: {
      type: "number",
      label: "Density",
      default: 1,
      min: 0,
      range: "floor",
      step: 0.01,
      description:
        "In Map mode: an f32 attribute of the MESH (or one channel of a float vector, such as color.r) that weights each triangle's area by the sum of its three corners, so shoulders can carry more points than hands; 0 at all three corners gives the triangle none. The weight is per triangle, not graded inside one. As a constant it changes nothing, because Count fixes the total. To weight by a picture, put a Texture To Attribute on the mesh first and map its attribute here. Changing the attribute's values does not move points that are bound; change Seed or Count to bind again.",
    },
    blend: {
      type: "string",
      label: "Blend",
      default: "",
      compileTime: true,
      description: "Attributes of the mesh to carry onto the points, blended by primuv: space-separated names, for example `uv color`. Float attributes only.",
    },
    corner: {
      type: "string",
      label: "From Corner",
      default: "",
      compileTime: true,
      description:
        "Attributes of the mesh to carry unblended, taken whole from the corner with the largest weight: for values that are numbers of things, such as `surface` (its w is the part index) or `joints`.",
    },
  },
  compile(context): CompiledNodeDescription {
    const { nodeId, inputs, parameters, parameterMaps } = readCompileInputs(context);
    const refuse = (message: string, suggestion?: string, code = CODE): CompiledNodeDescription => ({
      passes: [],
      diagnostics: [{ severity: "error", code, message: `Node "${nodeId}": ${message}`, nodeId, ...(suggestion === undefined ? {} : { suggestion }) }],
    });

    const input = inputs["points"];
    if (input === undefined) return { passes: [], diagnostics: [missingCompileResource(nodeId, 'input port "points"')] };
    const upstream = input.pointset;
    if (upstream === undefined) return refuse("the incoming edge carries no resolved pointset payload (producer predates T296?).", undefined, "node.points.edge");

    const topology = parseTopology(upstream.topology);
    if (topology === null || topology.kind !== "mesh") {
      return refuse(
        `Sprinkle scatters on triangles, and the incoming pointset claims ${topology === null ? `"${upstream.topology}"` : topology.kind === "points" ? "no topology (plain points)" : `${topology.kind} topology`}, not a mesh.`,
        "Wire a Mesh File In, or a chain behind one that keeps its triangles (a Point Kernel does; a Resample or a Topology node does not).",
      );
    }

    // §V288: a map this node cannot honour refuses BY NAME rather than reading the static.
    const unhonoured = Object.keys(parameterMaps).filter((key) => key !== "density").sort();
    if (unhonoured.length > 0) {
      return refuse(`${unhonoured.join(", ")} ${unhonoured.length === 1 ? "is" : "are"} in map mode, but a Sprinkle maps only "density".`, "Switch it back to Constant.", "node.parameter.map");
    }
    const mapped = resolveScalarMap(nodeId, parameterMaps["density"], upstream, "points", "Density");
    if ("refusal" in mapped) return mapped.refusal;

    const available = Object.keys(upstream.pairs).sort();
    const reference = upstream.pairs["rest"]?.type === "vec3f" ? "rest" : "position";
    const position = upstream.pairs[reference];
    if (position === undefined || position.type !== "vec3f") {
      return refuse(`the incoming position is ${position?.type ?? "missing"}, not vec3f.`);
    }
    const normalName = reference === "rest" && upstream.pairs["restNormal"]?.type === "vec3f" ? "restNormal" : "normal";
    const normal = upstream.pairs[normalName]?.type === "vec3f" ? upstream.pairs[normalName] : undefined;

    /* ── What is carried, and how ── */
    const own = new Set(OWN_ATTRIBUTES.map((attribute) => attribute.name));
    const wanted: Array<{ name: string; type: PointAttributeType; ref: PointsetAttributeRef; blend: boolean }> = [];
    for (const [list, blend, label] of [[names(parameters["blend"]), true, "Blend"], [names(parameters["corner"]), false, "From Corner"]] as const) {
      for (const name of list) {
        if (!IDENTIFIER.test(name)) return refuse(`${label} names "${name}", which is not an attribute name.`, undefined, CARRY);
        if (own.has(name)) {
          return refuse(`${label} names "${name}", which a Sprinkle publishes itself.`, "Leave it out: position and normal are always carried, and prim, primuv, id and seed are this node's.", CARRY);
        }
        if (wanted.some((entry) => entry.name === name)) return refuse(`"${name}" is named twice in Blend and From Corner; an attribute is carried one way.`, undefined, CARRY);
        const ref = upstream.pairs[name];
        if (ref === undefined) return refuse(`${label} names "${name}", which the incoming mesh does not carry.`, `It provides: ${available.join(", ")}.`);
        if (ref.type === undefined || !(POINT_ATTRIBUTE_TYPES as ReadonlyArray<string>).includes(ref.type)) {
          return refuse(`${label} names "${name}", which is ${ref.type === undefined ? "untyped" : `typed "${ref.type}"`}; the producer predates typed pairs.`);
        }
        const type = ref.type as PointAttributeType;
        if (blend && (type === "u32" || type === "vec4u")) {
          return refuse(`Blend names "${name}", which is ${type}: a blend of whole numbers is not one of them.`, "Name it in From Corner instead.", CARRY);
        }
        wanted.push({ name, type, ref, blend });
      }
    }

    const count = Math.round(readNumber(parameters, "count", 1024));
    if (count < 1 || count > MAX_POINT_COUNT) {
      return refuse(`Count is ${count}; a pointset holds 1 to ${MAX_POINT_COUNT} points.`, undefined, "node.points.capacity");
    }
    const seed = Math.max(0, Math.round(readNumber(parameters, "seed", 1))) >>> 0;

    const schema = sprinkleAttributes(wanted);
    /* No swap, and the READ half: the points are written on the frame the binding is made and
       stay where they are, so there is one half and it never changes places (the half a
       compacted kernel publishes, §V231). */
    const storage = packedPointStorage(nodeId, schema, count, "read", { swap: false });
    if (!storage.ok) return refuse(storage.errors.join(" "), undefined, "node.points.capacity");

    /* One binding per upstream BUFFER, whole, read by offset (T1076). */
    const groupsOf = () => {
      const groups: Array<{ readonly resourceId: string; readonly half: "read" | "write" }> = [];
      const source = (ref: PointsetAttributeRef): SprinkleSource => {
        let group = groups.findIndex((entry) => entry.resourceId === ref.buffer && entry.half === ref.half);
        if (group < 0) {
          groups.push({ resourceId: ref.buffer, half: ref.half });
          group = groups.length - 1;
        }
        return { group, word: ref.offset / 4, strideWords: ATTRIBUTE_STRIDES[(ref.type ?? "f32") as PointAttributeType] / 4 };
      };
      const bindings = (): BufferBindingDescriptor[] => groups.map((group, index) => ({ binding: `pk_${index}`, resourceId: group.resourceId, half: group.half }));
      return { groups, source, bindings };
    };

    const binding = groupsOf();
    const bindPosition = binding.source(position);
    const densityMap = mapped.map;
    const density =
      densityMap === undefined
        ? undefined
        : { ...binding.source(densityMap), component: densityMap.channel === undefined ? 0 : Math.max(0, ["x", "y", "z", "w"].indexOf(densityMap.channel)) };

    const sampling = groupsOf();
    const samplePosition = sampling.source(position);
    const sampleNormal = normal === undefined ? undefined : sampling.source(normal);
    const carried: SprinkleCarried[] = wanted.map((entry) => ({
      ...sampling.source(entry.ref),
      components: COMPONENT_COUNTS[entry.type],
      outWord: (storage.layout.byName.get(entry.name)?.offset ?? 0) / 4,
      blend: entry.blend,
    }));
    if (sampling.groups.length > MAX_SOURCE_BUFFERS) {
      return refuse(
        `the attributes it reads live in ${sampling.groups.length} buffers, and one pass can bind ${MAX_SOURCE_BUFFERS} beside its own.`,
        "Carry fewer attributes (Blend, From Corner), or the ones that come from fewer producers.",
        CARRY,
      );
    }
    const outWord = (name: string): number => (storage.layout.byName.get(name)?.offset ?? 0) / 4;

    /* Everything the binding is a function of that compile can see. A mesh re-fed into the
       same buffers at the same size is not among them: the design note's limit L3. */
    const stamp = stampOf(
      JSON.stringify([upstream.topology, upstream.capacity, count, seed, position, densityMap ?? null, wanted.map((entry) => [entry.name, entry.blend, entry.ref]), normal ?? null, storage.layout.bytes]),
    );
    const cumulativeId = scratchResourceId(nodeId, SPRINKLE_CUMULATIVE_KEY);
    const stateId = scratchResourceId(nodeId, SPRINKLE_STATE_KEY);
    const indices: BufferBindingDescriptor = { binding: "meshIndices", resourceId: topology.indexBuffer };
    const offsets = sprinkleOffsets(seed);

    const bind: DispatchPassDescriptor = {
      kind: "dispatch",
      id: `${nodeId}:sprinkle:bind:${density === undefined ? "area" : "density"}`,
      shader: sprinkleBindWgsl({ groups: binding.groups.length, position: bindPosition, ...(density === undefined ? {} : { density }) }),
      entryPoint: "main",
      // ONE workgroup: its lanes weigh the triangles, one lane sums them in order, on the frames the binding is stale (T2004b).
      workgroups: [1, 1, 1],
      buffers: [indices, { binding: "cumulative", resourceId: cumulativeId }, { binding: "state", resourceId: stateId }, ...binding.bindings()],
      // firstRun is written by the backend: 1 when a buffer this pass binds is new or cleared (T510).
      uniforms: { triangles: topology.triangles, stamp, firstRun: 0 },
      uniformBinding: "params",
      nodeId,
    };
    const sample: DispatchPassDescriptor = {
      kind: "dispatch",
      id: `${nodeId}:sprinkle:sample:${count}`,
      shader: sprinkleSampleWgsl({
        groups: sampling.groups.length,
        position: samplePosition,
        ...(sampleNormal === undefined ? {} : { normal: sampleNormal }),
        carried,
        out: { position: outWord("position"), normal: outWord("normal"), prim: outWord("prim"), primuv: outWord("primuv"), id: outWord("id"), seed: outWord("seed") },
      }),
      entryPoint: "main",
      workgroups: [Math.ceil(count / 64), 1, 1],
      buffers: [
        indices,
        { binding: "cumulative", resourceId: cumulativeId },
        { binding: "state", resourceId: stateId },
        // The WHOLE packed buffer: every region is written by offset (T1076).
        { binding: "out_points", resourceId: storage.resourceId, half: "read" as const },
        ...sampling.bindings(),
      ],
      uniforms: { count, offset0: offsets[0], offset1: offsets[1], offset2: offsets[2], seed },
      uniformBinding: "params",
      nodeId,
    };

    return {
      passes: [bind, sample],
      scratch: [
        { kind: "buffer", key: SPRINKLE_CUMULATIVE_KEY, stride: 4, capacity: topology.triangles },
        { kind: "buffer", key: SPRINKLE_STATE_KEY, stride: 4, capacity: STATE_WORDS },
        storage.scratch,
      ],
      pointsets: {
        out: {
          // Every pair is this node's own, and the points are plain points: no topology.
          pairs: storage.pairs,
          capacity: count,
        },
      },
    };
  },
};
