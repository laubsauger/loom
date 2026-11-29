/* global require, module, __dirname */
/* eslint-disable @typescript-eslint/no-require-imports */
const { join } = require('node:path');
const timers = require('node:timers');
const { performance } = require('node:perf_hooks');
const { webPreferences } = require('./policy.cjs');
const { AbortController } = globalThis;

/**
 * Main owns capture, Python session and imported result until GPU-aware ACK.
 *
 * T1877b: the stages overlap. One result used to hold everything until the page had given
 * it back: 73 ms a result against 24 ms of inference. Now
 *   - the capture window is free for the next picture as soon as its input texture is here,
 *   - one captured input may wait while the worker runs the one before it,
 *   - the worker is told to let go of a result (`retire`) as soon as it is imported, and
 *     starts on the waiting input at once, while the page still takes the last result,
 *   - the client's own reference keeps each result readable until Chromium reports every
 *     GPU reference gone (`drop`); several results may be in that state.
 * Results reach the page in the order they were made. Shutdown still waits for every lease.
 * Two session kinds share it (T1818b): Person Mask (`vision`) and Depth Pro 2 on
 * Core ML (`depth`), the same capture, transport, lease and drain rules, and one
 * session cap, because both ride the one native XPC client.
 */
/** One result's stages, and what they amount to: `cycleMs` is result to result, `idleMs` the worker's rest inside it. */
const TIMING_STAGES = ['captureMs', 'queueMs', 'inferMs', 'deliverMs', 'holdMs', 'idleMs', 'cycleMs'];

function installNativeInference({ ipcMain, BrowserWindow, sharedTexture, workers, depth = null, origin, now = () => performance.now() }) {
  const records = new Map();
  const preparations = new Map();
  const authorize = event => {
    if (event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame || event.sender.getURL() !== `${origin}/`)
      throw new Error('Native inference requires the app main frame');
  };
  const owned = (event, name, kind) => {
    authorize(event);
    const record = records.get(name);
    if (!record || record.owner !== event.sender || record.frame !== event.senderFrame || record.kind !== kind)
      throw new Error('Native inference session is not owned by this renderer');
    return record;
  };
  const extent = values => {
    if (!values.every(value => Number.isInteger(value) && value > 0 && value <= 8192)) throw new Error('Invalid native inference extent');
  };
  const changed = record => { for (const fn of [...record.waiters]) fn(); };
  /*
   * T1877b: where a result's time goes, as a running mean per stage:
   *   capture  the capture window asked -> its input texture arrived (paint)
   *   queue    the input waited for the worker to finish the one before it
   *   infer    the worker ran (the hop to it and the model)
   *   deliver  the answer -> the result texture is with the page
   *   hold     the page has it -> every GPU reference to it is gone
   *   cycle    this answer since the last answer: 1000 / cycle is the result rate
   *   idle     how much of that cycle the worker spent waiting for an input
   * deliver and hold no longer delay the next result; they run beside it. A result is
   * folded in when its lease ends, so every number is a finished one.
   */
  const fold = (record, marks, released) => {
    const sample = { captureMs: marks.paint - marks.request, queueMs: marks.start - marks.paint, inferMs: marks.infer - marks.start,
      deliverMs: marks.sent - marks.infer, holdMs: released - marks.sent, idleMs: marks.idle, cycleMs: marks.cycle };
    record.timing ??= {};
    for (const stage of TIMING_STAGES) {
      const value = sample[stage];
      if (!Number.isFinite(value)) continue;
      record.timing[stage] = record.timing[stage] === undefined ? value : record.timing[stage] + (value - record.timing[stage]) * 0.2;
    }
  };
  const fault = (record, error) => {
    record.error ??= String(error);
    timers.clearTimeout(record.pending?.timer);
    record.pending?.reject(error instanceof Error ? error : new Error(String(error)));
    record.pending = null;
    if (record.queued && !record.busy) { record.queued.texture.release(); record.queued = null; }
    changed(record);
  };
  const drained = record => !record.busy && !record.queued && record.leases.size === 0;
  /** Every GPU reference to a result is gone: the client lets go of its surface. */
  async function drop(record, lease) {
    if (lease.dropped) { fault(record, new Error('Duplicate native inference GPU release')); return; }
    lease.dropped = true;
    try {
      await record.worker.drop(lease.result.sequence);
      record.leases.delete(lease);
      if (lease.marks.sent !== undefined) fold(record, lease.marks, now());
      changed(record);
    } catch (error) { record.quarantined = true; fault(record, error); }
  }
  /** Beside the next inference, never before it: the page takes the result when it can. */
  async function deliver(record, lease) {
    const { result } = lease;
    try {
      await sharedTexture.sendSharedTexture({ frame: record.frame, importedSharedTexture: lease.imported },
        { session: record.name, sequence: result.sequence, width: result.width, height: result.height, coverage: result.coverage });
      lease.marks.sent = now();
      record.frames++;
    } catch (error) { fault(record, error); }
    finally {
      try { lease.imported.release(); }
      catch (error) { record.quarantined = true; fault(record, error); }
    }
  }
  async function infer(record, texture, marks) {
    const { inputWidth, inputHeight, outputWidth, outputHeight } = record.extent;
    let accepted = false, inputDone = false, lease;
    try {
      const info = texture.textureInfo;
      if (info.pixelFormat !== 'bgra' || info.codedSize.width !== inputWidth || info.codedSize.height !== Math.ceil(inputHeight * 4 / 3))
        throw new Error('Native inference capture format/size changed');
      // A depth stream restarts at the frame after its reset, never mid-frame.
      if (record.resetPending) { record.resetPending = false; await record.worker.reset(); }
      marks.start = now();
      const request = record.worker.infer(info.handle.ioSurface, [inputWidth, inputHeight], [outputWidth, outputHeight]);
      accepted = true;
      const result = await request;
      marks.infer = now();
      marks.idle = record.inferred === undefined ? NaN : Math.max(0, marks.start - record.inferred);
      marks.cycle = record.inferred === undefined ? NaN : marks.infer - record.inferred;
      record.inferred = marks.infer;
      record.coverage = result.coverage;
      record.producerPid = result.producerPid;
      inputDone = true; texture.release();
      // The worker lets go now and is free for the next input. An uncertain answer here
      // leaves its result with the client for good: nothing may be reused.
      try { await record.worker.retire(result.sequence); }
      catch (error) { record.quarantined = true; throw error; }
      lease = { result, imported: null, dropped: false, marks };
      record.leases.add(lease);
      if (record.closed) { await drop(record, lease); return; }
      if (result.width !== outputWidth || result.height !== outputHeight) throw new Error('Native inference result extent changed');
      lease.imported = sharedTexture.importSharedTexture({ textureInfo: {
        pixelFormat: 'rgbaf16', codedSize: { width: result.width, height: result.height },
        // Identity color conversion: these floats are measurements, NOT a
        // display image. The graph samples their numerical values unchanged.
        colorSpace: { primaries: 'bt709', transfer: 'srgb', matrix: 'rgb', range: 'full' },
        handle: { ioSurface: result.handle },
      }, allReferencesReleased: () => { void drop(record, lease); } });
      void deliver(record, lease);
    } catch (error) {
      if (!inputDone && (!accepted || error.code === 'VISION_REQUEST_REFUSED')) { texture.release(); inputDone = true; }
      if (!inputDone) { record.quarantined = true; record.inputTexture = texture; }
      if (lease && !lease.imported && !lease.dropped) await drop(record, lease);
      fault(record, error);
    }
  }
  /** Runs the waiting input, then whatever was captured meanwhile, one at a time. */
  async function pump(record) {
    while (record.queued && !record.busy) {
      const { texture, marks } = record.queued;
      record.queued = null;
      if (record.closed || record.error) { texture.release(); break; }
      record.busy = true;
      // The slot is free again: a capture that was waiting for it may paint now.
      if (record.pending && record.waiting) { record.waiting = false; record.contents.startPainting(); }
      await infer(record, texture, marks);
      record.busy = false;
    }
    changed(record);
  }
  function close(record) {
    if (record.closing) return record.closing;
    record.closed = true;
    if (record.window && !record.window.isDestroyed()) record.window.webContents.stopPainting();
    timers.clearTimeout(record.pending?.timer);
    record.pending?.resolve({ kind: 'closed' });
    record.pending = null;
    if (record.queued && !record.busy) { record.queued.texture.release(); record.queued = null; }
    record.closing = (async () => {
      await record.opening;
      await new Promise((resolve, reject) => {
        const done = error => { timers.clearTimeout(timer); record.waiters.delete(check); if (error) reject(error); else resolve(); };
        const check = () => {
          if (record.quarantined) done(new Error(record.error ?? 'Native inference retains uncertain GPU leases'));
          else if (drained(record)) done();
        };
        const timer = timers.setTimeout(() => done(new Error('Native inference GPU drainage timed out')), 15000);
        record.waiters.add(check); check();
      });
      await record.worker.close();
      if (record.window && !record.window.isDestroyed()) record.window.close();
      for (const [event, listener] of Object.entries(record.listeners)) record.owner.removeListener(event, listener);
      records.delete(record.name);
    })();
    return record.closing;
  }
  async function open(event, kind, name, acquire, inputWidth, inputHeight, outputWidth, outputHeight) {
    if (records.has(name) || records.size >= 8) throw new Error('Native inference session cap reached');
    const record = { kind, name, owner: event.sender, frame: event.senderFrame, worker: null, window: null,
      opening: null, closing: null, busy: false, closed: false, quarantined: false, leases: new Set(), queued: null, waiting: false,
      pending: null, extent: { inputWidth, inputHeight, outputWidth, outputHeight },
      error: null, waiters: new Set(), frames: 0, listeners: {}, resetPending: false, timing: null, marks: null };
    records.set(name, record);
    const leave = () => { void close(record).catch(error => fault(record, error)); };
    record.listeners = { destroyed: leave, 'render-process-gone': leave, 'did-navigate': leave };
    for (const [eventName, listener] of Object.entries(record.listeners)) record.owner.on(eventName, listener);
    record.opening = (async () => {
      record.worker = await acquire();
      if (record.closed) return;
      const height = Math.ceil(inputHeight * 4 / 3);
      const window = new BrowserWindow({ width: inputWidth, height, show: false, useContentSize: true,
        webPreferences: { ...webPreferences, preload: join(__dirname, 'inference-preload.cjs'), backgroundThrottling: false,
          offscreen: { useSharedTexture: true, sharedTexturePixelFormat: 'argb', deviceScaleFactor: 1 } } });
      record.window = window;
      const contents = window.webContents;
      record.contents = contents;
      // T1855b: a capture waits for this window's next animation frame and then its next
      // paint. At the offscreen default of 60 Hz that is up to 33 ms per model run, a whole
      // 30 fps frame; 240 Hz is Electron's ceiling. It paints only while a capture is pending.
      contents.setFrameRate(240);
      contents.stopPainting();
      window.once('closed', leave);
      contents.on('render-process-gone', leave);
      contents.on('paint', event => {
        const texture = event.texture;
        if (!texture) { if (record.pending) fault(record, new Error('Native inference capture returned no GPU texture')); return; }
        if (!record.pending || record.closed || record.queued || record.error) { texture.release(); return; }
        contents.stopPainting(); timers.clearTimeout(record.pending.timer);
        const marks = record.marks ?? {}; marks.paint = now();
        record.queued = { texture, marks };
        // Capture credit: the input is here, so the window may take the next picture while
        // this one is inferred. At most one input waits; the next request paints when it left.
        const pending = record.pending; record.pending = null;
        pending.resolve({ kind: 'completed' });
        void pump(record);
      });
      await window.loadURL(`${origin}/src/desktop/inference.html?name=${name}&width=${inputWidth}&height=${height}`);
    })();
    try { await record.opening; return name; }
    catch (error) {
      fault(record, error);
      // Startup owns no submitted frame. Retire any acquired worker/window, but
      // keep a failed cleanup visible rather than silently discarding its slot.
      if (record.worker) await record.worker.close();
      if (record.window && !record.window.isDestroyed()) record.window.destroy();
      for (const [eventName, listener] of Object.entries(record.listeners)) record.owner.removeListener(eventName, listener);
      records.delete(name); throw error;
    }
  }
  ipcMain.handle('loom-native-vision-open', async (event, name, inputWidth, inputHeight, outputWidth, outputHeight) => {
    authorize(event); extent([inputWidth, inputHeight, outputWidth, outputHeight]);
    if (typeof name !== 'string' || !/^loom-native-vision-[a-f0-9-]{36}$/.test(name)) throw new Error('Invalid native inference name');
    return open(event, 'vision', name, () => workers.open(), inputWidth, inputHeight, outputWidth, outputHeight);
  });
  ipcMain.handle('loom-native-vision-frame', event => {
    const record = [...records.values()].find(record => record.contents === event.sender);
    if (!record || record.closed || event.senderFrame !== event.sender.mainFrame) throw new Error('Unknown native inference capture frame');
    if (record.error) throw new Error(record.error);
    if (record.pending) throw new Error('Native inference capture is busy');
    record.marks = { request: now() };
    return new Promise((resolve, reject) => {
      record.pending = { resolve, reject, timer: timers.setTimeout(() => {
        event.sender.stopPainting();
        fault(record, new Error('Native inference GPU capture timed out before submission'));
      }, 15000) };
      // An input already waits for the worker: this capture paints when that one has left.
      if (record.queued) { record.waiting = true; return; }
      // invalidate() composites Electron's CPU backing bitmap and can emit a
      // texture-less paint even in shared-texture mode. Resume the GPU consumer;
      // the renderer has already submitted the new ImageBitmap to its compositor.
      event.sender.startPainting();
    });
  });
  for (const kind of depth ? ['vision', 'depth'] : ['vision']) {
    ipcMain.handle(`loom-native-${kind}-close`, (event, name) => {
      authorize(event);
      if (!records.has(name)) return;
      return close(owned(event, name, kind));
    });
    ipcMain.handle(`loom-native-${kind}-status`, (event, name) => {
      const record = owned(event, name, kind);
      return { frames: record.frames, busy: !drained(record), error: record.error,
        timing: record.timing ? { ...record.timing } : null };
    });
  }
  if (depth) {
    ipcMain.handle('loom-native-depth-probe', event => { authorize(event); return depth.models.probe(); });
    ipcMain.handle('loom-native-depth-open', async (event, name, modelId, functionName, inputWidth, inputHeight,
      outputWidth, outputHeight) => {
      authorize(event); extent([inputWidth, inputHeight, outputWidth, outputHeight]);
      if (typeof name !== 'string' || !/^loom-native-depth-[a-f0-9-]{36}$/.test(name)) throw new Error('Invalid native depth name');
      if (!depth.models.ids.includes(modelId)) throw new Error('Unknown native depth model');
      const size = depth.models.functions.includes(functionName) ? /^res_(\d+)x(\d+)$/.exec(functionName) : null;
      if (!size) throw new Error('Unknown native depth model function');
      if (inputWidth !== Number(size[1]) || inputHeight !== Number(size[2]))
        throw new Error('Native depth input must be the model function\'s own size');
      // Refused, never acquired: only a consented prepare downloads or compiles.
      const compiled = await depth.models.compiled(modelId);
      return open(event, 'depth', name, () => depth.workers.open([compiled, functionName]),
        inputWidth, inputHeight, outputWidth, outputHeight);
    });
    ipcMain.handle('loom-native-depth-reset', (event, name) => {
      const record = owned(event, name, 'depth');
      if (record.closed) throw new Error('Native depth session is closed');
      if (record.error) throw new Error(record.error);
      record.resetPending = true;
    });
    // One acquisition per model, however many documents or nodes ask while it runs.
    ipcMain.handle('loom-native-depth-prepare', async (event, job, modelId) => {
      authorize(event);
      if (typeof job !== 'string' || !/^[a-z0-9-]{1,64}$/.test(job)) throw new Error('Invalid native depth preparation job');
      if (!depth.models.ids.includes(modelId)) throw new Error('Unknown native depth model');
      let preparation = preparations.get(modelId);
      if (!preparation) {
        const created = { abort: new AbortController(), subscribers: new Set(), done: null };
        created.done = Promise.resolve().then(() => depth.models.prepare(modelId, progress => {
          for (const subscriber of created.subscribers) {
            if (!subscriber.owner.isDestroyed()) subscriber.owner.send('loom-native-depth-progress', subscriber.job, progress);
          }
        }, created.abort.signal)).finally(() => { if (preparations.get(modelId) === created) preparations.delete(modelId); });
        preparations.set(modelId, preparation = created);
      }
      const subscriber = { owner: event.sender, job };
      preparation.subscribers.add(subscriber);
      try { await preparation.done; } finally { preparation.subscribers.delete(subscriber); }
    });
  }
  /** A document leaving abandons only the acquisitions nobody else still waits for. */
  const retirePreparations = owner => Promise.all([...preparations.values()].map(preparation => {
    for (const subscriber of [...preparation.subscribers]) if (subscriber.owner === owner) preparation.subscribers.delete(subscriber);
    if (preparation.subscribers.size) return undefined;
    preparation.abort.abort(new Error('Native depth preparation retired with its document'));
    return preparation.done.catch(() => undefined);
  }));
  return {
    retireOwner: owner => Promise.all([...[...records.values()].filter(record => record.owner === owner).map(close),
      retirePreparations(owner)]),
    diagnostics: () => [...records.values()].map(record => ({ kind: record.kind, name: record.name, busy: record.busy,
      frames: record.frames, coverage: record.coverage, producerPid: record.producerPid,
      resultHeld: record.leases.size > 0, inputHeld: !!record.inputTexture, closed: record.closed, error: record.error,
      timing: record.timing ? { ...record.timing } : null })),
  };
}
module.exports = { installNativeInference, TIMING_STAGES };
