/* global require, process, __dirname */
/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { join, resolve, sep } = require('node:path');
const { StartOptionsError, parseStartArguments, checkStartFile, readStartOptions, orderedDisplays, resolveDisplay,
  installUnattendedStart } = require('./unattended-start.cjs');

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
    { bank: 'presets_mirror', preset: 'On' }], play: true, display: '2' });
});

test('no start option is no start: the app opens as it always did', () => {
  assert.deepEqual(parse(['--production']), { rest: ['--production'], start: null });
});

test('a start file holds the same options, and its project path is relative to the file', () => {
  const file = join(cwd, 'rows', 'piece.start.json');
  const { start } = parse(['--start', 'rows/piece.start.json'], { [file]: JSON.stringify({ open: '../piece.loom.json',
    recall: ['presets_source=Live'], play: true, display: 'Projector' }) });
  assert.deepEqual(start, { file: join(cwd, 'piece.loom.json'), recalls: [{ bank: 'presets_source', preset: 'Live' }], play: true, display: 'Projector' });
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
  const start = { file: join(cwd, 'piece.loom.json'), recalls: [{ bank: 'b', preset: 'p' }], play: false, display: null };
  assert.deepEqual(readStartOptions(JSON.stringify(start)), start);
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
function harness({ start, display = null, presented = () => true, readFile = () => '{"project":true}' }) {
  const handlers = {};
  const printed = [];
  const failures = [];
  const timers = [];
  installUnattendedStart({ ipcMain: { handle(name, value) { handlers[name] = value; } }, origin: ORIGIN, start, display, presented, readFile,
    print: line => printed.push(line), fail: message => failures.push(message),
    schedule: (run, ms) => { timers.push({ run, ms, live: true }); return timers.at(-1); }, cancel: timer => { if (timer) timer.live = false; } });
  const sender = { mainFrame: {}, isDestroyed: () => false, getURL: () => `${ORIGIN}/` };
  return { handlers, printed, failures, timers, sender, event: { sender, senderFrame: sender.mainFrame } };
}
const start = { file: join(cwd, 'piece.loom.json'), recalls: [{ bank: 'presets_source', preset: 'Live' }], play: true, display: null };

test('the app is handed the start once, and the line a manager gates on names the file, the recalls and the display', () => {
  const display = displays[2];
  const h = harness({ start: { ...start, display: '3' }, display });
  assert.deepEqual(h.handlers['loom-start-take'](h.event), { fileName: 'piece.loom.json', text: '{"project":true}',
    recalls: start.recalls, play: true, present: true });
  // A reload of the page does not start again.
  assert.equal(h.handlers['loom-start-take'](h.event), null);
  h.handlers['loom-start-showing'](h.event);
  assert.deepEqual(h.printed, [`LOOM_DESKTOP_SHOWING ${JSON.stringify({ file: start.file, recalls: start.recalls, play: true,
    display: { number: 3, name: 'Projector', bounds: { x: 2560, y: 0, width: 1920, height: 1080 } } })}`]);
  assert.deepEqual(h.failures, []);
  assert.equal(h.timers[0].live, false, 'a start that is showing must not be timed out afterwards');
});

test('a start the page cannot carry out ends the app with its sentence and prints no SHOWING line', () => {
  const h = harness({ start });
  h.handlers['loom-start-take'](h.event);
  h.handlers['loom-start-failed'](h.event, 'Bank "presets_source": there is no preset "Lvie".');
  assert.deepEqual(h.failures, ['Start: Bank "presets_source": there is no preset "Lvie".']);
  assert.throws(() => h.handlers['loom-start-showing'](h.event), /No start is in progress/);
  assert.deepEqual(h.printed, []);
});

test('SHOWING is refused when the window is not full screen on the display the start named', () => {
  const h = harness({ start: { ...start, display: '3' }, display: displays[2], presented: () => false });
  h.handlers['loom-start-take'](h.event);
  h.handlers['loom-start-showing'](h.event);
  assert.deepEqual(h.printed, []);
  assert.deepEqual(h.failures, ['Start: the window is not full screen on display 3 "Projector"']);
});

test('a project that cannot be read when the app asks, and a start that shows nothing, both fail', () => {
  const unreadable = harness({ start, readFile: () => { throw new Error('EBUSY'); } });
  assert.equal(unreadable.handlers['loom-start-take'](unreadable.event), null);
  assert.match(unreadable.failures[0], /^Start: the project .*piece\.loom\.json cannot be read: EBUSY$/);
  const silent = harness({ start });
  silent.handlers['loom-start-take'](silent.event);
  silent.timers[0].run();
  assert.deepEqual(silent.failures, ['Start: piece.loom.json showed no frame within 180 seconds']);
});

test('without start options nothing is handed over, and only the app main frame may ask', () => {
  const none = harness({ start: null });
  assert.equal(none.handlers['loom-start-take'](none.event), null);
  assert.throws(() => none.handlers['loom-start-failed'](none.event, 'x'), /No start is in progress/);
  assert.deepEqual(none.failures, []);
  const h = harness({ start });
  assert.throws(() => h.handlers['loom-start-take']({ sender: h.sender, senderFrame: {} }), /requires the app main frame/);
  assert.throws(() => h.handlers['loom-start-take']({ sender: { ...h.sender, getURL: () => 'http://127.0.0.1:9999/' }, senderFrame: h.sender.mainFrame }),
    /requires the app main frame/);
  // The refusals above took nothing: the app's own frame is still served.
  assert.equal(h.handlers['loom-start-take'](h.event).fileName, 'piece.loom.json');
});
