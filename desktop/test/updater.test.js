'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createUpdater, pickLatest, compareVersions } = require('../src/updater');

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const release = (tag, extra = {}, asset = {}) => ({
  tag_name: tag, draft: false, prerelease: false,
  assets: [{ name: `UltraPOS-Setup-${tag.replace('desktop-v', '')}.exe`, browser_download_url: `https://x/${tag}.exe`, size: 10, ...asset }],
  ...extra,
});

test('compareVersions orders numerically, not as text', () => {
  assert.ok(compareVersions('1.0.10', '1.0.9') > 0);
  assert.ok(compareVersions('1.0.7', '1.0.7') === 0);
  assert.ok(compareVersions('desktop-v1.0.6', '1.0.7') < 0);
});

test('pickLatest takes the newest Windows release and skips Android, drafts, pre-releases and missing installers', () => {
  const latest = pickLatest([
    { tag_name: 'v1.0.20', assets: [{ name: 'ultrapos-v1.0.20.apk', browser_download_url: 'https://x/a.apk' }] },
    release('desktop-v1.0.9', { draft: true }),
    release('desktop-v1.0.10', { prerelease: true }),
    { tag_name: 'desktop-v1.0.11', assets: [] },
    release('desktop-v1.0.7'),
    release('desktop-v1.0.8', {}, { digest: `sha256:${'A'.repeat(64)}` }),
  ]);
  assert.equal(latest.version, '1.0.8');
  assert.equal(latest.sha256, 'a'.repeat(64));
  assert.equal(pickLatest([{ tag_name: 'v1.0.14', assets: [] }]), null);
});

function fakeFetch(releases, bytes, calls = []) {
  return async (url) => {
    calls.push(url);
    if (url.startsWith('https://api.github.com/')) return { ok: true, status: 200, json: async () => releases };
    return {
      ok: true, status: 200, headers: { get: () => String(bytes.length) },
      body: (async function* () { yield bytes.subarray(0, 4); yield bytes.subarray(4); })(),
    };
  };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'upd-'));

test('says "current" when this is already the newest version', async () => {
  const u = createUpdater({ currentVersion: '1.0.8', tempDir: tmp(), fetchImpl: fakeFetch([release('desktop-v1.0.8')], Buffer.alloc(0)) });
  assert.equal((await u.check()).phase, 'current');
  assert.equal(u.takeInstaller(), null);
});

test('downloads a newer version, checks its hash, and hands over a silent installer that reopens the app', async () => {
  const bytes = Buffer.from('installer!');
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'UltraPOS-Setup-1.0.6.exe'), 'old');
  const u = createUpdater({ currentVersion: '1.0.7', tempDir: dir, fetchImpl: fakeFetch([release('desktop-v1.0.8', {}, { size: bytes.length, digest: `sha256:${sha(bytes)}` })], bytes) });
  const st = await u.check();
  assert.equal(st.phase, 'available');
  assert.equal(st.latest.version, '1.0.8');
  assert.equal((await u.download()).phase, 'ready');
  const run = u.takeInstaller();
  assert.equal(fs.readFileSync(run.file, 'utf8'), 'installer!');
  assert.deepEqual(run.args, ['/S', '--updated', '--force-run']);
  assert.equal(u.status().phase, 'installing');
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!fs.existsSync(path.join(dir, 'UltraPOS-Setup-1.0.6.exe')), 'an older installer is removed');
});

test('a damaged download is thrown away and never run', async () => {
  const bytes = Buffer.from('installer!');
  const dir = tmp();
  const u = createUpdater({ currentVersion: '1.0.7', tempDir: dir, fetchImpl: fakeFetch([release('desktop-v1.0.8', {}, { size: bytes.length, digest: `sha256:${'0'.repeat(64)}` })], bytes) });
  await u.check();
  const st = await u.download();
  assert.equal(st.phase, 'error');
  assert.match(st.error, /damaged/);
  assert.equal(u.takeInstaller(), null);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('an installer already downloaded is reused, not downloaded again', async () => {
  const bytes = Buffer.from('installer!');
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'UltraPOS-Setup-1.0.8.exe'), bytes);
  const calls = [];
  const u = createUpdater({ currentVersion: '1.0.7', tempDir: dir, fetchImpl: fakeFetch([release('desktop-v1.0.8', {}, { size: bytes.length, digest: `sha256:${sha(bytes)}` })], bytes, calls) });
  await u.check();
  assert.equal((await u.download()).phase, 'ready');
  assert.equal(calls.filter((c) => !c.startsWith('https://api.github.com/')).length, 0);
});

test('no internet gives a plain message, not a crash', async () => {
  const u = createUpdater({ currentVersion: '1.0.7', tempDir: tmp(), fetchImpl: async () => { throw new Error('ENOTFOUND'); } });
  const st = await u.check();
  assert.equal(st.phase, 'error');
  assert.match(st.error, /internet/);
});
