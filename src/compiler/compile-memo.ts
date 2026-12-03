import type { GraphDocument, GraphNode } from "../domain/types/graph.ts";
import type { NodeId } from "../domain/types/ids.ts";
import { keyReads } from "../domain/graph/parameter-dependencies.ts";
import { compileGraphRetaining } from "./compile.ts";
import type { CompileGraphResult } from "./compile.ts";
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
 * ## Bounded
 *
 * At most `capacity` compiles, the least recently used dropped first. The caller derives the
 * capacity from the document: one per state it means to switch between, plus the one on
 * screen.
 */
export interface CompileMemo {
  /** The compile of `request`: a held one when one says the same, otherwise compiled now and held. */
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

  return {
    compile(request) {
      const memoizable = isMemoizable(request);
      const known = memoizable ? find(request) : undefined;
      if (known !== undefined) {
        const { compiled, retained } = known.result;
        return { result: { compiled, retained: retained === null ? null : { ...retained, request } }, reused: true };
      }
      const result = compileGraphRetaining(request);
      if (memoizable) {
        held.push({ request, result });
        const most = capacity();
        while (held.length > most) held.shift();
      }
      return { result, reused: false };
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

/** JSON says the same: a document is JSON. Only asked of values that are not the same object. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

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
