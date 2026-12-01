/* global module */

/*
 * Owner, 2026-12-01: closing or reloading with unsaved changes asks first. The renderer
 * keeps the dirty flag in the preload (`lifecycle.setUnsaved`); main asks for it here and
 * puts the question on the window BEFORE anything drains, so Cancel leaves the document
 * exactly as it was. The detail says what survives: the autosave (`use-autosave.ts`) holds
 * the whole project file, written two seconds after the last edit and when the page asks to
 * leave, and the app offers it back (`app.tsx`, "restore-autosave"; a reload reopens it, §T1872b).
 */
function unsavedQuestion(closing) {
  return {
    type: 'warning',
    message: 'This project has unsaved changes.',
    detail: closing
      ? 'Changes since the last save are in no file. Loom keeps the latest autosave in its own storage and offers to restore it the next time this project is open (file, Autosaves… lists the kept snapshots).'
      : 'Changes since the last save are in no file. Loom keeps the latest autosave in its own storage, and the reloaded window reopens it.',
    buttons: ['Cancel', closing ? 'Quit without saving' : 'Reload without saving'],
    defaultId: 0, cancelId: 0, noLink: true,
  };
}

// Keep the document/IPC receiver alive until all native input GPU references drain.
// A rejected drain never authorizes navigation or force-releases a lease.
function installUnloadGate({ window, inputs, ask, onError }) {
  const contents = window.webContents;
  // This fixed-document shell has reload and close, not a browser navigation UI.
  // Reload asks beforeunload BEFORE did-start-navigation, so that event cannot
  // identify it. BrowserWindow's close event identifies the other operation.
  let closing = false;
  // Set from the first will-prevent-unload until the operation resumes or is given up:
  // while the question is on screen too, so a second close cannot ask twice.
  let draining = false;
  window.on('close', () => { closing = true; });
  contents.on('did-navigate', () => { closing = false; draining = false; });
  contents.on('will-prevent-unload', () => {
    if (draining) return;
    draining = true;
    void (async () => {
      // A renderer that cannot answer may hold work: ask rather than assume it is clean.
      const unsaved = await contents.executeJavaScript('window.loomDesktop.lifecycle.hasUnsaved()').then(Boolean, () => true);
      if (unsaved && await ask(unsavedQuestion(closing)) !== 1) {
        // Cancel: nothing drained, the window stays, and the next close asks again.
        closing = false; draining = false;
        return;
      }
      await contents.executeJavaScript('window.loomDesktop.lifecycle.prepareForUnload()');
      await inputs.retireOwner(contents);
      await contents.executeJavaScript('window.loomDesktop.lifecycle.commitUnload()');
      if (closing) window.close();
      else contents.reload();
    })().catch(error => { draining = false; onError(error); });
  });
}
module.exports = { installUnloadGate };
