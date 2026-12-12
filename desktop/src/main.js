'use strict';
/**
 * Ultra POS for Windows: the PC twin of the Android app.
 *
 * - The cashier window shows main_url on the main monitor.
 * - The customer window shows customer_url full screen on the second monitor. When
 *   customer_url is blank, it follows the cashier: once the cashier is on /store/<id>/…,
 *   it shows /store/<id>/second-screen. Both windows share one browser profile, so the
 *   same-origin localStorage / BroadcastChannel the web app uses to feed the customer
 *   screen just works.
 * - The cashier window gets `window.UltraPOSNative` (see bridge.js) so receipts print
 *   through the printer's own Windows driver, and `UltraPOSNative.printer` (printer-service.js):
 *   a print queue that sends to LAN print servers (LPR), LAN printers (9100) or the ports above,
 *   retrying by itself until each receipt is out. Printers are set up in the Printers window
 *   (Screen URLs → Printers…, behind a supervisor PIN).
 * - With no internet on the first start (nothing saved yet), a "Please connect to the
 *   internet" page shows and opens the POS by itself when the connection is back. After
 *   one load, the web app's own offline copy opens without internet.
 * - Tap the top-left corner 5 times (or press Ctrl+Shift+U) for the Screen URLs settings.
 * - Zoom (Screen URLs, or Ctrl + / Ctrl - / Ctrl 0) sizes only the cashier screen. Both
 *   windows show the same site, so each uses its own zoom ('isolated'); otherwise Chromium
 *   would zoom the customer screen too.
 */
const { app, BrowserWindow, screen, ipcMain, shell, powerSaveBlocker, Menu, dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const { createStore, stepZoom } = require('./settings');
const { secondScreenUrlFor, sameOrigin, originOf, normalizeUrl } = require('./urls');
const finder = require('./finder');
const { createBridge } = require('./bridge');
const { createBackend } = require('./printers');
const { createLog } = require('./log');
const { createPrinterService } = require('./printer-service');
const { createUpdater } = require('./updater');

if (process.env.ULTRAPOS_USER_DATA) app.setPath('userData', process.env.ULTRAPOS_USER_DATA);
// Order sounds and the customer screen's videos play without a click first.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const log = createLog(app.getPath('logs'));
process.on('uncaughtException', (e) => log.error(`app error: ${(e && e.stack) || e}`));
process.on('unhandledRejection', (e) => log.error(`app error (promise): ${(e && e.stack) || e}`));

const PAGES = path.join(__dirname, 'pages');
const ICON = path.join(__dirname, '..', 'assets', 'icon.png');
const BLANK = 'data:text/html;charset=utf-8,' + encodeURIComponent('<html><body style="margin:0;background:#000"></body></html>');

let store;
let bridge;
let printing = null;
let updater = null;
let printersWin = null;
let printersSession = null;
let cashier = null;
let customer = null;
let customerDisplayId = null;
let settingsWin = null;
let picker = null;
let autoCustomerUrl = null;
let lastCashierUrl = null;
// Black-screen watchdog and store-server finder (see checkCashierShowing).
let finding = false;
let lastRecoverAt = 0;
let blankTimer = null;
const STUCK_LOADING_MS = 25000;
const BLANK_AFTER_FINISH_MS = 8000;
const RECOVER_GAP_MS = 30000;

// ------------------------------------------------------------------ helpers

const settings = () => store.load();
const effectiveCustomerUrl = () => settings().customer_url || autoCustomerUrl || '';
const alive = (w) => w && !w.isDestroyed();

// Test runs on a one-monitor computer: show the customer screen as a small window.
const TEST_CUSTOMER_WINDOW = process.env.ULTRAPOS_TEST_CUSTOMER_WINDOW === '1';

function customerDisplay() {
  const primary = screen.getPrimaryDisplay();
  const second = screen.getAllDisplays().find((d) => d.id !== primary.id);
  if (second) return second;
  if (TEST_CUSTOMER_WINDOW) return { id: -1, bounds: { x: primary.bounds.x + 40, y: primary.bounds.y + 40, width: 480, height: 800 } };
  return null;
}

function applyStartup() {
  if (!app.isPackaged || process.platform !== 'win32') return;
  app.setLoginItemSettings({ openAtLogin: settings().start_with_windows });
}

/** First start with no internet (nothing saved yet): say so, and retry by itself. */
function attachOfflineFallback(win, mode) {
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    // -3 = aborted (a newer navigation took over), not a failure.
    if (!isMainFrame || code === -3 || !/^https?:/i.test(url)) return;
    log.info(`${mode}: couldn't load ${url} (${code} ${desc}), showing the offline page`);
    win.loadFile(path.join(PAGES, 'offline.html'), { query: { url, mode, reason: desc } });
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    log.error(`${mode}: page stopped (${details.reason}, exit ${details.exitCode}), reloading`);
    if (details.reason !== 'clean-exit' && alive(win)) win.webContents.reload();
  });
}

function guardNavigation(wc) {
  wc.setWindowOpenHandler(({ url }) => {
    if (/^(https?:|about:blank)/i.test(url)) {
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, icon: ICON } };
    }
    shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    // tel:, mailto: and the like go to the matching Windows app.
    if (!/^(https?:|file:|about:|data:|blob:)/i.test(url)) {
      e.preventDefault();
      shell.openExternal(url).catch(() => {});
    }
  });
}

// ------------------------------------------------------------------ cashier

function createCashier() {
  const s = settings();
  const d = screen.getPrimaryDisplay();
  cashier = new BrowserWindow({
    x: d.workArea.x,
    y: d.workArea.y,
    width: d.workArea.width,
    height: d.workArea.height,
    fullscreen: s.fullscreen,
    title: 'Ultra POS',
    icon: ICON,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload-cashier.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  cashier.once('ready-to-show', () => {
    if (!settings().fullscreen) cashier.maximize();
    cashier.show();
  });
  cashier.on('closed', () => {
    cashier = null;
    app.quit();
  });

  const wc = cashier.webContents;
  wc.setZoomMode('isolated');
  wc.on('did-navigate', () => applyZoom());
  guardNavigation(wc);
  attachOfflineFallback(cashier, 'cashier');
  wc.on('did-navigate', (_e, url) => onCashierUrlChanged(url));
  wc.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument && /^https?:/i.test(details.url)) armBlankCheck(STUCK_LOADING_MS);
  });
  wc.on('did-finish-load', () => { if (/^https?:/i.test(wc.getURL())) armBlankCheck(BLANK_AFTER_FINISH_MS); });
  wc.on('did-fail-load', (_e, code, _desc, url, isMainFrame) => {
    if (isMainFrame && code !== -3 && finder.isLocalServerUrl(url)) recoverConnection("the store server didn't answer", false);
  });
  wc.on('did-navigate-in-page', (_e, url, isMainFrame) => { if (isMainFrame) onCashierUrlChanged(url); });
  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key).toLowerCase();
    const ctrl = input.control || input.meta;
    if (ctrl && input.shift && key === 'u') { e.preventDefault(); openSettings(); }
    else if (ctrl && !input.alt && (key === '=' || key === '+' || key === 'add')) { e.preventDefault(); changeZoom(1); }
    else if (ctrl && !input.alt && (key === '-' || key === 'subtract')) { e.preventDefault(); changeZoom(-1); }
    else if (ctrl && !input.alt && key === '0') { e.preventDefault(); changeZoom(0); }
    else if (key === 'f11') { e.preventDefault(); cashier.setFullScreen(!cashier.isFullScreen()); }
    else if (key === 'f5' || (ctrl && !input.shift && key === 'r')) { e.preventDefault(); wc.reload(); }
    else if (ctrl && input.shift && key === 'i') { e.preventDefault(); wc.toggleDevTools(); }
  });

  cashier.loadURL(s.main_url);
}

/** Sizes the cashier screen to the saved zoom. Isolated zoom is reapplied after every page load. */
function applyZoom() {
  if (alive(cashier)) cashier.webContents.setZoomFactor(settings().zoom / 100);
}

/** +1 bigger, -1 smaller, 0 back to 100%. Saves it and returns the new zoom in percent. */
function changeZoom(direction) {
  const zoom = stepZoom(settings().zoom, direction);
  store.save({ zoom });
  applyZoom();
  log.info(`cashier zoom ${zoom}%`);
  return zoom;
}

/** With customer_url blank, the customer screen follows the cashier's store. */
function onCashierUrlChanged(url) {
  if (sameOrigin(url, settings().main_url)) lastCashierUrl = url;
  const derived = secondScreenUrlFor(url);
  if (!derived || derived === autoCustomerUrl) return;
  autoCustomerUrl = derived;
  if (!settings().customer_url) loadCustomer(derived);
}

// ------------------------------------------------------------------ black-screen watchdog

function armBlankCheck(delayMs) {
  clearTimeout(blankTimer);
  blankTimer = setTimeout(checkCashierShowing, delayMs);
}

/**
 * Chill-Out 2026-12-09: the cashier screen stayed black although the store server
 * was up, until "Save & reload". A store page that never finishes, or any page that
 * finishes with nothing on it, is reloaded from the server here; a store server that
 * moved is found first.
 */
async function checkCashierShowing() {
  if (!alive(cashier)) return;
  const wc = cashier.webContents;
  const url = wc.getURL();
  if (!/^https?:/i.test(url)) return; // our own offline page retries by itself
  if (wc.isLoading()) {
    if (finder.isLocalServerUrl(url)) recoverConnection("the page didn't finish loading", true);
    else armBlankCheck(STUCK_LOADING_MS); // the cloud may just be slow
    return;
  }
  try {
    if (await wc.executeJavaScript(finder.BLANK_PROBE, true)) recoverConnection('the page is blank', true);
  } catch { /* page navigated away meanwhile */ }
}

function showServerMissing(page) {
  cashier.loadFile(path.join(PAGES, 'offline.html'), {
    query: { url: page, mode: 'cashier', reason: "The store server isn't answering on this network. Check that the store PC is on." },
  });
}

/** Checks the saved server (and, for a store PC, looks for it on this network), then reopens the page from the server. */
async function recoverConnection(reason, blank) {
  const now = Date.now();
  if (finding) return;
  if (now - lastRecoverAt < RECOVER_GAP_MS) {
    if (blank) armBlankCheck(RECOVER_GAP_MS - (now - lastRecoverAt) + 1000);
    return;
  }
  const saved = settings().main_url;
  const local = finder.isLocalServerUrl(saved);
  if (!local && !blank) return;
  finding = true;
  lastRecoverAt = now;
  log.info(`cashier: ${reason}; checking ${local ? 'the store server' : 'the page'}`);
  const page = lastCashierUrl && sameOrigin(lastCashierUrl, saved) ? lastCashierUrl : saved;
  let found = null;
  try {
    found = local ? await finder.find(saved) : null;
  } catch (e) {
    log.error(`store server search failed: ${e}`);
  } finally {
    finding = false;
  }
  if (!alive(cashier)) return;
  if (local && !found) {
    log.info('cashier: no store server answers on this network');
    if (blank) showServerMissing(page);
    else armBlankCheck(BLANK_AFTER_FINISH_MS);
    return;
  }
  let next = page;
  if (found && found.moved) {
    next = finder.withOrigin(page, found.origin);
    moveServer(found.origin);
    log.info(`cashier: store server found at ${found.origin}`);
  }
  cashier.webContents.loadURL(next, { extraHeaders: 'pragma: no-cache\ncache-control: no-cache\n' });
}

/** Saves [origin] as the store server's address, keeping each screen's page. */
function moveServer(origin) {
  const s = settings();
  const old = originOf(s.main_url);
  const patch = { main_url: finder.withOrigin(s.main_url, origin) };
  if (s.customer_url && originOf(s.customer_url) === old) patch.customer_url = finder.withOrigin(s.customer_url, origin);
  store.save(patch);
  if (lastCashierUrl) lastCashierUrl = finder.withOrigin(lastCashierUrl, origin);
  autoCustomerUrl = null;
  if (patch.customer_url && alive(customer)) loadCustomer(effectiveCustomerUrl());
}

// ------------------------------------------------------------------ customer display

function loadCustomer(url) {
  if (!alive(customer)) return;
  customer.loadURL(url || BLANK);
}

function refreshCustomer() {
  const d = customerDisplay();
  if (!d) {
    if (alive(customer)) customer.destroy();
    customer = null;
    customerDisplayId = null;
    return;
  }
  const full = d.id !== -1;
  if (alive(customer) && customerDisplayId === d.id) {
    if (full && !customer.isFullScreen()) {
      customer.setBounds(d.bounds);
      customer.setFullScreen(true);
    }
    return;
  }
  if (alive(customer)) customer.destroy();

  const win = new BrowserWindow({
    ...d.bounds,
    frame: !full,
    fullscreen: full,
    skipTaskbar: true,
    title: 'Ultra POS customer display',
    icon: ICON,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    show: false,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
  });
  customer = win;
  customerDisplayId = d.id;
  win.once('ready-to-show', () => {
    win.setBounds(d.bounds);
    if (full) win.setFullScreen(true);
    win.showInactive();
    if (alive(cashier)) cashier.focus();
  });
  win.on('closed', () => {
    if (customer === win) {
      customer = null;
      customerDisplayId = null;
    }
  });
  // The customer screen always stays at 100%, whatever the cashier screen's zoom.
  win.webContents.setZoomMode('isolated');
  win.webContents.on('did-navigate', () => win.webContents.setZoomFactor(1));
  guardNavigation(win.webContents);
  attachOfflineFallback(win, 'customer');
  loadCustomer(effectiveCustomerUrl());
}

let displayTimer = null;
function onDisplaysChanged() {
  clearTimeout(displayTimer);
  displayTimer = setTimeout(refreshCustomer, 600);
}

function reloadBothScreens() {
  if (alive(cashier)) cashier.loadURL(settings().main_url);
  if (alive(customer)) loadCustomer(effectiveCustomerUrl());
  else refreshCustomer();
}

// ------------------------------------------------------------------ settings window

function openSettings() {
  if (alive(settingsWin)) { settingsWin.focus(); return; }
  settingsWin = new BrowserWindow({
    parent: alive(cashier) ? cashier : undefined,
    modal: alive(cashier),
    width: 560,
    height: Math.min(780, screen.getPrimaryDisplay().workAreaSize.height),
    resizable: false,
    minimizable: false,
    maximizable: false,
    autoHideMenuBar: true,
    title: 'Screen URLs',
    icon: ICON,
    show: false,
    webPreferences: { preload: path.join(__dirname, 'preload-dialog.js'), contextIsolation: true, sandbox: true },
  });
  settingsWin.once('ready-to-show', () => settingsWin.show());
  settingsWin.on('closed', () => { settingsWin = null; });
  settingsWin.loadFile(path.join(PAGES, 'settings.html'));
}

const fromSettings = (e) => alive(settingsWin) && e.sender === settingsWin.webContents;

ipcMain.on('open-settings', (e) => { if (alive(cashier) && e.sender === cashier.webContents) openSettings(); });
ipcMain.handle('settings:get', (e) => {
  if (!fromSettings(e)) return null;
  return { ...settings(), effectiveCustomerUrl: effectiveCustomerUrl(), customerDisplays: customerDisplay() ? 1 : 0, version: app.getVersion() };
});
ipcMain.handle('settings:save', (e, patch) => {
  if (!fromSettings(e) || !patch || typeof patch !== 'object') return false;
  const before = settings();
  const s = store.save({
    main_url: String(patch.main_url ?? ''),
    customer_url: String(patch.customer_url ?? ''),
    start_with_windows: !!patch.start_with_windows,
    fullscreen: !!patch.fullscreen,
  });
  if (s.main_url !== before.main_url) autoCustomerUrl = null;
  applyStartup();
  if (alive(cashier)) cashier.setFullScreen(s.fullscreen);
  reloadBothScreens();
  return true;
});
ipcMain.handle('settings:find', async (e, typed) => {
  if (!fromSettings(e)) return null;
  const url = normalizeUrl(String(typed || '')) || settings().main_url;
  const found = await finder.find(url).catch(() => null);
  return found ? { origin: found.origin, url: finder.withOrigin(url, found.origin) } : null;
});
ipcMain.handle('settings:zoom', (e, direction) => (fromSettings(e) ? changeZoom(Number(direction) || 0) : null));
ipcMain.handle('settings:reload', (e) => { if (fromSettings(e)) reloadBothScreens(); return true; });
ipcMain.handle('settings:quit', (e) => { if (fromSettings(e)) app.quit(); return true; });
ipcMain.handle('settings:logs', async (e) => { if (fromSettings(e)) { log.info('log folder opened'); await shell.openPath(log.dir); } return true; });
// "Update to latest version": check GitHub, download (reused if already downloaded), then run
// the one-click installer silently; it closes this app and reopens the new version.
function getUpdater() {
  if (!updater) {
    const dir = path.join(app.getPath('userData'), 'updates');
    fs.mkdirSync(dir, { recursive: true });
    updater = createUpdater({ currentVersion: app.getVersion(), tempDir: dir, log });
  }
  return updater;
}
ipcMain.handle('settings:update', async (e, step) => {
  if (!fromSettings(e)) return null;
  const u = getUpdater();
  if (step === 'status') return u.status();
  if (step === 'check') return u.check();
  if (step === 'download') { u.download(); return u.status(); }
  if (step === 'install') {
    if (process.platform !== 'win32') return { ...u.status(), phase: 'error', error: 'Updates install on Windows only.' };
    const run = u.takeInstaller();
    if (!run) return u.status();
    log.info(`update: running ${path.basename(run.file)} ${run.args.join(' ')}`);
    require('child_process').spawn(run.file, run.args, { detached: true, stdio: 'ignore' }).unref();
    setTimeout(() => app.quit(), 500);
    return u.status();
  }
  return u.status();
});
ipcMain.handle('settings:printers', (e) => {
  if (!fromSettings(e)) return false;
  settingsWin.close();
  openPrinters();
  return true;
});

// ------------------------------------------------------------------ Printers window

function openPrinters() {
  if (alive(printersWin)) { printersWin.focus(); return; }
  printersSession = printing.newSession(); // locked until the supervisor PIN is typed here
  printersWin = new BrowserWindow({
    parent: alive(cashier) ? cashier : undefined,
    modal: alive(cashier),
    width: 760,
    height: 760,
    minWidth: 560,
    minHeight: 480,
    minimizable: false,
    autoHideMenuBar: true,
    title: 'Printers',
    icon: ICON,
    show: false,
    webPreferences: { preload: path.join(__dirname, 'preload-dialog.js'), contextIsolation: true, sandbox: true },
  });
  printersWin.once('ready-to-show', () => printersWin.show());
  printersWin.on('closed', () => {
    printersWin = null;
    printersSession = null;
  });
  printersWin.loadFile(path.join(PAGES, 'printers.html'));
}

const fromPrinters = (e) => alive(printersWin) && e.sender === printersWin.webContents && printersSession;
const wrap = (p) => p.then((result) => ({ ok: true, result }), (error) => ({ ok: false, error }));

ipcMain.handle('printers:call', (e, method, args) => {
  if (!fromPrinters(e)) return { ok: false, error: { code: 'denied', message: 'Not allowed.' } };
  return wrap(printing.adminCall(printersSession, String(method), args));
});
// "Choose…" for a Bluetooth / USB / installed printer: the same pickers the POS uses.
ipcMain.handle('printers:pick', (e, kind) => {
  if (!fromPrinters(e) || !printersSession.unlocked) return { ok: false, error: { code: 'locked', message: 'Enter the supervisor PIN first.' } };
  const usb = kind === 'usb';
  return bridge.handle(usb ? 'usb.connect' : 'bt.connect', {})
    .then((r) => ({ ok: true, result: { path: usb ? r.key : r.address, name: r.name } }),
      (err) => ({ ok: false, error: { code: (err && err.code) || 'unreachable', message: (err && err.message) || String(err) } }));
});
ipcMain.handle('printers:export', async (e) => {
  if (!fromPrinters(e) || !printersSession.unlocked) return { ok: false, error: { code: 'locked', message: 'Enter the supervisor PIN first.' } };
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const r = await dialog.showSaveDialog(printersWin, {
    title: 'Export print logs',
    defaultPath: path.join(app.getPath('desktop'), `ultrapos-print-report-${stamp}.txt`),
    filters: [{ name: 'Text', extensions: ['txt'] }],
  });
  if (r.canceled || !r.filePath) return { ok: true, result: null };
  try {
    fs.writeFileSync(r.filePath, printing.exportReport());
    log.info(`print report exported to ${r.filePath}`);
    shell.showItemInFolder(r.filePath);
    return { ok: true, result: r.filePath };
  } catch (err) {
    return { ok: false, error: { code: 'unreachable', message: `Couldn't save the file: ${err.message}` } };
  }
});
ipcMain.handle('printers:logs', async (e) => { if (fromPrinters(e)) await shell.openPath(log.dir); return true; });

// ------------------------------------------------------------------ printer picker

function pick(title, items) {
  return new Promise((resolve) => {
    if (picker) {
      picker.resolve(null);
      if (alive(picker.win)) picker.win.destroy();
    }
    // Over the Printers window when "Choose…" was pressed there, otherwise over the cashier.
    const owner = alive(printersWin) ? printersWin : alive(cashier) ? cashier : null;
    const win = new BrowserWindow({
      parent: owner || undefined,
      modal: !!owner,
      width: 480,
      height: Math.min(600, 190 + items.length * 70),
      resizable: false,
      minimizable: false,
      maximizable: false,
      autoHideMenuBar: true,
      title,
      icon: ICON,
      show: false,
      webPreferences: { preload: path.join(__dirname, 'preload-dialog.js'), contextIsolation: true, sandbox: true },
    });
    const state = { title, items, resolve, win };
    picker = state;
    win.once('ready-to-show', () => win.show());
    win.on('closed', () => {
      state.resolve(null);
      if (picker === state) picker = null;
    });
    win.loadFile(path.join(PAGES, 'picker.html'));
  });
}

const fromPicker = (e) => picker && alive(picker.win) && e.sender === picker.win.webContents;
ipcMain.handle('picker:get', (e) => (fromPicker(e) ? { title: picker.title, items: picker.items } : { title: '', items: [] }));
ipcMain.handle('picker:done', (e, id) => {
  if (!fromPicker(e)) return false;
  const state = picker;
  picker = null;
  state.resolve(typeof id === 'string' ? id : null);
  return true;
});

// ------------------------------------------------------------------ printing bridge

ipcMain.on('native-call', async (e, id, method, argsJson) => {
  const wc = e.sender;
  if (!alive(cashier) || wc !== cashier.webContents) return;
  const frameUrl = (e.senderFrame && e.senderFrame.url) || wc.getURL();
  const started = Date.now();
  const reply = sameOrigin(frameUrl, settings().main_url)
    ? await bridge.call(method, argsJson)
    : { ok: false, json: JSON.stringify({ code: 'denied', message: 'Printing is only available to the cashier site.' }) };
  if (!reply.ok) log.error(`printer ${method} (${Date.now() - started} ms): ${reply.json}`);
  else if (method !== 'info') log.info(`printer ${method} took ${Date.now() - started} ms`);
  if (wc.isDestroyed()) return;
  const js = `window.__ultraposNative&&window.__ultraposNative.resolve(${JSON.stringify(String(id))},${reply.ok ? 'true' : 'false'},${JSON.stringify(reply.json)})`;
  wc.executeJavaScript(js, true).catch(() => {});
});

// The queued-printing API (UltraPOSNative.printer). Same origin rule as native-call.
ipcMain.handle('printer:call', async (e, method, args) => {
  const wc = e.sender;
  if (!alive(cashier) || wc !== cashier.webContents) return { ok: false, error: { code: 'denied', message: 'Not allowed.' } };
  const frameUrl = (e.senderFrame && e.senderFrame.url) || wc.getURL();
  if (!sameOrigin(frameUrl, settings().main_url)) return { ok: false, error: { code: 'denied', message: 'Printing is only available to the cashier site.' } };
  return wrap(printing.cashierCall(String(method), args));
});

// ------------------------------------------------------------------ start

function start() {
  store = createStore(app.getPath('userData'));
  log.info(`started ${app.getVersion()} on ${process.platform} ${require('os').release()}, ${screen.getAllDisplays().length} monitor(s)`);
  bridge = createBridge(
    createBackend({
      getPrinters: () => (alive(cashier) ? cashier.webContents.getPrintersAsync() : Promise.resolve([])),
      pick,
    }),
    { version: app.getVersion() },
  );
  printing = createPrinterService({
    dir: app.getPath('userData'),
    logDir: app.getPath('logs'),
    sendSerial: (target, bytes) => bridge.sendBytes(target, bytes),
    appLog: log,
    version: app.getVersion(),
  });
  printing.onStatus((s) => { if (alive(cashier)) cashier.webContents.send('printer-status', s); });
  printing.onJob((j) => { if (alive(cashier)) cashier.webContents.send('printer-job', j); });
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
  powerSaveBlocker.start('prevent-display-sleep');
  applyStartup();
  createCashier();
  refreshCustomer();
  screen.on('display-added', onDisplaysChanged);
  screen.on('display-removed', onDisplaysChanged);
  screen.on('display-metrics-changed', onDisplaysChanged);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!alive(cashier)) return;
    if (cashier.isMinimized()) cashier.restore();
    cashier.focus();
  });
  app.whenReady().then(start);
  app.on('window-all-closed', () => app.quit());
  // A job mid-send stays 'sending' in the queue and is resent marked REPRINT on the next start.
  app.on('will-quit', () => { if (printing) printing.close(); });
}
