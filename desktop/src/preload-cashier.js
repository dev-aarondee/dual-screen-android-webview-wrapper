'use strict';
// Cashier window only. Gives the web app the same `window.UltraPOSNative` the
// Android app injects; answers come back from the main process as
// window.__ultraposNative.resolve(id, ok, json). The main process only accepts
// calls from pages on the cashier URL's origin.
const { contextBridge, ipcRenderer } = require('electron');

// Queued printing (print-queue.js): a receipt handed over once prints eventually, in order,
// never twice by accident. Every method returns a Promise; failures reject with {code, message}.
const statusListeners = new Set();
const jobListeners = new Set();
ipcRenderer.on('printer-status', (_e, s) => { for (const cb of statusListeners) { try { cb(s); } catch (_) { /* page's own error */ } } });
ipcRenderer.on('printer-job', (_e, j) => { for (const cb of jobListeners) { try { cb(j); } catch (_) { /* page's own error */ } } });

async function printerCall(method, args) {
  const r = await ipcRenderer.invoke('printer:call', method, args == null ? {} : args);
  if (!r || !r.ok) throw (r && r.error) || { code: 'unreachable', message: 'Printing is not available.' };
  return r.result;
}

const printer = {
  /** {jobId, printerId, type: 'receipt'|'kitchen', data: base64 ESC/POS, copies} → {jobId, status, duplicate} */
  enqueue: (job) => printerCall('enqueue', job),
  /** → {printerId, name, state: 'ready'|'reconnecting'|'offline', queued, held, usingBackup, lastError, lastOkAt}; every printer's when no id is given */
  getStatus: (printerId) => printerCall('getStatus', { printerId: printerId == null ? '' : String(printerId) }),
  /** Prints a printed job again with a REPRINT line → {jobId (the new one), status, duplicate} */
  reprint: (jobId) => printerCall('reprint', { jobId: String(jobId ?? '') }),
  /** → [{id, name, transport, status}] */
  listPrinters: () => printerCall('listPrinters', {}),
  /** Prints a short test ticket now → {ok, ms} */
  testPrint: (printerId) => printerCall('testPrint', { printerId: String(printerId ?? '') }),
  /** cb(status) on every change of a printer's state or queue. Returns a function that stops it. */
  onStatus(cb) {
    if (typeof cb !== 'function') return () => {};
    statusListeners.add(cb);
    return () => statusListeners.delete(cb);
  },
  /** cb({jobId, printerId, status: 'done'|'pending'|'failed_hold', error}) after each attempt. */
  onJob(cb) {
    if (typeof cb !== 'function') return () => {};
    jobListeners.add(cb);
    return () => jobListeners.delete(cb);
  },
};

contextBridge.exposeInMainWorld('UltraPOSNative', {
  // Read synchronously by the web app (src/lib/terminalApp.ts) so its help
  // gives Windows steps here, not the Android app's.
  desktop: true,
  platform: process.platform,
  call(id, method, argsJson) {
    ipcRenderer.send('native-call', String(id), String(method), argsJson == null ? '' : String(argsJson));
  },
  printer,
});

// Tap (or click) the top-left corner 5 times within 3 seconds to open the
// Screen URLs settings, like the Android app. Taps still reach the page.
const HOTSPOT_PX = 80;
const TAPS = 5;
const WINDOW_MS = 3000;
let count = 0;
let firstAt = 0;
window.addEventListener('pointerdown', (e) => {
  if (e.clientX <= HOTSPOT_PX && e.clientY <= HOTSPOT_PX) {
    const now = Date.now();
    if (now - firstAt > WINDOW_MS) {
      firstAt = now;
      count = 0;
    }
    count += 1;
    if (count >= TAPS) {
      count = 0;
      firstAt = 0;
      ipcRenderer.send('open-settings');
    }
  } else {
    count = 0;
  }
}, true);
