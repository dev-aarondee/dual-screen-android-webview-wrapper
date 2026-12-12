'use strict';
/**
 * The same `UltraPOSNative` protocol as the Android app (NativePrinterBridge.kt), so the
 * web app's printer code works unchanged. On a PC:
 *
 *  - "usb" printers are the printers installed in Windows (Settings → Printers), plus USB
 *    receipt printers reached directly through Windows' USB printing port (`key` = "usb:VID_…&PID_…"),
 *    which work even when Windows says "Driver is unavailable". Installed-printer receipts
 *    are sent as raw ESC/POS through the printer's own Windows driver, so the driver stays
 *    and every other app can still use the printer. `key` = the Windows printer name.
 *  - "bluetooth" printers are paired Bluetooth printers. The picker offers only Bluetooth COM
 *    ports (Windows device id BTHENUM\…, "Standard Serial over Bluetooth link (COM5)"): cable
 *    COM ports and installed printers are left out, so staff can't pick the wrong thing. A printer
 *    saved earlier as a cable port or an installed printer still prints. `address` = "bt:<Bluetooth address>" for a paired printer's COM port
 *    (Windows can move it to another COM number when it is paired again, so the port is looked
 *    up at print time), "COM5" for a cable port (or a printer saved by older versions), or the
 *    printer name.
 *
 * Methods (all bytes are base64):
 *  - `info`                         → {usb, bluetooth, bluetoothOn, version, platform, desktop}
 *  - `usb.connect` {key?, prompt?}  → {key, name, opened}; no key = pick from a list
 *  - `usb.write`   {key, data}      → {}
 *  - `usb.close`   {key}            → {}
 *  - `bt.connect`  {address?, prompt?} → {address, name}
 *  - `bt.write`    {address, data}  → {}
 *  - `bt.close`    {address}        → {}
 *
 * Errors are {code, message} with the web app's PrinterConnectErrorCode values.
 */

class BridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const SERIAL = /^(COM\d+|\/dev\/.+)$/i;
const isSerial = (address) => SERIAL.test(String(address || ''));
const isUsbDirect = (key) => /^usb:/i.test(String(key || ''));
const BT_ADDRESS = /^bt:([0-9A-F]{12})$/i;
const isBtAddress = (address) => BT_ADDRESS.test(String(address || ''));

// Windows' built-in "printers" that save files or send faxes; a receipt never goes there.
const VIRTUAL = /^(microsoft print to pdf|microsoft xps document writer|onenote|send to onenote|fax)\b/i;
const isVirtualPrinter = (p) => VIRTUAL.test(String(p.displayName || p.name || '').trim());

function portOption(p) {
  if (p.kind === 'bluetooth') {
    if (p.address) return { id: `bt:${p.address}`, label: p.device || p.name || p.path, detail: `Bluetooth printer · ${p.path}` };
    return { id: p.path, label: p.device ? `${p.device} (${p.path})` : p.name || p.path, detail: `Bluetooth printer · ${p.path}` };
  }
  if (p.kind === 'serial') return { id: p.path, label: p.name || p.path, detail: `Cable serial port ${p.path} (not Bluetooth)` };
  return { id: p.path, label: p.name || p.path, detail: `Bluetooth / serial port ${p.path}` };
}

// A port the Bluetooth picker offers. Windows tells Bluetooth ports apart (kind 'bluetooth');
// a Mac's /dev/cu.* ports carry no kind and are all offered.
const pickableBtPort = (p) => p.kind === 'bluetooth' || !p.kind;

/** "Installed printer · 169.254.10.10": the printer's port, so staff can see which one it is. */
function installedDetail(p) {
  const base = p.isDefault ? 'Windows default printer' : 'Installed printer';
  const where = p.host || p.port;
  return where ? `${base} · ${where}` : base;
}

/**
 * backend: {
 *   listPrinters(): Promise<[{name, displayName?, isDefault?}]>,
 *   listSerialPorts(): Promise<[{path, name}]>,
 *   listUsbDirect?(): Promise<[{key, path, name}]>,     // USB printers reached without a driver
 *   usbDirectWrite?(key, buffer): Promise<void>,
 *   rawPrint(printerName, buffer): Promise<void>,
 *   serialWrite(path, buffer): Promise<void>,
 *   pick(title, items: [{id, label, detail?}]): Promise<string|null>,   // the chosen id, null = cancelled
 * }
 */
function createBridge(backend, { version = '0.0.0', platform = process.platform } = {}) {
  // One job at a time, so two receipts never interleave on one printer.
  let queue = Promise.resolve();
  const serial = (fn) => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };

  function decode(args) {
    const data = typeof args.data === 'string' ? args.data : '';
    const buf = Buffer.from(data, 'base64');
    if (!buf.length) throw new BridgeError('unreachable', 'Nothing to print.');
    return buf;
  }

  const printerLabel = (p) => p.displayName || p.name;

  // The COM ports, briefly cached: listing them takes PowerShell a second or two.
  let portCache = null;
  async function ports(fresh) {
    if (fresh || !portCache || Date.now() - portCache.at > 60_000) {
      portCache = { at: Date.now(), list: await backend.listSerialPorts().catch(() => []) };
    }
    return portCache.list;
  }

  /** The COM port Windows uses today for a printer saved as "bt:<address>". */
  async function portFor(address, fresh) {
    const want = BT_ADDRESS.exec(address)[1].toUpperCase();
    const hit = (await ports(fresh)).find((p) => p.kind === 'bluetooth' && p.address === want);
    return hit ? hit.path : null;
  }

  const NOT_PAIRED = 'This Bluetooth printer isn\'t paired with this computer any more. Pair it in Windows Settings → Bluetooth & devices, then tap Pair Printer in the POS.';
  const PORT_MOVED = (port) => `Windows no longer uses ${port} for this printer (it gets a new port when it is paired again). In the POS tap Forget Printer, then Pair Printer and pick it again.`;

  // The port each Bluetooth printer was last reached on. Listing ports runs PowerShell (a
  // second or two), so it is only redone when a print to the known port fails.
  const knownPort = new Map();

  async function portForPrint(target) {
    let port = knownPort.get(target) || await portFor(target, false);
    if (!port) port = await portFor(target, true);
    if (!port) throw new BridgeError('unreachable', NOT_PAIRED);
    return port;
  }

  async function serialTarget(target) {
    return async (bytes) => {
      const port = await portForPrint(target);
      try {
        await backend.serialWrite(port, bytes);
        knownPort.set(target, port);
      } catch (e) {
        knownPort.delete(target);
        // Paired again since the port was found: try the port it has now.
        const now = await portFor(target, true);
        if (!now || now === port) throw e;
        await backend.serialWrite(now, bytes);
        knownPort.set(target, now);
      }
    };
  }

  /** bt.warm: connect the printer now so the next print doesn't wait. Never fails the POS. */
  async function warm(target) {
    if (!backend.serialWarm || !isBtAddress(target)) return { warm: false };
    try {
      await serial(async () => {
        const port = await portForPrint(target);
        await backend.serialWarm(port);
        knownPort.set(target, port);
      });
      return { warm: true };
    } catch (_) {
      return { warm: false };
    }
  }

  async function usbConnect(args) {
    const [printers, direct] = await Promise.all([
      backend.listPrinters().then((l) => l.filter((p) => !isVirtualPrinter(p))),
      backend.listUsbDirect ? backend.listUsbDirect().catch(() => []) : [],
    ]);
    const options = [
      ...printers.map((p) => ({ id: p.name, label: printerLabel(p), detail: installedDetail(p) })),
      ...direct.map((p) => ({ id: p.key, label: p.name, detail: 'USB cable, printed directly (no driver needed)' })),
    ];
    const key = typeof args.key === 'string' ? args.key : '';
    if (key) {
      const found = options.find((o) => o.id === key);
      if (found) return { key, name: found.label, opened: true };
      if (args.prompt === false) {
        throw new BridgeError('unreachable', isUsbDirect(key)
          ? 'The USB printer isn\'t plugged in. Check the cable and that it is on.'
          : `The printer "${key}" isn't installed on this computer any more.`);
      }
    }
    if (!options.length) {
      throw new BridgeError('no-endpoint', 'No receipt printer found. Plug the printer\'s USB cable into this computer and turn it on, then try again.');
    }
    const id = await backend.pick('Choose the receipt printer', options);
    if (!id) throw new BridgeError('cancelled', 'No printer was chosen.');
    const chosen = options.find((o) => o.id === id);
    return { key: id, name: chosen ? chosen.label : id, opened: true };
  }

  async function btConnect(args) {
    const [comPorts, printers] = await Promise.all([
      ports(true),
      backend.listPrinters().catch(() => []),
    ]);
    // Only Bluetooth ports are offered; a printer saved earlier (a cable COM port or an installed
    // printer, from older versions) is still recognised so it keeps printing.
    const options = comPorts.filter(pickableBtPort).map(portOption);
    const saved = [
      ...options,
      ...comPorts.filter((p) => !pickableBtPort(p)).map(portOption),
      ...printers.filter((p) => !isVirtualPrinter(p)).map((p) => ({ id: p.name, label: printerLabel(p), detail: installedDetail(p) })),
    ];
    const address = typeof args.address === 'string' ? args.address : '';
    if (address) {
      const found = saved.find((o) => o.id === address);
      if (found) return { address, name: found.label };
      if (args.prompt === false) {
        if (isBtAddress(address)) throw new BridgeError('unreachable', NOT_PAIRED);
        throw new BridgeError('unreachable', isSerial(address) ? PORT_MOVED(address) : `The printer "${address}" isn't installed on this computer any more.`);
      }
    }
    if (!options.length) {
      throw new BridgeError('no-endpoint', 'No paired Bluetooth printer found. Pair it in Windows Settings → Bluetooth & devices first, then try again.');
    }
    const id = await backend.pick('Choose the Bluetooth printer', options);
    if (!id) throw new BridgeError('cancelled', 'No printer was chosen.');
    const chosen = options.find((o) => o.id === id);
    return { address: id, name: chosen ? chosen.label : id };
  }

  async function write(target, args) {
    if (!target) throw new BridgeError('unreachable', 'No printer chosen yet.');
    await sendBytes(target, decode(args));
    return {};
  }

  /**
   * Sends bytes to a saved printer ("bt:<address>", "COM4", "usb:…" or a Windows printer name),
   * one job at a time with every other print from this bridge. The print queue's backup printer
   * goes through here too, so a queued receipt never interleaves with a direct one.
   */
  function sendBytes(target, bytes) {
    if (!target) return Promise.reject(new BridgeError('unreachable', 'No printer chosen yet.'));
    return serial(async () => {
      if (isBtAddress(target)) return (await serialTarget(target))(bytes);
      if (isSerial(target)) {
        try {
          return await backend.serialWrite(target, bytes);
        } catch (e) {
          // Saved by an older version as "COM3": if Windows moved the printer, say so.
          const list = await ports(true);
          if (list.length && !list.some((p) => p.path === target)) throw new BridgeError('unreachable', PORT_MOVED(target));
          throw e;
        }
      }
      if (isUsbDirect(target)) {
        if (!backend.usbDirectWrite) throw new BridgeError('unreachable', 'Direct USB printing isn\'t available here.');
        return backend.usbDirectWrite(target, bytes);
      }
      return backend.rawPrint(target, bytes);
    });
  }

  /** Resolves with the result object, or rejects with a BridgeError. */
  async function handle(method, args) {
    switch (method) {
      case 'info':
        return { usb: true, bluetooth: true, bluetoothOn: true, version, platform, desktop: true };
      case 'usb.connect':
        return usbConnect(args);
      case 'usb.write':
        return write(String(args.key || ''), args);
      case 'usb.close':
        return {};
      case 'bt.connect':
        return btConnect(args);
      case 'bt.write':
        return write(String(args.address || ''), args);
      case 'bt.warm':
        return warm(String(args.address || ''));
      case 'bt.close':
        return {};
      default:
        throw new BridgeError('unreachable', `Unknown printer method ${method}`);
    }
  }

  /** Never throws: returns {ok, json} ready for window.__ultraposNative.resolve. */
  async function call(method, argsJson) {
    let args = {};
    try {
      args = argsJson ? JSON.parse(argsJson) : {};
      if (!args || typeof args !== 'object') args = {};
    } catch (e) {
      return { ok: false, json: JSON.stringify({ code: 'unreachable', message: `Bad arguments: ${e.message}` }) };
    }
    try {
      const result = await handle(String(method), args);
      return { ok: true, json: JSON.stringify(result || {}) };
    } catch (e) {
      const code = e instanceof BridgeError ? e.code : 'unreachable';
      return { ok: false, json: JSON.stringify({ code, message: String((e && e.message) || e) }) };
    }
  }

  return { call, handle, sendBytes };
}

module.exports = { createBridge, BridgeError, isSerial, isBtAddress };
