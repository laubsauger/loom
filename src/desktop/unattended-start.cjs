/* global require, module */
/* eslint-disable @typescript-eslint/no-require-imports */
const { isAbsolute, resolve, dirname, basename } = require('node:path');

/*
 * T2026b: AN UNATTENDED START. A manager process starts the app on a show machine and the
 * app must come up showing the piece: a project opened, presets recalled, playing, the
 * viewer full screen on a named display. These are START OPTIONS, read once by the launcher
 * (TouchDesigner's `-perform` on a named .toe, Notch's standalone playback of a named
 * block). They are not a remote-control surface: nothing here listens after the start.
 *
 * The path is granted by whoever started the launcher. The page never names a file: it
 * asks main for "the start", and main reads the one path the launcher was given.
 */

const FLAGS = new Set(['--open', '--recall', '--play', '--display', '--start', '--discard-unsaved']);
const USAGE = 'Start options: --open <project.loom.json> [--recall <bank>=<preset>]... [--play] [--display <number or name>] [--discard-unsaved], ' +
  'or --start <file.json> holding {"open": "...", "recall": ["bank=preset"], "play": true, "display": 2, "discardUnsaved": false}';

class StartOptionsError extends Error {}
const refuse = message => { throw new StartOptionsError(message); };

function parseRecall(value) {
  const at = typeof value === 'string' ? value.indexOf('=') : -1;
  const bank = at < 0 ? '' : value.slice(0, at).trim();
  const preset = at < 0 ? '' : value.slice(at + 1).trim();
  if (bank === '' || preset === '') refuse(`A recall is written <bank>=<preset>, for example presets_source=Live; got ${JSON.stringify(value)}`);
  return { bank, preset };
}

function parseDisplay(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return String(value);
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  return refuse(`A display is its number (1 is the primary display) or its name; got ${JSON.stringify(value)}`);
}

/** The options as the launcher hands them to main: one absolute path, checked values. */
function startOptions({ open, recall = [], play = false, display = null, discardUnsaved = false }, base) {
  if (typeof open !== 'string' || open.trim() === '') refuse(`A start needs a project to open. ${USAGE}`);
  if (!Array.isArray(recall)) refuse('"recall" is a list of "bank=preset" entries');
  if (typeof play !== 'boolean') refuse('"play" is true or false');
  if (typeof discardUnsaved !== 'boolean') refuse('"discardUnsaved" is true or false');
  return { file: resolve(base, open), recalls: recall.map(parseRecall), play, discardUnsaved,
    display: display === null || display === undefined ? null : parseDisplay(display) };
}

/**
 * Takes the start options out of the launcher's arguments. Returns the arguments left for
 * the launcher and the options, or null when none were given. `readFile` reads the
 * `--start` file; a relative project path in it is relative to that file, so a manager row
 * can keep the two side by side.
 */
function parseStartArguments(argv, { cwd, readFile }) {
  const rest = [];
  const flags = { recall: [] };
  let startFile;
  let any = false;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!FLAGS.has(flag)) { rest.push(flag); continue; }
    any = true;
    if (flag === '--play') { flags.play = true; continue; }
    if (flag === '--discard-unsaved') { flags.discardUnsaved = true; continue; }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) refuse(`${flag} needs a value. ${USAGE}`);
    index += 1;
    if (flag === '--recall') flags.recall.push(value);
    else if (flag === '--start') startFile = value;
    else if (flags[flag.slice(2)] !== undefined) refuse(`${flag} was given twice`);
    else flags[flag.slice(2)] = value;
  }
  if (!any) return { rest, start: null };
  if (startFile === undefined) return { rest, start: startOptions(flags, cwd) };
  if (flags.open !== undefined || flags.play !== undefined || flags.display !== undefined || flags.discardUnsaved !== undefined || flags.recall.length > 0)
    refuse('--start names a file that holds every start option; give it alone');
  const path = resolve(cwd, startFile);
  let text;
  try { text = readFile(path); }
  catch (error) { refuse(`Cannot read the start file ${path}: ${error.message}`); }
  let stored;
  try { stored = JSON.parse(text); }
  catch (error) { refuse(`The start file ${path} is not JSON: ${error.message}`); }
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) refuse(`The start file ${path} must hold one JSON object`);
  const unknown = Object.keys(stored).filter(key => !['open', 'recall', 'play', 'display', 'discardUnsaved'].includes(key));
  if (unknown.length > 0) refuse(`The start file ${path} has unknown entries: ${unknown.join(', ')}. ${USAGE}`);
  return { rest, start: startOptions(stored, dirname(path)) };
}

/** The launcher's check before anything is built: the project is a file that can be read. */
function checkStartFile(start, { stat, access }) {
  let found;
  try { found = stat(start.file); }
  catch { refuse(`The project ${start.file} does not exist`); }
  if (!found.isFile()) refuse(`The project ${start.file} is not a file`);
  try { access(start.file); }
  catch (error) { refuse(`The project ${start.file} cannot be read: ${error.message}`); }
}

/** What main accepts from the launcher's environment: the same shape, checked again. */
function readStartOptions(value) {
  if (value === undefined || value === '') return null;
  const stored = JSON.parse(value);
  if (typeof stored?.file !== 'string' || !isAbsolute(stored.file) || !Array.isArray(stored.recalls) ||
      typeof stored.play !== 'boolean' || typeof stored.discardUnsaved !== 'boolean' || (stored.display !== null && typeof stored.display !== 'string') ||
      !stored.recalls.every(each => typeof each?.bank === 'string' && typeof each?.preset === 'string'))
    throw new Error('Desktop start options are malformed');
  return { file: stored.file, recalls: stored.recalls.map(({ bank, preset }) => ({ bank, preset })), play: stored.play,
    discardUnsaved: stored.discardUnsaved, display: stored.display };
}

/**
 * The displays in one stable order: the primary first, then left to right, top to bottom.
 * Electron gives no order of its own, and the operating system's "identify" numbers are not
 * available to it, so the number a start names is a position in THIS list. The refusal
 * prints the list.
 */
function orderedDisplays(displays, primaryId) {
  return [...displays].sort((a, b) => (b.id === primaryId) - (a.id === primaryId) || a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y)
    .map((display, index) => ({ id: display.id, number: index + 1, name: display.label ?? '', bounds: { ...display.bounds }, primary: display.id === primaryId }));
}

function resolveDisplay(wanted, displays) {
  const found = /^\d+$/.test(wanted) ? displays.find(display => display.number === Number(wanted))
    : displays.find(display => display.name.toLowerCase() === wanted.toLowerCase());
  if (found) return found;
  const list = displays.map(({ number, name, bounds, primary }) =>
    `${number} "${name}" ${bounds.width}x${bounds.height} at ${bounds.x},${bounds.y}${primary ? ' (primary)' : ''}`).join('; ');
  return refuse(`Display ${JSON.stringify(wanted)} does not exist. Displays here: ${list}`);
}

/**
 * How long each step of a start may take, in ONE place. The page's waits are handed to it
 * with the start (`take`), and main's deadlines are derived from them, so main's is always
 * the outer one: a slow healthy start is ended by the step that was slow, with its own
 * sentence, never by a shorter outer clock.
 */
const START_LIMITS = Object.freeze({
  /** From main installing the start to the app asking for it: the page load and the boot. */
  askMs: 120000,
  /** The page's wait for one frame. It waits twice: after the recalls, and before SHOWING. */
  frameMs: 90000,
  /** The window's transition to full screen, which outlasts the page's request. */
  fullscreenMs: 15000,
  /** What the commands between the waits may take on top. */
  slackMs: 30000,
});
const shownWithinMs = limits => 2 * limits.frameMs + limits.fullscreenMs + limits.slackMs;

/**
 * Main's half. `take` hands the app's main frame the start once (a reload does not start
 * again); `showing` prints the line a manager gates on; `failed` ends the app non-zero.
 * `display` is resolved by the caller before any window exists; `presented` answers
 * whether the app window is full screen on it, and is asked until it is or the limit
 * passes, because the window's own transition ends after the page's request resolves.
 * `ended` runs once when the start is over, shown or failed.
 *
 * The clock starts HERE, not at `take`: a page that never asks (it did not load, or its
 * boot never settled) must end the start too.
 */
function installUnattendedStart({ ipcMain, origin, start, display, presented, ended = () => {}, readFile, print, fail, schedule, cancel,
  sleep, now = Date.now, limits = START_LIMITS }) {
  let state = start ? 'waiting' : 'none';
  let timer;
  const seconds = ms => Math.round(ms / 1000);
  const finish = () => { state = 'ended'; cancel(timer); ended(); };
  const end = message => { if (state === 'none' || state === 'ended') return; finish(); fail(`Start: ${message}`); };
  if (start) timer = schedule(() => end(`the app did not ask for its start within ${seconds(limits.askMs)} seconds of launching`), limits.askMs);
  const authorize = event => {
    const sender = event.sender;
    if (sender && !sender.isDestroyed() && event.senderFrame === sender.mainFrame && sender.getURL() === `${origin}/`) return;
    // The app window itself, at an address that is not the app: the start cannot go on,
    // and a refusal the page cannot report would leave the box up and showing nothing.
    if (sender && !sender.isDestroyed() && event.senderFrame === sender.mainFrame)
      end(`the app window is at ${sender.getURL()}, not at ${origin}/`);
    throw new Error('The start requires the app main frame');
  };
  ipcMain.handle('loom-start-take', event => {
    authorize(event);
    if (state !== 'waiting') return null;
    let text;
    try { text = readFile(start.file); }
    catch (error) { end(`the project ${start.file} cannot be read: ${error.message}`); return null; }
    state = 'taken';
    cancel(timer);
    const within = shownWithinMs(limits);
    timer = schedule(() => end(`${basename(start.file)} was not showing within ${seconds(within)} seconds of being opened`), within);
    return { fileName: basename(start.file), text, recalls: start.recalls, play: start.play, present: display !== null,
      discardUnsaved: start.discardUnsaved, frameTimeoutMs: limits.frameMs };
  });
  ipcMain.handle('loom-start-showing', async event => {
    authorize(event);
    if (state !== 'taken') throw new Error('No start is in progress');
    if (display !== null) {
      // The page says the viewer went full screen; main looks at the window itself.
      const until = now() + limits.fullscreenMs;
      while (!presented()) {
        if (state !== 'taken') return;
        if (now() >= until) {
          end(`the window did not become full screen on display ${display.number} "${display.name}" within ${seconds(limits.fullscreenMs)} seconds`);
          return;
        }
        await sleep(100);
      }
      if (state !== 'taken') return;
    }
    finish();
    print(`LOOM_DESKTOP_SHOWING ${JSON.stringify({ file: start.file, recalls: start.recalls, play: start.play,
      display: display === null ? null : { number: display.number, name: display.name, bounds: display.bounds } })}`);
  });
  ipcMain.handle('loom-start-failed', (event, message) => {
    authorize(event);
    if (state !== 'taken') throw new Error('No start is in progress');
    end(String(message).slice(0, 2000));
  });
}

module.exports = { USAGE, StartOptionsError, parseStartArguments, checkStartFile, readStartOptions, orderedDisplays, resolveDisplay, START_LIMITS, installUnattendedStart };
