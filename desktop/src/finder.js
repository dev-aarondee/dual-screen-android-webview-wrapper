'use strict';
// Finds the store's own PC server (the offline store server, port 4173) on this
// computer's network when the saved address stops answering: first the saved
// address, then every address of each network this computer is on. Same rules
// as the Android app (ServerFinder.kt). A store server answers /__store/status
// on http and https alike (store-server/src/serve.ts), so http is used.

const http = require('http');
const os = require('os');

const DEFAULT_PORT = 4173;
const STATUS_PATH = '/__store/status';
const SCAN_AT_ONCE = 64;

function parse(url) {
  try {
    const u = new URL(String(url || '').trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

function ipv4Parts(host) {
  const parts = String(host || '').split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return nums.every((n) => n >= 0 && n <= 255) ? nums : null;
}

function isPrivateIpv4(host) {
  const p = ipv4Parts(host);
  return !!p && (p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168));
}

/** True for a store PC on this network (a private IP, *.local, localhost); false for the cloud. */
function isLocalServerUrl(url) {
  const u = parse(url);
  if (!u) return false;
  const host = u.hostname.toLowerCase();
  return isPrivateIpv4(host) || host.endsWith('.local') || host === 'localhost';
}

/** The port the saved address uses; a store address without one means 4173 was left off. */
function portOf(url) {
  const u = parse(url);
  return u && u.port ? Number(u.port) : DEFAULT_PORT;
}

/** "https://192.168.1.5:4173/store/x" → "http://192.168.1.5:4173". */
function httpOrigin(url) {
  const u = parse(url);
  return u ? `http://${u.hostname}:${portOf(url)}` : null;
}

/** The same page (path, query, fragment) on another server. */
function withOrigin(url, origin) {
  if (!parse(url)) return origin;
  const rest = String(url).trim().replace(/^https?:\/\/[^/?#]+/i, '');
  return origin.replace(/\/+$/, '') + rest;
}

/** The reply of a store server's /__store/status, and not some other web server's page. */
function looksLikeStoreServer(body) {
  const b = String(body || '').trim();
  return b.startsWith('{') && b.includes('"closed"') && b.includes('"license"');
}

/** Every other address of the /24 [deviceIp] is on, the ones nearest [near] first. */
function subnetHosts(deviceIp, near) {
  const d = ipv4Parts(deviceIp);
  if (!d) return [];
  const base = `${d[0]}.${d[1]}.${d[2]}`;
  const n = ipv4Parts(near);
  const pivot = n && n[0] === d[0] && n[1] === d[1] && n[2] === d[2] ? n[3] : null;
  const order = [];
  for (let i = 1; i <= 254; i++) if (i !== d[3]) order.push(i);
  order.sort((a, b) => (pivot === null ? 0 : Math.abs(a - pivot) - Math.abs(b - pivot)) || a - b);
  return order.map((i) => `${base}.${i}`);
}

/** This computer's private IPv4 addresses (Wi-Fi, cable, its own hotspot). */
function localIpv4s() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal && isPrivateIpv4(a.address)) out.push(a.address);
    }
  }
  return out;
}

/** True when [origin] is a store server that answers now. */
function answers(origin, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const req = http.get(origin.replace(/\/+$/, '') + STATUS_PATH, { timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) { res.resume(); finish(false); return; }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
      res.on('end', () => finish(looksLikeStoreServer(body)));
      res.on('error', () => finish(false));
    });
    req.on('timeout', () => { req.destroy(); finish(false); });
    req.on('error', () => finish(false));
  });
}

async function scan(hosts, port) {
  let next = 0;
  let hit = null;
  async function worker() {
    while (hit === null && next < hosts.length) {
      const origin = `http://${hosts[next++]}:${port}`;
      if (await answers(origin, 600)) hit = hit || origin;
    }
  }
  await Promise.all(Array.from({ length: Math.min(SCAN_AT_ONCE, hosts.length) }, worker));
  return hit;
}

/**
 * The saved server if it still answers; otherwise the first store server found on
 * this computer's networks (saved port first, then 4173). Null when none answers.
 * Resolves to { origin, moved }.
 */
async function find(savedUrl, { ips = localIpv4s(), check = answers } = {}) {
  const saved = httpOrigin(savedUrl);
  if (saved && (await check(saved))) return { origin: saved, moved: !String(savedUrl).trim().startsWith(saved) };
  const near = parse(savedUrl)?.hostname;
  for (const port of [...new Set([portOf(savedUrl), DEFAULT_PORT])]) {
    for (const ip of ips.slice(0, 3)) {
      const origin = await scan(subnetHosts(ip, near), port);
      if (origin) return { origin, moved: origin !== saved };
    }
  }
  return null;
}

/** "true" when the page shows nothing: an empty React root, or a body with no text or pictures. */
const BLANK_PROBE = "(function(){var b=document.body;if(!b)return true;" +
  "var r=document.getElementById('root');if(r)return r.childElementCount===0;" +
  "return b.innerText.trim().length===0&&!b.querySelector('img,svg,canvas,video,iframe,input,button')})()";

module.exports = {
  DEFAULT_PORT, isLocalServerUrl, isPrivateIpv4, portOf, httpOrigin, withOrigin,
  looksLikeStoreServer, subnetHosts, localIpv4s, answers, find, BLANK_PROBE,
};
