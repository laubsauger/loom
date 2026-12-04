/* global require, process, __dirname */
/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { join, resolve, sep } = require('node:path');
const { StartOptionsError, parseStartArguments, checkStartFile, readStartOptions, orderedDisplays, resolveDisplay,
  START_LIMITS, installUnattendedStart } = require('./unattended-start.cjs');

// T2026b: a show machine comes up showing the piece, or says in one sentence why not.
const cwd = resolve(sep, 'show');
const parse = (argv, files = {}) => parseStartArguments(argv, { cwd, readFile: path => {
  if (!(path in files)) throw new Error('ENOENT');
  return files[path];
} });

test('flags name the project, the recalls in order, play and the display, and leave the launcher its own arguments', () => {
  const { rest, start } = parse(['--production', '--open', 'piece.loom.json', '--recall', 'presets_source=Live',
    '--recall', 'presets_mirror = On', '--play', '--display', '2']);
  assert.deepEqual(rest, ['--production']);
  assert.deepEqual(start, { file: join(cwd, 'piece.loom.json'), recalls: [{ bank: 'presets_source', preset: 'Live' },
    { bank: 'presets_mirror', preset: 'On' }], play: true, discardUnsaved: false, display: '2' });
});

test('unsaved work in the app is replaced only when the launcher says so, as a flag or in the start file', () => {
  assert.equal(parse(['--open', 'a.loom.json']).start.discardUnsaved, false);
  assert.equal(parse(['--open', 'a.loom.json', '--discard-unsaved']).start.discardUnsaved, true);
  const file = join(cwd, 's.json');
  assert.equal(parse(['--start', 's.json'], { [file]: '{"open":"a.loom.json","discardUnsaved":true}' }).start.discardUnsaved, true);
  assert.throws(() => parse(['--start', 's.json'], { [file]: '{"open":"a.loom.json","discardUnsaved":"yes"}' }), /"discardUnsaved" is true or false/);
});

test('no start option is no start: the app opens as it always did', () => {
  assert.deepEqual(parse(['--production']), { rest: ['--production'], start: null });
});

test('a start file holds the same options, and its project path is relative to the file', () => {
  const file = join(cwd, 'rows', 'piece.start.json');
  const { start } = parse(['--start', 'rows/piece.start.json'], { [file]: JSON.stringify({ open: '../piece.loom.json',
    recall: ['presets_source=Live'], play: true, display: 'Projector' }) });
  assert.deepEqual(start, { file: join(cwd, 'piece.loom.json'), recalls: [{ bank: 'presets_source', preset: 'Live' }], play: true,
    discardUnsaved: false, display: 'Projector' });
  // A number in JSON is the same display as the flag's text.
  assert.equal(parse(['--start', 'rows/piece.start.json'], { [file]: '{"open":"a.loom.json","display":2}' }).start.display, '2');
});

test('what cannot be a start is refused with a sentence, never guessed at', () => {
  const refused = (argv, pattern, files) => assert.throws(() => parse(argv, files),
    error => error instanceof StartOptionsError && pattern.test(error.message));
  refused(['--recall', 'presets_source=Live'], /needs a project to open/);
  refused(['--open', 'a.loom.json', '--recall', 'Live'], /<bank>=<preset>.*"Live"/);
  refused(['--open', 'a.loom.json', '--recall', '=Live'], /<bank>=<preset>/);
  refused(['--open'], /--open needs a value/);
  refused(['--open', '--play'], /--open needs a value/);
  refused(['--open', 'a.loom.json', '--open', 'b.loom.json'], /--open was given twice/);
  refused(['--start', 'missing.json'], /Cannot read the start file/);
  const file = join(cwd, 's.json');
  refused(['--start', 's.json'], /is not JSON/, { [file]: '{' });
  refused(['--start', 's.json'], /unknown entries: fullscreen/, { [file]: '{"open":"a.loom.json","fullscreen":true}' });
  refused(['--start', 's.json'], /"play" is true or false/, { [file]: '{"open":"a.loom.json","play":"yes"}' });
  refused(['--start', 's.json', '--play'], /give it alone/, { [file]: '{"open":"a.loom.json"}' });
});

test('the launcher refuses a project that is missing, a directory or unreadable before it builds anything', () => {
  const start = { file: join(cwd, 'piece.loom.json') };
  const file = { isFile: () => true };
  assert.doesNotThrow(() => checkStartFile(start, { stat: () => file, access: () => {} }));
  assert.throws(() => checkStartFile(start, { stat: () => { throw new Error('ENOENT'); }, access: () => {} }), /piece\.loom\.json does not exist/);
  assert.throws(() => checkStartFile(start, { stat: () => ({ isFile: () => false }), access: () => {} }), /is not a file/);
  assert.throws(() => checkStartFile(start, { stat: () => file, access: () => { throw new Error('EACCES'); } }), /cannot be read: EACCES/);
});

test('the real launcher exits non-zero with one plain line for a missing project', () => {
  const result = spawnSync(process.execPath, [join(__dirname, 'run.mjs'), '--open', 'no-such-piece.loom.json', '--play'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^LOOM_DESKTOP_FAILED The project .*no-such-piece\.loom\.json does not exist\n$/);
});

test('main accepts only the shape the launcher writes', () => {
  assert.equal(readStartOptions(undefined), null);
  const start = { file: join(cwd, 'piece.loom.json'), recalls: [{ bank: 'b', preset: 'p' }], play: false, discardUnsaved: false, display: null };
  assert.deepEqual(readStartOptions(JSON.stringify(start)), start);
  assert.throws(() => readStartOptions(JSON.stringify({ ...start, discardUnsaved: undefined })), /malformed/);
  assert.throws(() => readStartOptions(JSON.stringify({ ...start, file: 'piece.loom.json' })), /malformed/);
  assert.throws(() => readStartOptions(JSON.stringify({ ...start, recalls: [{ bank: 'b' }] })), /malformed/);
});

const displays = orderedDisplays([
  { id: 7, label: 'Projector', bounds: { x: 2560, y: 0, width: 1920, height: 1080 } },
  { id: 3, label: 'Desk', bounds: { x: 0, y: 0, width: 2560, height: 1440 } },
  { id: 9, label: 'Wall', bounds: { x: -1920, y: 0, width: 1920, height: 1080 } },
], 3);

test('a display is its number, primary first then left to right, or its name', () => {
  assert.deepEqual(displays.map(each => [each.number, each.name]), [[1, 'Desk'], [2, 'Wall'], [3, 'Projector']]);
  assert.equal(resolveDisplay('3', displays).id, 7);
  assert.equal(resolveDisplay('projector', displays).id, 7);
});

test('a display that does not exist is refused, and the refusal lists the ones that do', () => {
  assert.throws(() => resolveDisplay('4', displays), error => error instanceof StartOptionsError &&
    error.message === 'Display "4" does not exist. Displays here: 1 "Desk" 2560x1440 at 0,0 (primary); 2 "Wall" 1920x1080 at -1920,0; 3 "Projector" 1920x1080 at 2560,0');
  assert.throws(() => resolveDisplay('Beamer', displays), /Display "Beamer" does not exist/);
});

const ORIGIN = 'http://127.0.0.1:5187';
const LIMITS = { askMs: 120000, frameMs: 90000, fullscreenMs: 1000, slackMs: 30000 };
function harness({ start, display = null, presented = () => true, readFile = () => '{"project":true}' }) {
  const handlers = {};
  const printed = [];
  const failures = [];
  const timers = [];
  let ended = 0;
  let clock = 0;
  installUnattendedStart({ ipcMain: { handle(name, value) { handlers[name] = value; } }, origin: ORIGIN, start, display, presented, readFile,
    ended: () => { ended += 1; }, print: line => printed.push(line), fail: message => failures.push(message), limits: LIMITS,
    // A fake clock: each sleep is the time it asked for, so a limit is reached without waiting for it.
    now: () => clock, sleep: async ms => { clock += ms; },
    schedule: (run, ms) => { timers.push({ run, ms, live: true }); return timers.at(-1); }, cancel: timer => { if (timer) timer.live = false; } });
  const sender = { mainFrame: {}, isDestroyed: () => false, getURL: () => `${ORIGIN}/` };
  return { handlers, printed, failures, timers, sender, ended: () => ended, event: { sender, senderFrame: sender.mainFrame } };
}
const start = { file: join(cwd, 'piece.loom.json'), recalls: [{ bank: 'presets_source', preset: 'Live' }], play: true, discardUnsaved: false, display: null };

test('the app is handed the start once, and the line a manager gates on names the file, the recalls and the display', async () => {
  const display = displays[2];
  const h = harness({ start: { ...start, display: '3', discardUnsaved: true }, display });
  assert.deepEqual(h.handlers['loom-start-take'](h.event), { fileName: 'piece.loom.json', text: '{"project":true}',
    recalls: start.recalls, play: true, present: true, discardUnsaved: true, frameTimeoutMs: LIMITS.frameMs });
  // A reload of the page does not start again.
  assert.equal(h.handlers['loom-start-take'](h.event), null);
  await h.handlers['loom-start-showing'](h.event);
  assert.deepEqual(h.printed, [`LOOM_DESKTOP_SHOWING ${JSON.stringify({ file: start.file, recalls: start.recalls, play: true,
    display: { number: 3, name: 'Projector', bounds: { x: 2560, y: 0, width: 1920, height: 1080 } } })}`]);
  assert.deepEqual(h.failures, []);
  assert.ok(h.timers.every(timer => !timer.live), 'a start that is showing must not be timed out afterwards');
});

test('a start the page cannot carry out ends the app with its sentence and prints no SHOWING line', async () => {
  const h = harness({ start });
  h.handlers['loom-start-take'](h.event);
  h.handlers['loom-start-failed'](h.event, 'Bank "presets_source": there is no preset "Lvie".');
  assert.deepEqual(h.failures, ['Start: Bank "presets_source": there is no preset "Lvie".']);
  await assert.rejects(async () => h.handlers['loom-start-showing'](h.event), /No start is in progress/);
  assert.deepEqual(h.printed, []);
});

test('the clock runs from the launch: an app that never asks for its start ends it, non-zero', () => {
  // The page asks only after it has loaded and its boot has settled. If that never happens
  // nothing else would end the start, and the box would stay up showing nothing.
  const h = harness({ start });
  assert.deepEqual(h.timers.map(timer => [timer.ms, timer.live]), [[LIMITS.askMs, true]]);
  h.timers[0].run();
  assert.deepEqual(h.failures, ['Start: the app did not ask for its start within 120 seconds of launching']);
  assert.equal(h.handlers['loom-start-take'](h.event), null);
  // Without start options no clock runs at all.
  assert.deepEqual(harness({ start: null }).timers, []);
});

test("main's deadline is the outer one: longer than every wait the page was handed, so the slow step names itself", () => {
  const h = harness({ start: { ...start, display: '3' }, display: displays[2] });
  const taken = h.handlers['loom-start-take'](h.event);
  assert.equal(h.timers[0].live, false, 'the wait for the app to ask ends when it asks');
  const outer = h.timers[1];
  // The page waits for a frame twice, then main waits for the window: all inside main's deadline.
  assert.ok(outer.ms > 2 * taken.frameTimeoutMs + LIMITS.fullscreenMs, `${outer.ms} ms is not outside the page's waits`);
  assert.equal(outer.ms, 2 * LIMITS.frameMs + LIMITS.fullscreenMs + LIMITS.slackMs);
  outer.run();
  assert.deepEqual(h.failures, ['Start: piece.loom.json was not showing within 211 seconds of being opened']);
  // And the shipped numbers keep that order.
  assert.ok(START_LIMITS.askMs > 0 && START_LIMITS.slackMs > 0 && START_LIMITS.fullscreenMs > 0 && START_LIMITS.frameMs > 0);
});

test('SHOWING waits for the window to finish becoming full screen, and says so when it never does', async () => {
  // The native transition ends after the page's request resolves: the first looks are "not yet".
  let looks = 0;
  const slow = harness({ start: { ...start, display: '3' }, display: displays[2], presented: () => (looks += 1) > 3 });
  slow.handlers['loom-start-take'](slow.event);
  await slow.handlers['loom-start-showing'](slow.event);
  assert.equal(slow.printed.length, 1);
  assert.deepEqual(slow.failures, []);

  const never = harness({ start: { ...start, display: '3' }, display: displays[2], presented: () => false });
  never.handlers['loom-start-take'](never.event);
  await never.handlers['loom-start-showing'](never.event);
  assert.deepEqual(never.printed, []);
  assert.deepEqual(never.failures, ['Start: the window did not become full screen on display 3 "Projector" within 1 seconds']);
});

test('the start is over exactly once, shown or failed: that is when main takes the full screen grant back', async () => {
  const shown = harness({ start: { ...start, display: '3' }, display: displays[2] });
  shown.handlers['loom-start-take'](shown.event);
  assert.equal(shown.ended(), 0, 'the grant is needed until the start is showing');
  await shown.handlers['loom-start-showing'](shown.event);
  assert.equal(shown.ended(), 1);
  const failed = harness({ start });
  failed.handlers['loom-start-take'](failed.event);
  failed.handlers['loom-start-failed'](failed.event, 'no');
  failed.timers.forEach(timer => timer.run()); // a late clock cannot fail it twice
  assert.equal(failed.ended(), 1);
  assert.deepEqual(failed.failures, ['Start: no']);
});

test('a project that cannot be read when the app asks fails the start', () => {
  const unreadable = harness({ start, readFile: () => { throw new Error('EBUSY'); } });
  assert.equal(unreadable.handlers['loom-start-take'](unreadable.event), null);
  assert.match(unreadable.failures[0], /^Start: the project .*piece\.loom\.json cannot be read: EBUSY$/);
});

test('the app window at another address ends the start instead of leaving it to hang; a subframe ends nothing', () => {
  const h = harness({ start });
  // A subframe is refused and the start goes on: it is not the app asking.
  assert.throws(() => h.handlers['loom-start-take']({ sender: h.sender, senderFrame: {} }), /requires the app main frame/);
  assert.deepEqual(h.failures, []);
  assert.equal(h.handlers['loom-start-take'](h.event).fileName, 'piece.loom.json');
  // The window itself somewhere else: the page can neither take nor report, so main ends it.
  const lost = harness({ start });
  const elsewhere = { ...lost.sender, getURL: () => 'http://127.0.0.1:5187/?example=E1' };
  assert.throws(() => lost.handlers['loom-start-take']({ sender: elsewhere, senderFrame: lost.sender.mainFrame }), /requires the app main frame/);
  assert.deepEqual(lost.failures, ['Start: the app window is at http://127.0.0.1:5187/?example=E1, not at http://127.0.0.1:5187/']);
  assert.equal(lost.ended(), 1);
});

test('without start options nothing is handed over and nothing can be failed', () => {
  const none = harness({ start: null });
  assert.equal(none.handlers['loom-start-take'](none.event), null);
  assert.throws(() => none.handlers['loom-start-failed'](none.event, 'x'), /No start is in progress/);
  const elsewhere = { ...none.sender, getURL: () => 'http://127.0.0.1:9999/' };
  assert.throws(() => none.handlers['loom-start-take']({ sender: elsewhere, senderFrame: none.sender.mainFrame }), /requires the app main frame/);
  assert.deepEqual(none.failures, []);
});
