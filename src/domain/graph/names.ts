import type { GraphDocument, GraphNode } from "../types/graph.ts";
import type { NodeId } from "../types/ids.ts";
import { isParameterSlot } from "../parameters/slots.ts";
import { sourceReferenceTokens, sourceReferencesOf } from "./source-references.ts";
import { PRESET_SCOPE_KEY, parsePresetBank, presetScopeName, serializePresetBank, type Preset, type PresetValues } from "../presets/bank.ts";
import { PAGE_TARGET, PRESET_MORPHS_KEY, isPresetsNode } from "../presets/bank-view.ts";
import { isComponentNodeType } from "../components/component-type.ts";
import { parseMorphRecords, serializeMorphRecords, type MorphRecord } from "../presets/morph.ts";
import { CUE_LIST_NODE_TYPE, parseCueList, serializeCueList } from "../presets/cue-list.ts";
import type { StoredParameter } from "../types/parameters.ts";
import { parsePanelBoard, serializePanelBoard } from "../../nodes/definitions/controls.ts";
import { kindOfType, roleFromText, withKind } from "./node-kinds.ts";
import { renamedPathHead } from "../components/addressing.ts";

/**
 * Node names as identifiers (T221/T222, §V127-§V129).
 *
 * TD's `op('noise1')` only resolves because a name is unique within its network. Our
 * `label` used to be a decoration; these functions make it the NAME: unique per graph,
 * auto-numbered on create (`noise1`, `noise2`), auto-suffixed on a rename collision
 * rather than rejected — the user's intent is the word, the number is bookkeeping
 * (§V129). A node without a label (legacy documents) simply is not addressable by name
 * until it is renamed; nothing breaks, nothing is retro-named.
 *
 * §V128 lives in `rewriteNodeNameReferences`: a rename must rewrite every reference
 * naming that node IN THE SAME PATCH, or renaming silently breaks the reference. The
 * reference syntax (`op('name')`) enters the expression grammar later — but the strings
 * it will live in are stored TODAY (expression binding sources, §V71), so the rewrite
 * is defined now and rename is graph-wide from day one, never a node-local field edit.
 */

/** The node's name, when it has one. Only labels compete for uniqueness. */
export function nodeName(node: GraphNode): string | undefined {
  return node.label;
}

/*
 * T1593b: what a new node is numbered under is its KIND (`kindOfType`, `node-kinds.ts`),
 * which is this base for most types and a declared short word for the long ones
 * (`pointKernel` names `kernel1`). `nameBaseFor` moved there with it and is the fallback
 * for a type the kind table does not hold.
 */
export { nameBaseFor } from "./node-kinds.ts";

/** name → node id, for every named node. Later duplicates (legacy documents) lose. */
export function nodeNames(graph: GraphDocument): Map<string, NodeId> {
  const names = new Map<string, NodeId>();
  for (const nodeId of Object.keys(graph.nodes).sort()) {
    const label = graph.nodes[nodeId]?.label;
    if (label !== undefined && !names.has(label)) names.set(label, nodeId);
  }
  return names;
}

/**
 * T2008b: the names of a FROZEN node record (every document the store hands out), built once
 * per record. A look recall asks a name per target, and built the whole table every time
 * (2.5 ms of a recall on the pom-pom show, 2026-12-03). A record that is not frozen (an
 * immer draft, a test literal) may still change, so it is read afresh.
 */
const NAMES_OF_FROZEN = new WeakMap<GraphDocument["nodes"], Map<string, NodeId>>();

export function nodeByName(graph: GraphDocument, name: string): NodeId | undefined {
  if (!Object.isFrozen(graph.nodes)) return nodeNames(graph).get(name);
  let names = NAMES_OF_FROZEN.get(graph.nodes);
  if (names === undefined) {
    names = nodeNames(graph);
    NAMES_OF_FROZEN.set(graph.nodes, names);
  }
  return names.get(name);
}

/**
 * A free name for a NEW node: always numbered, TD-style (`noise1` even when alone), so
 * creation order reads off the canvas and a bare `noise` stays available as a deliberate
 * rename rather than an accident of being first.
 */
export function uniqueNodeName(graph: GraphDocument, base: string): string {
  const taken = new Set(nodeNames(graph).keys());
  for (let ordinal = 1; ; ordinal += 1) {
    const candidate = `${base}${ordinal}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * The name a RENAME resolves to (§V129): the requested name itself when free, else the
 * word with the next free number appended. `excludeNodeId` is the node being renamed —
 * renaming a node to the name it already has is a no-op, not a collision with itself.
 */
export function resolveRename(graph: GraphDocument, requested: string, excludeNodeId: NodeId): string {
  const taken = nodeNames(graph);
  const holder = taken.get(requested);
  if (holder === undefined || holder === excludeNodeId) return requested;
  for (let ordinal = 2; ; ordinal += 1) {
    const candidate = `${requested}${ordinal}`;
    const candidateHolder = taken.get(candidate);
    if (candidateHolder === undefined || candidateHolder === excludeNodeId) return candidate;
  }
}

/** Matches every `op('…')` / `op("…")`, quote and name captured. */
const OP_REFERENCE = /op\(\s*(['"])([^'"]*)\1\s*\)/g;

/**
 * What a rename makes of one written reference: `name` itself, or (VN35) a path whose first
 * name is `name` when `paths` is on. Undefined when the reference is not to the node.
 */
function renamedReference(written: string, name: string, rename: string, paths: boolean): string | undefined {
  if (written === name) return rename;
  return paths ? renamedPathHead(written, name, rename) : undefined;
}

/**
 * §V128: rewrites every stored reference to `oldName` into one to `newName`, across the
 * whole graph, in place on the (draft) document. References live in expression binding
 * sources; the count returned is how many SOURCES changed — the caller reports it so a
 * rename that silently touched twelve expressions is visible in the patch result.
 */
export function rewriteNodeNameReferences(
  graph: GraphDocument,
  oldName: string,
  newName: string,
  options: RewriteOptions = {},
): number {
  if (oldName === newName) return 0;
  const paths = options.paths ?? true;
  let rewritten = 0;
  for (const nodeId of options.only ?? Object.keys(graph.nodes).sort()) {
    const node = graph.nodes[nodeId];
    if (node === undefined) continue;
    for (const clause of REFERENCE_CLAUSES) rewritten += clause(node, oldName, newName, paths);
  }
  return rewritten;
}

export interface RewriteOptions {
  /**
   * VN35: also move a PATH whose first name is the renamed node (`old/inner` → `new/inner`).
   * On for every rename an author makes. B41's uniquing in the flattener turns it off: it
   * renames a COPY's labels so bare names stay inside their instance, while a path is read
   * in the names the author wrote, which that renumbering does not change.
   */
  readonly paths?: boolean;
  /**
   * T2041b: walk these nodes only, in this order. For a caller that renames MANY names of
   * one graph and already knows which nodes can hold each (`mentionsOf` below): the
   * flattener, which renames every label of an instance's copy, once per colliding name.
   * A node left out is a node the caller says holds no reference to `oldName`.
   */
  readonly only?: readonly NodeId[];
}

/** A run of the characters a `kind_role` name is made of, with the backslash of an escape in front of it kept. */
const WORD = /\\?[A-Za-z0-9_]+/g;
const WORDS_OF = new WeakMap<GraphNode["parameters"], ReadonlySet<string>>();

/** True when `name` is made only of the characters `mentionsOf` splits on, so its index can be trusted for it. */
export function isIndexableName(name: string): boolean {
  return /^[A-Za-z0-9_]+$/.test(name);
}

/**
 * T2041b — EVERY WORD A NODE'S PARAMETERS HOLD, so a caller can ask "could this node hold a
 * reference to `name`?" without running the clause list over it.
 *
 * It is a SUPERSET by construction and never a parse: every reference kind above stores
 * the name it means as text inside `node.parameters` (an `op('name')`, a list token, a
 * `name.key` target, a JSON key of a bank), bounded by characters a name cannot hold. So a
 * node whose parameters do not hold the word cannot hold the reference, whatever kind is
 * added to the clause list later. Text nested in a string is escaped by `JSON.stringify`,
 * which puts a letter straight in front of a name (`\n` before the second line of a
 * target list): the word is indexed with and without what follows the backslash.
 * Only for a name `isIndexableName` accepts; any other name walks every node.
 *
 * Kept per frozen `parameters` object: a component definition's nodes are the same objects
 * for every instance and every flattening, so the text of a large definition is read once.
 */
export function mentionsOf(parameters: GraphNode["parameters"]): ReadonlySet<string> {
  // Only a frozen object is remembered (as `nodeByName` above): a draft is written in place.
  const frozen = Object.isFrozen(parameters);
  const known = frozen ? WORDS_OF.get(parameters) : undefined;
  if (known !== undefined) return known;
  const words = new Set<string>();
  for (const match of JSON.stringify(parameters).match(WORD) ?? []) {
    if (match.charCodeAt(0) !== 92) {
      words.add(match);
      continue;
    }
    // `\n`, `\t`, … then the name; `\u0007` then the name; or a real backslash then the name.
    words.add(match.slice(1));
    words.add(match.slice(2));
    if (match.charCodeAt(1) === 117 && match.length > 6) words.add(match.slice(6));
  }
  if (frozen) WORDS_OF.set(parameters, words);
  return words;
}

/**
 * How many stored references name `name` — what a CLEAR of the label would strand.
 *
 * B88: this used to scan expressions ALONE while the rewrite above handled four kinds,
 * so clearing a label reported zero stranded references while driven, source and list
 * references all pointed at the vanished name. Count and rewrite now share ONE clause
 * list, and each clause is a single walker asked either question — so a fifth reference
 * kind cannot teach the rename and forget the count, which is §V316's clause-per-kind
 * applied to the PAIR rather than to each copy.
 */
export function countNodeNameReferences(graph: GraphDocument, name: string): number {
  let count = 0;
  for (const nodeId of Object.keys(graph.nodes).sort()) {
    const node = graph.nodes[nodeId];
    if (node === undefined) continue;
    for (const clause of REFERENCE_CLAUSES) count += clause(node, name, null, true);
  }
  return count;
}

/*
 * §V128 says "every stored reference", and §V316 says an invariant stated over a
 * CATEGORY but implemented over one MEMBER narrows silently — which is exactly what
 * happened here twice (B40: rename scanned only expressions; B88: the COUNT still did,
 * years of clauses later). One clause PER REFERENCE KIND, and one FUNCTION per clause
 * answering both questions — `rename === null` counts, a string rewrites — so the two
 * surfaces cannot drift apart again: they are the same walk.
 */
type ReferenceClause = (node: GraphNode, name: string, rename: string | null, paths: boolean) => number;

/** Kind 1: `op('name')` inside expression payloads (the original clause), and `op('name/inner')` (VN35). */
const expressionClause: ReferenceClause = (node, name, rename, paths) => {
  let touched = 0;
  for (const key of Object.keys(node.parameters).sort()) {
    const stored = node.parameters[key];
    if (stored === undefined || !isParameterSlot(stored)) continue;
    const binding = stored.bindings.expression;
    if (binding?.kind !== "expression") continue;
    let hit = false;
    const source = binding.source.replace(OP_REFERENCE, (match, quote: string, written: string) => {
      const moved = renamedReference(written, name, rename ?? name, paths);
      if (moved === undefined) return match;
      hit = true;
      return `op(${quote}${moved}${quote})`;
    });
    if (!hit) continue;
    if (rename !== null) {
      node.parameters[key] = {
        ...stored,
        bindings: { ...stored.bindings, expression: { kind: "expression", source } },
      };
    }
    touched += 1;
  }
  return touched;
};

/** Kind 2 (B40): `driven` channels — `name` or `name:channel`, the part before the colon. */
const drivenChannelClause: ReferenceClause = (node, name, rename) => {
  let touched = 0;
  for (const key of Object.keys(node.parameters).sort()) {
    const stored = node.parameters[key];
    if (stored === undefined || !isParameterSlot(stored)) continue;
    const binding = stored.bindings.driven;
    if (binding?.kind !== "driven") continue;
    const colon = binding.channel.indexOf(":");
    const head = colon < 0 ? binding.channel : binding.channel.slice(0, colon);
    if (head !== name) continue;
    if (rename !== null) {
      const channel = colon < 0 ? rename : `${rename}${binding.channel.slice(colon)}`;
      node.parameters[key] = {
        ...stored,
        bindings: { ...stored.bindings, driven: { kind: "driven", channel } },
      };
    }
    touched += 1;
  }
  return touched;
};

/**
 * Kind 3 (T350) and kind 4 (T447): source-reference parameters holding a bare name, or
 * a LIST of names. The list clause is token-wise — only whole names matching the target
 * move, separators and order preserved — because list order is draw/light order and a
 * rename must not reshuffle the scene.
 */
const sourceReferenceClause: ReferenceClause = (node, name, rename, paths) => {
  let touched = 0;
  for (const spec of sourceReferencesOf(node.type)) {
    const stored = node.parameters[spec.parameter];
    if (typeof stored !== "string") continue;
    if (spec.list === true) {
      const tokens = sourceReferenceTokens(spec, node.parameters);
      if (!tokens.some((token) => renamedReference(token, name, name, paths) !== undefined)) continue;
      if (rename !== null) {
        node.parameters[spec.parameter] = stored
          .split(/([\s,]+)/)
          .map((piece) => renamedReference(piece, name, rename, paths) ?? piece)
          .join("");
      }
      touched += 1;
    } else {
      const moved = renamedReference(stored.trim(), name, rename ?? name, paths);
      if (moved === undefined) continue;
      if (rename !== null) node.parameters[spec.parameter] = moved;
      touched += 1;
    }
  }
  return touched;
};

/** A record keyed by node name with `name` renamed, key order kept. */
function renamedKey<T>(record: Readonly<Record<string, T>>, name: string, rename: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key === name ? rename : key, value]));
}

/**
 * Kind 5 (T1496b, §V320): a PRESET BANK names its targets by node name, in two places —
 * `targets` (`glow` or `glow.radius`, token-wise like kind 4; only the part before the
 * first dot is a name) and the bank's JSON, whose `values` and `on` records are keyed by
 * node name and whose `recalls` name other banks. T1959b: and a third, its `scope`, the
 * bank it is a mode of. The slots a preset holds are stored
 * references too (ruling 2 keeps expressions whole), so kinds 1 and 2 run over each of
 * them as they would over a node's own parameters. Without this, pasting a bank beside
 * its targets makes the copy recall into the ORIGINALS — §V320's first-wins misbind.
 *
 * `select` and `current` hold PRESET names, not node names, and are deliberately left
 * alone: a node rename must not touch a preset that happens to share its spelling.
 *
 * T1497b: the bank's MORPH RECORDS are the same kind of reference — `from` and `to` are
 * keyed by node name and hold stored slots — so they move with the rename too. Left
 * behind, a fade in flight would lose its node the moment it was renamed (the name
 * resolves to nothing, so the key simply cuts), and a pasted bank would fade the ORIGINALS.
 *
 * T1505b: a look's INSTANCE holds its own records (`presetMorphs`), keyed by `parent` — not
 * a node name, so the key never moves — but their slots are stored references like any
 * other, and an expression in one names root nodes. Kinds 1 and 2 run over them.
 */
const presetBankClause: ReferenceClause = (node, name, rename, paths) => {
  const instance = isComponentNodeType(node.type);
  // `parent` on an instance's records is the reserved word, never a root node's name.
  if ((!isPresetsNode(node) && !instance) || (instance && name === PAGE_TARGET)) return 0;
  let touched = 0;

  /** One name-keyed record of stored slots: kinds 1 and 2 over each slot, then the key itself. */
  const walkValues = (values: PresetValues): { values: PresetValues; hits: number } => {
    let hits = 0;
    const walked: Record<string, Record<string, StoredParameter>> = {};
    for (const [nodeName, record] of Object.entries(values)) {
      const standIn: GraphNode = { id: node.id, type: "", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: { ...record } };
      hits += expressionClause(standIn, name, rename, paths) + drivenChannelClause(standIn, name, rename, paths);
      walked[nodeName] = standIn.parameters;
    }
    if (name in walked) hits += 1;
    return { values: rename === null ? walked : renamedKey(walked, name, rename), hits };
  };

  const morphsKey = instance ? PRESET_MORPHS_KEY : "morphs";
  const records = parseMorphRecords(node.parameters[morphsKey]);
  if (records.length > 0) {
    let recordHits = 0;
    const renamed = records.map((record): MorphRecord => {
      const from = walkValues(record.from);
      const to = walkValues(record.to);
      recordHits += from.hits + to.hits;
      return { ...record, from: from.values, to: to.values };
    });
    if (recordHits > 0) {
      if (rename !== null) node.parameters[morphsKey] = serializeMorphRecords(renamed);
      touched += 1;
    }
  }
  if (instance) return touched;

  const targets = node.parameters["targets"];
  if (typeof targets === "string") {
    let hit = false;
    const pieces = targets.split(/([\s,]+)/).map((piece) => {
      const dot = piece.indexOf(".");
      const head = dot < 0 ? piece : piece.slice(0, dot);
      if (head !== name) return piece;
      hit = true;
      return rename === null ? piece : `${rename}${piece.slice(head.length)}`;
    });
    if (hit) {
      if (rename !== null) node.parameters["targets"] = pieces.join("");
      touched += 1;
    }
  }

  // T1959b: a bank's Scope names the bank it is a mode of — one whole name.
  if (typeof node.parameters[PRESET_SCOPE_KEY] === "string" && presetScopeName(node.parameters) === name) {
    if (rename !== null) node.parameters[PRESET_SCOPE_KEY] = rename;
    touched += 1;
  }

  const parsed = parsePresetBank(node.parameters["presets"]);
  if (!parsed.ok) return touched;
  let bankTouched = 0;
  const presets = parsed.bank.presets.map((preset): Preset => {
    const walked = walkValues(preset.values);
    bankTouched += walked.hits;
    let next: Preset = { ...preset, values: walked.values };
    if (preset.on !== undefined && name in preset.on) {
      bankTouched += 1;
      if (rename !== null) next = { ...next, on: renamedKey(preset.on, name, rename) };
    }
    if (preset.recalls?.some((recall) => recall.bank === name) === true) {
      bankTouched += 1;
      if (rename !== null) {
        next = { ...next, recalls: preset.recalls.map((recall) => (recall.bank === name ? { ...recall, bank: rename } : recall)) };
      }
    }
    return next;
  });
  if (bankTouched > 0) {
    if (rename !== null) node.parameters["presets"] = serializePresetBank({ version: 1, presets });
    touched += 1;
  }
  return touched;
};

/**
 * Kind 6 (T1516b, §V320): a PANEL BOARD places its members by node name. Without this a
 * renamed widget would fall off its stored rect and flow to the first free spot, and a
 * pasted Panel + widgets whose names collided would place the copies by the ORIGINALS'
 * names — matching nothing wired into the copy, so the arrangement silently lost. Only
 * member names move; labels are free text and keep their spelling.
 */
const panelBoardClause: ReferenceClause = (node, name, rename) => {
  if (node.type !== "panel" || typeof node.parameters["board"] !== "string") return 0;
  const board = parsePanelBoard(node.parameters["board"]);
  if (!board.items.some((item) => "member" in item && item.member === name)) return 0;
  if (rename !== null) {
    const items = board.items.map((item) => ("member" in item && item.member === name ? { ...item, member: rename } : item));
    node.parameters["board"] = serializePanelBoard({ ...board, items });
  }
  return 1;
};

/**
 * Kind 7 (T1500b, §V320): a CUE LIST names each cue's BANK by node name. Left behind, a
 * renamed bank's cues would be refused as naming no node, and a cue list pasted beside its
 * banks would fire the ORIGINALS' presets — §V320's first-wins misbind, on stage. Only
 * `bank` moves: a cue's own name, its `preset`, and the list's `current` / `standby` are
 * not node names, and a node rename must not touch a cue that happens to share a spelling.
 */
const cueListClause: ReferenceClause = (node, name, rename) => {
  if (node.type !== CUE_LIST_NODE_TYPE) return 0;
  const parsed = parseCueList(node.parameters["cues"]);
  if (!parsed.ok || !parsed.list.cues.some((cue) => cue.bank === name)) return 0;
  if (rename !== null) {
    const cues = parsed.list.cues.map((cue) => (cue.bank === name ? { ...cue, bank: rename } : cue));
    node.parameters["cues"] = serializeCueList({ version: 1, cues });
  }
  return 1;
};

/**
 * Kind 8 (T1593b): a CHANNEL IN reads a published channel BY NAME, and an Analyze node
 * publishes under its own name (§V129, `analyze-channels.ts`). So `channel: "meter1"` is a
 * stored reference to the node `meter1`, and it was the one kind this list did not have:
 * rename the Analyze and every Channel In that read it fell back to its Fallback value for
 * good, with no diagnostic, because an unpublished name is a legitimate state (§V144).
 *
 * Found by the naming sweep's old-name-left check before the sweep ran: it would have cut
 * the sensor out of E14's, E27's and E64's control loops, and furnace's.
 *
 * The parameter can also hold a name no node has (an OSC address, a MIDI channel), so only
 * an exact match moves. It is deliberately NOT a source reference: those are compile
 * edges, and a controller's read of its own measurement is a loop on purpose.
 */
const channelInClause: ReferenceClause = (node, name, rename) => {
  if (node.type !== "channelIn") return 0;
  const stored = node.parameters["channel"];
  if (typeof stored !== "string" || stored.trim() !== name) return 0;
  if (rename !== null) node.parameters["channel"] = rename;
  return 1;
};

const REFERENCE_CLAUSES: readonly ReferenceClause[] = [
  expressionClause,
  drivenChannelClause,
  sourceReferenceClause,
  presetBankClause,
  panelBoardClause,
  cueListClause,
  channelInClause,
];

/**
 * A free name derived from a TAKEN one (B41/B44): trailing digits strip to the word,
 * and the next free number appends — `over1` renames to `over2`, not to `over12`.
 *
 * One helper because the collision loop existed in three copies (flatten, the detached
 * component copy, paste) with identical semantics — the V320 class shape arriving in
 * the FIX. `taken` is a predicate so each caller folds its own reserved sets in.
 */
export function renumberedName(label: string, taken: (candidate: string) => boolean): string {
  const stripped = label.replace(/[0-9]+$/, "");
  const base = stripped.length > 0 ? stripped : label;
  for (let ordinal = 1; ; ordinal += 1) {
    const candidate = `${base}${ordinal}`;
    if (!taken(candidate)) return candidate;
  }
}

/**
 * A free `kind_role` name for a node the APP creates for a stated purpose (T1593b): the
 * slider "Control from Panel" makes for `brightness` is `slider_brightness`. Numbered by
 * the one rule above when taken. `role` is free text and is cleaned into a role.
 */
export function freeRoleName(type: string, role: string, taken: (candidate: string) => boolean): string {
  const name = withKind(kindOfType(type), roleFromText(role));
  return taken(name) ? renumberedName(name, taken) : name;
}
