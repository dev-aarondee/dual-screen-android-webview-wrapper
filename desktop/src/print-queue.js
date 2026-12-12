'use strict';
/**
 * The print manager: the POS hands over a receipt once, and it prints eventually, in order,
 * never twice by accident, with nobody troubleshooting.
 *
 *  - Every job is written to SQLite (print-queue.db, fsynced) before anything is sent, so a
 *    crash, a closed app or a reboot loses nothing.
 *  - One worker per printer sends strictly oldest-first. pending → sending → done; a failure
 *    goes back to pending with a back-off of 2, 5, 10, then 15 s. A job still unprinted after a
 *    long outage becomes failed_hold: it keeps retrying, and the screen flags it.
 *  - jobId (from the POS: order id + ticket type) is the idempotency key: the same id twice is
 *    queued once.
 *  - A job that was being sent when the app stopped, or whose last send may have reached the
 *    printer, is resent with a "REPRINT" line so the kitchen doesn't make it twice. Manual
 *    reprints always carry it.
 *  - A health check connects to each network printer every 5 s while it is idle. The printer is
 *    ready (last check OK), reconnecting (failing under 60 s) or offline (60 s or more). When it
 *    answers again, the queue is sent at once.
 *  - A printer with a fallback prints to it while it is offline, tagged "via backup", and goes
 *    back to the main printer once it is healthy again.
 */
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS print_jobs (
  job_id          TEXT PRIMARY KEY,
  printer_id      TEXT NOT NULL,
  type            TEXT NOT NULL DEFAULT 'receipt',
  data            BLOB NOT NULL,
  copies          INTEGER NOT NULL DEFAULT 1,
  status          TEXT NOT NULL DEFAULT 'pending',
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  printed_at      INTEGER,
  maybe_printed   INTEGER NOT NULL DEFAULT 0,
  reprint         INTEGER NOT NULL DEFAULT 0,
  via             TEXT
);
CREATE INDEX IF NOT EXISTS print_jobs_open ON print_jobs(printer_id, status);
`;

const OPEN = "status IN ('pending','sending','failed_hold')";
const TYPES = new Set(['receipt', 'kitchen']);
const MAX_JOB_BYTES = 2 * 1024 * 1024;

class QueueError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ESC/POS: reset, centre, double size … normal size, left.
const ESC_BANNER_ON = Buffer.from([0x1b, 0x40, 0x1b, 0x61, 0x01, 0x1d, 0x21, 0x11]);
const ESC_SMALL_ON = Buffer.from([0x1b, 0x40, 0x1b, 0x61, 0x01]);
const ESC_OFF = Buffer.from([0x1d, 0x21, 0x00, 0x1b, 0x61, 0x00]);
const line = (on, text) => Buffer.concat([on, Buffer.from(`${text}\n`, 'latin1'), ESC_OFF]);
const REPRINT_LINE = line(ESC_BANNER_ON, '*** REPRINT ***');
const BACKUP_LINE = line(ESC_SMALL_ON, '(via backup printer)');

/** The bytes one job sends: per copy, any REPRINT / via-backup lines, then the receipt. */
function jobBytes(job, viaBackup) {
  const parts = [];
  const one = Buffer.from(job.data);
  for (let i = 0; i < Math.max(1, job.copies || 1); i++) {
    if (job.reprint || job.maybe_printed) parts.push(REPRINT_LINE);
    if (viaBackup) parts.push(BACKUP_LINE);
    parts.push(one);
  }
  return Buffer.concat(parts);
}

function testTicket(printer) {
  const when = new Date().toLocaleString();
  return Buffer.concat([
    Buffer.from([0x1b, 0x40, 0x1b, 0x61, 0x01, 0x1d, 0x21, 0x11]),
    Buffer.from('Ultra POS\n', 'latin1'),
    Buffer.from([0x1d, 0x21, 0x00]),
    Buffer.from(`Test print\n${printer.name || printer.id} (${printer.transport})\n${when}\n\n\n\n`, 'latin1'),
    Buffer.from([0x1b, 0x61, 0x00, 0x1d, 0x56, 0x42, 0x00]), // left, feed and cut
  ]);
}

const noopLog = { info() {}, error() {} };

/**
 * opts: {
 *   dbPath,                                   // ':memory:' in tests
 *   config: { printers(): [cfg], get(id): cfg|null },
 *   transports: { lpr(cfg, bytes, o), raw9100(cfg, bytes, o), serial(path, bytes) },
 *   probe(host, port, timeoutMs): Promise<boolean>,
 *   log, now, backoffMs, probeEveryMs, probeTimeoutMs, offlineAfterMs, holdAfterMs, keepDoneMs,
 *   serialRetryMainMs,                         // a COM-port main printer can't be probed: on backup, try it this often
 * }
 */
function createPrintManager(opts) {
  const {
    dbPath,
    config,
    transports,
    probe,
    log = noopLog,
    now = Date.now,
    backoffMs = [2000, 5000, 10000, 15000],
    probeEveryMs = 5000,
    probeTimeoutMs = 2000,
    offlineAfterMs = 60_000,
    holdAfterMs = 5 * 60_000,
    keepDoneMs = 14 * 24 * 3600_000,
    serialRetryMainMs = 30_000,
  } = opts;

  const db = new DatabaseSync(dbPath);
  try { db.exec('PRAGMA journal_mode=WAL'); } catch (_) { /* in-memory */ }
  db.exec('PRAGMA synchronous=FULL');
  db.exec(SCHEMA);

  const q = {
    insert: db.prepare(`INSERT OR IGNORE INTO print_jobs (job_id, printer_id, type, data, copies, created_at, reprint) VALUES (?, ?, ?, ?, ?, ?, ?)`),
    get: db.prepare('SELECT * FROM print_jobs WHERE job_id = ?'),
    oldestOpen: db.prepare(`SELECT * FROM print_jobs WHERE printer_id = ? AND ${OPEN} ORDER BY rowid LIMIT 1`),
    sending: db.prepare("UPDATE print_jobs SET status = 'sending' WHERE job_id = ?"),
    done: db.prepare("UPDATE print_jobs SET status = 'done', printed_at = ?, attempts = attempts + 1, last_error = NULL, via = ? WHERE job_id = ?"),
    failed: db.prepare('UPDATE print_jobs SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?, maybe_printed = ? WHERE job_id = ?'),
    wake: db.prepare(`UPDATE print_jobs SET next_attempt_at = 0 WHERE printer_id = ? AND ${OPEN}`),
    counts: db.prepare(`SELECT COUNT(*) AS queued, COALESCE(SUM(status = 'failed_hold'), 0) AS held FROM print_jobs WHERE printer_id = ? AND ${OPEN}`),
    reprints: db.prepare("SELECT COUNT(*) AS n FROM print_jobs WHERE job_id LIKE ? ESCAPE '\\'"),
    openPrinters: db.prepare(`SELECT DISTINCT printer_id FROM print_jobs WHERE ${OPEN}`),
    recent: db.prepare('SELECT job_id, printer_id, type, copies, status, attempts, last_error, created_at, printed_at, maybe_printed, reprint, via FROM print_jobs ORDER BY rowid DESC LIMIT ?'),
  };

  // Jobs that were mid-send when the app stopped may have printed: resend them marked REPRINT.
  const reset = db.prepare("UPDATE print_jobs SET status = 'pending', maybe_printed = 1, next_attempt_at = 0 WHERE status = 'sending'").run();
  if (reset.changes) log.info(`print queue: ${reset.changes} job(s) were being sent when the app stopped; resending them marked REPRINT`);
  const pruned = db.prepare("DELETE FROM print_jobs WHERE status = 'done' AND printed_at < ?").run(now() - keepDoneMs);
  if (pruned.changes) log.info(`print queue: removed ${pruned.changes} printed job(s) older than ${Math.round(keepDoneMs / 86400000)} days`);

  let closed = false;
  const statusListeners = new Set();
  const jobListeners = new Set();
  const health = new Map(); // printerId → {failingSince, lastOkAt, lastError, lastMainTryAt, probing, emitted}
  const workers = new Map(); // printerId → {running, again, timer}

  const h = (id) => {
    let x = health.get(id);
    if (!x) {
      x = { failingSince: null, lastOkAt: null, lastError: null, lastMainTryAt: 0, probing: false, emitted: '', usingBackup: false };
      health.set(id, x);
    }
    return x;
  };
  const w = (id) => {
    let x = workers.get(id);
    if (!x) {
      x = { running: false, again: false, timer: null };
      workers.set(id, x);
    }
    return x;
  };

  function stateOf(id) {
    const x = h(id);
    if (x.failingSince == null) return 'ready';
    return now() - x.failingSince >= offlineAfterMs ? 'offline' : 'reconnecting';
  }

  function markOk(id) {
    const x = h(id);
    x.failingSince = null;
    x.lastError = null;
    x.lastOkAt = now();
    x.usingBackup = false;
    x.refused = false;
  }
  function markFail(id, message) {
    const x = h(id);
    if (x.failingSince == null) x.failingSince = now();
    x.lastError = message;
  }

  function getStatus(printerId) {
    const id = String(printerId || '');
    const cfg = config.get(id);
    const x = h(id);
    const c = q.counts.get(id);
    const head = c.queued ? q.oldestOpen.get(id) : null;
    return {
      printerId: id,
      name: cfg ? cfg.name : id,
      configured: !!cfg,
      state: stateOf(id),
      queued: Number(c.queued),
      held: Number(c.held),
      usingBackup: x.usingBackup,
      lastError: x.lastError || (head && head.last_error) || null,
      lastOkAt: x.lastOkAt,
    };
  }

  function emit(id) {
    if (closed) return;
    const s = getStatus(id);
    const key = JSON.stringify(s);
    const x = h(id);
    if (key === x.emitted) return;
    x.emitted = key;
    for (const cb of statusListeners) {
      try { cb(s); } catch (e) { log.error(`printer status listener: ${e && e.message}`); }
    }
  }
  function emitJob(jobId, printerId, status, error) {
    for (const cb of jobListeners) {
      try { cb({ jobId, printerId, status, error: error || null }); } catch (_) { /* a listener never stops printing */ }
    }
  }

  function routeFor(cfg) {
    const x = h(cfg.id);
    if (!cfg.fallback || stateOf(cfg.id) !== 'offline') return { route: cfg, backup: false };
    // A network printer is probed; a COM-port printer is only tried again now and then.
    if (cfg.transport === 'serial' && now() - x.lastMainTryAt >= serialRetryMainMs) return { route: cfg, backup: false };
    return { route: cfg.fallback, backup: true };
  }

  function send(route, bytes, title) {
    if (route.transport === 'serial') return transports.serial(route.path, bytes);
    const fn = transports[route.transport];
    if (!fn) return Promise.reject(new Error(`Unknown printer type ${route.transport}`));
    return fn(route, bytes, { title });
  }

  async function sendJob(job) {
    const id = job.printer_id;
    const cfg = config.get(id);
    const started = now();
    if (!cfg) {
      const msg = `No printer "${id}" is set up on this computer. Add it in Printers.`;
      q.failed.run('pending', job.attempts + 1, now() + backoffMs[backoffMs.length - 1], msg, job.maybe_printed, job.job_id);
      log.error(`print ${job.job_id} → ${id}: ${msg}`);
      return;
    }
    const { route, backup } = routeFor(cfg);
    if (!backup) h(id).lastMainTryAt = now();
    q.sending.run(job.job_id);
    emit(id);
    try {
      await send(route, jobBytes(job, backup), job.job_id);
      if (closed) return; // quitting: the row stays 'sending' and is resent marked REPRINT next start
      q.done.run(now(), backup ? 'backup' : 'main', job.job_id);
      if (backup) h(id).usingBackup = true;
      else markOk(id);
      log.info(`print ${job.job_id} → ${id}${backup ? ' via backup' : ''}: ok in ${now() - started} ms (attempt ${job.attempts + 1}${job.maybe_printed || job.reprint ? ', REPRINT' : ''})`);
      emitJob(job.job_id, id, 'done');
    } catch (e) {
      if (closed) return;
      const msg = String((e && e.message) || e);
      const attempts = job.attempts + 1;
      const delay = backoffMs[Math.min(attempts - 1, backoffMs.length - 1)];
      const status = now() - job.created_at >= holdAfterMs ? 'failed_hold' : 'pending';
      const maybe = job.maybe_printed || (e && e.maybePrinted) ? 1 : 0;
      q.failed.run(status, attempts, now() + delay, msg, maybe, job.job_id);
      if (backup) h(id).lastError = `Backup printer: ${msg}`;
      else {
        markFail(id, msg);
        // The print server answers but turns the job down (e.g. a wrong queue name): a health
        // check that connects fine must not call it ready again.
        h(id).refused = !!(e && e.code === 'EREFUSED');
      }
      log.error(`print ${job.job_id} → ${id}${backup ? ' via backup' : ''}: failed in ${now() - started} ms (attempt ${attempts}, retry in ${delay / 1000} s${status === 'failed_hold' ? ', held' : ''}): ${msg}`);
      emitJob(job.job_id, id, status, msg);
    }
    emit(id);
  }

  async function drain(id, x) {
    while (!closed) {
      x.again = false;
      const job = q.oldestOpen.get(id);
      if (!job) return;
      const wait = job.next_attempt_at - now();
      if (wait > 0) {
        x.timer = setTimeout(() => kick(id), wait);
        return;
      }
      await sendJob(job);
    }
  }

  function kick(id) {
    if (closed) return;
    const x = w(id);
    clearTimeout(x.timer);
    x.timer = null;
    if (x.running) {
      x.again = true;
      return;
    }
    x.running = true;
    drain(id, x)
      .catch((e) => log.error(`print worker ${id}: ${(e && e.stack) || e}`))
      .finally(() => {
        x.running = false;
        if (x.again) kick(id);
      });
  }

  /** Send this printer's queue now instead of waiting out the back-off. */
  function wake(id) {
    q.wake.run(id);
    kick(id);
  }

  async function probeOne(cfg) {
    const x = h(cfg.id);
    if (cfg.transport === 'serial' || x.probing || w(cfg.id).running) return;
    x.probing = true;
    try {
      const ok = await probe(cfg.host, cfg.port, probeTimeoutMs);
      if (closed) return;
      if (ok && x.refused) {
        // Reachable, but it turned the last job down: stay failing with that reason.
      } else if (ok) {
        const wasFailing = x.failingSince != null;
        x.failingSince = null;
        x.lastError = null;
        x.lastOkAt = now();
        if (wasFailing) {
          log.info(`printer ${cfg.id} (${cfg.host}) answers again; sending its queue`);
          x.usingBackup = false;
          wake(cfg.id);
        }
      } else {
        markFail(cfg.id, `Can't reach the printer at ${cfg.host}. Check the printer's power and cable.`);
      }
    } catch (e) {
      log.error(`printer ${cfg.id} health check: ${e && e.message}`);
    } finally {
      x.probing = false;
    }
  }

  async function tick() {
    const list = config.printers();
    await Promise.all(list.map(probeOne));
    if (closed) return;
    for (const p of list) emit(p.id);
  }
  const ticker = setInterval(() => { tick().catch(() => {}); }, probeEveryMs);
  if (ticker.unref) ticker.unref();

  // ------------------------------------------------------------------ API

  function decodeData(data) {
    if (typeof data !== 'string' || !data) throw new QueueError('invalid', 'Nothing to print.');
    const buf = Buffer.from(data, 'base64');
    if (!buf.length) throw new QueueError('invalid', 'Nothing to print.');
    if (buf.length > MAX_JOB_BYTES) throw new QueueError('invalid', 'This receipt is too big to print.');
    return buf;
  }

  /** {jobId, printerId, type, data (base64), copies} → {jobId, status, duplicate} */
  function enqueue(job) {
    const j = job && typeof job === 'object' ? job : {};
    const jobId = String(j.jobId ?? '').trim();
    if (!jobId || jobId.length > 200) throw new QueueError('invalid', 'Every print job needs a jobId (the order id and ticket type).');
    const printerId = String(j.printerId ?? '').trim();
    if (!config.get(printerId)) throw new QueueError('unknown-printer', `No printer "${printerId}" is set up on this computer. Add it in Printers.`);
    const type = TYPES.has(j.type) ? j.type : 'receipt';
    const copies = Math.min(5, Math.max(1, Math.round(Number(j.copies) || 1)));
    const data = decodeData(j.data);
    const r = q.insert.run(jobId, printerId, type, data, copies, now(), 0);
    if (!r.changes) {
      const existing = q.get.get(jobId);
      log.info(`print ${jobId}: already queued (${existing.status}), ignored`);
      return { jobId, status: existing.status, duplicate: true };
    }
    log.info(`print ${jobId} → ${printerId}: queued (${type}, ${data.length} bytes, ${copies} cop${copies === 1 ? 'y' : 'ies'})`);
    emit(printerId);
    kick(printerId);
    return { jobId, status: 'pending', duplicate: false };
  }

  /** Prints a printed job again, with a REPRINT line. A job still waiting is left to print once. */
  function reprint(jobId) {
    const id = String(jobId ?? '').trim();
    const orig = q.get.get(id);
    if (!orig) throw new QueueError('not-found', 'This receipt is no longer kept on this computer. Print it again from the order.');
    if (orig.status !== 'done') return { jobId: id, status: orig.status, duplicate: true };
    const base = orig.reprint ? id.replace(/#reprint-\d+$/, '') : id;
    const like = `${base.replace(/[\\%_]/g, (c) => `\\${c}`)}#reprint-%`;
    const newId = `${base}#reprint-${Number(q.reprints.get(like).n) + 1}`;
    q.insert.run(newId, orig.printer_id, orig.type, Buffer.from(orig.data), orig.copies, now(), 1);
    log.info(`print ${newId} → ${orig.printer_id}: reprint queued`);
    emit(orig.printer_id);
    kick(orig.printer_id);
    return { jobId: newId, status: 'pending', duplicate: false };
  }

  /** Prints a short test ticket now (not queued). Resolves {ok, ms}; rejects with the reason. */
  async function testPrint(printerId) {
    const cfg = config.get(String(printerId || ''));
    if (!cfg) throw new QueueError('unknown-printer', `No printer "${printerId}" is set up on this computer.`);
    const started = now();
    try {
      await send(cfg, testTicket(cfg), 'test');
      markOk(cfg.id);
      log.info(`test print → ${cfg.id}: ok in ${now() - started} ms`);
      return { ok: true, ms: now() - started };
    } catch (e) {
      markFail(cfg.id, String((e && e.message) || e));
      log.error(`test print → ${cfg.id}: failed in ${now() - started} ms: ${e && e.message}`);
      throw e;
    } finally {
      emit(cfg.id);
      if (stateOf(cfg.id) === 'ready') wake(cfg.id);
    }
  }

  const listPrinters = () => config.printers().map((p) => ({ ...p, status: getStatus(p.id) }));

  /** The latest jobs, newest first, without their receipt bytes (for the Printers screen and log export). */
  const recentJobs = (limit = 50) => q.recent.all(Math.min(500, Math.max(1, limit))).map((r) => ({ ...r }));

  /** A printer was added or changed: check it and send whatever waits for it. */
  function printersChanged() {
    for (const p of config.printers()) {
      const x = h(p.id);
      x.failingSince = null;
      x.lastError = null;
      x.usingBackup = false;
      x.refused = false;
      wake(p.id);
    }
    tick().catch(() => {});
  }

  function onStatus(cb) {
    statusListeners.add(cb);
    return () => statusListeners.delete(cb);
  }
  function onJob(cb) {
    jobListeners.add(cb);
    return () => jobListeners.delete(cb);
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(ticker);
    for (const x of workers.values()) clearTimeout(x.timer);
    db.close();
  }

  // Send whatever was left from last time (after a crash or a reboot).
  for (const { printer_id: id } of q.openPrinters.all()) kick(id);
  tick().catch(() => {});

  return { enqueue, reprint, testPrint, getStatus, listPrinters, recentJobs, printersChanged, onStatus, onJob, wake, close, tick };
}

module.exports = { createPrintManager, QueueError, jobBytes, testTicket, REPRINT_LINE, BACKUP_LINE };
