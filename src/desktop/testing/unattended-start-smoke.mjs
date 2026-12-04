import assert from 'node:assert/strict';
import console from 'node:console';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout, clearTimeout } from 'node:timers';
import process from 'node:process';
import unattended from '../unattended-start.cjs';

/*
 * T2026b: the unattended start through the app a manager launches: the normal entry, no
 * debugger attached, read the way a manager reads it (stdout, stderr, the exit code).
 * A shipped example with three preset banks is the project.
 */
const PROJECT = 'examples/E82-Set-List.loom.json';

function launch({ executable, entry, env, root, onStarted }, argv, until, extraEnv = {}) {
  const { start } = unattended.parseStartArguments(argv, { cwd: root, readFile: path => readFileSync(path, 'utf8') });
  const child = spawn(executable, [entry], { env: { ...env, LOOM_DESKTOP_START_OPTIONS: JSON.stringify(start), ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  onStarted(child);
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    let showing;
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`Unattended start timed out\n${out}\n${err}`)); }, 150000);
    child.stdout.on('data', chunk => {
      out += String(chunk);
      const line = /^LOOM_DESKTOP_SHOWING (.+)$/m.exec(out);
      if (!line || showing) return;
      showing = JSON.parse(line[1]);
      if (until === 'showing') child.kill('SIGTERM');
      else if (typeof until === 'function') until();
    });
    child.stderr.on('data', chunk => { err += String(chunk); });
    child.once('error', reject);
    child.once('close', code => { clearTimeout(timer); resolve({ code, showing, out, err }); });
  });
}

export async function verifyUnattendedStart(host) {
  const file = join(host.root, PROJECT);

  // The piece comes up: opened, recalled, playing, and the line a manager gates on names it.
  const shown = await launch(host, ['--open', PROJECT, '--recall', 'presets_fx=dirty', '--recall', 'presets_looks=noon', '--play'], 'showing');
  assert.deepEqual(shown.showing, { file, recalls: [{ bank: 'presets_fx', preset: 'dirty' }, { bank: 'presets_looks', preset: 'noon' }],
    play: true, display: null }, shown.out + shown.err);
  assert.doesNotMatch(shown.err, /LOOM_DESKTOP_FAILED/);

  // Full screen on a display that exists (the primary: the only one every machine has).
  const filled = await launch(host, ['--open', PROJECT, '--display', '1'], 'showing');
  assert.equal(filled.showing?.display?.number, 1, filled.out + filled.err);
  assert.doesNotMatch(filled.err, /LOOM_DESKTOP_FAILED/);

  // A preset the bank does not hold ends the start: non-zero, one sentence, no SHOWING line.
  const wrongPreset = await launch(host, ['--open', PROJECT, '--recall', 'presets_fx=filthy', '--play'], 'exit');
  assert.equal(wrongPreset.code, 1, wrongPreset.out + wrongPreset.err);
  assert.equal(wrongPreset.showing, undefined);
  assert.match(wrongPreset.err, /LOOM_DESKTOP_FAILED Start: .*filthy/);

  const wrongBank = await launch(host, ['--open', PROJECT, '--recall', 'presets_nowhere=dirty'], 'exit');
  assert.equal(wrongBank.code, 1, wrongBank.out + wrongBank.err);
  assert.match(wrongBank.err, /LOOM_DESKTOP_FAILED Start: The bank "presets_nowhere" does not exist in this project\. Its banks: .*presets_fx/);

  const wrongDisplay = await launch(host, ['--open', PROJECT, '--display', '99'], 'exit');
  assert.equal(wrongDisplay.code, 1, wrongDisplay.out + wrongDisplay.err);
  assert.equal(wrongDisplay.showing, undefined);
  assert.match(wrongDisplay.err, /LOOM_DESKTOP_FAILED Start: Display "99" does not exist\. Displays here: 1 /);

  // A file that is not a project: the launcher's check passes (it exists), the app refuses it.
  const notProject = await launch(host, ['--open', 'package.json'], 'exit');
  assert.equal(notProject.code, 1, notProject.out + notProject.err);
  assert.match(notProject.err, /LOOM_DESKTOP_FAILED Start: .*not a project this build can open/);

  // A launcher killed outright runs no handler (every kill on Windows): the app, shown and
  // playing, ends itself rather than run on with nothing owning it. A stand-in process
  // is its launcher here, killed once the app is showing.
  const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const gone = await launch(host, ['--open', PROJECT, '--play'], () => owner.kill('SIGKILL'), { LOOM_DESKTOP_LAUNCHER_PID: String(owner.pid) });
  assert.equal(gone.code, 1, gone.out + gone.err);
  assert.notEqual(gone.showing, undefined, 'the app was shown before its launcher went');
  assert.match(gone.err, /LOOM_DESKTOP_FAILED The launcher that owns this app is gone/);

  console.log('LOOM_DESKTOP_UNATTENDED_START_PASS');
}
