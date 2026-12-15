'use strict';
// The cashier API, the supervisor PIN, the Printers screen's save/remove rules, the saved
// printer config and the exported report.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPrinterService, idFromName, problemWith } = require('../src/printer-service');
const { createPrinterStore, cleanPrinter } = require('../src/printer-config');
const { createFakeLpr } = require('./fake-lpr');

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
const FAST = { backoffMs: [50, 100], probeEveryMs: 100, probeTimeoutMs: 200, offlineAfterMs: 400, holdAfterMs: 1000 };

const opened = [];
test.after(async () => { for (const close of opened.splice(0)) { try { await close(); } catch {} } });

function service(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultrapos-svc-'));
  const serialJobs = [];
  const svc = createPrinterService({
    dir,
    logDir: path.join(dir, 'logs'),
    sendSerial: async (p, bytes) => { serialJobs.push({ path: p, data: Buffer.from(bytes).toString('latin1') }); },
    version: '9.9.9',
    managerOptions: FAST,
    ...over,
  });
  opened.push(() => svc.close());
  return { svc, dir, serialJobs };
}

async function unlocked(svc) {
  const session = svc.newSession();
  await svc.adminCall(session, 'setPin', { pin: '2468' });
  return session;
}

test('the cashier site queues a receipt and it prints on the LPR server', async () => {
  const srv = createFakeLpr();
  opened.push(() => srv.stop());
  await srv.start(0);
  const { svc } = service();
  const session = await unlocked(svc);
  await svc.adminCall(session, 'save', { printer: { name: 'Front counter', transport: 'lpr', host: '127.0.0.1', port: srv.port, queue: 'lp1' } });

  const list = await svc.cashierCall('listPrinters');
  assert.deepEqual(list.map((p) => [p.id, p.name, p.transport]), [['front-counter', 'Front counter', 'lpr']]);
  assert.equal(list[0].host, undefined, 'the cashier site gets no addresses');

  const r = await svc.cashierCall('enqueue', { jobId: 'o1:receipt', printerId: 'front-counter', data: b64('hello') });
  assert.deepEqual(r, { jobId: 'o1:receipt', status: 'pending', duplicate: false });
  await waitFor(() => srv.jobs.length === 1, 3000, 'print');
  assert.equal(srv.jobs[0].data.toString(), 'hello');
  const again = await svc.cashierCall('enqueue', { jobId: 'o1:receipt', printerId: 'front-counter', data: b64('hello') });
  assert.equal(again.duplicate, true);
  const status = await svc.cashierCall('getStatus', { printerId: 'front-counter' });
  assert.equal(status.state, 'ready');
  assert.equal(status.queued, 0);
  assert.equal((await svc.cashierCall('getStatus', {})).length, 1);
});

test('cashier errors come back as {code, message}', async () => {
  const { svc } = service();
  await assert.rejects(svc.cashierCall('enqueue', { jobId: 'x', printerId: 'nope', data: b64('a') }), { code: 'unknown-printer' });
  await assert.rejects(svc.cashierCall('enqueue', { printerId: 'nope', data: b64('a') }), { code: 'invalid' });
  await assert.rejects(svc.cashierCall('reprint', { jobId: 'never' }), { code: 'not-found' });
  await assert.rejects(svc.cashierCall('format-disk', {}), { code: 'invalid' });
});

test('a serial printer goes through the bridge (Bluetooth, COM, USB or a Windows printer)', async () => {
  const { svc, serialJobs } = service();
  const session = await unlocked(svc);
  await svc.adminCall(session, 'save', { printer: { name: 'Bar', transport: 'serial', path: 'bt:DC0D30A1B2C3' } });
  await svc.cashierCall('enqueue', { jobId: 'o2:kitchen', printerId: 'bar', type: 'kitchen', data: b64('2x beer') });
  await waitFor(() => serialJobs.length === 1, 3000, 'serial print');
  assert.deepEqual(serialJobs[0], { path: 'bt:DC0D30A1B2C3', data: '2x beer' });
});

test('the Printers screen needs the supervisor PIN; wrong PINs lock it for a while', async () => {
  let t = 1_000_000;
  const { svc } = service({ now: () => t });
  const s1 = svc.newSession();
  assert.deepEqual(await svc.adminCall(s1, 'state'), { hasPin: false, unlocked: false, version: '9.9.9' });
  await assert.rejects(svc.adminCall(s1, 'save', { printer: {} }), { code: 'locked' });
  await assert.rejects(svc.adminCall(s1, 'setPin', { pin: '12' }), { code: 'invalid' });
  const st = await svc.adminCall(s1, 'setPin', { pin: '2468' });
  assert.equal(st.unlocked, true);
  assert.deepEqual(st.printers, []);

  const s2 = svc.newSession(); // another window: locked
  await assert.rejects(svc.adminCall(s2, 'setPin', { pin: '1111' }), { code: 'locked' }, 'a set PIN can only be changed once unlocked');
  for (let i = 0; i < 5; i += 1) await assert.rejects(svc.adminCall(s2, 'unlock', { pin: '0000' }), { code: 'denied' });
  await assert.rejects(svc.adminCall(s2, 'unlock', { pin: '2468' }), { message: /Too many wrong PINs/ });
  t += 31_000;
  assert.equal((await svc.adminCall(s2, 'unlock', { pin: '2468' })).unlocked, true);
  assert.equal((await svc.adminCall(s2, 'lock')).unlocked, false);
});

test('saving: plain-word problems, ids from names, and an id never changes', async () => {
  const { svc } = service();
  const s = await unlocked(svc);
  await assert.rejects(svc.adminCall(s, 'save', { printer: { name: 'A', transport: 'lpr' } }), { message: /IP address/ });
  await assert.rejects(svc.adminCall(s, 'save', { printer: { name: 'A', transport: 'serial' } }), { message: /port/ });
  await assert.rejects(svc.adminCall(s, 'save', { printer: { name: 'A', transport: 'lpr', host: '169.524.10.10' } }), { message: /not an IP address/ });
  await assert.rejects(svc.adminCall(s, 'save', { printer: { name: 'A', transport: 'raw9100', host: '10.0.9' } }), { message: /not an IP address/ });
  await assert.rejects(svc.adminCall(s, 'save', { printer: { name: 'A', transport: 'lpr', host: '1.2.3.4', fallback: { transport: 'raw9100', host: '10.0.0.300' } } }), { message: /not an IP address/ });
  await assert.rejects(svc.adminCall(s, 'save', { printer: { name: '', transport: 'raw9100', host: '10.0.0.9' } }), { message: /name/ });
  await assert.rejects(svc.adminCall(s, 'save', { printer: { name: 'A', transport: 'lpr', host: '1.2.3.4', fallback: { transport: 'serial' } } }), { message: /backup printer/ });
  const a = await svc.adminCall(s, 'save', { printer: { name: 'Kitchen 1', transport: 'raw9100', host: '10.0.0.9' } });
  const b = await svc.adminCall(s, 'save', { printer: { name: 'Kitchen 1', transport: 'raw9100', host: '10.0.0.10' } });
  assert.equal(a.saved.id, 'kitchen-1');
  assert.equal(b.saved.id, 'kitchen-1-2');
  assert.equal(a.saved.port, 9100);
  const edited = await svc.adminCall(s, 'save', { printer: { ...a.saved, name: 'Grill' } });
  assert.equal(edited.saved.id, 'kitchen-1');
  assert.deepEqual(edited.state.printers.map((p) => p.name), ['Grill', 'Kitchen 1'], 'an edit keeps its place');
  await assert.rejects(svc.adminCall(s, 'save', { printer: { id: 'gone', name: 'X', transport: 'raw9100', host: '1.1.1.1' } }), { code: 'not-found' });
});

test('a printer with receipts still waiting is not removed by accident', async () => {
  const { svc } = service();
  const s = await unlocked(svc);
  await svc.adminCall(s, 'save', { printer: { name: 'Dead', transport: 'raw9100', host: '127.0.0.1', port: 9, timeoutMs: 1000 } });
  await svc.cashierCall('enqueue', { jobId: 'o3', printerId: 'dead', data: b64('x') });
  await assert.rejects(svc.adminCall(s, 'remove', { id: 'dead' }), { message: /1 receipt is still waiting/ });
  const st = await svc.adminCall(s, 'remove', { id: 'dead', force: true });
  assert.deepEqual(st.printers, []);
});

test('the exported report has printers, jobs and logs, but no receipt contents and no PIN', async () => {
  const srv = createFakeLpr();
  opened.push(() => srv.stop());
  await srv.start(0);
  const { svc, dir } = service({ appLog: { file: path.join(os.tmpdir(), 'none.log'), old: '' } });
  const s = await unlocked(svc);
  await svc.adminCall(s, 'save', { printer: { name: 'Main', transport: 'lpr', host: '127.0.0.1', port: srv.port } });
  await svc.cashierCall('enqueue', { jobId: 'o4:receipt', printerId: 'main', data: b64('SECRET-CARD-1234') });
  await waitFor(() => srv.jobs.length === 1, 3000, 'print');
  const report = svc.exportReport();
  assert.match(report, /main "Main": LPR 127\.0\.0\.1:\d+ queue lp1/);
  assert.match(report, /o4:receipt \| main \| receipt \| x1 \| done/);
  assert.match(report, /== print\.log ==[\s\S]*print o4:receipt → main: ok/);
  assert.doesNotMatch(report, /SECRET-CARD/);
  const pin = JSON.parse(fs.readFileSync(path.join(dir, 'printers.json'), 'utf8')).pin;
  assert.ok(pin && !report.includes(pin.split(':')[1]));
});

test('helpers: ids from names and form problems', () => {
  assert.equal(idFromName('Front Counter #2'), 'front-counter-2');
  assert.equal(idFromName('***'), 'printer');
  assert.equal(problemWith({ transport: 'lpr', host: '169.254.10.10' }), '');
  assert.match(problemWith({ transport: 'carrier-pigeon' }), /how the printer is connected/);
});

test('the printer store keeps a clean printers.json and only a hash of the PIN', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultrapos-cfg-'));
  const store = createPrinterStore(dir);
  assert.equal(store.upsert({ id: 'bad id!', transport: 'lpr', host: 'x' }), null);
  const p = store.upsert({ id: 'main', name: 'Main', transport: 'lpr', host: ' 169.254.10.10 ', timeoutMs: 99, fallback: { transport: 'serial', path: 'COM4' }, extra: 'dropped' });
  assert.deepEqual(p, { id: 'main', name: 'Main', transport: 'lpr', host: '169.254.10.10', port: 515, queue: 'lp1', timeoutMs: 1000, fallback: { transport: 'serial', path: 'COM4', timeoutMs: 5000 } });
  assert.equal(store.setPin('12a4'), false);
  assert.equal(store.setPin('1234'), true);
  const raw = fs.readFileSync(path.join(dir, 'printers.json'), 'utf8');
  assert.doesNotMatch(raw, /"1234"/);
  const again = createPrinterStore(dir);
  assert.equal(again.checkPin('1234'), true);
  assert.equal(again.checkPin('4321'), false);
  assert.equal(again.get('main').host, '169.254.10.10');
  assert.equal(cleanPrinter({ id: 'x', transport: 'raw9100', host: 'h', port: 99999 }).port, 65535);
  fs.writeFileSync(path.join(dir, 'printers.json'), '{broken');
  assert.deepEqual(createPrinterStore(dir).printers(), [], 'a damaged file starts empty instead of crashing');
});
