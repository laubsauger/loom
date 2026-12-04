import { build, createServer, preview } from 'vite';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import process from 'node:process';

const fixtures = {
  output: 'src/desktop/testing/output-fixture.ts',
  input: 'src/desktop/testing/input-fixture.ts',
  vision: 'src/desktop/testing/vision-graph-fixture.ts',
};

export function rendererBuildOptions(root, outDir, smoke) {
  return {
    outDir, emptyOutDir: true, manifest: true,
    rollupOptions: {
      // Smoke entry exports are called by Playwright, not another bundled module.
      preserveEntrySignatures: 'strict',
      input: Object.fromEntries([
        ['app', 'index.html'], ['output', 'src/desktop/output.html'],
        ['inference', 'src/desktop/inference.html'],
        ...(smoke ? Object.entries(fixtures).map(([name, path]) => [`fixture-${name}`, path]) : []),
      ].map(([name, path]) => [name, join(root, path)])),
    },
  };
}

export function rendererFixtureModules(manifest) {
  return Object.fromEntries(Object.entries(fixtures).map(([name, path]) => {
    if (manifest === undefined) return [name, `/${path}`];
    const entry = manifest[path];
    if (!entry?.isEntry || typeof entry.file !== 'string') throw new Error(`Missing compiled desktop fixture: ${path}`);
    return [name, `/${entry.file}`];
  }));
}

/*
 * T2026b: Vite's servers end the whole process themselves, on SIGTERM and when stdin ends
 * (`process.exit()` after closing the server). In the launcher that exit came before its
 * own stop: measured, a SIGTERM left Electron running with no parent for 10 s to over two
 * minutes, still showing, and the native services and temporary directories were never
 * retired. The launcher owns the process's exit, so what a server added is taken off again.
 */
export async function keepingProcessExit(create) {
  const term = process.listeners('SIGTERM');
  const end = process.stdin.listeners('end');
  try { return await create(); }
  finally {
    for (const listener of process.listeners('SIGTERM')) if (!term.includes(listener)) process.off('SIGTERM', listener);
    for (const listener of process.stdin.listeners('end')) if (!end.includes(listener)) process.stdin.off('end', listener);
  }
}

export async function startDesktopRenderer({ root, smoke, production, signal, port = smoke ? 5188 : 5187 }) {
  const network = { host: '127.0.0.1', port, strictPort: true };
  let directory;
  let closeServer;
  const close = async () => {
    try { await closeServer?.(); }
    finally { if (directory) await rm(directory, { recursive: true }); }
  };
  try {
    signal.throwIfAborted();
    let server;
    let fixtureModules;
    if (production) {
      directory = await mkdtemp(join(tmpdir(), 'loom-desktop-renderer-'));
      const buildOptions = rendererBuildOptions(root, directory, smoke);
      await build({ root, build: buildOptions });
      signal.throwIfAborted();
      if (smoke) fixtureModules = rendererFixtureModules(JSON.parse(await readFile(join(directory, '.vite/manifest.json'), 'utf8')));
      server = await keepingProcessExit(() => preview({ root, build: buildOptions, preview: network }));
      closeServer = () => new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()));
    } else {
      server = await keepingProcessExit(() => createServer({ root, server: { ...network, ...(smoke ? { watch: null, hmr: false } : {}) } }));
      closeServer = () => server.close();
      await server.listen();
      if (smoke) fixtureModules = rendererFixtureModules();
    }
    const address = server.httpServer.address();
    if (!address || typeof address !== 'object') throw new Error('Desktop renderer did not bind a TCP port');
    return { url: `http://127.0.0.1:${address.port}/`, fixtureModules, close };
  } catch (error) {
    await close();
    throw error;
  }
}
