import type { RuntimeDiagnostic } from "../types/diagnostics.ts";
import type { GraphDocument, GraphNode } from "../types/graph.ts";
import type { NodeId } from "../types/ids.ts";
import { nodeByName } from "../graph/names.ts";
import { storedStaticValue } from "../parameters/slots.ts";
import { parsePresetBank, presetScopeName, type Preset } from "./bank.ts";
import { isPresetsNode } from "./bank-view.ts";

/**
 * T1959b — A MODE BANK SCOPED TO ITS LOOK (`docs/preset-bank-scope-design-2026-12-02.md`).
 *
 * A bank's Scope names the bank it is a mode of: `presets_cables` (Hanging / Tethered)
 * scoped to `presets_looks`. The rule is one sentence: **a scoped bank switches a node on
 * only where its scope's current preset switches that node on.** Its `on` row is ANDed with
 * the scope's — the look is the ceiling, the mode picks underneath it, as a lighting desk's
 * attribute never raises a fixture its master holds at zero. So:
 *
 *  - recalled while another look is shown, the mode switches nothing on. It becomes its
 *    bank's `current`, so it is REMEMBERED;
 *  - recalled while its look is shown, it switches between its branches as before;
 *  - when the scope bank recalls a look, every bank scoped to it lays its CURRENT preset's
 *    row in the same patch, ANDed with the new look's, so the look comes up in the mode it
 *    was left in (or was set to while it was away), and a look that does not switch a
 *    mode's nodes on switches them off.
 *
 * Values are not gated. A mode's values only reach nodes inside its look, which draw
 * nothing while the look is off — lighting's "move in black" — so they land as they
 * always have.
 *
 * Composed at RECALL time, into the one bypass flag a recall already writes (§T1770b): no
 * second flag, nothing in the compiler, and a cut costs the passes it always did. A scope
 * chain is followed (a mode of a mode is bounded by both). A scope that names no node, a
 * node that is not a Presets node, the bank itself, or a circle of banks leaves the bank
 * unscoped, and its recall says so.
 */

function diagnostic(severity: RuntimeDiagnostic["severity"], code: string, message: string, nodeId: NodeId, suggestion?: string): RuntimeDiagnostic {
  return { severity, code, message, nodeId, ...(suggestion === undefined ? {} : { suggestion }) };
}

const nameOf = (node: GraphNode): string => node.label ?? node.id;
const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(", ");

/** Every root bank's scope that resolves: bank id → its scope bank's id. */
export interface BankScopes {
  readonly scopes: ReadonlyMap<NodeId, NodeId>;
  /** Bank id → why its Scope is not followed (it then switches as an unscoped bank). */
  readonly broken: ReadonlyMap<NodeId, RuntimeDiagnostic>;
}

/** The scopes of every Presets node in `graph`, resolved by name, circles cut. */
export function bankScopes(graph: GraphDocument): BankScopes {
  const scopes = new Map<NodeId, NodeId>();
  const broken = new Map<NodeId, RuntimeDiagnostic>();
  for (const id of Object.keys(graph.nodes).sort()) {
    const node = graph.nodes[id];
    if (node === undefined || !isPresetsNode(node)) continue;
    const name = presetScopeName(node.parameters);
    if (name === "") continue;
    const scopeId = nodeByName(graph, name);
    const scope = scopeId === undefined ? undefined : graph.nodes[scopeId];
    const unscoped = "its switches apply unscoped";
    if (scope === undefined) {
      broken.set(id, diagnostic("warning", "preset.scope.missing", `Bank "${nameOf(node)}" is scoped to "${name}", and no node is named "${name}"; ${unscoped}.`, id, "Name the Presets bank whose looks this bank is a mode of, or clear Scope."));
      continue;
    }
    if (scope.id === id || !isPresetsNode(scope)) {
      const what = scope.id === id ? "itself" : `a ${scope.type} node, not a Presets bank`;
      broken.set(id, diagnostic("warning", "preset.scope.notBank", `Bank "${nameOf(node)}" is scoped to "${name}", which is ${what}; ${unscoped}.`, id, "A Scope names another Presets bank: the one whose looks this bank is a mode of."));
      continue;
    }
    scopes.set(id, scope.id);
  }
  // A circle of scopes has no outermost look to bound it: every bank on it is unscoped.
  const circled = new Set<NodeId>();
  for (const start of scopes.keys()) {
    const path: NodeId[] = [];
    let at: NodeId | undefined = start;
    while (at !== undefined && !path.includes(at)) {
      path.push(at);
      at = scopes.get(at);
    }
    if (at !== undefined) for (const member of path.slice(path.indexOf(at))) circled.add(member);
  }
  for (const id of [...circled].sort()) {
    const names = [...circled].sort().map((member) => nameOf(graph.nodes[member] as GraphNode));
    broken.set(id, diagnostic("warning", "preset.scope.cycle", `Banks ${quoted(names)} are scoped to each other in a circle, so none of them is inside a look; their switches apply unscoped.`, id, "Scope a mode bank to its look's bank, and leave the look's bank unscoped."));
  }
  for (const id of circled) scopes.delete(id);
  return { scopes, broken };
}

/** A bank's preset named in its `current`, read from the document. */
function currentPreset(node: GraphNode | undefined): Preset | undefined {
  if (node === undefined) return undefined;
  const parsed = parsePresetBank(node.parameters["presets"]);
  const current = storedStaticValue(node.parameters["current"]);
  if (!parsed.ok || typeof current !== "string") return undefined;
  return parsed.bank.presets.find((preset) => preset.name === current.trim());
}

/**
 * The reading every scope question shares, over a document and (for a recall) what the
 * recall lays. `recalled` is the preset each bank of the recall lays (the last one laid);
 * `laid` is the on/off its UNSCOPED presets lay, which bounds a scoped bank first.
 */
function scopeReader(
  graph: GraphDocument,
  scopes: ReadonlyMap<NodeId, NodeId>,
  recalled: ReadonlyMap<NodeId, Preset> = new Map(),
  laid: ReadonlyMap<string, boolean> = new Map(),
) {
  const presetOf = (bankId: NodeId): Preset | undefined => recalled.get(bankId) ?? currentPreset(graph.nodes[bankId]);
  const rows = new Map<NodeId, Readonly<Record<string, boolean>>>();
  /** What a bank leaves switched on: its row, bounded by its scope's, all the way out. */
  const effective = (bankId: NodeId): Readonly<Record<string, boolean>> => {
    const known = rows.get(bankId);
    if (known !== undefined) return known;
    const row = presetOf(bankId)?.on ?? {};
    const scope = scopes.get(bankId);
    const out = scope === undefined ? row : bounded(row, effective(scope));
    rows.set(bankId, out);
    return out;
  };
  /** The scope's ceiling for a node: what this recall lays for it, else what the scope leaves on. Unnamed is off. */
  const bounded = (row: Readonly<Record<string, boolean>>, ceiling: Readonly<Record<string, boolean>>): Record<string, boolean> =>
    Object.fromEntries(Object.entries(row).map(([name, on]) => [name, on && (laid.get(name) ?? ceiling[name] ?? false)]));
  /** Does this recall reach the bank: recalled itself, or its scope (all the way out) recalled. */
  const involved = (bankId: NodeId): boolean => {
    if (recalled.has(bankId)) return true;
    const scope = scopes.get(bankId);
    return scope !== undefined && involved(scope);
  };
  /** The nodes a bank's preset switches on that its scope holds off. */
  const held = (bankId: NodeId): string[] => {
    const row = presetOf(bankId)?.on ?? {};
    const out = effective(bankId);
    return Object.keys(row).filter((name) => row[name] === true && out[name] === false).sort();
  };
  return { presetOf, effective, involved, held };
}

/** One scoped bank a recall reached, and what it switched. */
export interface ScopedBankSwitch {
  /** The preset whose row it laid: the one recalled, or (its look recalled) its `current`. */
  readonly preset: Preset;
  readonly scope: NodeId;
  /** The scope's preset after this recall, or `null` when it has none. */
  readonly shows: string | null;
  /** Nodes the preset switches on that the scope holds off. */
  readonly held: readonly string[];
}

export interface ScopeComposition {
  /** Node NAME → on, and the scoped bank that laid it, for every node a reached scoped bank switches. */
  readonly on: ReadonlyMap<string, { readonly value: boolean; readonly bank: NodeId }>;
  /** Every scoped bank this recall reached that has a preset to lay, by id. */
  readonly banks: ReadonlyMap<NodeId, ScopedBankSwitch>;
}

/**
 * The on/off the scoped banks a recall reaches lay, over what its unscoped presets laid.
 * Two scoped banks that switch one node AND it: each mode must leave it on.
 */
export function composeScopedSwitches(
  graph: GraphDocument,
  scopes: ReadonlyMap<NodeId, NodeId>,
  recalled: ReadonlyMap<NodeId, Preset>,
  laid: ReadonlyMap<string, boolean>,
): ScopeComposition {
  const reader = scopeReader(graph, scopes, recalled, laid);
  const on = new Map<string, { value: boolean; bank: NodeId }>();
  const banks = new Map<NodeId, ScopedBankSwitch>();
  for (const [bankId, scope] of [...scopes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!reader.involved(bankId)) continue;
    const preset = reader.presetOf(bankId);
    if (preset === undefined) continue;
    for (const [name, value] of Object.entries(reader.effective(bankId))) {
      const before = on.get(name);
      on.set(name, { value: (before?.value ?? true) && value, bank: bankId });
    }
    banks.set(bankId, { preset, scope, shows: reader.presetOf(scope)?.name ?? null, held: reader.held(bankId) });
  }
  return { on, banks };
}

/** A scoped bank as it stands: its scope's name, the preset that scope is on, what it holds off. */
export interface BankScopeState {
  readonly scope: string;
  readonly shows: string | null;
  /** Nodes the bank's current preset switches on that its scope holds off: the mode is armed, not shown. */
  readonly held: readonly string[];
}

/** `null` for a bank with no Scope, or one whose Scope is not followed (`bankScopes`). */
export function bankScopeState(graph: GraphDocument, bankId: NodeId): BankScopeState | null {
  const { scopes } = bankScopes(graph);
  const scope = scopes.get(bankId);
  const scopeNode = scope === undefined ? undefined : graph.nodes[scope];
  if (scope === undefined || scopeNode === undefined) return null;
  const reader = scopeReader(graph, scopes);
  return { scope: nameOf(scopeNode), shows: reader.presetOf(scope)?.name ?? null, held: reader.held(bankId) };
}

/**
 * The scope's ceiling for a bank's switches as the document stands — node name → on —
 * or `null` for an unscoped bank. Store reads it: a node the ceiling holds off shows the
 * LOOK's state, not the mode's, so its on/off is not the mode's to capture.
 */
export function scopeCeiling(graph: GraphDocument, bankId: NodeId): { readonly scope: GraphNode; readonly shows: string | null; readonly on: Readonly<Record<string, boolean>> } | null {
  const { scopes } = bankScopes(graph);
  const scope = scopes.get(bankId);
  const scopeNode = scope === undefined ? undefined : graph.nodes[scope];
  if (scope === undefined || scopeNode === undefined) return null;
  const reader = scopeReader(graph, scopes);
  return { scope: scopeNode, shows: reader.presetOf(scope)?.name ?? null, on: reader.effective(scope) };
}
