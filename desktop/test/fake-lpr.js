'use strict';
// A tiny RFC 1179 print server for tests, standing in for the Wavlink. Records every job whose
// data file it fully received and acknowledged. Can be told to misbehave.
const net = require('node:net');

function createFakeLpr({ queue = 'lp1' } = {}) {
  const jobs = []; // {control, data, at}
  const sockets = new Set();
  const behaviour = {
    refuseQueue: false,
    dropMidData: false, // close the connection halfway through the data file
    silentFinalAck: false, // take the whole data file but never acknowledge it
    printThenSilent: false, // record the job, then never acknowledge (the ack is lost)
  };
  let server = null;
  let port = 0;

  function handle(sock) {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    let mode = 'command'; // command → sub → (file)
    let need = 0;
    let fileKind = '';
    let control = '';
    const ack = (b = 0) => sock.write(Buffer.from([b]));
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (mode === 'file') {
          if (fileKind === 'data' && behaviour.dropMidData && buf.length >= Math.floor(need / 2)) {
            sock.destroy();
            return;
          }
          if (buf.length < need + 1) return;
          const body = buf.subarray(0, need);
          buf = buf.subarray(need + 1);
          mode = 'sub';
          if (fileKind === 'control') {
            control = body.toString('latin1');
            ack();
          } else {
            if (behaviour.silentFinalAck) return;
            jobs.push({ control, data: Buffer.from(body), at: Date.now() });
            if (behaviour.printThenSilent) return;
            ack();
          }
          continue;
        }
        const nl = buf.indexOf(0x0a);
        if (nl < 0) return;
        const lineBuf = buf.subarray(0, nl);
        buf = buf.subarray(nl + 1);
        const code = lineBuf[0];
        const rest = lineBuf.subarray(1).toString('latin1');
        if (mode === 'command') {
          if (code !== 2 || rest !== queue || behaviour.refuseQueue) { ack(1); sock.end(); return; }
          mode = 'sub';
          ack();
        } else {
          const [len] = rest.split(' ');
          need = Number(len);
          fileKind = code === 2 ? 'control' : code === 3 ? 'data' : '';
          if (!fileKind) { ack(1); return; }
          mode = 'file';
          ack();
        }
      }
    });
  }

  return {
    jobs,
    behaviour,
    get port() { return port; },
    start(p = port) {
      return new Promise((resolve, reject) => {
        server = net.createServer(handle);
        server.once('error', reject);
        server.listen(p, '127.0.0.1', () => {
          port = server.address().port;
          resolve(port);
        });
      });
    },
    /** Like pulling the printer's cable: drops every connection and stops answering. */
    stop() {
      for (const s of sockets) s.destroy();
      return new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));
    },
  };
}

module.exports = { createFakeLpr };
