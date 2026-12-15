'use strict';
const $ = (id) => document.getElementById(id);

async function init() {
  const s = await window.ultrapos.invoke('settings:get');
  $('main').value = s.main_url;
  $('customer').value = s.customer_url;
  $('startup').checked = s.start_with_windows;
  $('fullscreen').checked = s.fullscreen;
  $('now').textContent = `Customer screen now: ${s.effectiveCustomerUrl || '(black until a store opens)'}`;
  $('displays').textContent = `Customer displays found: ${s.customerDisplays}`;
  showZoom(s.zoom);
  $('version').textContent = `Ultra POS for Windows ${s.version}`;
  window.ultrapos.invoke('settings:update', 'status').then((st) => { showUpdate(st); if (st?.phase === 'downloading') pollDownload(); });
  $('main').focus();
  $('main').select();
}

$('form').addEventListener('submit', (e) => {
  e.preventDefault();
  window.ultrapos.invoke('settings:save', {
    main_url: $('main').value,
    customer_url: $('customer').value,
    start_with_windows: $('startup').checked,
    fullscreen: $('fullscreen').checked,
  }).then(() => window.close());
});
function showZoom(zoom) {
  $('zoom').textContent = `${zoom}%`;
  $('zoomOut').disabled = zoom <= 50;
  $('zoomIn').disabled = zoom >= 200;
}
const zoom = (direction) => window.ultrapos.invoke('settings:zoom', direction).then((z) => { if (z) showZoom(z); });
$('zoomOut').addEventListener('click', () => zoom(-1));
$('zoomIn').addEventListener('click', () => zoom(1));
$('zoomReset').addEventListener('click', () => zoom(0));
$('reload').addEventListener('click', () => window.ultrapos.invoke('settings:reload').then(() => window.close()));
$('find').addEventListener('click', async () => {
  const button = $('find');
  button.disabled = true;
  button.textContent = 'Searching this network…';
  $('found').textContent = '';
  try {
    const found = await window.ultrapos.invoke('settings:find', $('main').value);
    if (found) {
      $('main').value = found.url;
      $('found').textContent = `Found at ${found.origin}. Click Save & reload.`;
    } else {
      $('found').textContent = 'No store server found. Check that the store PC is on and on the same network.';
    }
  } finally {
    button.disabled = false;
    button.textContent = 'Find store server on this network';
  }
});
$('cancel').addEventListener('click', () => window.close());
$('quit').addEventListener('click', () => window.ultrapos.invoke('settings:quit'));
$('logs').addEventListener('click', () => window.ultrapos.invoke('settings:logs'));
// Update to latest version: check → (confirm) → download with progress → install (app reopens).
const mb = (n) => `${Math.round(n / 1048576)} MB`;
let updatePhase = 'idle';
function showUpdate(st) {
  if (!st) return;
  updatePhase = st.phase;
  const button = $('update');
  const bar = $('updateBar');
  const latest = st.latest?.version;
  bar.hidden = st.phase !== 'downloading';
  button.disabled = ['checking', 'downloading', 'installing'].includes(st.phase);
  button.classList.toggle('primary', st.phase === 'available');
  const msg = {
    idle: '',
    checking: 'Checking for a newer version…',
    current: `You have the latest version (${st.current}).`,
    available: `Version ${latest} is available. Ultra POS closes for about a minute while it installs, then opens again. Queued receipts are kept.`,
    downloading: st.total ? `Downloading ${latest}… ${mb(st.received)} of ${mb(st.total)}` : `Downloading ${latest}…`,
    ready: `Version ${latest} is downloaded. Installing…`,
    installing: `Installing ${latest}. Ultra POS will close and open again by itself.`,
    error: st.error || 'The update did not work. Try again.',
  }[st.phase] ?? '';
  $('updateMsg').textContent = msg;
  if (st.total) bar.value = Math.floor((st.received / st.total) * 100);
  button.textContent = st.phase === 'available' ? `Install ${latest} now`
    : st.phase === 'error' ? 'Try again'
    : st.phase === 'checking' ? 'Checking…'
    : 'Update to latest version';
}
async function pollDownload() {
  let st;
  do {
    await new Promise((r) => setTimeout(r, 400));
    st = await window.ultrapos.invoke('settings:update', 'status');
    showUpdate(st);
  } while (st?.phase === 'downloading');
  if (st?.phase === 'ready') showUpdate(await window.ultrapos.invoke('settings:update', 'install'));
}
$('update').addEventListener('click', async () => {
  if (updatePhase === 'available') {
    showUpdate(await window.ultrapos.invoke('settings:update', 'download'));
    return pollDownload();
  }
  showUpdate({ phase: 'checking' });
  showUpdate(await window.ultrapos.invoke('settings:update', 'check'));
});
$('printers').addEventListener('click', () => window.ultrapos.invoke('settings:printers'));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') window.close(); });

init();
