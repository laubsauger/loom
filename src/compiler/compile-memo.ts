import type { FlatGraph, GraphDocument, GraphNode } from "../domain/types/graph.ts";
import type { NodeId } from "../domain/types/ids.ts";
import { keyReads } from "../domain/graph/parameter-dependencies.ts";
import { effectiveParameterSchema } from "../domain/parameters/resolve.ts";
import { compileGraphRetaining } from "./compile.ts";
import type { CompileGraphResult } from "./compile.ts";
import { boundToRequest, rebaseOnValues, structuralParameterKeys } from "./frame-compile.ts";
import { appliesOf, notAMovedLiteral, sameData, sameSchema } from "./values-only.ts";
import type { ActiveSink, CompileRequest } from "./types.ts";

/**
 * T2008b — A COMPILE ALREADY MADE OF THIS DOCUMENT, FOUND BY WHAT THE DOCUMENT SAYS.
 *
 * A look switch in a show is a recall: it writes a bank's values and switches nodes on and
 * off, a structural revision, and the document it leaves is one the session has very likely
 * compiled before (the look shown ten minutes ago; or, after the warm-up, every look of the
 * set). The full compile of it cost 11-14 ms of the calling thread on the pom-pom show
 * (326 nodes, measured 2026-12-03), on every switch, to arrive at a plan it already had.
 *
 * `compileGraph` is pure, so a request whose inputs say what a held request's said compiles
 * to the held plan, byte for byte. This memo finds such a request and hands back the held
 * compile, bound to the new request (`retained.request`, so a frame compiler or a values-only
 * rebase over it sees the request it was asked for). Anything else is compiled and held.
 *
 * ## What "says the same" means
 *
 *  - The document: the same nodes and wires, each the same object or one whose content is
 *    the same (a recall writes new objects holding the values the look always had). The
 *    `revision` is a counter, not content; the `viewport` is where the canvas looks. A
 *    node's `unread` keys (below) may differ.
 *  - Every other input the SAME OBJECT, as `prepareFrameCompiler` asks of a base (T1254),
 *    except the sinks, which are compared by value (a scheduler hands a fresh array), and
 *    the catalogue (`components`), which a registry hands out as a fresh view per call:
 *    the memo is for ONE catalogue, and the caller makes a new one when it changes.
 *  - Frameless only, and no look sink: a request resolved at a frame carries that frame's
 *    values, and a look's orbit is view state read when the plan is made.
 *
 * `flattened`, when given, must be `flattenComponents` of the request's own `graph` (no
 * timeline override): it is a pure function of the document and the catalogue, so two
 * documents that say the same flatten to two flattenings that say the same.
 *
 * ## `unread`: what a bank and a cue list write about themselves
 *
 * A cue list's GO writes which cue is current and which stands by, and a bank's recall which
 * preset is current. Neither node has a port or a pass, and nothing in the compile reads
 * those keys — unless an expression names them (`op('cuelist_looks').par.current`). So a
 * document that differs from a held one only there compiles to the held plan, as long as no
 * expression of the held document reads such a key (checked once per held document; any
 * other difference in an expression is a difference in a node, which already misses).
 * `compile-memo.test.ts` holds that the compile does not read them.
 *
 * ## T2009b — the same structure with other values: REBASED
 *
 * A look recalled under another colourway (a bank that carries its values from look to
 * look) is a document no held compile says, though one says everything about it but some
 * values: the same nodes, wires and on-set, the same node fields, and on some nodes stored
 * numbers that moved. The full compile of it cost 20 ms on the pom-pom show (Fog to Voxels).
 * When the request's flattening differs from a held one's only that way (each moved value
 * a number, a boolean or a tuple of numbers, on a key no definition calls structural, under
 * the same schema, `values-only.ts`), the held compile is rebased onto it: the written
 * nodes and everything that reads them, by a wire, a reference or an expression, are
 * resolved and compiled again over the held plan, under the per-frame compile's verifier,
 * and nothing else is (`rebaseOnValues`, `exact`). The result is the cold compile's, byte
 * for byte, or the rebase refuses and the request is compiled in full. Only the first held
 * compile of the same structure is asked, the most recently used.
 *
 * ## Bounded
 *
 * At most `capacity` compiles, the least recently used dropped first; a rebased compile drops
 * the one it was rebased from first, so a full memo keeps every structure it holds. The
 * caller derives the capacity from the document: one per state it means to switch between,
 * plus the one on screen.
 */
export interface CompileMemo {
  /** The compile of `request`: a held one when one says the same, a held one rebased onto its values, otherwise compiled now; held. */
  compile(request: CompileRequest): MemoCompile;
  /** How many compiles are held. */
  readonly size: number;
  /** Lets every held compile go. */
  clear(): void;
}

export interface MemoCompile {
  readonly result: CompileGraphResult;
  /** True when no compile ran: a held one said the same. */
  readonly reused: boolean;
  /** T2009b: true when a held compile of the same structure was rebased onto this request's values. */
  readonly rebased: boolean;
}

export interface CompileMemoOptions {
  /** The most compiles held at once; a function is read at each insert (a warm-up learns how many states there are). */
  readonly capacity: number | (() => number);
  /** By node type: keys the compile does not read (what a bank or a cue list writes about itself). */
  readonly unread?: Readonly<Record<string, readonly string[]>>;
}

interface Held {
  readonly request: CompileRequest;
  readonly result: CompileGraphResult;
  /** By node name: the `unread` keys some expression of this document reads (computed when first asked). */
  readKeys?: ReadonlyMap<string, ReadonlySet<string>>;
}

export function createCompileMemo(options: CompileMemoOptions): CompileMemo {
  const capacity = (): number => Math.max(1, Math.floor(typeof options.capacity === "function" ? options.capacity() : options.capacity));
  const unread = options.unread ?? {};
  /** Least recently used first. */
  const held: Held[] = [];

  const find = (request: CompileRequest): Held | undefined => {
    for (let index = held.length - 1; index >= 0; index -= 1) {
      const entry = held[index]!;
      if (!sameInputs(entry.request, request)) continue;
      if (!sameDocument(entry, request.graph, unread)) continue;
      held.splice(index, 1);
      held.push(entry);
      return entry;
    }
    return undefined;
  };

  /**
   * Holds `entry`, dropping the least recently used beyond the capacity; but a compile rebased
   * from a held one drops that one first, so a full memo keeps every structure it holds (a
   * switch back to the values it had is a rebase, never a full compile).
   */
  const hold = (entry: Held, base?: Held): void => {
    held.push(entry);
    const most = capacity();
    if (held.length > most && base !== undefined) {
      const at = held.indexOf(base);
      if (at >= 0) held.splice(at, 1);
    }
    while (held.length > most) held.shift();
  };

  /** T2009b: the first held compile of the request's structure, rebased onto its values; undefined when there is none or it refuses. */
  const rebase = (request: CompileRequest): { readonly result: CompileGraphResult; readonly base: Held } | undefined => {
    if (request.flattened === undefined) return undefined;
    for (let index = held.length - 1; index >= 0; index -= 1) {
      const entry = held[index]!;
      if (entry.result.retained === null || !entry.result.compiled.ok || entry.request.flattened === undefined) continue;
      if (!sameInputs(entry.request, request)) continue;
      const written = valuesWritten(entry, request, unread);
      if (written === null) continue;
      // One catalogue per memo (the module comment): the held request's view is that catalogue.
      const catalogue = entry.request.components;
      const rebased = rebaseOnValues(entry.result, catalogue === undefined ? request : { ...request, components: catalogue }, written, { exact: true });
      if (typeof rebased === "string" || rebased.retained === null) return undefined;
      return { result: boundToRequest(rebased, request), base: entry };
    }
    return undefined;
  };

  return {
    compile(request) {
      const memoizable = isMemoizable(request);
      const known = memoizable ? find(request) : undefined;
      if (known !== undefined) {
        return { result: boundToRequest(known.result, request), reused: true, rebased: false };
      }
      const rebased = memoizable ? rebase(request) : undefined;
      const result = rebased?.result ?? compileGraphRetaining(request);
      // A rebase moves values, never an expression: what the base's expressions read, this one's read.
      if (memoizable) hold({ request, result, ...(rebased?.base.readKeys === undefined ? {} : { readKeys: rebased.base.readKeys }) }, rebased?.base);
      return { result, reused: false, rebased: rebased !== undefined };
    },
    get size() {
      return held.length;
    },
    clear() {
      held.length = 0;
    },
  };
}

/**
 * Frameless, and no LOOK sink: a look's clone is drawn through an orbit read when the plan is
 * compiled and at each frame (§T1732b), view state a held plan would carry from its moment.
 */
function isMemoizable(request: CompileRequest): boolean {
  return request.resolution?.frame === undefined && !(request.sinks ?? []).some((sink) => sink.kind === "look" || sink.orbit !== undefined);
}

function sameSinks(a: ReadonlyArray<ActiveSink> | undefined, b: ReadonlyArray<ActiveSink> | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  return a.every((sink, index) => {
    const other = b[index]!;
    return sink.nodeId === other.nodeId && sink.portId === other.portId && sink.kind === other.kind;
  });
}

/** Every input but the document: the same objects (see the module comment for the two exceptions). */
function sameInputs(a: CompileRequest, b: CompileRequest): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as Array<keyof CompileRequest>);
  for (const key of keys) {
    if (key === "graph") continue;
    if (key === "components" || key === "flattened") {
      if ((a[key] === undefined) !== (b[key] === undefined)) return false;
      continue;
    }
    if (key === "sinks") {
      if (!sameSinks(a.sinks, b.sinks)) return false;
      continue;
    }
    if (key === "resolution") {
      const left = (a.resolution ?? {}) as Readonly<Record<string, unknown>>;
      const right = (b.resolution ?? {}) as Readonly<Record<string, unknown>>;
      for (const field of new Set([...Object.keys(left), ...Object.keys(right)])) {
        if (left[field] !== right[field]) return false;
      }
      continue;
    }
    if (a[key] !== b[key]) return false;
  }
  return true;
}

/** JSON says the same: a document is JSON (`sameData`: asked without serialising, T2009b). */
const sameJson = sameData;

/** Whether `next` says what the held document says, `unread` keys aside where nothing reads them. */
function sameDocument(entry: Held, next: GraphDocument, unread: Readonly<Record<string, readonly string[]>>): boolean {
  const before = entry.request.graph;
  if (before === next) return true;
  for (const field of new Set([...Object.keys(before), ...Object.keys(next)]) as Set<keyof GraphDocument>) {
    if (field === "revision" || field === "viewport" || field === "nodes") continue;
    if (field === "edges") {
      if (!sameRecord(before.edges, next.edges, sameJson)) return false;
      continue;
    }
    if (!sameJson(before[field], next[field])) return false;
  }
  return sameRecord(before.nodes, next.nodes, (a, b) => sameNode(entry, a as GraphNode, b as GraphNode, unread));
}

function sameRecord<T>(a: Readonly<Record<string, T>>, b: Readonly<Record<string, T>>, same: (a: T, b: T) => boolean): boolean {
  if (a === b) return true;
  const ids = Object.keys(b);
  if (ids.length !== Object.keys(a).length) return false;
  for (const id of ids) {
    const left = a[id];
    const right = b[id];
    if (left === right) continue;
    if (left === undefined || right === undefined || !same(left, right)) return false;
  }
  return true;
}

function sameNode(entry: Held, a: GraphNode, b: GraphNode, unread: Readonly<Record<string, readonly string[]>>): boolean {
  for (const field of new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof GraphNode>) {
    if (field === "parameters") continue;
    if (!sameJson(a[field], b[field])) return false;
  }
  const skip = unread[b.type];
  for (const key of new Set([...Object.keys(a.parameters), ...Object.keys(b.parameters)])) {
    const left = a.parameters[key];
    const right = b.parameters[key];
    if (left === right || sameJson(left, right)) continue;
    if (skip === undefined || !skip.includes(key) || readKeysOf(entry, unread).get(b.label ?? b.id)?.has(key) === true) return false;
  }
  return true;
}

/**
 * T2009b — the flattened nodes whose stored VALUES are all that differ between the held
 * request and `request`, or null when anything else differs: a document field, a wire, a
 * node or a node field, a stored key, or a value that is not a moved literal (a string, a
 * mode, a binding, a record), sits on a structural key, or changes the node's schema or
 * which of its parameters apply. A node that differs only in an `unread` key nothing reads
 * is written too (the rebase re-resolves it, and it compiles nothing).
 *
 * The document is asked first, as `sameDocument` asks it, so a look with another on-set
 * fails at its first switched node; then the flattening, which is what compiles (a component
 * instance's values arrive on its internals there).
 */
function valuesWritten(entry: Held, request: CompileRequest, unread: Readonly<Record<string, readonly string[]>>): NodeId[] | null {
  const before = entry.request.graph;
  const next = request.graph;
  if (before !== next) {
    for (const field of new Set([...Object.keys(before), ...Object.keys(next)]) as Set<keyof GraphDocument>) {
      if (field === "revision" || field === "viewport" || field === "nodes") continue;
      if (field === "edges") {
        if (!sameRecord(before.edges, next.edges, sameJson)) return null;
        continue;
      }
      if (!sameJson(before[field], next[field])) return null;
    }
    if (!sameRecord(before.nodes, next.nodes, (a, b) => movedValuesOf(entry, a as GraphNode, b as GraphNode, unread) !== null)) return null;
  }
  const was = (entry.request.flattened as { readonly graph: FlatGraph }).graph;
  const now = (request.flattened as { readonly graph: FlatGraph }).graph;
  if (!sameRecord(was.edges, now.edges, sameJson)) return null;
  const ids = Object.keys(now.nodes) as NodeId[];
  if (ids.length !== Object.keys(was.nodes).length) return null;
  const written: NodeId[] = [];
  for (const id of ids) {
    const a = was.nodes[id];
    const b = now.nodes[id];
    if (a === undefined || b === undefined) return null;
    if (a === b) continue;
    const differences = movedValuesOf(entry, a, b, unread);
    if (differences === null) return null;
    const moved = differences.keys;
    if (moved.length > 0) {
      const definition = request.registry.get(b.type);
      if (definition === undefined || typeof definition.requires === "function") return null;
      const schema = effectiveParameterSchema(definition, b.parameters);
      if (!sameSchema(schema, effectiveParameterSchema(definition, a.parameters))) return null;
      const structural = structuralParameterKeys(definition, b.parameters);
      if (moved.some((key) => structural.has(key.split(".")[0] as string))) return null;
      if (appliesOf(a, definition, schema) !== appliesOf(b, definition, schema)) return null;
    } else if (!differences.unread) continue;
    written.push(id);
  }
  return written.sort();
}

/**
 * The keys whose stored value moved as a literal between two nodes otherwise the same, and
 * whether an `unread` key nothing reads moved too (it is not among the keys); or null when
 * the nodes differ in anything else.
 */
function movedValuesOf(
  entry: Held,
  a: GraphNode,
  b: GraphNode,
  unread: Readonly<Record<string, readonly string[]>>,
): { readonly keys: readonly string[]; readonly unread: boolean } | null {
  for (const field of new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof GraphNode>) {
    if (field === "parameters") continue;
    if (!sameJson(a[field], b[field])) return null;
  }
  const keys = Object.keys(b.parameters);
  if (keys.length !== Object.keys(a.parameters).length) return null;
  const skip = unread[b.type];
  const moved: string[] = [];
  let quiet = false;
  for (const key of keys) {
    if (!(key in a.parameters)) return null;
    const left = a.parameters[key];
    const right = b.parameters[key];
    if (left === right || sameJson(left, right)) continue;
    if (skip !== undefined && skip.includes(key) && readKeysOf(entry, unread).get(b.label ?? b.id)?.has(key) !== true) {
      quiet = true;
      continue;
    }
    if (notAMovedLiteral(left, right, sameJson) !== null) return null;
    moved.push(key);
  }
  return { keys: moved, unread: quiet };
}

/** By node name, the `unread` keys an expression of the held document reads. */
function readKeysOf(entry: Held, unread: Readonly<Record<string, readonly string[]>>): ReadonlyMap<string, ReadonlySet<string>> {
  if (entry.readKeys !== undefined) return entry.readKeys;
  const names = new Set<string>();
  for (const node of Object.values(entry.request.graph.nodes)) {
    if (unread[node.type] !== undefined) names.add(node.label ?? (node.id as NodeId));
  }
  const reads = new Map<string, Set<string>>();
  if (names.size > 0) {
    for (const node of Object.values(entry.request.graph.nodes)) {
      for (const read of keyReads(node.parameters)) {
        if (read.kind !== "parameter" || read.node === null || !names.has(read.node)) continue;
        const keys = reads.get(read.node) ?? new Set<string>();
        keys.add(read.key);
        reads.set(read.node, keys);
      }
    }
  }
  entry.readKeys = reads;
  return reads;
}
