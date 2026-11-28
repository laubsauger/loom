import type { ShaderCheckData, ShaderCheckError } from "../../agent/index.ts";
import type { CompiledGraph } from "../../compiler/types.ts";
import type { LoomBackend } from "../backend/index.ts";
import { authoredPosition } from "../backend/wgsl-source-map.ts";

/**
 * T1860b / T1859b — DOES THIS NODE'S SHADER COMPILE NOW?
 *
 * An agent that edits a shader needs one fact back: whether the text it just stored
 * compiles. `get_diagnostics` cannot say, because the backend's verdicts accumulate (an
 * error that was fixed stays listed until a person presses Clear) and arrive with a frame.
 * So the question is asked directly: the plan compiled from the document AS IT IS NOW, the
 * passes that carry this node's code, each handed to the device's compiler
 * (`compileShader`, which builds no pipeline and renders nothing), and every message put
 * back on the author's parameter and line through the pass's source map (§V27, T1523b).
 *
 * A pass belongs to the node when it is the node's own, or when its source map names the
 * node (a Material · WGSL's code is drawn inside the Scene node's pass, T1535b). The plan
 * compile's own errors for the node (a `struct Params` it cannot reflect) are included:
 * such a node emits no pass, and "nothing to compile" would read as a clean answer.
 *
 * It reads nothing back and touches no retained program, so it is safe between frames.
 */
export async function checkNodeShaders(
  backend: Pick<LoomBackend, "compileShader">,
  plan: CompiledGraph | null,
  nodeId: string,
): Promise<ShaderCheckData> {
  if (plan === null) return { checked: false, ok: null, reason: "noPlan", passes: 0, errors: [] };

  const errors: ShaderCheckError[] = plan.diagnostics
    .filter((entry) => entry.severity === "error" && entry.nodeId === nodeId)
    .map((entry) => ({
      parameter: entry.source?.file ?? null,
      line: entry.source?.line ?? null,
      column: entry.source?.column ?? null,
      message: entry.message,
    }));

  let passes = 0;
  let validated = true;
  const said = new Set<string>();
  for (const pass of plan.passes) {
    if (pass.kind !== "effect" && pass.kind !== "draw" && pass.kind !== "dispatch") continue;
    const map = pass.sourceMap;
    const own = pass.nodeId === nodeId;
    if (!own && map?.some((span) => span.nodeId === nodeId) !== true) continue;
    passes += 1;
    const compiled = await backend.compileShader(pass.shader, { label: pass.id });
    if (!compiled.validated) {
      validated = false;
      continue;
    }
    for (const entry of compiled.diagnostics) {
      if (entry.severity !== "error") continue;
      const at =
        entry.source?.line === undefined ? undefined : { line: entry.source.line, column: entry.source.column ?? 1 };
      const authored = map === undefined || at === undefined ? undefined : authoredPosition(map, at);
      // In a pass shared with other nodes, an error on another node's text is not this node's.
      if (authored !== undefined && (authored.nodeId ?? pass.nodeId) !== nodeId) continue;
      if (authored === undefined && !own) continue;
      const error: ShaderCheckError =
        authored !== undefined
          ? { parameter: authored.parameter, line: authored.line, column: authored.column, message: entry.message }
          : map === undefined && at !== undefined
            ? // No map: the pass's text IS what the node wrote or generated; the device's position stands.
              { parameter: null, line: at.line, column: at.column, message: entry.message }
            : { parameter: null, line: null, column: null, message: `in the generated module (not your code): ${entry.message}` };
      const key = `${error.parameter}\u0000${error.line}\u0000${error.column}\u0000${error.message}`;
      if (said.has(key)) continue;
      said.add(key);
      errors.push(error);
    }
  }

  if (errors.length > 0) return { checked: true, ok: false, passes, errors };
  if (passes === 0) return { checked: false, ok: null, reason: "notInPlan", passes: 0, errors: [] };
  if (!validated) return { checked: false, ok: null, reason: "noValidator", passes, errors: [] };
  return { checked: true, ok: true, passes, errors: [] };
}
