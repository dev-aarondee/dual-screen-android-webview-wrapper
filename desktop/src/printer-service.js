'use strict';
/**
 * Queued printing for the cashier site and the Printers screen. Electron-free so it is tested
 * with plain Node; main.js only passes calls in and pushes status out.
 *
 * Cashier site (window.UltraPOSNative.printer, see preload-cashier.js):
 *   enqueue({jobId, printerId, type, data, copies}) → {jobId, status, duplicate}
 *   getStatus({printerId?})  → one printer's status, or every printer's when no id is given
 *   reprint({jobId})         → {jobId, status, duplicate}
 *   listPrinters()           → [{id, name, transport, status}]
 *   testPrint({printerId})   → {ok, ms}
 * Errors are {code, message}: invalid, unknown-printer, not-found, unreachable.
 *
 * Printers screen (behind the supervisor PIN): state, setPin, unlock, lock, save, remove, test,
 * reprint, wake; exportReport() makes the "Export logs" text (no receipt contents).
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { createPrinterStore, validPin, TRANSPORTS } = require('./printer-config');
const { createPrintManager } = require('./print-queue');
const { lprPrint, raw9100Print, tcpProbe } = require('./lpr');
const { createLog } = require('./log');

const errorOf = (e) => ({
  code: (e && typeof e.code === 'string' && /^(invalid|unknown-printer|not-found|denied|locked)$/.test(e.code)) ? e.code : 'unreachable',
  message: String((e && e.message) || e || 'Printing failed.'),
});

class ServiceError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** "Front counter" → "front-counter": the id saved with each job. */
function idFromName(name) {
  const id = String(name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return id || 'printer';
}

/** What is missing from a printer form, in words; '' when it can be saved. */
function problemWith(raw, label = 'printer') {
  if (!raw || typeof raw !== 'object') return `Fill in the ${label}.`;
  if (!TRANSPORTS.includes(raw.transport)) return `Choose how the ${label} is connected.`;
  if (raw.transport === 'serial') {
    if (!String(raw.path || '').trim()) return `Choose the ${label}'s port (Bluetooth, USB or COM).`;
  } else {
    const host = String(raw.host || '').trim();
    if (!host) return `Type the ${label}'s IP address (for example 169.254.10.10).`;
    // Digits and dots is meant as an IP address: each of the 4 parts is 0–255 (169.524.10.10 is a typo).
    if (/^[\d.]+$/.test(host) && !net.isIPv4(host)) {
      return `${host} is not an IP address: it needs 4 numbers from 0 to 255 with dots between, for example 169.254.10.10.`;
    }
  }
  return '';
}

/** The last [maxBytes] of a log and its rolled-over copy, oldest first. Never throws. */
function tailOf(files, maxBytes) {
  let text = '';
  for (const f of files) {
    try { text += fs.readFileSync(f, 'utf8'); } catch { /* not there yet */ }
  }
  return text.length > maxBytes ? `…\n${text.slice(text.length - maxBytes)}` : text;
}

const UNLOCK_TRIES = 5;
const UNLOCK_WAIT_MS = 30_000;

/**
 * dir: where printers.json and print-queue.db live (userData). logDir: where print.log goes.
 * sendSerial(path, bytes): the bridge's sendBytes (Bluetooth, COM, USB or a Windows printer).
 * appLog: the app's own log, included in the export. managerOptions: timings, for tests.
 */
function createPrinterService({ dir, logDir, sendSerial, appLog = null, version = '', now = Date.now, managerOptions = {} }) {
  const store = createPrinterStore(dir);
  const printLog = createLog(logDir, 'print');
  const manager = createPrintManager({
    dbPath: path.join(dir, 'print-queue.db'),
    config: store,
    transports: {
      lpr: lprPrint,
      raw9100: raw9100Print,
      serial: (p, bytes) => sendSerial(p, bytes),
    },
    probe: tcpProbe,
    log: printLog,
    ...managerOptions,
  });
  printLog.info(`print queue started (${store.printers().length} printer(s) set up)`);

  const publicPrinter = (p) => ({ id: p.id, name: p.name, transport: p.transport, status: manager.getStatus(p.id) });

  /** A call from the cashier site. Resolves the result, or rejects with {code, message}. */
  async function cashierCall(method, args) {
    const a = args && typeof args === 'object' ? args : {};
    try {
      switch (method) {
        case 'enqueue': return manager.enqueue(a);
        case 'getStatus':
          return a.printerId ? manager.getStatus(String(a.printerId)) : store.printers().map((p) => manager.getStatus(p.id));
        case 'reprint': return manager.reprint(a.jobId);
        case 'listPrinters': return store.printers().map(publicPrinter);
        case 'testPrint': return await manager.testPrint(a.printerId);
        default: throw new ServiceError('invalid', `Unknown printer method ${method}`);
      }
    } catch (e) {
      throw errorOf(e);
    }
  }

  // ---------------------------------------------------------------- Printers screen

  /** One per open Printers window: unlocked only after the PIN in that window. */
  const newSession = () => ({ unlocked: false });
  let wrongTries = 0;
  let waitUntil = 0;

  function requireUnlocked(session) {
    if (!session.unlocked) throw new ServiceError('locked', 'Enter the supervisor PIN first.');
  }

  function adminState(session) {
    const base = { hasPin: store.hasPin(), unlocked: session.unlocked, version };
    if (!session.unlocked) return base;
    return {
      ...base,
      printers: store.printers().map((p) => ({ ...p, status: manager.getStatus(p.id) })),
      jobs: manager.recentJobs(40),
    };
  }

  async function adminCall(session, method, args) {
    const a = args && typeof args === 'object' ? args : {};
    try {
      switch (method) {
        case 'state':
          return adminState(session);
        case 'setPin': {
          if (store.hasPin()) requireUnlocked(session);
          if (!validPin(a.pin)) throw new ServiceError('invalid', 'The PIN must be 4 to 8 digits.');
          store.setPin(String(a.pin));
          session.unlocked = true;
          printLog.info('printers: supervisor PIN set');
          return adminState(session);
        }
        case 'unlock': {
          if (!store.hasPin()) throw new ServiceError('invalid', 'Set a supervisor PIN first.');
          if (now() < waitUntil) throw new ServiceError('denied', `Too many wrong PINs. Try again in ${Math.ceil((waitUntil - now()) / 1000)} s.`);
          if (!store.checkPin(String(a.pin || ''))) {
            wrongTries += 1;
            printLog.info('printers: wrong PIN');
            if (wrongTries >= UNLOCK_TRIES) {
              wrongTries = 0;
              waitUntil = now() + UNLOCK_WAIT_MS;
            }
            throw new ServiceError('denied', 'Wrong PIN.');
          }
          wrongTries = 0;
          session.unlocked = true;
          return adminState(session);
        }
        case 'lock':
          session.unlocked = false;
          return adminState(session);
        case 'save': {
          requireUnlocked(session);
          const raw = a.printer && typeof a.printer === 'object' ? { ...a.printer } : null;
          const problem = problemWith(raw);
          if (problem) throw new ServiceError('invalid', problem);
          if (raw.fallback) {
            const fbProblem = problemWith(raw.fallback, 'backup printer');
            if (fbProblem) throw new ServiceError('invalid', fbProblem);
          }
          if (!String(raw.name || '').trim()) throw new ServiceError('invalid', 'Give the printer a name, like "Front counter".');
          const isNew = !raw.id;
          if (isNew) {
            // A new printer gets an id from its name; it never changes, since queued jobs carry it.
            const base = idFromName(raw.name);
            let id = base;
            for (let n = 2; store.get(id); n += 1) id = `${base}-${n}`;
            raw.id = id;
          } else if (!store.get(raw.id)) {
            throw new ServiceError('not-found', 'This printer was removed meanwhile.');
          }
          const saved = store.upsert(raw);
          if (!saved) throw new ServiceError('invalid', 'This printer can\'t be saved. Check every field.');
          printLog.info(`printers: ${isNew ? 'added' : 'changed'} ${saved.id} (${describe(saved)})`);
          manager.printersChanged();
          return { saved, state: adminState(session) };
        }
        case 'remove': {
          requireUnlocked(session);
          const id = String(a.id || '');
          const s = manager.getStatus(id);
          if (s.queued && !a.force) {
            throw new ServiceError('invalid', `${s.queued} receipt${s.queued === 1 ? ' is' : 's are'} still waiting for this printer. Wait for ${s.queued === 1 ? 'it' : 'them'} to print first.`);
          }
          store.remove(id);
          printLog.info(`printers: removed ${id}`);
          manager.printersChanged();
          return adminState(session);
        }
        case 'test':
          requireUnlocked(session);
          return await manager.testPrint(a.id);
        case 'reprint':
          requireUnlocked(session);
          return manager.reprint(a.jobId);
        case 'wake':
          requireUnlocked(session);
          manager.printersChanged();
          return adminState(session);
        default:
          throw new ServiceError('invalid', `Unknown method ${method}`);
      }
    } catch (e) {
      throw errorOf(e);
    }
  }

  /** The "Export logs" file: printers, their state, recent jobs and the logs. No receipt contents, no PIN. */
  function exportReport() {
    const lines = [];
    const at = new Date(now());
    lines.push('Ultra POS print report', `Made: ${at.toISOString()} (${at.toString()})`, `App: ${version}  Computer: ${os.hostname()} ${process.platform} ${os.release()}`, '');
    lines.push('== Printers ==');
    for (const p of store.printers()) {
      const s = manager.getStatus(p.id);
      lines.push(`${p.id} "${p.name}": ${describe(p)}${p.fallback ? `; backup ${describe(p.fallback)}` : ''}`);
      lines.push(`  state ${s.state}, ${s.queued} waiting (${s.held} held), last OK ${s.lastOkAt ? new Date(s.lastOkAt).toISOString() : 'never'}${s.usingBackup ? ', using backup' : ''}${s.lastError ? `, last error: ${s.lastError}` : ''}`);
    }
    if (!store.printers().length) lines.push('(none set up)');
    lines.push('', '== Recent jobs (newest first) ==');
    for (const j of manager.recentJobs(200)) {
      const flags = [j.maybe_printed ? 'maybe-printed' : '', j.reprint ? 'reprint' : '', j.via === 'backup' ? 'via backup' : ''].filter(Boolean).join(',');
      lines.push([
        new Date(j.created_at).toISOString(), j.job_id, j.printer_id, j.type, `x${j.copies}`, j.status, `attempts ${j.attempts}`,
        j.printed_at ? `printed ${new Date(j.printed_at).toISOString()}` : '', flags, j.last_error ? `error: ${j.last_error}` : '',
      ].filter(Boolean).join(' | '));
    }
    lines.push('', '== print.log ==', tailOf([printLog.old, printLog.file], 1_500_000));
    if (appLog) lines.push('', '== ultrapos.log ==', tailOf([appLog.old, appLog.file].filter(Boolean), 500_000));
    return lines.join('\n');
  }

  function describe(p) {
    if (p.transport === 'serial') return `port ${p.path}`;
    if (p.transport === 'lpr') return `LPR ${p.host}:${p.port} queue ${p.queue}`;
    return `LAN ${p.host}:${p.port}`;
  }

  return {
    store,
    manager,
    printLog,
    cashierCall,
    adminCall,
    newSession,
    exportReport,
    onStatus: manager.onStatus,
    onJob: manager.onJob,
    close: () => manager.close(),
  };
}

module.exports = { createPrinterService, idFromName, problemWith, errorOf };
