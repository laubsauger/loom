import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import { setTimeout, clearTimeout } from 'node:timers';
import process from 'node:process';
import console from 'node:console';
import assert from 'node:assert/strict';

/*
 * T2026b: a manager stops its row with a kill, and the piece must go down with it.
 *
 * The literal bug, through the real launcher: SIGTERM after SHOWING ended the launcher at
 * once (Vite's own SIGTERM handler called process.exit) before it had stopped Electron,
 * which then ran on with no parent, still showing, for ten seconds to over two minutes.
 * Asserted on what a manager sees: the launcher is gone within its own 5 s kill plus
 * cleanup, and no app process of this checkout is left behind.
 *
 * Uses the development launcher's port and profile: do not run beside `pnpm desktop:dev`.
 * SIGTERM has no handler on Windows (a kill there ends the launcher outright, and the app
 * ends itself when its launcher is gone: `pnpm desktop:test --unattended` covers that).
 */
if (process.platform === 'win32') throw new Error('The SIGTERM stop smoke needs POSIX signals; it cannot run on Windows');
const root = fileURLToPath(new URL('../../../', import.meta.url));
const entry = fileURLToPath(new URL('../entry.cjs', import.meta.url));
const appProcesses = () => execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter(row => row.includes(entry));
assert.deepEqual(appProcesses(), [], 'another desktop app of this checkout is running');

const child = spawn(process.execPath, [fileURLToPath(new URL('../run.mjs', import.meta.url)),
  '--open', 'examples/E82-Set-List.loom.json', '--recall', 'presets_fx=dirty', '--play'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
let stoppedAt;
// 'exit', not 'close': a process left behind holds these pipes open, which is the bug.
const exited = new Promise((resolve, reject) => {
  child.once('error', reject);
  child.once('exit', (code, signal) => resolve({ code, signal, ms: Date.now() - stoppedAt }));
});
const collect = chunk => {
  output += String(chunk);
  if (stoppedAt === undefined && /^LOOM_DESKTOP_SHOWING /m.test(output)) {
    stoppedAt = Date.now();
    child.kill('SIGTERM');
  }
};
child.stdout.on('data', collect);
child.stderr.on('data', collect);
const timer = setTimeout(() => child.kill('SIGKILL'), 180000);
try {
  const result = await exited;
  assert.notEqual(stoppedAt, undefined, `The app never showed:\n${output}`);
  // The launcher's own exit, after it has stopped the app (0 when the app quit by itself, 1
  // when it had to be killed): never Vite's 143 on the signal, with the app left running.
  assert.equal(result.signal, null, output);
  assert.ok(result.code === 0 || result.code === 1, `The launcher exited ${result.code}\n${output}`);
  assert.ok(result.ms < 15000, `The launcher took ${result.ms} ms to go down after SIGTERM`);
  assert.deepEqual(appProcesses(), [], 'The app outlived its launcher');
  console.log('LOOM_DESKTOP_UNATTENDED_STOP_PASS', JSON.stringify({ ms: result.ms }));
} finally {
  clearTimeout(timer);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  for (const row of appProcesses()) { try { process.kill(Number(row.trim().split(/\s+/)[0]), 'SIGKILL'); } catch { /* already gone */ } }
}
