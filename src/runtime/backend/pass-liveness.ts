/**
 * T2035b — WHICH DISPATCHES HAVE A READER THIS FRAME (the pull rule: what nothing reads does
 * not cook).
 *
 * A draw can be skipped by value (`DrawPassDescriptor.skip`, T1598b: an invisible Geometry, a
 * caster out of its light's reach). Everything that exists only to feed skipped draws is then
 * work nobody reads: the kernels, a simulation's steps and its swap, a scan, an instance
 * resolve, a build. This module answers, from the plan's own bindings and the frame's skip
 * set, which of those passes are HELD this frame. The plan, every pipeline and every binding
 * stay as they are, so a draw coming back costs nothing but the passes themselves.
 *
 * THE GRAPH. A node is a dispatch or a draw. A dispatch WRITES a buffer it binds as
 * `var<storage, read_write>` and READS every buffer it binds (a `read_write` binding counts
 * as both; a binding whose declaration cannot be found counts as both) and its indirect
 * workgroup counts. A draw reads the buffers it binds and its indirect arguments. An edge
 * runs from each writer of a buffer to each of its readers. Textures are not in the graph:
 * every pass that writes one (an effect, a draw) always runs, so a dispatch that reads a
 * texture needs nothing from here, and no dispatch writes one.
 *
 * WHAT IS LIVE. The roots are:
 *  - a draw that is not skipped this frame;
 *  - a dispatch from which NO draw can be reached, whatever is skipped. Its result leaves
 *    the plan some other way (an Analyze's reduction, a stream a device reads, an inference
 *    input), so it is observable by definition and runs every frame;
 *  - a dispatch the caller pins (a gate decides it, `registerPassGate`);
 *  - every writer of a buffer the caller names as observed from outside the plan (a
 *    readback, a preview's own draw of the points).
 * A pass is live when it is a root or writes a buffer a live pass reads, at any place in
 * the frame: a kernel that reads last frame's half of a pair keeps that pair's writer live.
 * Everything else is HELD. With no draw skipped every dispatch reaches a root, so nothing is
 * held and the frame is the one this module's absence would encode (the proof is the two
 * root rules: a dispatch either reaches a draw, which is then live, or it is a root).
 *
 * A SWAP is held with its writers: the swap of a buffer pair every one of whose writers is
 * held does not run, so the pair's halves keep their roles and the kernel resumes reading
 * the state it last wrote. A swap of anything a draw or an effect writes always runs.
 *
 * A BUILD (`DispatchPassDescriptor.build`) is one build per node: its passes are tied, live
 * together or held together.
 *
 * COST. Tables are built once per plan. A sweep is linear in passes plus edges, over typed
 * arrays this object owns, and the set of held ids is rebuilt only when a sweep's answer
 * differs from the one before it. The caller sweeps when an input MOVED (a skip, a gate, an
 * observer), never per frame (§V1047): a steady frame reads `held` and nothing else.
 */

import type { PassDescriptor, ResourceDescriptor } from "./plan.ts";

export interface PassLiveness {
  /** False: no pass of this plan can ever be held, so a sweep is never needed. */
  readonly prunable: boolean;
  /** The passes held as of the last sweep (dispatches and swaps), by pass id. */
  readonly held: ReadonlySet<string>;
  /** True when some writer of `resourceId` can be held: an outside reader of it matters. */
  holdable(resourceId: string): boolean;
  /**
   * Decides `held` for a frame. `skipped`: the draws not encoded. `pinned`: a dispatch that
   * runs whatever reads it. `observed`: buffers read from outside the plan. Returns true
   * when `held` changed.
   */
  sweep(skipped: ReadonlySet<string>, pinned: (passId: string) => boolean, observed: Iterable<string>): boolean;
  /** How many sweeps ran, and how many of them changed `held` (the tests' counters, §V1047). */
  readonly sweeps: number;
  readonly changes: number;
}

type Access = "read" | "write" | "both";

/** `var<storage, read>` and `var<storage, read_write>` declarations of a shader, by variable. */
function storageAccess(shader: string): Map<string, Access> {
  const found = new Map<string, Access>();
  const declaration = /var\s*<\s*storage\s*(?:,\s*(read_write|read|write)\s*)?>\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/g;
  for (let match = declaration.exec(shader); match !== null; match = declaration.exec(shader)) {
    const mode = match[1];
    found.set(match[2] as string, mode === "read_write" ? "both" : mode === "write" ? "write" : "read");
  }
  return found;
}

export function buildPassLiveness(
  passes: ReadonlyArray<PassDescriptor>,
  resources: ReadonlyArray<ResourceDescriptor>,
): PassLiveness {
  const count = passes.length;
  const DISPATCH = 1;
  const DRAW = 2;
  const SWAP = 3;
  const kind = new Uint8Array(count);
  const reads: Array<Set<string> | undefined> = new Array(count);
  const writersOf = new Map<string, number[]>();
  const accessMemo = new Map<string, Map<string, Access>>();
  const builds = new Map<string, number[]>();

  for (let index = 0; index < count; index += 1) {
    const pass = passes[index] as PassDescriptor;
    if (pass.kind === "swap") {
      kind[index] = SWAP;
      continue;
    }
    if (pass.kind !== "dispatch" && pass.kind !== "draw") continue;
    kind[index] = pass.kind === "dispatch" ? DISPATCH : DRAW;
    const read = new Set<string>();
    reads[index] = read;
    let access: Map<string, Access> | undefined;
    if (pass.kind === "dispatch") {
      access = accessMemo.get(pass.shader);
      if (access === undefined) {
        access = storageAccess(pass.shader);
        accessMemo.set(pass.shader, access);
      }
      if (!Array.isArray(pass.workgroups)) read.add((pass.workgroups as { indirect: string }).indirect);
      if (pass.build === true) {
        const owner = pass.nodeId ?? pass.id;
        const group = builds.get(owner);
        if (group === undefined) builds.set(owner, [index]);
        else group.push(index);
      }
    } else if (typeof pass.instances === "object") {
      read.add(pass.instances.indirect);
    }
    for (const binding of pass.buffers ?? []) {
      // A draw cannot write a buffer. A dispatch's undeclared binding is taken as both.
      const mode: Access = pass.kind === "draw" ? "read" : access?.get(binding.binding) ?? "both";
      if (mode !== "write") read.add(binding.resourceId);
      if (mode !== "read") {
        const writers = writersOf.get(binding.resourceId);
        if (writers === undefined) writersOf.set(binding.resourceId, [index]);
        else if (writers[writers.length - 1] !== index) writers.push(index);
      }
    }
  }

  // Reader → the writers of what it reads, as one flat table (CSR).
  const upstream: number[][] = new Array(count);
  for (let index = 0; index < count; index += 1) {
    const read = reads[index];
    if (read === undefined) continue;
    const from = new Set<number>();
    for (const resourceId of read) {
      for (const writer of writersOf.get(resourceId) ?? []) if (writer !== index) from.add(writer);
    }
    upstream[index] = [...from];
  }
  // A node's build passes are tied: each is upstream of the others.
  for (const group of builds.values()) {
    for (const member of group) {
      const list = (upstream[member] ??= []);
      for (const other of group) if (other !== member && !list.includes(other)) list.push(other);
    }
  }
  const offsets = new Int32Array(count + 1);
  for (let index = 0; index < count; index += 1) offsets[index + 1] = (offsets[index] as number) + (upstream[index]?.length ?? 0);
  const edges = new Int32Array(offsets[count] as number);
  for (let index = 0; index < count; index += 1) edges.set(upstream[index] ?? [], offsets[index] as number);

  const live = new Uint8Array(count);
  const stack = new Int32Array(count);
  /** Marks everything upstream of the passes already on the stack. */
  const flood = (top: number): void => {
    let size = top;
    while (size > 0) {
      size -= 1;
      const at = stack[size] as number;
      for (let edge = offsets[at] as number; edge < (offsets[at + 1] as number); edge += 1) {
        const writer = edges[edge] as number;
        if (live[writer] === 1) continue;
        live[writer] = 1;
        stack[size] = writer;
        size += 1;
      }
    }
  };

  // Which dispatches a draw can be reached from: the only ones that can ever be held.
  let top = 0;
  for (let index = 0; index < count; index += 1) {
    if (kind[index] !== DRAW) continue;
    live[index] = 1;
    stack[top] = index;
    top += 1;
  }
  flood(top);
  const feedsDraw = new Uint8Array(count);
  let prunable = false;
  for (let index = 0; index < count; index += 1) {
    if (kind[index] === DISPATCH && live[index] === 1) {
      feedsDraw[index] = 1;
      prunable = true;
    }
  }

  // A swap follows the writers of its resource, when they are all dispatches of a buffer pair.
  const pairs = new Set(resources.flatMap((resource) => (resource.kind === "bufferPair" ? [resource.id] : [])));
  const swapWriters: Array<Int32Array | undefined> = new Array(count);
  for (let index = 0; index < count; index += 1) {
    const pass = passes[index] as PassDescriptor;
    if (pass.kind !== "swap" || !pairs.has(pass.resourceId)) continue;
    const writers = writersOf.get(pass.resourceId);
    if (writers !== undefined && writers.every((writer) => feedsDraw[writer] === 1)) swapWriters[index] = Int32Array.from(writers);
  }

  const ids = passes.map((pass) => pass.id);
  const drawIndices = Int32Array.from(ids.flatMap((_, index) => (kind[index] === DRAW ? [index] : [])));
  const dispatchIndices = Int32Array.from(ids.flatMap((_, index) => (kind[index] === DISPATCH ? [index] : [])));
  const heldNow = new Uint8Array(count);
  const heldBefore = new Uint8Array(count);
  const held = new Set<string>();
  let sweeps = 0;
  let changes = 0;

  return {
    prunable,
    held,
    holdable(resourceId) {
      return writersOf.get(resourceId)?.some((writer) => feedsDraw[writer] === 1) === true;
    },
    sweep(skipped, pinned, observed) {
      sweeps += 1;
      live.fill(0);
      let size = 0;
      const root = (index: number): void => {
        if (live[index] === 1) return;
        live[index] = 1;
        stack[size] = index;
        size += 1;
      };
      for (let at = 0; at < drawIndices.length; at += 1) {
        const index = drawIndices[at] as number;
        if (!skipped.has(ids[index] as string)) root(index);
      }
      for (let at = 0; at < dispatchIndices.length; at += 1) {
        const index = dispatchIndices[at] as number;
        if (feedsDraw[index] === 0 || pinned(ids[index] as string)) root(index);
      }
      for (const resourceId of observed) {
        const writers = writersOf.get(resourceId);
        if (writers === undefined) continue;
        for (let at = 0; at < writers.length; at += 1) root(writers[at] as number);
      }
      flood(size);
      let changed = false;
      for (let index = 0; index < count; index += 1) {
        let now = 0;
        if (kind[index] === DISPATCH) now = live[index] === 1 ? 0 : 1;
        else if (kind[index] === SWAP) {
          const writers = swapWriters[index];
          if (writers !== undefined) {
            now = 1;
            for (let at = 0; at < writers.length; at += 1) {
              if (live[writers[at] as number] === 1) {
                now = 0;
                break;
              }
            }
          }
        }
        heldNow[index] = now;
        if (now !== heldBefore[index]) changed = true;
      }
      if (!changed) return false;
      changes += 1;
      heldBefore.set(heldNow);
      held.clear();
      for (let index = 0; index < count; index += 1) if (heldNow[index] === 1) held.add(ids[index] as string);
      return true;
    },
    get sweeps() {
      return sweeps;
    },
    get changes() {
      return changes;
    },
  };
}
