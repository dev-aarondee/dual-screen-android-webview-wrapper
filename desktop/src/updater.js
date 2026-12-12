'use strict';
/**
 * "Update to latest version" (Settings, opened by tapping the top-left corner 5 times).
 *
 * The installers are GitHub releases tagged desktop-v<version> with one asset,
 * UltraPOS-Setup-<version>.exe. check() finds the newest one; download() saves it to a temp
 * file and checks its size and, when GitHub gives one, its SHA-256; the caller then runs it
 * silently with --force-run (the one-click NSIS installer closes this app, replaces it and
 * opens the new version). Print jobs are kept in SQLite, so quitting for the update loses none.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const REPO = 'dev-aarondee/dual-screen-android-webview-wrapper';
const TAG_PREFIX = 'desktop-v';

/** Pure. [1,0,12] from "1.0.12" (a leading "v" or tag prefix ignored); null when not a version. */
function parseVersion(v) {
  const m = /^(?:desktop-)?v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim());
  return m ? m.slice(1).map(Number) : null;
}

/** Pure. >0 when a is newer than b, <0 when older, 0 when the same. */
function compareVersions(a, b) {
  const x = parseVersion(a) || [0, 0, 0];
  const y = parseVersion(b) || [0, 0, 0];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/**
 * Pure. The newest Windows installer among GitHub's releases list, or null.
 * Skips drafts, pre-releases, Android tags and releases without the .exe.
 */
function pickLatest(releases) {
  let best = null;
  for (const r of Array.isArray(releases) ? releases : []) {
    if (!r || r.draft || r.prerelease || typeof r.tag_name !== 'string' || !r.tag_name.startsWith(TAG_PREFIX)) continue;
    const version = r.tag_name.slice(TAG_PREFIX.length);
    if (!parseVersion(version)) continue;
    const asset = (r.assets || []).find((a) => /^UltraPOS-Setup-.*\.exe$/i.test(a?.name || ''));
    if (!asset?.browser_download_url) continue;
    if (best && compareVersions(version, best.version) <= 0) continue;
    const sha256 = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest || '')?.[1]?.toLowerCase() || null;
    best = { version, tag: r.tag_name, url: asset.browser_download_url, name: asset.name, size: Number(asset.size) || 0, sha256 };
  }
  return best;
}

/** True when file exists and matches the release's size and (when known) SHA-256. */
async function verifyFile(file, latest) {
  let st;
  try { st = fs.statSync(file); } catch { return false; }
  if (!st.isFile() || (latest.size && st.size !== latest.size)) return false;
  if (!latest.sha256) return !!latest.size;
  const hash = crypto.createHash('sha256');
  try {
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  } catch { return false; }
  return hash.digest('hex') === latest.sha256;
}

/** Deletes installers of other versions left in the temp folder (each is ~120 MB). */
function removeOldInstallers(dir, keep) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (n !== keep && /^UltraPOS-Setup-.*\.exe(\.part)?$/i.test(n)) fs.rm(path.join(dir, n), { force: true }, () => {});
  }
}

function createUpdater({ currentVersion, tempDir, fetchImpl = globalThis.fetch, log = { info() {}, warn() {} } }) {
  const state = { phase: 'idle', current: currentVersion, latest: null, received: 0, total: 0, error: null, file: null };
  const snapshot = () => ({ ...state, latest: state.latest && { version: state.latest.version } });
  const fail = (message, err) => {
    log.warn(`update: ${message}${err ? ` (${err.message || err})` : ''}`);
    Object.assign(state, { phase: 'error', error: message });
    return snapshot();
  };

  async function check() {
    if (state.phase === 'downloading' || state.phase === 'installing') return snapshot();
    Object.assign(state, { phase: 'checking', error: null });
    let releases;
    try {
      const res = await fetchImpl(`https://api.github.com/repos/${REPO}/releases?per_page=50`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'UltraPOS-Windows' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return fail(`Could not check for updates (GitHub answered ${res.status}). Try again in a few minutes.`);
      releases = await res.json();
    } catch (e) {
      return fail('Could not reach the update server. Check the internet connection and try again.', e);
    }
    const latest = pickLatest(releases);
    state.latest = latest;
    if (!latest) return fail('No Windows version was found on the update server.');
    state.phase = compareVersions(latest.version, currentVersion) > 0 ? 'available' : 'current';
    log.info(`update: this is ${currentVersion}, newest is ${latest.version}`);
    return snapshot();
  }

  async function download() {
    if (state.phase !== 'available' || !state.latest) return snapshot();
    const { latest } = state;
    Object.assign(state, { phase: 'downloading', received: 0, total: latest.size, error: null });
    const file = path.join(tempDir, latest.name);
    // Already downloaded (an earlier try that wasn't installed): reuse it if it still checks out.
    if (await verifyFile(file, latest)) {
      log.info(`update: reusing ${latest.name} downloaded earlier`);
      Object.assign(state, { phase: 'ready', file, received: latest.size, total: latest.size });
      return snapshot();
    }
    removeOldInstallers(tempDir, latest.name);
    const part = `${file}.part`;
    const hash = crypto.createHash('sha256');
    let out;
    try {
      const res = await fetchImpl(latest.url, { headers: { 'User-Agent': 'UltraPOS-Windows' }, signal: AbortSignal.timeout(15 * 60_000) });
      if (!res.ok || !res.body) return fail(`The download failed (${res.status}). Try again.`);
      state.total = Number(res.headers.get('content-length')) || latest.size;
      out = fs.createWriteStream(part);
      for await (const chunk of res.body) {
        hash.update(chunk);
        state.received += chunk.length;
        if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      }
      await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    } catch (e) {
      out?.destroy();
      fs.rm(part, { force: true }, () => {});
      return fail('The download stopped before it finished. Check the internet connection and try again.', e);
    }
    const digest = hash.digest('hex');
    if ((latest.size && state.received !== latest.size) || (latest.sha256 && digest !== latest.sha256)) {
      fs.rm(part, { force: true }, () => {});
      return fail('The downloaded installer was damaged, so it was not run. Try again.');
    }
    fs.renameSync(part, file);
    log.info(`update: downloaded ${latest.name}, ${state.received} bytes, sha256 ${digest}`);
    Object.assign(state, { phase: 'ready', file });
    return snapshot();
  }

  /** Marks the update as installing and returns the installer to run, or null. */
  function takeInstaller() {
    if (state.phase !== 'ready' || !state.file) return null;
    state.phase = 'installing';
    return { file: state.file, args: ['/S', '--updated', '--force-run'] };
  }

  return { check, download, takeInstaller, status: snapshot };
}

module.exports = { createUpdater, pickLatest, compareVersions, parseVersion, REPO };
