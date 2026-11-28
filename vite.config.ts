import { execSync } from "node:child_process";
import { fileURLToPath, URL } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { bridgeBrokerPlugin } from "./src/mcp/bridge-broker.ts";

/**
 * T705 follow-up: the commit the DEV SERVER started from, stamped into the bundle and
 * logged at boot. Exists because a whole debugging round was spent unable to answer
 * "is the fix even in the page you are looking at" — with several agents landing fixes
 * while dev servers and browser tabs stay open across them, the page has to say which
 * tree it came from. Read at config load, so it names the server's baseline; a stale
 * stamp after many HMR patches still tells you when the server last restarted.
 */
const buildCommit = (() => {
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
})();

const alias = (segment: string) => fileURLToPath(new URL(`./src/${segment}`, import.meta.url));

/**
 * T1041 — cross-origin isolation, so `onnxruntime-web` can actually use threads.
 *
 * Without COOP+COEP a page gets no `SharedArrayBuffer`, and ORT silently drops to ONE
 * wasm thread. Measured against the real inference worker through this dev server
 * (warm medians, 14-core machine): MODNet 512² 1030 ms → 250 ms with these headers
 * (4.1×, landing at the 224 ms isolated bench plus ~26 ms of pack+encode); pose
 * 21 ms → 12 ms. The multiple grows with model size — the missing headers, not the
 * model, were most of the wasm cost.
 *
 * `require-corp` (not `credentialless`, which Safari lacks): every cross-origin
 * resource must now arrive via CORS. The app's only cross-origin fetches are the
 * Hugging Face model downloads, which send `access-control-allow-origin: *` — verified
 * 2026-09-03 to be sufficient on its own under `require-corp`, with no CORP header
 * anywhere in the chain (T1048).
 *
 * GitHub Pages serves no custom headers, so these lines never reach the HOSTED build.
 * T1048 puts the same two headers back there with a service worker (`public/coi-sw.js`,
 * armed by `src/app/cross-origin-isolation.ts`) — which is a shim that can fail, so the
 * page still MEASURES `crossOriginIsolated` and says which regime it is in rather than
 * assume either this config or that worker reached it (§V827).
 */
const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  // T1314: profiling snapshots share node_modules, not their dependency prebundles.
  // A shared cache served old vgpu code with current backend code and blacked out sRGB.
  cacheDir: fileURLToPath(new URL("./.vite", import.meta.url)),
  define: {
    __BUILD_COMMIT__: JSON.stringify(buildCommit),
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
  },
  // T1851b: the dev server hands the local helper's page credential to its own page only.
  plugins: [react(), bridgeBrokerPlugin()],
  /**
   * §B151/T760: the inference worker (`use-model-inference.ts`) is a `new Worker(new
   * URL(...), { type: "module" })` that pulls onnxruntime-web, so its bundle code-splits.
   * Vite's default `worker.format` is "iife", and rollup refuses IIFE for a splitting
   * build — `pnpm build` failed outright for 7 commits while lint, typecheck and 5912
   * tests stayed green, because the test runner transforms workers instead of bundling
   * them and never exercises this path (§V753).
   */
  worker: {
    format: "es",
  },
  server: {
    headers: isolationHeaders,
    // Native build/model caches contain upstream HTML and many source files.
    // They must not reload the editor while an explicit preparation is running.
    // Agent worktrees are whole copies of this repository, config files and node_modules
    // included. A copy appearing or changing under the root reloaded the editor and dropped
    // an unsaved project (2026-11-28): parallel engine work must never reach a live session.
    watch: { ignored: ["**/.cache/**", "**/.claude/worktrees/**"] },
  },
  preview: { headers: isolationHeaders },
  resolve: {
    alias: {
      "@": alias(""),
      "@domain": alias("domain"),
      "@compiler": alias("compiler"),
      "@runtime": alias("runtime"),
      "@editor": alias("editor"),
      "@nodes": alias("nodes"),
      "@ui": alias("ui"),
      "@agent": alias("agent"),
      "@devices": alias("devices"),
    },
  },
});
