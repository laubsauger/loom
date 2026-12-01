import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * T1904b — THE HELPER'S FRONT HOLDS NO ENGINE.
 *
 * The front is the process an MCP client is connected to, and it is never replaced; the
 * engine behind it is, from the source on disk. So any engine module the front imports is a
 * copy no reload reaches: the stale catalogue this row exists to end, back again in one
 * `import` line. And the front must start when the engine's source does not parse, because
 * that is exactly when an agent needs it to say so.
 *
 * This walks what `serve.ts` (the entry point) imports at RUN time, from the source, and
 * fails on a module outside the front's folders. Type-only imports do not count: they are
 * erased before node runs the file.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Where a front module may live. */
const FRONT_FOLDERS = ["src/mcp/", "src/devices/"];

/**
 * Modules outside those folders that the front reads, each with why it is not engine code
 * that a reload must replace. A leaf: a module listed here may import nothing of ours that
 * is not listed too, which the walk checks by walking it.
 */
const FRONT_LEAVES: Readonly<Record<string, string>> = {
  "src/agent/capabilities.ts": "the spelling of the live-sources grant flag, which the command line is read with (`client-config.ts`); a flag is the front's, since a new grant needs a new start",
  "src/domain/osc/osc-address.ts": "the OSC address grammar the device hub parses messages with; it is the wire's, not the document's",
  "src/runtime/models/model-catalogue.ts": "the table of downloadable model files the models door serves; data, read by the door",
};

/** The engine's own modules under `src/mcp/`: reached by `fork`, never by `import`. */
const ENGINE_MODULES = ["src/mcp/headless-server.ts", "src/mcp/engine-child.ts"];

const aliases = Object.entries(
  (JSON.parse(readFileSync(join(ROOT, "tsconfig.app.json"), "utf8")) as { compilerOptions: { paths: Record<string, string[]> } }).compilerOptions.paths,
)
  .map(([pattern, targets]) => [pattern.replace(/\*$/, ""), (targets[0] ?? "").replace(/\*$/, "")] as const)
  .sort((left, right) => right[0].length - left[0].length);

function resolveImport(specifier: string, from: string): string | null {
  if (specifier.startsWith(".")) return resolve(dirname(from), specifier);
  for (const [prefix, target] of aliases) {
    if (specifier.startsWith(prefix)) return resolve(ROOT, target + specifier.slice(prefix.length));
  }
  return null; // a package or a node builtin
}

/** Every module of ours `entry` loads at run time, as paths relative to the checkout, with who imports it. */
function runtimeImports(entry: string): Map<string, string> {
  const importedBy = new Map<string, string>();
  const queue: Array<readonly [string, string]> = [[join(ROOT, entry), "(the entry point)"]];
  while (queue.length > 0) {
    const next = queue.pop();
    if (next === undefined) break;
    const [path, by] = next;
    const name = relative(ROOT, path).split("\\").join("/");
    if (importedBy.has(name) || !existsSync(path)) continue;
    importedBy.set(name, by);
    const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
    const follow = (specifier: string): void => {
      const target = resolveImport(specifier, path);
      if (target !== null) queue.push([target, name]);
    };
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const clause = node.importClause;
        const named = clause?.namedBindings;
        const erased =
          clause?.isTypeOnly === true ||
          (clause !== undefined &&
            clause.name === undefined &&
            named !== undefined &&
            ts.isNamedImports(named) &&
            named.elements.length > 0 &&
            named.elements.every((element) => element.isTypeOnly));
        if (!erased) follow(node.moduleSpecifier.text);
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
        if (!node.isTypeOnly) follow(node.moduleSpecifier.text);
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const argument = node.arguments[0];
        if (argument !== undefined && ts.isStringLiteral(argument)) follow(argument.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return importedBy;
}

describe("T1904b — the helper's front imports nothing a reload has to replace", () => {
  const front = runtimeImports("src/mcp/serve.ts");

  it("every module the entry point loads is the front's, or a named leaf", () => {
    const foreign = [...front]
      .filter(([module]) => !FRONT_FOLDERS.some((folder) => module.startsWith(folder)) && FRONT_LEAVES[module] === undefined)
      .map(([module, by]) => `${module} (imported by ${by})`);
    expect(
      foreign,
      "These modules are loaded by the helper's FRONT process, which is never reloaded: whatever they hold is the code the helper started with, for as long as the MCP connection lives. " +
        "Take what the front needs from the engine across `HelperEngine` (helper-front.ts) instead, as the tool schemas and the authoring notes are; " +
        "or, for a leaf that is not engine code, name it in FRONT_LEAVES with why.",
    ).toEqual([]);
  });

  it("does not load the engine's own modules, which it starts as a process", () => {
    expect(ENGINE_MODULES.filter((module) => front.has(module))).toEqual([]);
    // The walk is alive: it found the front's parts, and the engine does reach the catalogue.
    expect(front.has("src/mcp/bridge-host.ts")).toBe(true);
    expect(front.has("src/mcp/engine-host.ts")).toBe(true);
    expect(runtimeImports("src/mcp/engine-child.ts").has("src/nodes/definitions/index.ts")).toBe(true);
  });

  it("keeps FRONT_LEAVES honest: each is still loaded by the front", () => {
    for (const leaf of Object.keys(FRONT_LEAVES)) expect(front.has(leaf), `${leaf} is no longer imported by the front — delete the entry`).toBe(true);
  });
});
