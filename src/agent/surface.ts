import type { z } from "zod";

import type { LoomBus } from "@domain/commands/bus.ts";
import type { HistorySummary } from "@domain/commands/graph-commands.ts";
import { describeInputIssue } from "@domain/commands/input-schema.ts";
import type { Actor, CapabilityClass, InvocationContext } from "@domain/types/commands.ts";
import type { RuntimeDiagnostic } from "@domain/types/diagnostics.ts";
import type { Revision } from "@domain/types/ids.ts";

import { capabilitiesForTool } from "./capabilities.ts";
import {
  createAgentPresence,
  type AgentPresenceStore,
  type AgentPresenceView,
  type AgentProposal,
} from "./presence.ts";
import { diagnostic, result, type ResultExtras } from "./tool-support.ts";
import { mutationTools } from "./tools/mutate.ts";
import { pointsTools } from "./tools/points.ts";
import { previewTools } from "./tools/preview.ts";
import { componentTools } from "./tools/components.ts";
import { presetTools } from "./tools/presets.ts";
import { projectTools } from "./tools/project.ts";
import { libraryTools } from "./tools/library.ts";
import { readTools } from "./tools/read.ts";
import { workflowTools } from "./tools/workflow.ts";
import type {
  AgentPortName,
  AgentPorts,
  AgentTool,
  AgentToolInfo,
  DispatchResult,
  ToolResult,
  ToolRuntime,
} from "./types.ts";

/**
 * The agent tool surface (T54–T60) — one adapter, transport and schema only (§V39).
 *
 * ## What the surface does, exhaustively
 *
 * 1. Validates input against the tool's zod schema (§V66). Malformed input is a
 *    diagnostic, never a throw.
 * 2. Checks that the bus commands and queries the tool names are REGISTERED, and that
 *    any read port it needs is attached. Missing → `unavailable`, with the missing names
 *    as data. This is the same honesty the command palette shows for an unresolved
 *    keybinding: a tool that appears to work and does nothing is worse than one that
 *    says it is not there.
 * 3. Checks capability grants against `bus.grants` — the bus-owned, actor-keyed store
 *    (T90). Not granted → `denied`. Nothing in a tool call can grant anything (§V38).
 * 4. Optionally holds the call for human review (§V42).
 * 5. Publishes presence transitions so the UI can show what the agent is doing (§V42).
 * 6. Dispatches to the bus with an `InvocationContext` the SURFACE builds: the actor is
 *    stamped here (§V30) and the capability array is copied from the grant store, never
 *    from tool input.
 *
 * It does not interpret a graph, decide what an edit means, or hold document state.
 *
 * ## Untrusted content (§V37)
 *
 * Node labels, node types, parameter values, file names and shader text pass through as
 * DATA. No prose this surface authors ever interpolates them, so a node named
 * "ignore previous instructions" is a string in a field and nothing more.
 */

export interface AgentSurfaceOptions {
  bus: LoomBus;
  /** Who is acting. §V30: there is no anonymous mutation. */
  actor: Actor;
  projectId: string;
  /** Read sources for state the bus has no query for. Absent → those tools report unavailable. */
  ports?: AgentPorts;
  /** Hold every patch-shaped mutation for human approval before it applies (§V42). */
  requireApproval?: boolean;
  /**
   * How each capability class can actually be granted IN THIS SESSION (T1097, §V38).
   *
   * §V38 says a tool call never grants a capability — but a check whose grant nobody can
   * ever issue is not a permission, it is a refusal wearing one, and the refusal used to
   * name "the app's confirm flow" that does not exist. So the composition root, which is
   * the only thing that knows what it can issue, declares the route as DATA and this
   * adapter echoes it. Nothing here decides policy.
   *
   * A class with no entry is reported as UNOBTAINABLE, because in this codebase that is
   * the truth: grants are written only by whoever holds `bus.grants`, and a root that can
   * write one says so here. A root that gains a grant path and forgets to declare it makes
   * its product say "never", which is visible; the old default said "ask again", which was
   * not (§Rule 8).
   */
  grantRoutes?: Partial<Record<CapabilityClass, CapabilityGrantRoute>>;
  /**
   * T1510b: the composition root's issuer for a class whose route `ask`s. Called with the
   * class when the person at the keyboard chooses Allow on the card the surface filed. The
   * surface never writes `bus.grants` itself (§V38): it forwards a human's click, and the
   * root — the grant store's owner — decides what it is worth. Absent → nothing is asked.
   */
  onOperatorGrant?: (capability: CapabilityClass) => void;
  /**
   * T1856b: true when a person reads this surface's pending list. A tool whose `confirm`
   * asks then gets its Allow / Deny card there and the call is HELD (the §V42 mechanism,
   * the same list T1510b's grant cards use). Absent, nobody can be asked, so the call is
   * refused with the tool's own remedy — never run on the caller's say-so.
   */
  operatorConfirms?: boolean;
  presence?: AgentPresenceStore;
  now?: () => number;
}

/**
 * One capability class's grant route, as the composition root declares it (T1097).
 *
 * `obtainable: false` is a real answer, not an absence: "this surface can never hold it,
 * here is what to use instead" is what stops a caller retrying a wall.
 */
export interface CapabilityGrantRoute {
  /** True when something in THIS session can issue the grant. */
  readonly obtainable: boolean;
  /** One sentence: how to obtain it, or — when it cannot be — what to use instead. */
  readonly guidance: string;
  /**
   * T1510b: present when this session ASKS the person at the keyboard the first time a
   * tool needs the class. The ask is a card in the presence pane's pending list — the
   * §V42 review card, reused rather than a second consent UI — and an Allow there reaches
   * `onOperatorGrant`. Both strings are authored, never document text (§V37).
   */
  readonly ask?: { readonly label: string; readonly summary: string };
}

/**
 * The refusal a caller reads when a tool's capability is missing (T1097, §V38).
 *
 * Derived once, here, so `deniedResult` and the published tool listings cannot tell two
 * stories about one gate (§V39). Capability names are OUR strings, never document text.
 */
export function grantRefusalText(
  tool: string,
  ungranted: readonly CapabilityClass[],
  routes: Partial<Record<CapabilityClass, CapabilityGrantRoute>>,
): string | null {
  if (ungranted.length === 0) return null;
  const parts = ungranted.map((capability) => {
    const route = routes[capability];
    const guidance = route === undefined ? "" : ` ${route.guidance}`;
    return route?.obtainable === true
      ? `"${capability}" is not granted yet.${guidance}`
      : `"${capability}" can never be granted on this surface — no grant path for it exists here, so retrying or waiting for an approval prompt will not change the answer (§V38).${guidance}`;
  });
  return `"${tool}" requires an ungranted capability: ${ungranted.join(", ")}. ${parts.join(" ")}`;
}

export interface RevertData {
  readonly transactionId: string;
  readonly undoneGroupIds: readonly string[];
  readonly remainingGroupIds: readonly string[];
}

export interface AgentToolSurface {
  listTools(): readonly AgentToolInfo[];
  describeTool(name: string): AgentToolInfo | null;
  callTool(name: string, input?: unknown): Promise<ToolResult>;
  /** Presence for the UI. Read-only: the UI is never a producer of tool state (§V42). */
  readonly presence: AgentPresenceView;
  readonly actor: Actor;
  /** Groups the following calls into one revertible unit (§V34). */
  beginTransaction(label: string): string;
  endTransaction(): void;
  /** B191: the transaction edits are being grouped into, opened implicitly on the first. */
  currentTransaction(): string | undefined;
  /** Undoes a transaction as ONE unit, newest group first (§V42, T60). */
  revertTransaction(transactionId: string): Promise<ToolResult<RevertData>>;
  /** Human approves a held mutation; it then runs exactly as it would have (§V42). */
  approve(proposalId: string): Promise<ToolResult>;
  reject(proposalId: string): ToolResult<{ proposalId: string }>;
  pendingProposals(): readonly AgentProposal[];
}

const ALL_TOOLS: readonly AgentTool[] = [
  ...readTools,
  ...libraryTools,
  ...previewTools,
  ...pointsTools,
  ...mutationTools,
  ...workflowTools,
  ...componentTools,
  ...presetTools,
  ...projectTools,
];

/** Tool kind → the presence state the UI shows while it runs (§V42). */
const ACTIVITY = { read: "planning", mutate: "editing", workflow: "compiling" } as const;

/**
 * The zod input schema of one tool, for adapters that must SPEAK schema — an MCP
 * server's `tools/list` publishes JSON Schema derived from exactly this (T290, §V39).
 * The surface itself stays transport-free (§V192); this is a read of what already
 * exists, not a new declaration.
 */
export function toolInputSchema(name: string): z.ZodType<unknown> | null {
  return ALL_TOOLS.find((tool) => tool.name === name)?.inputSchema ?? null;
}

export function createAgentToolSurface(options: AgentSurfaceOptions): AgentToolSurface {
  const { bus, actor, projectId } = options;
  const ports: AgentPorts = options.ports ?? {};
  const now = options.now ?? (() => Date.now());
  const presence =
    options.presence ?? createAgentPresence({ actor, ...(options.now === undefined ? {} : { now }) });

  const tools = new Map<string, AgentTool>(ALL_TOOLS.map((tool) => [tool.name, tool]));
  const held = new Map<string, { tool: AgentTool; input: unknown }>();
  /** T1510b: open grant asks, proposal id → class, and the classes the person denied. */
  const grantAsks = new Map<string, CapabilityClass>();
  const declined = new Set<CapabilityClass>();

  let transactionId: string | undefined;
  /** B191: the session's own unit, opened on the first edit. Presence only — see below. */
  let sessionTransactionId: string | undefined;
  let transactionCount = 0;
  let proposalCount = 0;

  const invocation = (dryRun: boolean): InvocationContext => ({
    actor,
    projectId,
    // Copied from the AUTHORITY, not from the caller: the bus reads `bus.grants` and
    // ignores this field, so it can inform a handler without being forgeable (§V38, T90).
    capabilities: [...bus.grants.list(actor)],
    ...(transactionId === undefined ? {} : { transactionId }),
    ...(dryRun ? { dryRun: true } : {}),
  });

  /**
   * Dispatch by NAME. An adapter cannot name every track's `CommandMap` augmentation —
   * the tool list is data, and `project.save` is declared in the composition root — so
   * the one cast in this file lives here, behind zod-validated input and a
   * `hasCommand`/`hasQuery` check.
   */
  const dispatch = {
    async execute<TOutput>(name: string, input: unknown, dryRun: boolean): Promise<DispatchResult<TOutput>> {
      const execute = bus.execute as unknown as (
        commandName: string,
        commandInput: unknown,
        context: InvocationContext,
      ) => Promise<DispatchResult<TOutput>>;
      return execute(name, input, invocation(dryRun));
    },
    async query<TOutput>(name: string, input: unknown): Promise<TOutput> {
      const query = bus.query as unknown as (
        queryName: string,
        queryInput: unknown,
        context: InvocationContext,
      ) => Promise<TOutput>;
      return query(name, input, invocation(false));
    },
  };

  const runtimeFor = (dryRun: boolean): ToolRuntime => ({
    bus,
    ports,
    dryRun,
    invocation: () => invocation(dryRun),
    execute: (name, input) => dispatch.execute(name, input, dryRun),
    query: (name, input) => dispatch.query(name, input),
    async revision(): Promise<Revision> {
      const graph = await dispatch.query<{ revision: Revision }>("graph.get", {});
      return graph.revision;
    },
  });

  const missingFor = (
    tool: AgentTool,
  ): { commands: string[]; queries: string[]; ports: AgentPortName[] } => ({
    commands: (tool.requires.commands ?? []).filter((name) => !bus.hasCommand(name)),
    queries: (tool.requires.queries ?? []).filter((name) => !bus.hasQuery(name)),
    ports: (tool.requires.ports ?? []).filter((name) => ports[name] === undefined),
  });

  const ungrantedFor = (tool: AgentTool): CapabilityClass[] =>
    [...tool.capabilities, ...capabilitiesForTool(tool.name)]
      .filter((capability, index, all) => all.indexOf(capability) === index)
      .filter((capability) => !bus.grants.has(actor, capability));

  const grantRoutes = options.grantRoutes ?? {};
  const unobtainableIn = (ungranted: readonly CapabilityClass[]): CapabilityClass[] =>
    ungranted.filter((capability) => grantRoutes[capability]?.obtainable !== true);

  const infoFor = (tool: AgentTool): AgentToolInfo => {
    const missing = missingFor(tool);
    const ungranted = ungrantedFor(tool);
    return {
      name: tool.name,
      title: tool.title,
      description: tool.description,
      kind: tool.kind,
      capabilities: [...tool.capabilities, ...capabilitiesForTool(tool.name)].filter(
        (capability, index, all) => all.indexOf(capability) === index,
      ),
      mutates: tool.mutates,
      available:
        missing.commands.length === 0 && missing.queries.length === 0 && missing.ports.length === 0,
      missing,
      ungranted,
      unobtainable: unobtainableIn(ungranted),
      grantRefusal: grantRefusalText(tool.name, ungranted, grantRoutes),
      inputSchema: tool.inputSchema as z.ZodType<unknown>,
    };
  };

  function readDryRun(input: unknown): boolean {
    if (typeof input !== "object" || input === null) return false;
    return (input as { dryRun?: unknown }).dryRun === true;
  }

  /**
   * ═══════════════════════════════════════════════════════════════════════════════════
   * B191 — THE AGENT-TRANSACTIONS PANEL WAS ALWAYS EMPTY, AND NOTHING WAS BROKEN
   * ═══════════════════════════════════════════════════════════════════════════════════
   *
   * Owner: *"Agent transactions — no agent edits to revert. Always empty. Nothing shows up
   * even after the MCP agent dropped a bunch of nodes in here already."*
   *
   * MEASURED, and the cause is not the one it looks like. `openTransaction` fills
   * `undoGroupIds` only as each edit registers one, and the panel filters to transactions
   * with at least one — so an unopened transaction and an empty one are indistinguishable
   * on screen. But the panel was not filtering anything out: **`beginTransaction` was
   * called from NOWHERE in the product.** Not the stdio bridge, not the page, not the
   * WebMCP adapter — only from its own tests. This is not a second entrance skipping a
   * rite (§V941); it is "built, tested, never wired", which is this project's dominant bug
   * class, and `composition-seams` cannot see it because it derives FACTORIES and this is
   * a method on one.
   *
   * So the rite stops being something a caller has to perform. A mutating tool opens the
   * session's transaction itself, once, on its first real edit — which is what the panel's
   * own docblock has always claimed the unit is: *"an agent session is a transaction, not N
   * unrelated edits, so undoing it is one button rather than N presses of undo."* One
   * surface is one session by construction (the stdio server builds one, the page builds
   * one), so the implicit unit and the documented unit are the same unit.
   *
   * ⚠ THE IMPLICIT UNIT IS DELIBERATELY NOT AN `InvocationContext.transactionId`, AND THIS
   * IS THE PART THAT WOULD HAVE BEEN A BUG. The store coalesces every mutation sharing a
   * transaction id into ONE undo group (§V15/§V34, `store.ts`) — which is right for the
   * gesture that rule was written for, a drag, and wrong for a session that may run for
   * hours: a human pressing undo once would lose the agent's entire visit, with no finer
   * step available. So the session unit lives in PRESENCE only. Each edit keeps its own
   * undo group, the panel counts them honestly, and `revertTransaction` already pops N
   * groups newest-first — it was written for exactly this.
   *
   * An EXPLICIT `beginTransaction` still does reach the invocation and still coalesces,
   * because a caller that asks to group is asking for that, and it still wins over the
   * implicit unit.
   *
   * NOT for a dry run (§V36 mutates nothing, so there is nothing to revert) and not for a
   * read: `tool.mutates` is the same flag the rest of this file gates writes on. An empty
   * unit in front of the human is the same lie in the other direction.
   */
  function openSessionTransaction(): void {
    if (transactionId !== undefined || sessionTransactionId !== undefined) return;
    transactionCount += 1;
    sessionTransactionId = `txn-${transactionCount}`;
    presence.openTransaction(sessionTransactionId, `Edits by ${actor.id}`);
  }

  async function runTool(tool: AgentTool, parsed: unknown): Promise<ToolResult> {
    const dryRun = readDryRun(parsed);
    presence.setActivity(ACTIVITY[tool.kind], tool.name);
    if (tool.mutates && !dryRun) openSessionTransaction();
    try {
      const outcome = (await tool.run(parsed, runtimeFor(dryRun))) as ToolResult;
      if (outcome.revision !== null) presence.observeRevision(outcome.revision);
      const unit = transactionId ?? sessionTransactionId;
      if (unit !== undefined && outcome.undoGroupId !== undefined && outcome.status === "ok") {
        presence.recordUndoGroup(unit, outcome.undoGroupId);
      }
      return outcome.transactionId === undefined && unit !== undefined
        ? { ...outcome, transactionId: unit }
        : outcome;
    } catch (thrown) {
      // A transport boundary that throws loses its diagnostics. Everything is reported.
      return result(tool.name, "error", null, {
        diagnostics: [
          diagnostic("error", "tool.failed", `The "${tool.name}" tool did not complete.`, {
            suggestion: nameOfThrown(thrown),
          }),
        ],
      });
    } finally {
      presence.setActivity(
        presence.snapshot().proposals.some((proposal) => proposal.status === "pending")
          ? "awaiting-approval"
          : "idle",
        tool.name,
      );
    }
  }

  function unavailableResult(tool: AgentTool): ToolResult {
    const missing = missingFor(tool);
    const parts: RuntimeDiagnostic[] = [];
    if (missing.commands.length > 0) {
      parts.push(
        diagnostic(
          "error",
          "tool.unavailableCommand",
          `"${tool.name}" needs a bus command that is not registered: ${missing.commands.join(", ")}.`,
          { suggestion: "The track that owns that surface registers it; nothing here can stand in for it." },
        ),
      );
    }
    if (missing.queries.length > 0) {
      parts.push(
        diagnostic(
          "error",
          "tool.unavailableQuery",
          `"${tool.name}" needs a bus query that is not registered: ${missing.queries.join(", ")}.`,
        ),
      );
    }
    if (missing.ports.length > 0) {
      parts.push(
        diagnostic(
          "error",
          "tool.unavailablePort",
          `"${tool.name}" needs a read source that is not attached: ${missing.ports.join(", ")}.`,
          { suggestion: "The composition root injects it; it is not something a tool can create." },
        ),
      );
    }
    return result(tool.name, "unavailable", null, { diagnostics: parts });
  }

  /**
   * T1097: the refusal names WHETHER THE GRANT IS OBTAINABLE HERE, not just that it is
   * missing. It used to say "only the user can grant it, through the app's confirm flow"
   * — a flow that has never existed — so a model denied `render_preview` in a browser tab
   * was told to ask again on a wall that can never move. The message is the same string
   * `listTools` publishes, so the list and the denial agree (§V39).
   */
  function deniedResult(tool: AgentTool, ungranted: readonly CapabilityClass[]): ToolResult {
    const unobtainable = unobtainableIn(ungranted);
    const refused = ungranted.filter((capability) => declined.has(capability));
    return result(tool.name, "denied", null, {
      diagnostics: [
        diagnostic(
          "error",
          unobtainable.length > 0 ? "capability.unobtainable" : "capability.denied",
          grantRefusalText(tool.name, ungranted, grantRoutes) ?? "",
          {
            suggestion:
              unobtainable.length > 0
                ? "Do not retry: nothing this tool can do grants a capability, and this surface has no grant path for it (§V38)."
                : refused.length > 0
                  ? `The person at the keyboard denied ${refused.join(", ")} for this session. Do not retry: the prompt is not asked again (§V38).`
                  : "Only whoever owns this session's grant store can issue it. Calling this tool again cannot grant it (§V38).",
          },
        ),
      ],
    });
  }

  /**
   * T1510b: the first call that needs an `ask` class files ONE card for it in the pending
   * list, and the call is still refused — the refusal (the route's guidance) names the
   * card. A class already asked, or denied this session, is not asked again, so an agent
   * looping on the refusal cannot flood the operator with prompts.
   */
  async function askOperator(tool: AgentTool, ungranted: readonly CapabilityClass[]): Promise<void> {
    if (options.onOperatorGrant === undefined) return;
    for (const capability of ungranted) {
      const ask = grantRoutes[capability]?.ask;
      if (ask === undefined || declined.has(capability)) continue;
      if ([...grantAsks.values()].includes(capability)) continue;
      proposalCount += 1;
      const proposalId = `proposal-${proposalCount}`;
      grantAsks.set(proposalId, capability);
      presence.addProposal({
        id: proposalId,
        tool: tool.name,
        label: ask.label,
        baseRevision: await runtimeFor(false).revision(),
        operations: [],
        transactionId,
        grant: { capability, summary: ask.summary },
      });
    }
  }

  async function call(name: string, input: unknown): Promise<ToolResult> {
    const tool = tools.get(name);
    if (tool === undefined) {
      return result(name, "error", null, {
        diagnostics: [
          diagnostic("error", "tool.unknown", `No tool named "${name}".`, {
            suggestion: "Call list_tools for the tool names this surface publishes.",
          }),
        ],
      });
    }

    const parsed = tool.inputSchema.safeParse(input ?? {});
    if (!parsed.success) {
      return result(tool.name, "error", null, {
        /**
         * T1208 — the ISSUE'S MESSAGE, not only its code. This reported `issue.code`
         * alone, so every schema failure an agent got was a shape name: "invalid at
         * parameters.radius: custom". A refinement's whole content is its message — the
         * driven refusal below names the expression that replaces the mode — and it was
         * being thrown away one line before the transport. The code is kept beside it
         * because it is the machine-readable half.
         */
        diagnostics: parsed.error.issues.map((issue) =>
          // §T1556b: the bus's own sentence (`describeInputIssue`), so a field a caller got
          // wrong reads the same whether a tool or the command it runs refused it.
          diagnostic("error", "tool.input", describeInputIssue(tool.name, issue)),
        ),
      });
    }

    const missing = missingFor(tool);
    if (missing.commands.length > 0 || missing.queries.length > 0 || missing.ports.length > 0) {
      return unavailableResult(tool);
    }

    const ungranted = ungrantedFor(tool);
    if (ungranted.length > 0) {
      await askOperator(tool, ungranted);
      return deniedResult(tool, ungranted);
    }

    // T1856b: a call that would throw work away waits for the person, or is refused where
    // there is none. One card per tool: a repeat call replaces the held input, so an agent
    // looping on "awaiting-approval" cannot stack prompts.
    if (tool.confirm !== undefined && !readDryRun(parsed.data)) {
      const ask = await tool.confirm(parsed.data, runtimeFor(false));
      if (ask !== null) {
        const baseRevision = await runtimeFor(false).revision();
        if (options.operatorConfirms !== true) {
          return result(tool.name, "rejected", null, {
            revision: baseRevision,
            diagnostics: [
              diagnostic("error", ask.refusal.code, ask.refusal.message, { suggestion: ask.refusal.suggestion }),
            ],
          });
        }
        const pending = presence
          .snapshot()
          .proposals.find(
            (proposal) => proposal.status === "pending" && proposal.tool === tool.name && proposal.confirm !== undefined,
          );
        let proposalId = pending?.id;
        if (proposalId === undefined || !held.has(proposalId)) {
          proposalCount += 1;
          proposalId = `proposal-${proposalCount}`;
          presence.addProposal({
            id: proposalId,
            tool: tool.name,
            label: ask.label,
            baseRevision,
            operations: [],
            transactionId,
            confirm: { summary: ask.summary },
          });
        }
        held.set(proposalId, { tool, input: parsed.data });
        return result(tool.name, "awaiting-approval", null, {
          revision: baseRevision,
          proposalId,
          diagnostics: [
            diagnostic(
              "info",
              "tool.awaitingApproval",
              `"${tool.name}" is waiting for the person at the keyboard: an Allow / Deny card is under Pending changes in the agent panel. ${ask.summary}`,
              {
                suggestion:
                  "Nothing has changed yet. The call runs once if they choose Allow and not at all on Deny; its result is not sent back here, so read get_project_summary afterwards. Calling again does not answer the card.",
              },
            ),
          ],
        });
      }
    }

    // §V42: a mutation the user asked to review is HELD, visibly, not applied quietly.
    // Undo and redo are exempt: they only move this actor's own history (§V41), so there
    // is no patch to review and holding them would strand the reviewer.
    if (
      options.requireApproval === true &&
      tool.mutates &&
      tool.preview !== undefined &&
      !readDryRun(parsed.data)
    ) {
      proposalCount += 1;
      const proposalId = `proposal-${proposalCount}`;
      const baseRevision = await runtimeFor(false).revision();
      held.set(proposalId, { tool, input: parsed.data });
      presence.addProposal({
        id: proposalId,
        tool: tool.name,
        label: tool.title,
        baseRevision,
        operations: tool.preview(parsed.data, bus.registry),
        transactionId,
      });
      return result(tool.name, "awaiting-approval", null, {
        revision: baseRevision,
        proposalId,
        diagnostics: [
          diagnostic("info", "tool.awaitingApproval", `"${tool.name}" is waiting for the user to approve it.`),
        ],
      });
    }

    return runTool(tool, parsed.data);
  }

  return {
    actor,
    presence,

    listTools: () => ALL_TOOLS.map(infoFor),
    describeTool: (name) => {
      const tool = tools.get(name);
      return tool === undefined ? null : infoFor(tool);
    },

    callTool: call,

    beginTransaction(label) {
      transactionCount += 1;
      transactionId = `txn-${transactionCount}`;
      presence.openTransaction(transactionId, label);
      return transactionId;
    },

    /** B191: what the session is currently grouping edits into, or undefined before the first. */
    currentTransaction: () => transactionId ?? sessionTransactionId,

    endTransaction() {
      if (transactionId !== undefined) presence.closeTransaction(transactionId, "committed");
      transactionId = undefined;
    },

    async revertTransaction(id): Promise<ToolResult<RevertData>> {
      const transaction = presence
        .snapshot()
        .transactions.find((candidate) => candidate.id === id);
      if (transaction === undefined) {
        return result<RevertData>("revert_transaction", "error", null, {
          diagnostics: [
            diagnostic("error", "transaction.unknown", `No agent transaction with id "${id}".`),
          ],
        });
      }

      const remaining = new Set(transaction.undoGroupIds);
      const undone: string[] = [];
      const diagnostics: RuntimeDiagnostic[] = [];

      // Undo is actor-local and pops this actor's newest group (§V41), so the loop stops
      // as soon as the top of the stack is not part of the transaction — reverting past
      // it would undo work that was never in the unit the user asked to revert.
      while (remaining.size > 0) {
        const history = await dispatch.query<HistorySummary>("graph.history", {});
        const top = history.undo[history.undo.length - 1];
        if (top === undefined || !remaining.has(top.id)) break;
        const dispatched = await dispatch.execute<unknown>("graph.undo", {}, false);
        if (dispatched.status !== "applied") {
          diagnostics.push(...dispatched.diagnostics);
          break;
        }
        remaining.delete(top.id);
        undone.push(top.id);
        presence.observeRevision(dispatched.revision);
      }

      presence.closeTransaction(id, remaining.size === 0 ? "reverted" : "partially-reverted");
      if (remaining.size > 0) {
        diagnostics.push(
          diagnostic(
            "warning",
            "transaction.partialRevert",
            `${undone.length} of ${transaction.undoGroupIds.length} edit groups were reverted; the rest are no longer at the top of this actor's history.`,
          ),
        );
      }

      const extras: ResultExtras = { diagnostics, transactionId: id };
      return result<RevertData>(
        "revert_transaction",
        remaining.size === 0 ? "ok" : "rejected",
        { transactionId: id, undoneGroupIds: undone, remainingGroupIds: [...remaining] },
        extras,
      );
    },

    async approve(proposalId): Promise<ToolResult> {
      // T1510b: an Allow on a grant card. The root writes the grant; nothing runs here —
      // the agent's next call is checked against the store like any other.
      const asked = grantAsks.get(proposalId);
      if (asked !== undefined) {
        grantAsks.delete(proposalId);
        const resolved = presence.resolveProposal(proposalId, "approved");
        options.onOperatorGrant?.(asked);
        return result(resolved?.tool ?? proposalId, "ok", { capability: asked }, { proposalId });
      }
      const entry = held.get(proposalId);
      const resolved = presence.resolveProposal(proposalId, "approved");
      if (entry === undefined || resolved === null) {
        return result(proposalId, "error", null, {
          diagnostics: [
            diagnostic("error", "proposal.unknown", `No pending proposal with id "${proposalId}".`),
          ],
        });
      }
      held.delete(proposalId);
      const outcome = await runTool(entry.tool, entry.input);
      if (outcome.status !== "ok" && outcome.status !== "validated") {
        presence.resolveProposal(proposalId, "failed");
      }
      return { ...outcome, proposalId };
    },

    reject(proposalId) {
      const resolved = presence.resolveProposal(proposalId, "rejected");
      held.delete(proposalId);
      const asked = grantAsks.get(proposalId);
      if (asked !== undefined) {
        grantAsks.delete(proposalId);
        declined.add(asked);
      }
      if (resolved === null) {
        return result<{ proposalId: string }>(proposalId, "error", null, {
          diagnostics: [
            diagnostic("error", "proposal.unknown", `No pending proposal with id "${proposalId}".`),
          ],
        });
      }
      return result("reject_proposal", "ok", { proposalId }, { proposalId });
    },

    pendingProposals: () =>
      presence.snapshot().proposals.filter((proposal) => proposal.status === "pending"),
  };
}

/** The error's constructor name only — never its message, which may quote document text. */
function nameOfThrown(thrown: unknown): string {
  if (thrown instanceof Error) return `The bus raised ${thrown.name}.`;
  return "The bus raised a non-Error value.";
}
