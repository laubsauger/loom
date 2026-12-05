/* global require */
/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MAX_LINE, MIN_INTERVAL_MS, readTimingOption, installTimingLine } = require('./timing-line.cjs');

// T2032b: the log a manager keeps holds one timing line every five seconds when asked for, and nothing else from the page.
const origin = 'http://127.0.0.1:4173';
function harness({ enabled }) {
  const handlers = new Map();
  const printed = [];
  const clock = { now: 100000 };
  installTimingLine({ ipcMain: { handle: (name, run) => handlers.set(name, run) }, origin, enabled, print: line => printed.push(line), now: () => clock.now });
  const mainFrame = {};
  const event = { sender: { isDestroyed: () => false, mainFrame, getURL: () => `${origin}/` }, senderFrame: mainFrame };
  return { printed, clock, event, call: (name, ...args) => handlers.get(name)(event, ...args), as: (other, name, ...args) => handlers.get(name)(other, ...args) };
}

test('only the launcher turns the line on: its environment says 1 or it is off', () => {
  assert.equal(readTimingOption('1'), true);
  for (const value of [undefined, '', '0', 'true', 'yes']) assert.equal(readTimingOption(value), false);
});

test('on, a line is printed as LOOM_TIMING and one line of JSON, its keys in the order the page wrote them', () => {
  const h = harness({ enabled: true });
  assert.equal(h.call('loom-timing-enabled'), true);
  h.call('loom-timing-line', '{"v":1,"t":5,"s":5,"render":{"fps":60},"body":[],"whip":[]}');
  assert.deepEqual(h.printed, ['LOOM_TIMING {"v":1,"t":5,"s":5,"render":{"fps":60},"body":[],"whip":[]}']);
  // Text that spans lines is still one line in the log.
  h.clock.now += 5000;
  h.call('loom-timing-line', '{\n "v": 1,\n "n": "a\\nb"\n}');
  assert.equal(h.printed[1], 'LOOM_TIMING {"v":1,"n":"a\\nb"}');
  assert.equal(h.printed[1].includes('\n'), false);
});

test('off, the page is told so and a line sent anyway prints nothing', () => {
  const h = harness({ enabled: false });
  assert.equal(h.call('loom-timing-enabled'), false);
  assert.throws(() => h.call('loom-timing-line', '{"v":1}'), /--timing/);
  assert.deepEqual(h.printed, []);
});

test('a page gone wrong cannot fill the log: not JSON, not an object, too long, too soon, or not the app', () => {
  const h = harness({ enabled: true });
  assert.throws(() => h.call('loom-timing-line', 'LOOM_DESKTOP_SHOWING {}'), /one JSON object/);
  assert.throws(() => h.call('loom-timing-line', '[1]'), /one JSON object/);
  assert.throws(() => h.call('loom-timing-line', { v: 1 }), /text of at most/);
  assert.throws(() => h.call('loom-timing-line', JSON.stringify({ pad: 'x'.repeat(MAX_LINE) })), /text of at most/);
  const frame = {};
  assert.throws(() => h.as({ sender: { ...h.event.sender, mainFrame: {} }, senderFrame: frame }, 'loom-timing-line', '{"v":1}'), /main frame/);
  assert.throws(() => h.as({ sender: { ...h.event.sender, getURL: () => 'https://example.com/' }, senderFrame: h.event.senderFrame }, 'loom-timing-enabled'), /main frame/);
  assert.deepEqual(h.printed, []);
  // The legitimate case beside them: a line, the next one refused until the period has nearly passed.
  h.call('loom-timing-line', '{"v":1}');
  h.clock.now += MIN_INTERVAL_MS - 1;
  assert.throws(() => h.call('loom-timing-line', '{"v":1}'), /five seconds apart/);
  h.clock.now += 1;
  h.call('loom-timing-line', '{"v":1}');
  assert.equal(h.printed.length, 2);
});
