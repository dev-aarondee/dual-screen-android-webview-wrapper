'use strict';
/**
 * The printers this computer prints queued jobs to, saved in printers.json next to settings.json:
 *
 *   { "printers": [ { "id": "main", "name": "Front counter", "transport": "lpr",
 *                     "host": "169.254.10.10", "port": 515, "queue": "lp1", "timeoutMs": 5000,
 *                     "fallback": { "transport": "serial", "path": "COM4" } } ],
 *     "pin": "<salt>:<sha256>" }
 *
 * transport:
 *  - lpr      a print server such as the Wavlink (TCP 515, queue name)
 *  - raw9100  a printer with its own LAN port (TCP 9100)
 *  - serial   a Bluetooth or cable COM port ("COM4", or "bt:<address>" so a re-paired printer is
 *             still found), a USB printer ("usb:VID_…&PID_…") or an installed Windows printer name
 *
 * The supervisor PIN guards the Printers screen. Only a salted hash is kept.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const TRANSPORTS = ['lpr', 'raw9100', 'serial'];
const DEFAULT_PORT = { lpr: 515, raw9100: 9100 };
const ID = /^[A-Za-z0-9_-]{1,40}$/;

const clampInt = (v, lo, hi, dflt) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};
const text = (v, max = 200) => String(v ?? '').trim().slice(0, max);

/** One printer (or a fallback, with withId = false). Returns null when it can't be used. */
function cleanPrinter(raw, withId = true) {
  if (!raw || typeof raw !== 'object') return null;
  const transport = TRANSPORTS.includes(raw.transport) ? raw.transport : null;
  if (!transport) return null;
  const out = {};
  if (withId) {
    const id = text(raw.id, 40);
    if (!ID.test(id)) return null;
    out.id = id;
    out.name = text(raw.name, 60) || id;
  }
  out.transport = transport;
  if (transport === 'serial') {
    out.path = text(raw.path);
    if (!out.path) return null;
  } else {
    out.host = text(raw.host, 253);
    if (!out.host) return null;
    out.port = clampInt(raw.port, 1, 65535, DEFAULT_PORT[transport]);
    if (transport === 'lpr') out.queue = text(raw.queue, 31).replace(/[^\x21-\x7e]/g, '') || 'lp1';
  }
  out.timeoutMs = clampInt(raw.timeoutMs, 1000, 60000, 5000);
  if (withId && raw.fallback) {
    const fb = cleanPrinter(raw.fallback, false);
    if (fb) out.fallback = fb;
  }
  return out;
}

function clean(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const seen = new Set();
  const printers = [];
  for (const p of Array.isArray(s.printers) ? s.printers : []) {
    const c = cleanPrinter(p);
    if (c && !seen.has(c.id)) {
      seen.add(c.id);
      printers.push(c);
    }
  }
  const pin = typeof s.pin === 'string' && /^[0-9a-f]{32}:[0-9a-f]{64}$/.test(s.pin) ? s.pin : '';
  return { printers, pin };
}

const hashPin = (pin, salt = crypto.randomBytes(16).toString('hex')) =>
  `${salt}:${crypto.createHash('sha256').update(`${salt}:${pin}`).digest('hex')}`;

function pinMatches(stored, pin) {
  if (!stored) return false;
  const [salt] = stored.split(':');
  const a = Buffer.from(hashPin(String(pin), salt));
  const b = Buffer.from(stored);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const validPin = (pin) => /^\d{4,8}$/.test(String(pin || ''));

function createPrinterStore(dir) {
  const file = path.join(dir, 'printers.json');
  let current = null;
  function load() {
    if (current) return current;
    try {
      current = clean(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch {
      current = clean({});
    }
    return current;
  }
  function write(next) {
    current = clean(next);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(current, null, 2));
    fs.renameSync(tmp, file);
    return current;
  }
  return {
    file,
    load,
    printers: () => load().printers,
    get: (id) => load().printers.find((p) => p.id === id) || null,
    /** Adds or replaces one printer. Returns the saved printer, or null when it isn't valid. */
    upsert(raw) {
      const p = cleanPrinter(raw);
      if (!p) return null;
      const list = load().printers;
      const next = list.some((x) => x.id === p.id) ? list.map((x) => (x.id === p.id ? p : x)) : [...list, p];
      write({ ...load(), printers: next });
      return p;
    },
    remove(id) {
      write({ ...load(), printers: load().printers.filter((x) => x.id !== id) });
    },
    hasPin: () => !!load().pin,
    checkPin: (pin) => pinMatches(load().pin, pin),
    setPin(pin) {
      if (!validPin(pin)) return false;
      write({ ...load(), pin: hashPin(String(pin)) });
      return true;
    },
  };
}

module.exports = { createPrinterStore, cleanPrinter, clean, hashPin, pinMatches, validPin, TRANSPORTS };
