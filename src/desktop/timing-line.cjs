/* global module */

/*
 * T2032b: THE TIMING LINE. A manager process starts the app on a show machine and keeps its
 * stdout. While the launcher asked for it (`--timing`, or any unattended start), the page
 * hands main one line of timing every five seconds (`src/app/use-desktop-timing.ts`) and
 * main prints it:
 *
 *   LOOM_TIMING {"v":1,"t":…,"s":5,"render":{…},"body":[…],"whip":[…]}
 *
 * The page writes the JSON (its keys, their order and what they mean: README.md, "The
 * timing line"); main only decides WHETHER a line is printed. Off, nothing is: the page
 * asks once and never sets its timer, and a line sent anyway is refused. On, a line is one
 * JSON object on one line, of bounded size, and no more often than the period allows, so a
 * page gone wrong cannot flood the log a manager keeps.
 */

/** The longest line printed, in characters: about ten times a show with two bodies and a stream. */
const MAX_LINE = 16384;
/** The page sends one line every five seconds; one sooner than this after the last is refused. */
const MIN_INTERVAL_MS = 4000;

/** What main accepts from the launcher's environment. */
function readTimingOption(value) {
  return value === '1';
}

function installTimingLine({ ipcMain, origin, enabled, print, now = Date.now }) {
  let last = -Infinity;
  const authorize = event => {
    const sender = event.sender;
    if (sender && !sender.isDestroyed() && event.senderFrame === sender.mainFrame && sender.getURL() === `${origin}/`) return;
    throw new Error('The timing line requires the app main frame');
  };
  ipcMain.handle('loom-timing-enabled', event => {
    authorize(event);
    return enabled;
  });
  ipcMain.handle('loom-timing-line', (event, text) => {
    authorize(event);
    if (!enabled) throw new Error('The timing line is off: start the app with --timing');
    if (typeof text !== 'string' || text.length > MAX_LINE) throw new Error(`A timing line is text of at most ${MAX_LINE} characters`);
    let value;
    try { value = JSON.parse(text); }
    catch { throw new Error('A timing line is one JSON object'); }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('A timing line is one JSON object');
    const at = now();
    if (at - last < MIN_INTERVAL_MS) throw new Error('Timing lines are five seconds apart');
    last = at;
    // Written again from the parsed value: one line whatever the page's text held, its keys in the page's order.
    print(`LOOM_TIMING ${JSON.stringify(value)}`);
  });
}

module.exports = { MAX_LINE, MIN_INTERVAL_MS, readTimingOption, installTimingLine };
