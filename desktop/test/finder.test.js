'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const f = require('../src/finder');

test('only store PC addresses count as local, same as the Android app', () => {
  assert.ok(f.isLocalServerUrl('http://192.168.8.100:4173'));
  assert.ok(f.isLocalServerUrl('https://10.0.0.5:4173/store/x/pos'));
  assert.ok(f.isLocalServerUrl('https://localhost:4173/'));
  assert.ok(f.isLocalServerUrl('http://store-pc.local:4173'));
  assert.ok(!f.isLocalServerUrl('https://system.caltiger.ai'));
  assert.ok(!f.isLocalServerUrl('http://172.32.1.2:4173'));
  assert.ok(!f.isLocalServerUrl('file:///C:/offline.html'));
});

test('an https store address becomes http on the same port, and pages keep their path', () => {
  assert.equal(f.httpOrigin('https://192.168.1.101:4173/store/a/pos'), 'http://192.168.1.101:4173');
  assert.equal(f.httpOrigin('http://192.168.1.101'), 'http://192.168.1.101:4173');
  assert.equal(f.withOrigin('https://192.168.1.100:4173/store/abc/kitchen-display?x=1#t', 'http://192.168.1.101:4173'),
    'http://192.168.1.101:4173/store/abc/kitchen-display?x=1#t');
  assert.equal(f.withOrigin('http://192.168.1.100:4173', 'http://192.168.1.101:4173'), 'http://192.168.1.101:4173');
});

test('only a store server reply counts', () => {
  assert.ok(f.looksLikeStoreServer('{"closed":false,"reason":null,"license":{"locked":false}}'));
  assert.ok(!f.looksLikeStoreServer('<html>router</html>'));
  assert.ok(!f.looksLikeStoreServer('{"ok":true}'));
});

test('the whole network is searched, nearest the old address first', () => {
  const hosts = f.subnetHosts('192.168.1.57', '192.168.1.100');
  assert.equal(hosts.length, 253);
  assert.ok(!hosts.includes('192.168.1.57'));
  assert.deepEqual(hosts.slice(0, 3), ['192.168.1.100', '192.168.1.99', '192.168.1.101']);
  assert.equal(f.subnetHosts('192.168.8.20', '192.168.1.100')[0], '192.168.8.1');
});

test('find keeps a saved server that answers, and moves an https one to http', async () => {
  const check = async (o) => o === 'http://192.168.1.101:4173';
  assert.deepEqual(await f.find('http://192.168.1.101:4173/store/a', { ips: [], check }), { origin: 'http://192.168.1.101:4173', moved: false });
  assert.deepEqual(await f.find('https://192.168.1.101:4173/', { ips: [], check }), { origin: 'http://192.168.1.101:4173', moved: true });
  assert.equal(await f.find('http://192.168.1.100:4173', { ips: [], check }), null);
});

test('answers() recognises a real store server reply over http', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/__store/status') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"closed":false,"reason":null,"license":{}}'); }
    else { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal(await f.answers(origin), true);
    assert.equal(await f.answers('http://127.0.0.1:1', 300), false);
  } finally {
    server.close();
  }
});
