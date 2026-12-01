/* global require */
/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate } = require('node:timers/promises');
const { installUnloadGate } = require('./unload-gate.cjs');
const UNSAVED = 'window.loomDesktop.lifecycle.hasUnsaved()';
// `answers` are the dialog's responses in turn: 0 is Cancel, 1 is leaving without saving.
function harness({ unsaved = false, answers = [] } = {}) {
  const window = new EventEmitter(), contents = new EventEmitter(), calls = [], errors = [], questions = [];
  window.webContents = contents;
  window.close = () => calls.push('close');
  // The unsaved question reads a flag and changes nothing, so it is answered, not recorded.
  contents.executeJavaScript = async script => {
    if (script === UNSAVED) { if (unsaved instanceof Error) throw unsaved; return unsaved; }
    calls.push(script);
  };
  contents.reload = () => { calls.push('reload'); };
  let resolve, reject;
  const drained = new Promise((yes, no) => { resolve = yes; reject = no; });
  installUnloadGate({ window, inputs: { retireOwner: owner => {
    assert.equal(owner, contents); calls.push('drain'); return drained;
  } }, ask: async options => { questions.push(options); calls.push('ask'); return answers.shift(); },
  onError: error => errors.push(String(error)) });
  return { window, contents, calls, errors, questions, resolve, reject };
}
const PREPARE = 'window.loomDesktop.lifecycle.prepareForUnload()';
const COMMIT = 'window.loomDesktop.lifecycle.commitUnload()';
test('reload resumes only after renderer preparation and confirmed GPU drainage', async () => {
  const h = harness();
  h.contents.emit('will-prevent-unload'); h.contents.emit('will-prevent-unload');
  await setImmediate();
  assert.deepEqual(h.calls, [PREPARE, 'drain']);
  h.resolve(); await setImmediate();
  assert.deepEqual(h.calls.slice(2), [COMMIT, 'reload']);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.questions, [], 'nothing unsaved, nothing asked');
});
test('close is resumed as close, never changed into reload', async () => {
  const h = harness(); h.window.emit('close'); h.contents.emit('will-prevent-unload');
  await setImmediate(); h.resolve(); await setImmediate();
  assert.equal(h.calls.at(-1), 'close');
  assert.deepEqual(h.questions, []);
});
test('failed drainage cannot authorize unload', async () => {
  const h = harness(); h.window.emit('close'); h.contents.emit('will-prevent-unload');
  await setImmediate(); h.reject(new Error('retained GPU lease')); await setImmediate();
  assert.deepEqual(h.calls, [PREPARE, 'drain']);
  assert.match(h.errors[0], /retained GPU lease/);
});

// Owner, 2026-12-01: closing with unsaved changes asks first, on the window, before any drain.
test('unsaved close asks before anything drains, and Cancel keeps the window as it was', async () => {
  const h = harness({ unsaved: true, answers: [0] });
  h.window.emit('close'); h.contents.emit('will-prevent-unload');
  await setImmediate();
  assert.deepEqual(h.calls, ['ask'], 'Cancel: no preparation, no drain, no close');
  const [question] = h.questions;
  assert.equal(question.message, 'This project has unsaved changes.');
  assert.match(question.detail, /autosave/);
  assert.deepEqual(question.buttons, ['Cancel', 'Quit without saving']);
  assert.equal(question.defaultId, 0); assert.equal(question.cancelId, 0);
  assert.deepEqual(h.errors, []);
});
test('unsaved close, Quit without saving: one question, then the drain, then one close', async () => {
  const h = harness({ unsaved: true, answers: [1] });
  h.window.emit('close'); h.contents.emit('will-prevent-unload'); h.contents.emit('will-prevent-unload');
  await setImmediate();
  assert.deepEqual(h.calls, ['ask', PREPARE, 'drain'], 'the drain still gates the leave');
  h.contents.emit('will-prevent-unload'); await setImmediate();
  assert.equal(h.questions.length, 1, 'a close during the drain does not ask again');
  h.resolve(); await setImmediate();
  assert.deepEqual(h.calls, ['ask', PREPARE, 'drain', COMMIT, 'close']);
  assert.deepEqual(h.errors, []);
});
test('unsaved reload asks with the reload button and resumes as reload', async () => {
  const h = harness({ unsaved: true, answers: [1] });
  h.contents.emit('will-prevent-unload');
  await setImmediate(); h.resolve(); await setImmediate();
  assert.deepEqual(h.questions[0].buttons, ['Cancel', 'Reload without saving']);
  assert.deepEqual(h.calls, ['ask', PREPARE, 'drain', COMMIT, 'reload']);
});
test('the close after a Cancel asks again, and a reload after a cancelled close stays a reload', async () => {
  const h = harness({ unsaved: true, answers: [0, 0, 1] });
  h.window.emit('close'); h.contents.emit('will-prevent-unload'); await setImmediate();
  h.window.emit('close'); h.contents.emit('will-prevent-unload'); await setImmediate();
  assert.deepEqual(h.calls, ['ask', 'ask']);
  assert.deepEqual(h.questions.map(question => question.buttons[1]), ['Quit without saving', 'Quit without saving']);
  h.contents.emit('will-prevent-unload'); await setImmediate(); h.resolve(); await setImmediate();
  assert.equal(h.questions[2].buttons[1], 'Reload without saving');
  assert.deepEqual(h.calls.slice(2), ['ask', PREPARE, 'drain', COMMIT, 'reload']);
});
test('a renderer that cannot say whether it is unsaved is asked about, not assumed clean', async () => {
  const h = harness({ unsaved: new Error('renderer busy'), answers: [0] });
  h.window.emit('close'); h.contents.emit('will-prevent-unload'); await setImmediate();
  assert.deepEqual(h.calls, ['ask']);
});
