'use strict';
// The Printers window: supervisor PIN, the printers the queue sends to, recent jobs, logs.
// Everything goes through printers:call (printer-service.js adminCall).
const $ = (id) => document.getElementById(id);
const api = window.ultrapos;

const KINDS = [
  { id: 'lpr', title: 'LAN print server', detail: 'A print server box (e.g. Wavlink) on the network, LPR port 515', icon: '<rect x="3" y="8" width="18" height="10" rx="2"/><path d="M7 18v2M17 18v2M7 13h.01M11 13h6"/><path d="M8 8V5a4 4 0 0 1 8 0v3"/>' },
  { id: 'raw9100', title: 'LAN printer', detail: 'A printer with its own network port (port 9100)', icon: '<path d="M6 9V3h12v6"/><rect x="3" y="9" width="18" height="8" rx="2"/><path d="M6 14h12v7H6z"/>' },
  { id: 'serial', title: 'Bluetooth, USB or COM', detail: 'Paired Bluetooth, a USB cable, a COM port or an installed Windows printer', icon: '<path d="m7 7 10 10-5 5V2l5 5L7 17"/>' },
];
const svg = (paths) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const STATE_WORD = { ready: 'Ready', reconnecting: 'Reconnecting', offline: 'Offline' };
const JOB_WORD = { pending: 'Waiting', sending: 'Printing…', done: 'Printed', failed_hold: 'On hold' };

let state = null; // last adminCall state
let editing = null; // printer being edited ({} for a new one)
let kind = 'lpr';
let refreshTimer = null;

function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k === 'html') n.innerHTML = v; // only our own constant icons
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids) if (kid != null) n.append(kid);
  return n;
}

async function call(method, args) {
  const r = await api.invoke('printers:call', method, args || {});
  if (!r || !r.ok) throw (r && r.error) || { message: 'Something went wrong.' };
  return r.result;
}

function showBanner(message, ok = false, retry = null) {
  const b = $('banner');
  b.replaceChildren(el('span', { text: message }));
  if (retry) b.append(el('button', { type: 'button', class: 'link', text: 'Try again', onclick: retry }));
  b.append(el('button', { type: 'button', class: 'link', text: 'Dismiss', onclick: () => { b.hidden = true; } }));
  b.className = ok ? 'banner ok' : 'banner';
  b.hidden = false;
}
const hideBanner = () => { $('banner').hidden = true; };

function show(view) {
  for (const v of ['pinView', 'listView', 'editView']) $(v).hidden = v !== view;
  $('lock').hidden = !(state && state.unlocked);
  clearInterval(refreshTimer);
  refreshTimer = null;
  if (view === 'listView') refreshTimer = setInterval(() => refresh().catch(() => {}), 2000);
}

// ------------------------------------------------------------------ PIN

let pinMode = 'unlock'; // unlock | set | change
function showPin(mode) {
  pinMode = mode;
  $('title').textContent = 'Printers';
  $('pinHelp').textContent = mode === 'unlock'
    ? 'Printer setup is for supervisors. Enter the supervisor PIN.'
    : mode === 'set'
      ? 'Choose a supervisor PIN (4 to 8 digits). It guards this screen so printers are not changed by accident.'
      : 'Type a new supervisor PIN (4 to 8 digits).';
  $('pinLabel').textContent = mode === 'unlock' ? 'Supervisor PIN' : 'New supervisor PIN';
  $('pinGo').textContent = mode === 'unlock' ? 'Open' : 'Save PIN';
  $('pin').value = '';
  show('pinView');
  $('pin').focus();
}

$('pinForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  hideBanner();
  const pin = $('pin').value.trim();
  try {
    state = await call(pinMode === 'unlock' ? 'unlock' : 'setPin', { pin });
    if (pinMode !== 'unlock') showBanner('Supervisor PIN saved.', true);
    renderList();
  } catch (err) {
    showBanner(err.message);
    $('pin').select();
  }
});

$('lock').addEventListener('click', async () => {
  state = await call('lock');
  hideBanner();
  showPin('unlock');
});
$('changePin').addEventListener('click', () => showPin('change'));

// ------------------------------------------------------------------ list

function addressOf(p) {
  if (!p) return '';
  if (p.transport === 'serial') return p.path;
  return `${p.host}:${p.port}${p.transport === 'lpr' ? ` · queue ${p.queue}` : ''}`;
}
const kindTitle = (t) => (KINDS.find((k) => k.id === t) || {}).title || t;
const when = (ms) => {
  if (!ms) return '';
  const d = new Date(ms);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : d.toLocaleString();
};

function printerCard(p) {
  const s = p.status || {};
  const card = el('div', { class: 'printer' },
    el('div', { class: 'head' },
      el('b', { text: p.name }),
      el('span', { class: `pill ${s.state}`, text: STATE_WORD[s.state] || s.state }),
      el('span', { class: 'addr', text: `${kindTitle(p.transport)} · ${addressOf(p)}` })));
  const facts = [];
  if (s.queued) facts.push(`${s.queued} waiting`);
  if (s.held) facts.push(`${s.held} on hold`);
  if (s.usingBackup) facts.push('printing via backup');
  if (s.lastOkAt) facts.push(`last printed ${when(s.lastOkAt)}`);
  if (facts.length) card.append(el('p', { class: 'why muted', text: facts.join(' · ') }));
  if (s.state !== 'ready' && s.lastError) card.append(el('p', { class: 'why error', text: s.lastError }));
  const test = el('button', { type: 'button', class: 'link', text: 'Print test page' });
  test.addEventListener('click', async () => {
    test.disabled = true;
    test.textContent = 'Printing…';
    try {
      const r = await call('test', { id: p.id });
      showBanner(`Test page sent to ${p.name} (${r && r.ms != null ? `${r.ms} ms` : 'ok'}).`, true);
    } catch (err) {
      showBanner(`${p.name}: ${err.message}`, false, () => test.click());
    } finally {
      test.disabled = false;
      test.textContent = 'Print test page';
    }
  });
  const acts = el('div', { class: 'acts' }, test, el('button', { type: 'button', class: 'link', text: 'Edit', onclick: () => openEdit(p) }));
  if (s.state !== 'ready' || s.held) {
    acts.append(el('button', { type: 'button', class: 'link', text: 'Try now', onclick: async () => { state = await call('wake'); renderList(); } }));
  }
  card.append(acts);
  return card;
}

function renderList() {
  $('title').textContent = 'Printers';
  const box = $('printers');
  const printers = state.printers || [];
  if (!printers.length) {
    box.replaceChildren(el('div', { class: 'empty' },
      el('span', { html: svg(KINDS[1].icon) }),
      el('h3', { text: 'No printers yet' }),
      el('p', { text: 'Add the receipt and kitchen printers this register prints to. Receipts wait safely until a printer is ready.' }),
      el('button', { type: 'button', class: 'primary', text: 'Add printer', onclick: () => openEdit({}) })));
    $('add').hidden = true;
  } else {
    box.replaceChildren(...printers.map(printerCard));
    $('add').hidden = false;
  }
  const names = Object.fromEntries(printers.map((p) => [p.id, p.name]));
  const rows = (state.jobs || []).map((j) => {
    const status = el('td', { text: JOB_WORD[j.status] || j.status });
    if (j.reprint || j.maybe_printed) status.append(el('span', { class: 'tag', text: 'REPRINT' }));
    if (j.via === 'backup') status.append(el('span', { class: 'tag', text: 'via backup' }));
    const act = el('td');
    if (j.status === 'done' || j.status === 'failed_hold') {
      const b = el('button', { type: 'button', class: 'link', text: 'Reprint' });
      b.addEventListener('click', async () => {
        b.disabled = true;
        try {
          await call('reprint', { jobId: j.job_id });
          showBanner(`${j.job_id} queued again, marked REPRINT.`, true);
          await refresh();
        } catch (err) { showBanner(err.message); b.disabled = false; }
      });
      act.append(b);
    }
    const tr = el('tr', {}, el('td', { text: when(j.created_at) }), el('td', { text: j.type === 'kitchen' ? `${j.job_id} (kitchen)` : j.job_id }), el('td', { text: names[j.printer_id] || j.printer_id }), status, act);
    const out = [tr];
    if (j.status !== 'done' && j.last_error) out.push(el('tr', {}, el('td'), el('td', { class: 'err', colspan: '4', text: j.last_error })));
    return out;
  }).flat();
  $('jobs').tBodies[0].replaceChildren(...rows);
  $('jobs').hidden = !rows.length;
  $('noJobs').hidden = !!rows.length;
  $('version').textContent = state.version ? `Ultra POS ${state.version}` : '';
  if ($('listView').hidden) show('listView');
}

async function refresh() {
  const next = await call('state');
  if (!next.unlocked) { state = next; showPin(next.hasPin ? 'unlock' : 'set'); return; }
  state = next;
  if (!$('listView').hidden) renderList();
}

$('add').addEventListener('click', () => openEdit({}));
$('logs').addEventListener('click', () => api.invoke('printers:logs'));
$('export').addEventListener('click', async () => {
  const r = await api.invoke('printers:export');
  if (r && r.ok && r.result) showBanner(`Saved ${r.result}`, true);
  else if (r && !r.ok) showBanner(r.error.message);
});

// ------------------------------------------------------------------ edit

function field(id, label, input, { wide = false, help = '' } = {}) {
  return el('div', { class: wide ? 'wide' : '' }, el('label', { for: id, text: label }), input, help ? el('p', { class: 'muted', text: help }) : null);
}
const textInput = (id, value, extra = {}) => el('input', { id, type: 'text', value: value ?? '', spellcheck: 'false', autocomplete: 'off', ...extra });

/** The fields for one transport. prefix '' for the printer, 'b' for its backup. */
function fieldsFor(t, p, prefix) {
  const id = (n) => `${prefix}${n}`;
  if (t === 'serial') {
    const input = textInput(id('path'), p.path, { placeholder: 'COM4, bt:…, usb:… or a Windows printer name' });
    const choose = (which) => async () => {
      const r = await api.invoke('printers:pick', which);
      if (r && r.ok) { input.value = r.result.path; input.dispatchEvent(new Event('input')); }
      else if (r && r.error && r.error.code !== 'cancelled') setFormError(r.error.message);
    };
    return el('div', {},
      el('label', { for: id('path'), text: 'Port or printer' }),
      el('div', { class: 'row' }, input,
        el('button', { type: 'button', class: 'link', text: 'Bluetooth…', onclick: choose('bt') }),
        el('button', { type: 'button', class: 'link', text: 'USB / installed…', onclick: choose('usb') })),
      el('p', { class: 'muted', text: 'A Bluetooth printer is saved by its address, so it is still found if Windows gives it a new COM port.' }));
  }
  const grid = el('div', { class: 'grid' },
    field(id('host'), 'IP address', textInput(id('host'), p.host, { placeholder: t === 'lpr' ? '169.254.10.10' : '192.168.1.50', inputmode: 'decimal' })),
    field(id('port'), 'Port', el('input', { id: id('port'), type: 'number', min: '1', max: '65535', value: p.port ?? (t === 'lpr' ? 515 : 9100) })));
  if (t === 'lpr') grid.append(field(id('queue'), 'Queue name', textInput(id('queue'), p.queue ?? 'lp1'), { help: 'On the print server\'s page, usually lp1.' }));
  grid.append(field(id('timeout'), 'Give up after (seconds)', el('input', { id: id('timeout'), type: 'number', min: '1', max: '60', value: Math.round((p.timeoutMs ?? 5000) / 1000) })));
  return grid;
}

function readFields(t, prefix) {
  const v = (n) => { const x = $(`${prefix}${n}`); return x ? x.value.trim() : ''; };
  if (t === 'serial') return { transport: t, path: v('path') };
  const out = { transport: t, host: v('host'), port: Number(v('port')) || undefined, timeoutMs: (Number(v('timeout')) || 5) * 1000 };
  if (t === 'lpr') out.queue = v('queue') || 'lp1';
  return out;
}

function renderKinds() {
  $('kinds').replaceChildren(...KINDS.map((k) => {
    const b = el('button', { type: 'button', role: 'radio', 'aria-checked': String(k.id === kind), html: svg(k.icon) },
      el('span', {}, el('b', { text: k.title }), el('small', { text: k.detail })));
    b.addEventListener('click', () => {
      const keep = readFields(kind, '');
      kind = k.id;
      renderKinds();
      $('mainFields').replaceChildren(fieldsFor(kind, keep.transport === kind ? keep : {}, ''));
    });
    return b;
  }));
}

function renderBackup(fb) {
  const sel = $('backupKind');
  if (!sel.options.length) for (const k of KINDS) sel.append(el('option', { value: k.id, text: k.title }));
  sel.value = fb.transport || 'serial';
  $('backupBox').replaceChildren(fieldsFor(sel.value, fb, 'b'));
}
$('backupKind').addEventListener('change', () => renderBackup({ transport: $('backupKind').value }));
$('useBackup').addEventListener('change', () => {
  $('backupFields').hidden = !$('useBackup').checked;
  if ($('useBackup').checked && !$('backupBox').childElementCount) renderBackup({ transport: 'serial' });
});

function setFormError(msg) {
  $('formError').textContent = msg || '';
  $('formError').hidden = !msg;
}

function openEdit(p) {
  hideBanner();
  setFormError('');
  editing = p;
  kind = p.transport || 'lpr';
  $('title').textContent = p.id ? `Edit ${p.name}` : 'Add printer';
  $('name').value = p.name || '';
  $('idNote').textContent = p.id ? `(id: ${p.id})` : '';
  renderKinds();
  $('mainFields').replaceChildren(fieldsFor(kind, p, ''));
  $('useBackup').checked = !!p.fallback;
  $('backupFields').hidden = !p.fallback;
  $('backupBox').replaceChildren();
  if (p.fallback) renderBackup(p.fallback);
  $('remove').hidden = !p.id;
  $('remove').textContent = p.id ? `Remove ${p.name}` : 'Remove printer';
  show('editView');
  $('name').focus();
}

$('cancel').addEventListener('click', () => { renderList(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('editView').hidden) { e.preventDefault(); renderList(); }
});

$('editForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  setFormError('');
  const printer = { ...readFields(kind, ''), name: $('name').value.trim() };
  if (editing.id) printer.id = editing.id;
  if ($('useBackup').checked) printer.fallback = readFields($('backupKind').value, 'b');
  $('saveBtn').disabled = true;
  try {
    const r = await call('save', { printer });
    state = r.state;
    renderList();
    showBanner(`${r.saved.name} saved. Use "Print test page" to check it.`, true);
  } catch (err) {
    setFormError(err.message); // the form keeps what was typed
  } finally {
    $('saveBtn').disabled = false;
  }
});

$('remove').addEventListener('click', async () => {
  const p = editing;
  const btn = $('remove');
  const forcing = btn.dataset.force === p.id;
  try {
    state = await call('remove', { id: p.id, force: forcing });
    delete btn.dataset.force;
    renderList();
    showBanner(`${p.name} removed.`, true);
  } catch (err) {
    // Receipts still waiting: say so, and a second press removes it anyway.
    setFormError(`${err.message} Press "Remove anyway" to drop them.`);
    btn.dataset.force = p.id;
    btn.textContent = 'Remove anyway';
  }
});

// ------------------------------------------------------------------ start

(async function init() {
  try {
    state = await call('state');
    if (state.unlocked) renderList();
    else showPin(state.hasPin ? 'unlock' : 'set');
  } catch (err) {
    showBanner(err.message, false, () => location.reload());
  }
}());
