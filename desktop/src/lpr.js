'use strict';
/**
 * Network printing with no Windows driver involved.
 *
 *  - lprPrint: RFC 1179 LPR (TCP 515), which print servers such as the Wavlink speak. The job
 *    counts as printed only after the server acknowledges the whole data file (the "final
 *    ack"). Before that, nothing has been handed to the printer.
 *  - raw9100Print: raw TCP 9100 (JetDirect), the port LAN receipt printers have built in.
 *  - tcpProbe: "is anything listening on host:port?", the health check.
 *
 * A failure carries err.maybePrinted = true when the printer may already have the whole receipt
 * (the bytes all went out, but the answer never came back), so a resend gets a REPRINT line.
 */
const net = require('net');
const os = require('os');

class PrintError extends Error {
  constructor(message, { stage = '', maybePrinted = false, code = '' } = {}) {
    super(message);
    this.stage = stage;
    this.maybePrinted = maybePrinted;
    if (code) this.code = code;
  }
}

/** LPR names may only hold printable ASCII with no spaces. */
const lprSafe = (s) => String(s || '').replace(/[^\x21-\x7e]/g, '').slice(0, 31);

function explainSocketError(host, port, e) {
  const code = (e && e.code) || '';
  if (code === 'ECONNREFUSED') return `The printer at ${host} refused the connection on port ${port}. Check the printer's address and port in Printers.`;
  if (/EHOSTUNREACH|ENETUNREACH|EHOSTDOWN|ETIMEDOUT|EADDRNOTAVAIL/.test(code)) return `Can't reach the printer at ${host}. Check the printer's power and cable.`;
  if (code === 'ECONNRESET' || code === 'EPIPE') return `The connection to the printer at ${host} dropped. Check the cable.`;
  if (code === 'ENOTFOUND') return `There is no printer called ${host} on this network.`;
  return `Couldn't reach the printer at ${host}: ${(e && e.message) || e}`;
}

/**
 * Sends one print job over LPR. cfg: {host, port=515, queue='lp1', timeoutMs=5000}.
 * timeoutMs is the longest the printer may stay silent at any step.
 */
function lprPrint(cfg, bytes, opts = {}) {
  const host = String(cfg.host || '');
  const port = Number(cfg.port) || 515;
  const queue = lprSafe(cfg.queue) || 'lp1';
  const timeoutMs = Number(cfg.timeoutMs) || 5000;
  const data = Buffer.from(bytes);
  const jobNo = String(Math.abs(Number(opts.jobNumber ?? Math.floor(Math.random() * 1000))) % 1000).padStart(3, '0');
  const me = lprSafe(opts.hostName || os.hostname()) || 'ultrapos';
  const user = lprSafe(opts.user || 'ultrapos') || 'ultrapos';
  const title = lprSafe(opts.title || 'receipt') || 'receipt';
  const dfName = `dfA${jobNo}${me}`;
  const cfName = `cfA${jobNo}${me}`;
  // "l" = print the file as is, control characters included (raw ESC/POS).
  const control = Buffer.from(`H${me}\nP${user}\nJ${title}\nl${dfName}\nU${dfName}\nN${title}\n`, 'latin1');

  return new Promise((resolve, reject) => {
    if (!host) {
      reject(new PrintError('No printer address set. Add it in Printers.', { stage: 'config' }));
      return;
    }
    let stage = 'connect';
    let sentAll = false;
    let settled = false;
    let inbox = Buffer.alloc(0);
    let waiter = null;

    const sock = net.connect({ host, port });
    const finish = (err) => {
      if (settled) return;
      settled = true;
      sock.setTimeout(0);
      if (err) {
        sock.destroy();
        reject(err);
      } else {
        sock.end();
        resolve();
      }
    };
    // A print server only prints a job once it has the whole data file. If it hangs up or resets
    // before acknowledging it, it dropped the job. Only silence after the full send is ambiguous:
    // the receipt may be on paper and the acknowledgement lost.
    const fail = (message, code, ambiguous) => finish(new PrintError(message, { stage, maybePrinted: sentAll && ambiguous, code }));
    const HUNG_UP = new Set(['ECONNRESET', 'EPIPE', 'ECONNREFUSED']);

    sock.setNoDelay(true);
    sock.setTimeout(timeoutMs, () => fail(`The printer at ${host} stopped answering (${stage}).`, 'ETIMEDOUT', true));
    sock.on('error', (e) => fail(explainSocketError(host, port, e), e.code, !HUNG_UP.has(e.code)));
    sock.on('close', () => fail(`The printer at ${host} closed the connection (${stage}).`, 'ECONNRESET', false));
    const pump = () => {
      if (!waiter || !inbox.length) return;
      const b = inbox[0];
      inbox = inbox.subarray(1);
      const w = waiter;
      waiter = null;
      w(b);
    };
    sock.on('data', (d) => {
      inbox = Buffer.concat([inbox, d]);
      pump();
    });
    const ack = (what) => new Promise((ok, no) => {
      stage = what;
      waiter = (b) => (b === 0 ? ok() : no(new PrintError(`The print server refused the job (${what}, code ${b}). Check the queue name in Printers.`, { stage: what, code: 'EREFUSED' })));
      pump();
    });

    sock.once('connect', async () => {
      try {
        sock.write(`\x02${queue}\n`);
        await ack('queue');
        sock.write(`\x02${control.length} ${cfName}\n`);
        await ack('control file header');
        sock.write(Buffer.concat([control, Buffer.from([0])]));
        await ack('control file');
        sock.write(`\x03${data.length} ${dfName}\n`);
        await ack('data file header');
        sock.write(Buffer.concat([data, Buffer.from([0])]));
        sentAll = true;
        await ack('data file');
        finish(null);
      } catch (e) {
        finish(e);
      }
    });
  });
}

/** Raw TCP 9100: writes the bytes and closes. cfg: {host, port=9100, timeoutMs=5000}. */
function raw9100Print(cfg, bytes) {
  const host = String(cfg.host || '');
  const port = Number(cfg.port) || 9100;
  const timeoutMs = Number(cfg.timeoutMs) || 5000;
  return new Promise((resolve, reject) => {
    if (!host) {
      reject(new PrintError('No printer address set. Add it in Printers.', { stage: 'config' }));
      return;
    }
    let stage = 'connect';
    let settled = false;
    const sock = net.connect({ host, port });
    const finish = (err) => {
      if (settled) return;
      settled = true;
      sock.setTimeout(0);
      if (err) { sock.destroy(); reject(err); } else resolve();
    };
    sock.setTimeout(timeoutMs, () => finish(new PrintError(`The printer at ${host} stopped answering (${stage}).`, { stage, maybePrinted: stage !== 'connect', code: 'ETIMEDOUT' })));
    sock.on('error', (e) => finish(new PrintError(explainSocketError(host, port, e), { stage, maybePrinted: stage !== 'connect', code: e.code })));
    sock.once('connect', () => {
      stage = 'send';
      sock.end(Buffer.from(bytes), () => { stage = 'close'; });
    });
    // The printer took every byte once the socket closes cleanly.
    sock.on('close', (hadError) => { if (!hadError) finish(null); });
  });
}

/** Resolves true when something accepts a TCP connection on host:port within timeoutMs. Never rejects. */
function tcpProbe(host, port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    if (!host) { resolve(false); return; }
    let done = false;
    const sock = net.connect({ host, port });
    const end = (ok) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => end(false));
    sock.once('connect', () => end(true));
    sock.once('error', () => end(false));
  });
}

module.exports = { lprPrint, raw9100Print, tcpProbe, PrintError, explainSocketError };
