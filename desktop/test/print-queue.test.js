'use strict';
// The plan's test matrix (scenarios 1–7), run against a fake Wavlink print server, plus
// idempotency, reprints, the fallback printer and the health states. Timings are scaled down:
// back-off 50–200 ms instead of 2–15 s, a 100 ms health check instead of 5 s, offline after
// 400 ms instead of 60 s.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { lprPrint, raw9100Print, tcpProbe } = require('../src/lpr');
const { createPrintManager, REPRINT_LINE, BACKUP_LINE } = require('../src/print-queue');
const { createFakeLpr: makeFakeLpr } = require('./fake-lpr');

// Everything a test opens is closed when the file ends, even if the test failed halfway,
// so a failure is reported instead of leaving the run hanging on an open socket or timer.
const opened = [];
const createFakeLpr = (o) => { const s = makeFakeLpr(o); opened.push(() => s.stop()); return s; };
test.after(async () => { for (const close of opened.splice(0)) { try { await close(); } catch {} } });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 3000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const b64 = (s) => Buffer.from(s).toString('base64');
const tmpDb = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ultrapos-q-')), 'print-queue.db');

const FAST = { backoffMs: [50, 100, 150, 200], probeEveryMs: 100, probeTimeoutMs: 200, offlineAfterMs: 400, holdAfterMs: 1000 };

function setup({ dbPath = ':memory:', printers, serial, lpr: lprFn, ...over } = {}) {
  const list = printers;
  const config = { printers: () => list, get: (id) => list.find((p) => p.id === id) || null };
  const serialJobs = [];
  const logs = [];
  const mgr = createPrintManager({
    dbPath,
    config,
    transports: {
      lpr: lprFn || ((cfg, bytes, o) => lprPrint(cfg, bytes, o)),
      raw9100: raw9100Print,
      serial: serial || (async (p, bytes) => { serialJobs.push({ path: p, data: Buffer.from(bytes) }); }),
    },
    probe: tcpProbe,
    log: { info: (m) => logs.push(`INFO ${m}`), error: (m) => logs.push(`ERROR ${m}`) },
    ...FAST,
    ...over,
  });
  opened.push(() => mgr.close());
  return { mgr, serialJobs, logs, config };
}

const mainPrinter = (port, extra = {}) => ({ id: 'main', name: 'Counter', transport: 'lpr', host: '127.0.0.1', port, queue: 'lp1', timeoutMs: 1000, ...extra });
const dataOf = (job) => job.data.toString('latin1');

test('LPR: sends a control file and the exact receipt bytes, and waits for the final ack', async () => {
  const srv = createFakeLpr();
  const port = await srv.start(0);
  const bytes = Buffer.from([0x1b, 0x40, 0x41, 0x0a, 0x00, 0xff, 0x1d, 0x56, 0x42, 0x00]);
  await lprPrint({ host: '127.0.0.1', port, queue: 'lp1' }, bytes, { title: 'order-1:receipt', hostName: 'TILL 1', jobNumber: 7 });
  assert.equal(srv.jobs.length, 1);
  assert.deepEqual(srv.jobs[0].data, bytes);
  assert.match(srv.jobs[0].control, /^HTILL1\n/);
  assert.match(srv.jobs[0].control, /\nldfA007TILL1\n/); // "l": print control characters as they are
  await srv.stop();
});

test('LPR: a wrong queue name and a dead address are explained in plain words', async () => {
  const srv = createFakeLpr({ queue: 'lp1' });
  const port = await srv.start(0);
  await assert.rejects(lprPrint({ host: '127.0.0.1', port, queue: 'nope' }, Buffer.from('x')), /refused the job.*queue name/);
  await srv.stop();
  await assert.rejects(lprPrint({ host: '127.0.0.1', port, queue: 'lp1' }, Buffer.from('x')), (e) => {
    assert.match(e.message, /refused the connection/);
    assert.equal(e.maybePrinted, false);
    return true;
  });
  assert.equal(await tcpProbe('127.0.0.1', port, 300), false);
});

test('raw 9100: writes the bytes and closes', async () => {
  const net = require('node:net');
  const got = [];
  const server = net.createServer((s) => { const parts = []; s.on('data', (d) => parts.push(d)); s.on('end', () => { got.push(Buffer.concat(parts)); s.end(); }); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  await raw9100Print({ host: '127.0.0.1', port: server.address().port }, Buffer.from('hello'));
  await waitFor(() => got.length === 1);
  assert.equal(got[0].toString(), 'hello');
  server.close();
});

test('1. normal: 20 receipts back to back, each under 3 s, in order, once each', async () => {
  const srv = createFakeLpr();
  const port = await srv.start(0);
  const { mgr } = setup({ printers: [mainPrinter(port)] });
  const t0 = Date.now();
  for (let i = 1; i <= 20; i++) mgr.enqueue({ jobId: `order-${i}:receipt`, printerId: 'main', type: 'receipt', data: b64(`receipt ${i}\n`) });
  await waitFor(() => srv.jobs.length === 20, 20 * 3000, '20 receipts');
  assert.deepEqual(srv.jobs.map(dataOf), Array.from({ length: 20 }, (_, i) => `receipt ${i + 1}\n`));
  assert.ok(Date.now() - t0 < 20 * 3000);
  for (let i = 1; i < 20; i++) assert.ok(srv.jobs[i].at - srv.jobs[i - 1].at < 3000);
  assert.equal(mgr.getStatus('main').queued, 0);
  mgr.close();
  await srv.stop();
});

test('2. LAN unplugged, 3 orders rung up, replugged: all 3 print in order without anyone touching it', async () => {
  const srv = createFakeLpr();
  const port = await srv.start(0);
  const { mgr } = setup({ printers: [mainPrinter(port)] });
  await srv.stop();
  for (let i = 1; i <= 3; i++) mgr.enqueue({ jobId: `o${i}:receipt`, printerId: 'main', data: b64(`r${i}`) });
  await waitFor(() => mgr.getStatus('main').state === 'reconnecting', 2000, 'reconnecting');
  assert.equal(mgr.getStatus('main').queued, 3);
  await sleep(250);
  assert.equal(srv.jobs.length, 0);
  const replug = Date.now();
  await srv.start(port);
  await waitFor(() => srv.jobs.length === 3, 10_000, 'flush after replug');
  assert.ok(Date.now() - replug < 2000, 'flushes within a health check or a back-off step');
  assert.deepEqual(srv.jobs.map(dataOf), ['r1', 'r2', 'r3']);
  assert.ok(srv.jobs.every((j) => !dataOf(j).includes('REPRINT')));
  await waitFor(() => mgr.getStatus('main').state === 'ready');
  mgr.close();
  await srv.stop();
});

test('3. printer off when the order comes in, then turned on: it prints by itself', async () => {
  const srv = createFakeLpr();
  const port = await srv.start(0);
  await srv.stop();
  const { mgr } = setup({ printers: [mainPrinter(port)] });
  mgr.enqueue({ jobId: 'o1:kitchen', printerId: 'main', type: 'kitchen', data: b64('fries') });
  await sleep(300);
  await srv.start(port);
  await waitFor(() => srv.jobs.length === 1, 5000, 'print after power on');
  assert.equal(dataOf(srv.jobs[0]), 'fries');
  mgr.close();
  await srv.stop();
});

test('4. app crashes mid-send: no job lost, and the resend is marked REPRINT', async () => {
  const dbPath = tmpDb();
  // First run: the send never finishes (the app "crashes" with the job in sending).
  const first = setup({ dbPath, printers: [mainPrinter(1)], lpr: () => new Promise(() => {}) });
  first.mgr.enqueue({ jobId: 'o9:receipt', printerId: 'main', data: b64('burger') });
  await sleep(50);
  const raw = new DatabaseSync(dbPath);
  assert.equal(raw.prepare('SELECT status FROM print_jobs').get().status, 'sending');
  raw.close();
  first.mgr.close();

  const srv = createFakeLpr();
  const port = await srv.start(0);
  const second = setup({ dbPath, printers: [mainPrinter(port)] });
  await waitFor(() => srv.jobs.length === 1, 5000, 'resend after restart');
  assert.deepEqual(srv.jobs[0].data, Buffer.concat([REPRINT_LINE, Buffer.from('burger')]));
  assert.ok(second.logs.some((l) => /being sent when the app stopped/.test(l)));
  second.mgr.close();
  await srv.stop();
});

test('5. PC reboot with jobs still queued: they print after boot, in order', async () => {
  const dbPath = tmpDb();
  const srv = createFakeLpr();
  const port = await srv.start(0);
  await srv.stop();
  const before = setup({ dbPath, printers: [mainPrinter(port)] });
  before.mgr.enqueue({ jobId: 'a', printerId: 'main', data: b64('first') });
  before.mgr.enqueue({ jobId: 'b', printerId: 'main', data: b64('second') });
  // Reboot between attempts, not mid-connect: a send cut off part-way is (rightly) a REPRINT, and
  // a refused connection takes ~1 s on Windows, so a fixed sleep caught it mid-send there.
  await waitFor(() => {
    const raw = new DatabaseSync(dbPath);
    try { return raw.prepare("SELECT COUNT(*) AS n FROM print_jobs WHERE status = 'pending' AND attempts > 0").get().n > 0
      && raw.prepare("SELECT COUNT(*) AS n FROM print_jobs WHERE status = 'sending'").get().n === 0; } finally { raw.close(); }
  }, 5000, 'a failed attempt, not mid-send');
  before.mgr.close();

  await srv.start(port);
  const after = setup({ dbPath, printers: [mainPrinter(port)] });
  await waitFor(() => srv.jobs.length === 2, 5000, 'print after boot');
  assert.deepEqual(srv.jobs.map(dataOf), ['first', 'second']);
  after.mgr.close();
  await srv.stop();
});

test('6. printer off a long time: Offline (and held jobs flagged), then everything flushes on recovery', async () => {
  const srv = createFakeLpr();
  const port = await srv.start(0);
  await srv.stop();
  const { mgr } = setup({ printers: [mainPrinter(port)] });
  const seen = [];
  mgr.onStatus((s) => seen.push(s.state));
  mgr.enqueue({ jobId: 'x1', printerId: 'main', data: b64('one') });
  mgr.enqueue({ jobId: 'x2', printerId: 'main', data: b64('two') });
  await waitFor(() => mgr.getStatus('main').state === 'offline', 3000, 'offline');
  await waitFor(() => mgr.getStatus('main').held > 0, 3000, 'held');
  const s = mgr.getStatus('main');
  assert.equal(s.queued, 2);
  assert.match(s.lastError, /127\.0\.0\.1/);
  assert.ok(seen.includes('reconnecting') && seen.includes('offline'));
  await srv.start(port);
  await waitFor(() => srv.jobs.length === 2, 5000, 'flush on recovery');
  assert.deepEqual(srv.jobs.map(dataOf), ['one', 'two']);
  await waitFor(() => mgr.getStatus('main').state === 'ready' && mgr.getStatus('main').queued === 0);
  assert.equal(seen.at(-1), 'ready');
  mgr.close();
  await srv.stop();
});

test('7. cable pulled during a send: nothing stuck, and the retry prints it once', async () => {
  const srv = createFakeLpr();
  const port = await srv.start(0);
  srv.behaviour.dropMidData = true;
  const { mgr } = setup({ printers: [mainPrinter(port)] });
  mgr.enqueue({ jobId: 'big', printerId: 'main', data: b64('Z'.repeat(5000)) });
  await waitFor(() => mgr.getStatus('main').state === 'reconnecting', 3000, 'failure seen');
  srv.behaviour.dropMidData = false;
  await waitFor(() => srv.jobs.length === 1, 5000, 'retry');
  await sleep(200);
  assert.equal(srv.jobs.length, 1);
  assert.equal(dataOf(srv.jobs[0]), 'Z'.repeat(5000)); // the half-sent copy never printed: no REPRINT
  assert.equal(mgr.getStatus('main').queued, 0);
  mgr.close();
  await srv.stop();
});

test('a lost final ack: the job may have printed, so the resend says REPRINT', async () => {
  const srv = createFakeLpr();
  const port = await srv.start(0);
  srv.behaviour.printThenSilent = true;
  const { mgr } = setup({ printers: [mainPrinter(port, { timeoutMs: 1000 })] });
  mgr.enqueue({ jobId: 'k1:kitchen', printerId: 'main', data: b64('pizza') });
  await waitFor(() => srv.jobs.length === 1, 3000);
  srv.behaviour.printThenSilent = false;
  await waitFor(() => srv.jobs.length === 2, 5000, 'resend');
  assert.equal(dataOf(srv.jobs[0]), 'pizza');
  assert.deepEqual(srv.jobs[1].data, Buffer.concat([REPRINT_LINE, Buffer.from('pizza')]));
  mgr.close();
  await srv.stop();
});

test('the same jobId twice prints once', async () => {
  const srv = createFakeLpr();
  const port = await srv.start(0);
  const { mgr } = setup({ printers: [mainPrinter(port)] });
  const a = mgr.enqueue({ jobId: 'o1:receipt', printerId: 'main', data: b64('once') });
  const b = mgr.enqueue({ jobId: 'o1:receipt', printerId: 'main', data: b64('once') });
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, true);
  await waitFor(() => srv.jobs.length === 1);
  await sleep(200);
  assert.equal(mgr.enqueue({ jobId: 'o1:receipt', printerId: 'main', data: b64('once') }).status, 'done');
  assert.equal(srv.jobs.length, 1);
  mgr.close();
  await srv.stop();
});

test('a manual reprint always carries REPRINT, and a job still waiting is not doubled', async () => {
  const srv = createFakeLpr();
  const port = await srv.start(0);
  const { mgr } = setup({ printers: [mainPrinter(port)] });
  mgr.enqueue({ jobId: 'o5:receipt', printerId: 'main', copies: 2, data: b64('total 100') });
  await waitFor(() => srv.jobs.length === 1);
  assert.equal(dataOf(srv.jobs[0]), 'total 100total 100');
  const r = mgr.reprint('o5:receipt');
  assert.equal(r.jobId, 'o5:receipt#reprint-1');
  await waitFor(() => srv.jobs.length === 2);
  assert.deepEqual(srv.jobs[1].data, Buffer.concat([REPRINT_LINE, Buffer.from('total 100'), REPRINT_LINE, Buffer.from('total 100')]));
  assert.equal(mgr.reprint('o5:receipt').jobId, 'o5:receipt#reprint-2');
  assert.throws(() => mgr.reprint('never-seen'), (e) => e.code === 'not-found');
  mgr.close();
  await srv.stop();
});

test('bad jobs are refused with a reason, before anything is saved', () => {
  const { mgr } = setup({ printers: [mainPrinter(1)] });
  assert.throws(() => mgr.enqueue({ printerId: 'main', data: b64('x') }), (e) => e.code === 'invalid');
  assert.throws(() => mgr.enqueue({ jobId: 'j', printerId: 'nope', data: b64('x') }), (e) => e.code === 'unknown-printer');
  assert.throws(() => mgr.enqueue({ jobId: 'j', printerId: 'main', data: '' }), (e) => e.code === 'invalid');
  assert.equal(mgr.recentJobs().length, 0);
  mgr.close();
});

test('fallback: offline for long enough → backup printer, tagged; back to the main one once healthy', async () => {
  const srv = createFakeLpr();
  const port = await srv.start(0);
  await srv.stop();
  const { mgr, serialJobs } = setup({ printers: [mainPrinter(port, { fallback: { transport: 'serial', path: 'COM4' } })] });
  mgr.enqueue({ jobId: 'f1', printerId: 'main', data: b64('during outage') });
  await waitFor(() => serialJobs.length === 1, 5000, 'backup print');
  assert.equal(serialJobs[0].path, 'COM4');
  assert.deepEqual(serialJobs[0].data, Buffer.concat([BACKUP_LINE, Buffer.from('during outage')]));
  assert.equal(srv.jobs.length, 0);
  assert.equal(mgr.getStatus('main').usingBackup, true);
  assert.equal(mgr.getStatus('main').state, 'offline');
  await srv.start(port);
  await waitFor(() => mgr.getStatus('main').state === 'ready', 3000, 'main healthy');
  mgr.enqueue({ jobId: 'f2', printerId: 'main', data: b64('after') });
  await waitFor(() => srv.jobs.length === 1, 3000, 'main print');
  assert.equal(dataOf(srv.jobs[0]), 'after');
  assert.equal(serialJobs.length, 1);
  mgr.close();
  await srv.stop();
});

test('every attempt is logged with job, printer, result, error and time, never the receipt', async () => {
  const srv = createFakeLpr();
  const port = await srv.start(0);
  const { mgr, logs } = setup({ printers: [mainPrinter(port)] });
  mgr.enqueue({ jobId: 'L1', printerId: 'main', data: b64('SECRET-CARD-1234') });
  await waitFor(() => srv.jobs.length === 1);
  await sleep(20);
  assert.ok(logs.some((l) => /^INFO print L1 → main: ok in \d+ ms \(attempt 1\)/.test(l)), logs.join('\n'));
  assert.ok(!logs.some((l) => l.includes('SECRET')));
  mgr.close();
  await srv.stop();
});

test('test print goes straight to the printer and updates its state', async () => {
  const srv = createFakeLpr();
  const port = await srv.start(0);
  const { mgr } = setup({ printers: [mainPrinter(port)] });
  const r = await mgr.testPrint('main');
  assert.equal(r.ok, true);
  assert.match(dataOf(srv.jobs[0]), /Test print\nCounter \(lpr\)/);
  await srv.stop();
  await assert.rejects(mgr.testPrint('main'), /refused the connection/);
  assert.equal(mgr.getStatus('main').state, 'reconnecting');
  mgr.close();
});

test('a print server that turns jobs down (wrong queue name) stays failing with that reason', async () => {
  const srv = createFakeLpr();
  await srv.start(0);
  srv.behaviour.refuseQueue = true;
  const { mgr } = setup({ printers: [mainPrinter(srv.port)] });
  mgr.enqueue({ jobId: 'q1', printerId: 'main', data: b64('x') });
  await waitFor(() => /queue name/.test(mgr.getStatus('main').lastError || ''), 3000, 'refusal seen');
  await sleep(300); // health checks connect fine meanwhile
  const s = mgr.getStatus('main');
  assert.notEqual(s.state, 'ready');
  assert.match(s.lastError, /queue name/);
  srv.behaviour.refuseQueue = false;
  mgr.printersChanged(); // fixed in Printers
  await waitFor(() => srv.jobs.length === 1, 3000, 'print after the fix');
  assert.equal(mgr.getStatus('main').state, 'ready');
});
