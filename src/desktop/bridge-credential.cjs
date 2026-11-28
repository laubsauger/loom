/* global require, module, process */
/* eslint-disable @typescript-eslint/no-require-imports */
const { readFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');

// T1851b: must name the file `src/mcp/bridge-handoff.ts` writes; `bridge-broker.test.ts`
// reads a handoff written by the real writer through this module and compares the defaults.
const DEFAULTS = Object.freeze({ directory: join(homedir(), '.loom'), port: 43919 });

const alive = pid => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
};

/** The live helper's page credential, or null. Never the proxy token, never the file. */
function readBridgeCredential({ directory = DEFAULTS.directory, port = DEFAULTS.port } = {}) {
  let record;
  try { record = JSON.parse(readFileSync(join(directory, `bridge-${port}.json`), 'utf8')); }
  catch { return null; } // No helper has run, or it left no file: there is nothing to hand over.
  if (!record || typeof record !== 'object' || record.port !== port || !alive(record.pid) ||
    typeof record.pageToken !== 'string' || record.pageToken.length === 0) return null;
  return { pid: record.pid, token: record.pageToken };
}

/** T1851b: the desktop broker. Main reads the 0600 handoff; only the app's main frame may ask. */
function installBridgeCredential({ ipcMain, origin, directory, port }) {
  ipcMain.handle('loom-bridge-credential', event => {
    if (!event.sender || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame ||
      event.sender.getURL() !== `${origin}/`) throw new Error('Bridge credential requires the app main frame');
    return readBridgeCredential({ directory, port });
  });
}

module.exports = { DEFAULTS, readBridgeCredential, installBridgeCredential };
