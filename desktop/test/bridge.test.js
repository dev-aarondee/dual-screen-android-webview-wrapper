'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBridge, isSerial, isBtAddress } = require('../src/bridge');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseComPorts, parseUsbDirect, serialWrite, explainSerialError, SERIAL_SESSION_PS1, RAW_PRINT_PS1, LIST_COM_PS1, USB_DIRECT_PS1 } = require('../src/printers');

function fakeBackend(over = {}) {
  const jobs = [];
  const backend = {
    jobs,
    picks: [],
    pickAnswer: undefined,
    async listPrinters() { return [{ name: 'POS-80', displayName: 'POS-80 Receipt', isDefault: true }, { name: 'Office Laser', displayName: 'Office Laser' }]; },
    async listSerialPorts() { return [{ path: 'COM5', name: 'Standard Serial over Bluetooth link (COM5)' }]; },
    async rawPrint(name, bytes) { jobs.push(['printer', name, Buffer.from(bytes).toString()]); },
    async serialWrite(port, bytes) { jobs.push(['serial', port, Buffer.from(bytes).toString()]); },
    async pick(title, items) { backend.picks.push({ title, items }); return backend.pickAnswer === undefined ? items[0].id : backend.pickAnswer; },
    ...over,
  };
  return backend;
}

const b64 = (s) => Buffer.from(s).toString('base64');
const parse = (r) => ({ ok: r.ok, ...JSON.parse(r.json) });

test('info says it is the desktop app', async () => {
  const r = parse(await createBridge(fakeBackend(), { version: '1.2.3', platform: 'win32' }).call('info', ''));
  assert.deepEqual(r, { ok: true, usb: true, bluetooth: true, bluetoothOn: true, version: '1.2.3', platform: 'win32', desktop: true });
});

test('usb.connect with no key shows the installed printers and returns the chosen one', async () => {
  const be = fakeBackend();
  be.pickAnswer = 'POS-80';
  const r = parse(await createBridge(be).call('usb.connect', '{}'));
  assert.deepEqual(r, { ok: true, key: 'POS-80', name: 'POS-80 Receipt', opened: true });
  assert.equal(be.picks.length, 1);
  assert.deepEqual(be.picks[0].items.map((i) => i.id), ['POS-80', 'Office Laser']);
});

test('usb.connect reconnects a saved printer without asking', async () => {
  const be = fakeBackend();
  const r = parse(await createBridge(be).call('usb.connect', JSON.stringify({ key: 'POS-80', prompt: false })));
  assert.equal(r.ok, true);
  assert.equal(be.picks.length, 0);
});

test('usb.connect: a saved printer that was removed fails quietly on auto-connect', async () => {
  const be = fakeBackend();
  const r = parse(await createBridge(be).call('usb.connect', JSON.stringify({ key: 'Gone', prompt: false })));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'unreachable');
  assert.equal(be.picks.length, 0);
});

test('cancelling the picker rejects with "cancelled"', async () => {
  const be = fakeBackend();
  be.pickAnswer = null;
  const r = parse(await createBridge(be).call('usb.connect', '{}'));
  assert.equal(r.code, 'cancelled');
});

test('no printers installed → no-endpoint, never advice to swap drivers', async () => {
  const be = fakeBackend({ async listPrinters() { return []; }, async listSerialPorts() { return []; } });
  for (const m of ['usb.connect', 'bt.connect']) {
    const r = parse(await createBridge(be).call(m, '{}'));
    assert.equal(r.code, 'no-endpoint');
    assert.doesNotMatch(r.message, /zadig|winusb|replace/i);
  }
});

test('usb.write sends the exact bytes to the Windows printer queue', async () => {
  const be = fakeBackend();
  const r = parse(await createBridge(be).call('usb.write', JSON.stringify({ key: 'POS-80', data: b64('\x1b@hello') })));
  assert.equal(r.ok, true);
  assert.deepEqual(be.jobs, [['printer', 'POS-80', '\x1b@hello']]);
});

test('bt.connect offers the ports; a printer saved earlier still connects and prints', async () => {
  const be = fakeBackend();
  be.pickAnswer = 'COM5';
  const bridge = createBridge(be);
  const c = parse(await bridge.call('bt.connect', '{}'));
  assert.deepEqual(c, { ok: true, address: 'COM5', name: 'Standard Serial over Bluetooth link (COM5)' });
  assert.deepEqual(be.picks[0].items.map((i) => i.id), ['COM5']);
  // Saved by an older version as an installed printer: still recognised without a picker.
  const old = parse(await bridge.call('bt.connect', JSON.stringify({ address: 'POS-80', prompt: false })));
  assert.deepEqual(old, { ok: true, address: 'POS-80', name: 'POS-80 Receipt' });
  await bridge.call('bt.write', JSON.stringify({ address: 'COM5', data: b64('a') }));
  await bridge.call('bt.write', JSON.stringify({ address: 'POS-80', data: b64('b') }));
  assert.deepEqual(be.jobs, [['serial', 'COM5', 'a'], ['printer', 'POS-80', 'b']]);
});

test('writes never interleave', async () => {
  const order = [];
  const be = fakeBackend({
    async rawPrint(name, bytes) {
      const s = Buffer.from(bytes).toString();
      order.push(`start ${s}`);
      await new Promise((r) => setTimeout(r, s === '1' ? 30 : 1));
      order.push(`end ${s}`);
    },
  });
  const bridge = createBridge(be);
  await Promise.all(['1', '2'].map((s) => bridge.call('usb.write', JSON.stringify({ key: 'POS-80', data: b64(s) }))));
  assert.deepEqual(order, ['start 1', 'end 1', 'start 2', 'end 2']);
});

test('a print failure comes back as an error, and the next print still runs', async () => {
  let n = 0;
  const be = fakeBackend({ async rawPrint() { n += 1; if (n === 1) throw new Error('Printer offline'); } });
  const bridge = createBridge(be);
  const a = parse(await bridge.call('usb.write', JSON.stringify({ key: 'POS-80', data: b64('x') })));
  const b = parse(await bridge.call('usb.write', JSON.stringify({ key: 'POS-80', data: b64('y') })));
  assert.deepEqual([a.ok, a.code, a.message], [false, 'unreachable', 'Printer offline']);
  assert.equal(b.ok, true);
});

test('bad input is answered, not thrown', async () => {
  const bridge = createBridge(fakeBackend());
  assert.equal(parse(await bridge.call('usb.write', '{nope')).code, 'unreachable');
  assert.equal(parse(await bridge.call('usb.write', JSON.stringify({ key: 'POS-80', data: '' }))).ok, false);
  assert.equal(parse(await bridge.call('usb.write', JSON.stringify({ data: b64('x') }))).ok, false);
  assert.equal(parse(await bridge.call('nope', '{}')).ok, false);
  assert.equal(parse(await bridge.call('usb.close', '{}')).ok, true);
});

test('COM port parsing and serial detection', () => {
  assert.deepEqual(parseComPorts('Standard Serial over Bluetooth link (COM5)\r\nUSB Serial Device (COM3)\r\nStandard Serial over Bluetooth link (COM5)\r\n'), [
    { path: 'COM5', name: 'Standard Serial over Bluetooth link (COM5)', kind: 'bluetooth' },
    { path: 'COM3', name: 'USB Serial Device (COM3)', kind: 'serial' },
  ]);
  assert.ok(isSerial('COM12'));
  assert.ok(isSerial('/dev/cu.Printer'));
  assert.ok(!isSerial('POS-80'));
  assert.ok(!isSerial('COMPANY Printer'));
});

test('Windows printing goes through the driver queue as RAW, never replacing the driver', () => {
  assert.match(RAW_PRINT_PS1, /winspool\.drv/);
  assert.match(RAW_PRINT_PS1, /pDataType = "RAW"/);
  assert.doesNotMatch(RAW_PRINT_PS1, /pnputil|zadig|winusb/i);
});

// What a store PC showed (2026-11-27): COM1/COM2 cable ports, and a paired "GLPrinter" that Windows
// gave two Bluetooth ports. Only the outgoing one reaches the printer; the incoming one took the
// test print silently.
const GL_PC = [
  'Communications Port (COM1)\tACPI\\PNP0501\\1\t\t',
  'Communications Port (COM2)\tACPI\\PNP0501\\2\t\t',
  'Standard Serial over Bluetooth link (COM3)\tBTHENUM\\{00001101-0000-1000-8000-00805F9B34FB}_LOCALMFG&0002\\7&2D5F3B1B&0&DC0D30A1B2C3_C00000000\tDC0D30A1B2C3\tGLPrinter',
  'Standard Serial over Bluetooth link (COM4)\tBTHENUM\\{00001101-0000-1000-8000-00805F9B34FB}_LOCALMFG&0000\\7&2D5F3B1B&0&000000000000_00000004\t000000000000\t',
].join('\r\n');

test('a paired Bluetooth printer shows once, by its name, and the incoming port is left out', () => {
  const ports = parseComPorts(GL_PC);
  assert.deepEqual(ports.map((p) => [p.path, p.kind, p.device]), [
    ['COM3', 'bluetooth', 'GLPrinter'],
    ['COM1', 'serial', undefined],
    ['COM2', 'serial', undefined],
  ]);
});

test('the Bluetooth picker lists only Bluetooth (BTHENUM) ports: no cable ports, no installed printers', async () => {
  const be = fakeBackend({
    async listSerialPorts() { return parseComPorts(GL_PC); },
    async listPrinters() {
      return ['OneNote for Windows 10', 'Microsoft XPS Document Writer', 'Microsoft Print to PDF', 'Fax', 'POS-58']
        .map((name) => ({ name, displayName: name }));
    },
  });
  be.pickAnswer = 'bt:DC0D30A1B2C3';
  const c = parse(await createBridge(be).call('bt.connect', '{}'));
  assert.deepEqual(c, { ok: true, address: 'bt:DC0D30A1B2C3', name: 'GLPrinter' });
  const items = be.picks[0].items;
  assert.deepEqual(items.map((i) => i.id), ['bt:DC0D30A1B2C3']);
  assert.equal(items[0].detail, 'Bluetooth printer · COM3');
  // A cable port or an installed printer saved earlier keeps working.
  for (const address of ['COM1', 'POS-58']) {
    const r = parse(await createBridge(be).call('bt.connect', JSON.stringify({ address, prompt: false })));
    assert.equal(r.ok, true, address);
  }
  const usb = fakeBackend({ async listPrinters() { return [{ name: 'Microsoft Print to PDF' }, { name: 'POS-58' }]; } });
  await createBridge(usb).call('usb.connect', '{}');
  assert.deepEqual(usb.picks[0].items.map((i) => i.id), ['POS-58']);
});

test('the COM list script tells outgoing and incoming Bluetooth ports apart', () => {
  assert.match(LIST_COM_PS1, /BTHENUM/);
  assert.match(LIST_COM_PS1, /BTHPORT\\Parameters\\Devices/);
});

test('serial write sends every byte before closing the port (Mac/Linux serial devices)', { skip: process.platform === 'win32' }, async () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ultrapos-com-')), 'COM9');
  fs.writeFileSync(f, '');
  await serialWrite(f, Buffer.from('\x1b@receipt\n'), { settleMs: 5, retryDelayMs: 5 });
  assert.equal(fs.readFileSync(f, 'utf8'), '\x1b@receipt\n');
  await assert.rejects(serialWrite(f + '-missing', Buffer.from('x'), { settleMs: 5, retryDelayMs: 5 }), /isn't on this computer any more/);
});

const USB_LIST = [
  '\\\\?\\usb#vid_0416&pid_5011#5&1a2b3c&0&3#{28d78fad-5a12-11d1-ae5b-0000f803a8c2}\tUSB\\VID_0416&PID_5011\\5&1A2B3C&0&3\tPOS58 Printer\tVID_0416&PID_5011',
  '\\\\?\\usb#vid_0416&pid_5011#5&9f9f9f&0&4#{28d78fad-5a12-11d1-ae5b-0000f803a8c2}\tUSB\\VID_0416&PID_5011\\5&9F9F9F&0&4\t\tVID_0416&PID_5011',
  'garbage line',
].join('\r\n');

test('USB printers reached directly get a key that survives changing USB sockets', () => {
  assert.deepEqual(parseUsbDirect(USB_LIST).map((p) => [p.key, p.name]), [
    ['usb:VID_0416&PID_5011', 'POS58 Printer'],
    ['usb:VID_0416&PID_5011#2', 'USB receipt printer'],
  ]);
});

test('usb.connect offers a driverless USB printer and usb.write sends to it directly', async () => {
  const direct = [];
  const be = fakeBackend({
    async listPrinters() { return [{ name: 'Microsoft Print to PDF' }, { name: 'GLPrinter' }]; },
    async listUsbDirect() { return parseUsbDirect(USB_LIST); },
    async usbDirectWrite(key, bytes) { direct.push([key, Buffer.from(bytes).toString()]); },
  });
  be.pickAnswer = 'usb:VID_0416&PID_5011';
  const bridge = createBridge(be);
  const c = parse(await bridge.call('usb.connect', '{}'));
  assert.deepEqual(c, { ok: true, key: 'usb:VID_0416&PID_5011', name: 'POS58 Printer', opened: true });
  assert.deepEqual(be.picks[0].items.map((i) => i.id), ['GLPrinter', 'usb:VID_0416&PID_5011', 'usb:VID_0416&PID_5011#2']);
  assert.match(be.picks[0].items[1].detail, /no driver needed/);
  // reconnect without a prompt (app start) finds it again
  assert.equal(parse(await bridge.call('usb.connect', JSON.stringify({ key: 'usb:VID_0416&PID_5011', prompt: false }))).ok, true);
  await bridge.call('usb.write', JSON.stringify({ key: 'usb:VID_0416&PID_5011', data: b64('\x1b@hi') }));
  assert.deepEqual(direct, [['usb:VID_0416&PID_5011', '\x1b@hi']]);
  assert.deepEqual(be.jobs, []);
  const gone = parse(await createBridge(fakeBackend({ async listUsbDirect() { return []; } })).call('usb.connect', JSON.stringify({ key: 'usb:VID_0416&PID_5011', prompt: false })));
  assert.equal(gone.code, 'unreachable');
  assert.match(gone.message, /plugged in/);
});

test('direct USB uses Windows\' own USB printing port and never touches drivers', () => {
  assert.match(USB_DIRECT_PS1, /28d78fad-5a12-11d1-ae5b-0000f803a8c2/);
  assert.doesNotMatch(USB_DIRECT_PS1, /pnputil|zadig|winusb|libusb|UpdateDriver|DiInstall/i);
});

// The same store PC after GLPrinter was paired again (2026-12-03): Windows made COM3 the
// incoming port and gave the printer COM4. The POS still had "COM3" saved, so every print
// went to the incoming port and failed with "(UNKNOWN)".
const GL_PC_REPAIRED = [
  'Standard Serial over Bluetooth link (COM3)\tBTHENUM\\{00001101-0000-1000-8000-00805F9B34FB}_LOCALMFG&0000\\7&2D5F3B1B&0&000000000000_00000003\t000000000000\t',
  'Standard Serial over Bluetooth link (COM4)\tBTHENUM\\{00001101-0000-1000-8000-00805F9B34FB}_LOCALMFG&0002\\7&2D5F3B1B&0&DC0D30A1B2C3_C00000000\tDC0D30A1B2C3\tGLPrinter',
].join('\r\n');

function comBackend(text) {
  const be = fakeBackend({ async listPrinters() { return []; } });
  be.comText = text;
  be.lists = 0;
  be.listSerialPorts = async () => { be.lists++; return parseComPorts(be.comText); };
  return be;
}

test('a Bluetooth printer is saved by its address and printed to on the port Windows uses now', async () => {
  const be = comBackend(GL_PC);
  const bridge = createBridge(be);
  const c = parse(await bridge.call('bt.connect', '{}'));
  assert.equal(c.address, 'bt:DC0D30A1B2C3');
  await bridge.call('bt.write', JSON.stringify({ address: c.address, data: b64('one') }));
  be.comText = GL_PC_REPAIRED; // paired again: the printer is on COM4 now
  be.serialWrite = async (port, bytes) => {
    if (port !== 'COM4') throw new Error(`The printer on ${port} didn't answer over Bluetooth.`);
    be.jobs.push(['serial', port, Buffer.from(bytes).toString()]);
  };
  const r = parse(await bridge.call('bt.write', JSON.stringify({ address: c.address, data: b64('two') })));
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(be.jobs, [['serial', 'COM3', 'one'], ['serial', 'COM4', 'two']]);
  // reconnecting at app start finds it without a prompt
  assert.equal(parse(await bridge.call('bt.connect', JSON.stringify({ address: c.address, prompt: false }))).ok, true);
  assert.equal(be.picks.length, 1);
});

test('a printer saved as "COM3" by 1.0.2 that Windows moved says to pair it again, not "(UNKNOWN)"', async () => {
  const be = comBackend(GL_PC_REPAIRED);
  be.serialWrite = async () => { throw new Error('Couldn\'t reach the printer on COM3: UNKNOWN'); };
  const bridge = createBridge(be);
  const w = parse(await bridge.call('bt.write', JSON.stringify({ address: 'COM3', data: b64('x') })));
  assert.equal(w.ok, false);
  assert.match(w.message, /no longer uses COM3.*Forget Printer, then Pair Printer/);
  const c = parse(await bridge.call('bt.connect', JSON.stringify({ address: 'COM3', prompt: false })));
  assert.match(c.message, /no longer uses COM3/);
  assert.equal(be.picks.length, 0);
});

test('a Bluetooth printer that was removed from Windows says to pair it again', async () => {
  const be = comBackend('');
  const bridge = createBridge(be);
  const w = parse(await bridge.call('bt.write', JSON.stringify({ address: 'bt:DC0D30A1B2C3', data: b64('x') })));
  assert.equal(w.code, 'unreachable');
  assert.match(w.message, /isn't paired with this computer any more/);
  assert.equal(be.jobs.length, 0);
  assert.ok(isBtAddress('bt:dc0d30a1b2c3'));
  assert.ok(!isBtAddress('COM4'));
  assert.ok(!isSerial('bt:DC0D30A1B2C3'));
});

test('COM port failures are explained in plain words', () => {
  assert.match(explainSerialError('COM4', 'ULTRAPOS-ERR: The semaphore timeout period has expired.'), /COM4 didn't answer over Bluetooth.*no phone or tablet/);
  assert.match(explainSerialError('COM4', new Error('UNKNOWN: unknown error, open')), /didn't answer/);
  assert.match(explainSerialError('COM4', 'ULTRAPOS-ERR: open: Access to the port \'COM4\' is denied.'), /being used by another program/);
  assert.match(explainSerialError('COM9', 'ULTRAPOS-ERR: open: The port \'COM9\' does not exist.'), /isn't on this computer any more/);
  assert.match(explainSerialError('COM4', 'ULTRAPOS-ERR: something odd'), /Couldn't reach the printer on COM4: something odd/);
  assert.doesNotMatch(explainSerialError('COM4', 'x'), /UNKNOWN/);
});

test('the COM session script keeps SerialPort open and answers one line per job', () => {
  assert.match(SERIAL_SESSION_PS1, /System\.IO\.Ports\.SerialPort/);
  assert.match(SERIAL_SESSION_PS1, /WriteLine\('OK'\)/);
  assert.match(SERIAL_SESSION_PS1, /'ERR REUSED '/);
  assert.match(SERIAL_SESSION_PS1, /'CLOSE'/);
});

test('a printed-to port is remembered: later prints don\'t list the COM ports again (1.0.4)', async () => {
  const be = comBackend(GL_PC_REPAIRED);
  const bridge = createBridge(be);
  const address = 'bt:DC0D30A1B2C3';
  await bridge.call('bt.write', JSON.stringify({ address, data: b64('one') }));
  const lists = be.lists;
  const realNow = Date.now;
  Date.now = () => realNow() + 10 * 60_000; // well past the 60 s list cache
  try {
    await bridge.call('bt.write', JSON.stringify({ address, data: b64('two') }));
  } finally {
    Date.now = realNow;
  }
  assert.equal(be.lists, lists);
  assert.deepEqual(be.jobs, [['serial', 'COM4', 'one'], ['serial', 'COM4', 'two']]);
});

test('bt.warm connects the printer\'s port ahead of a print and never fails the POS', async () => {
  const be = comBackend(GL_PC_REPAIRED);
  const warmed = [];
  be.serialWarm = async (port) => { warmed.push(port); };
  const bridge = createBridge(be);
  assert.deepEqual(parse(await bridge.call('bt.warm', JSON.stringify({ address: 'bt:DC0D30A1B2C3' }))), { ok: true, warm: true });
  assert.deepEqual(warmed, ['COM4']);
  be.serialWarm = async () => { throw new Error('no answer'); };
  assert.deepEqual(parse(await bridge.call('bt.warm', JSON.stringify({ address: 'bt:DC0D30A1B2C3' }))), { ok: true, warm: false });
  assert.deepEqual(parse(await bridge.call('bt.warm', JSON.stringify({ address: 'POS-80' }))), { ok: true, warm: false });
  assert.equal(be.jobs.length, 0);
});

test('the session script can connect without printing (OPEN), and the link stays up between sales', () => {
  const { SERIAL_IDLE_CLOSE_MS } = require('../src/printers');
  assert.match(SERIAL_SESSION_PS1, /\$line -eq 'OPEN'/);
  assert.ok(SERIAL_IDLE_CLOSE_MS >= 10 * 60_000);
});

test('the installed-printer list shows each printer\'s port, so staff can see which one it is', async () => {
  const be = fakeBackend({
    async listPrinters() {
      return [
        { name: 'Kitchen', displayName: 'Kitchen', host: '169.254.10.10', port: 'IP_169.254.10.10' },
        { name: 'POS-58', displayName: 'POS-58', port: 'COM4', isDefault: true },
        { name: 'Old', displayName: 'Old' },
      ];
    },
  });
  await createBridge(be).call('usb.connect', '{}');
  assert.deepEqual(be.picks[0].items.map((i) => i.detail), [
    'Installed printer · 169.254.10.10',
    'Windows default printer · COM4',
    'Installed printer',
  ]);
});

test('printer ports parse from Windows and from lpstat', () => {
  const { parsePrinterPorts, parseLpstat, LIST_PRINTER_PORTS_PS1 } = require('../src/printers');
  const win = parsePrinterPorts('POS-80\tIP_169.254.10.10\t169.254.10.10\r\nBT Printer\tCOM4:\t\r\n\r\n');
  assert.deepEqual(win.get('POS-80'), { port: 'IP_169.254.10.10', host: '169.254.10.10' });
  assert.deepEqual(win.get('BT Printer'), { port: 'COM4' });
  const mac = parseLpstat('device for Office: ipp://10.0.0.5/ipp/print\ndevice for Zebra: usb://Zebra/LP2844\n');
  assert.equal(mac.get('Office').host, '10.0.0.5');
  assert.equal(mac.get('Zebra').host, undefined);
  assert.match(LIST_PRINTER_PORTS_PS1, /Win32_TCPIPPrinterPort/);
});

test('sendBytes routes like a print and waits its turn behind other prints', async () => {
  const be = fakeBackend();
  const bridge = createBridge(be);
  await Promise.all([
    bridge.call('usb.write', JSON.stringify({ key: 'POS-80', data: b64('1') })),
    bridge.sendBytes('COM5', Buffer.from('2')),
  ]);
  assert.deepEqual(be.jobs, [['printer', 'POS-80', '1'], ['serial', 'COM5', '2']]);
});
