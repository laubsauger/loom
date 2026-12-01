import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

/**
 * A local file a file node's `file` names (Movie, Audio and Mesh File In), or why there is
 * none. ONE answer for every process that reads a document's files from disk: the offline
 * render (`offline-render.ts`) and the headless helper (`mcp/headless-server.ts`, T1899b). A relative
 * path is looked for beside the project (`directory`), under the repo's `public/` (where the
 * dev server serves it from), then in the working directory.
 */
export function localMediaFile(url: string, directory: string): { path: string } | { reason: string } {
  if (url.trim() === "") return { reason: "has no file" };
  if (url.startsWith("blob:")) return { reason: `names a browser blob: URL (${url}), which lives only in the tab that made it. Relink it to a file path or a file:// URL` };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) && !url.startsWith("file://")) return { reason: `names a remote URL (${url}); only local files are read here` };
  const path = url.startsWith("file://") ? fileURLToPath(url.split("#")[0]!) : decodeURIComponent(url.split("#")[0]!.split("?")[0]!);
  const candidates = isAbsolute(path) ? [path] : [resolve(directory, path), join(REPO_ROOT, "public", path), resolve(process.cwd(), path)];
  const found = candidates.find((candidate) => existsSync(candidate));
  return found === undefined ? { reason: `names ${url}, which is not a file here (looked at ${candidates.join(", ")})` } : { path: found };
}
