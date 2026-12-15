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
$('printers').addEventListener('click', () => window.ultrapos.invoke('settings:printers'));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') window.close(); });

init();
