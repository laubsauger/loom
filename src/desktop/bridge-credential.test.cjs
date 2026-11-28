/* global require, process */
/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { installBridgeCredential } = require('./bridge-credential.cjs');

const ORIGIN = 'http://127.0.0.1:5187';
function harness(file) {
  const directory = mkdtempSync(join(tmpdir(), 'loom-bridge-credential-'));
  if (file) writeFileSync(join(directory, 'bridge-43919.json'), JSON.stringify(file));
  let handler;
  installBridgeCredential({ ipcMain: { handle(name, value) { assert.equal(name, 'loom-bridge-credential'); handler = value; } },
    origin: ORIGIN, directory });
  const sender = { mainFrame: {}, isDestroyed: () => false, getURL: () => `${ORIGIN}/` };
  return { handler, sender, event: { sender, senderFrame: sender.mainFrame }, close: () => rmSync(directory, { recursive: true }) };
}
const live = { port: 43919, pid: process.pid, proxyToken: 'proxy-secret', pageToken: 'page-secret', startedAt: 1 };

test('the app main frame is handed the live helper page credential and nothing else from the file', () => {
  const h = harness(live);
  try { assert.deepEqual(h.handler(h.event), { pid: process.pid, token: 'page-secret' }); }
  finally { h.close(); }
});

test('a subframe, another origin and a destroyed sender are refused before the file is read', () => {
  const h = harness(live);
  try {
    // The legitimate caller is served, so the three refusals below are the guard's doing.
    assert.equal(h.handler(h.event).token, 'page-secret');
    assert.throws(() => h.handler({ sender: h.sender, senderFrame: {} }), /requires the app main frame/);
    assert.throws(() => h.handler({ sender: { ...h.sender, getURL: () => 'http://127.0.0.1:9999/' }, senderFrame: h.sender.mainFrame }),
      /requires the app main frame/);
    assert.throws(() => h.handler({ sender: { ...h.sender, isDestroyed: () => true }, senderFrame: h.sender.mainFrame }),
      /requires the app main frame/);
  } finally { h.close(); }
});

test('no file, a dead helper and a helper without a page credential all read as no helper', () => {
  const none = harness();
  // PID 2^22 + 1 is above the macOS and default Linux PID ceilings: nothing runs there.
  const dead = harness({ ...live, pid: 4194305 });
  const old = harness({ port: 43919, pid: process.pid, proxyToken: 'proxy-secret', startedAt: 1 });
  try {
    assert.equal(none.handler(none.event), null);
    assert.equal(dead.handler(dead.event), null);
    assert.equal(old.handler(old.event), null);
  } finally { none.close(); dead.close(); old.close(); }
});
