// M0 spike panel. Starts/stops runs in the service worker and follows the
// run record in chrome.storage.local.

import { parseGscLocation } from '../lib/util.js';

const $ = (id) => document.getElementById(id);
const RESULT_UI = {
  submitted: ['ok', 'Indexing requested'],
  already_indexed: ['ok', 'Already on Google (no quota used)'],
  dry_run: ['ok', 'Dry run finished'],
  quota_exceeded: ['warn', 'Quota exceeded'],
  rejected: ['bad', 'Indexing request rejected'],
  not_in_property: ['bad', 'URL not in this property'],
  no_access: ['bad', 'No access to this property'],
  signed_out: ['bad', 'Signed out of Google'],
  captcha: ['bad', 'CAPTCHA: needs you'],
  non_english: ['bad', 'Search Console is not in English'],
  timeout: ['warn', 'Timed out'],
  error: ['bad', 'Something went wrong'],
  unknown: ['warn', 'Unknown state'],
  stopped: ['warn', 'Stopped'],
};

const STALE_MS = 20000; // no heartbeat for this long while "running" = interrupted

function say(text, kind = 'bad') {
  const el = $('msg');
  el.textContent = text || '';
  el.className = 'msg ' + kind;
  el.hidden = !text;
}

// ------------------------------------------------------------ context

// Read the property straight from the active tab's address. This keeps
// working after the extension is reloaded, when already-open tabs lose
// their content script.
async function refreshContext() {
  let ctx = null;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    ctx = tab?.url ? parseGscLocation(tab.url) : null;
  } catch { /* ignore */ }
  const live = !!ctx?.propertyId;
  $('ctxDot').classList.toggle('live', live);
  $('ctxTitle').textContent = live ? ctx.propertyId.replace(/^sc-domain:/, '') : 'Not on a property';
  $('ctxSub').textContent = live
    ? `Account index ${ctx.authuser} · page: ${ctx.page}`
    : 'Open a property in Search Console, or fill the fields below.';
  // Follow the open property unless you've typed your own value.
  if (live) {
    if (!$('property').dataset.touched) $('property').value = ctx.propertyId;
    if (!$('authuser').dataset.touched) $('authuser').value = ctx.authuser;
  }
}
for (const id of ['property', 'authuser']) $(id).addEventListener('input', (e) => (e.target.dataset.touched = '1'));
chrome.tabs.onActivated.addListener(refreshContext);
chrome.tabs.onUpdated.addListener((_id, info) => { if (info.url || info.status === 'complete') refreshContext(); });
setInterval(refreshContext, 3000);

// ------------------------------------------------------------ remembered form

// The form survives panel close and extension reloads.
const FORM_KEY = 'spikeForm';
async function restoreForm() {
  const { [FORM_KEY]: f } = await chrome.storage.local.get(FORM_KEY);
  if (f) {
    if (f.property) { $('property').value = f.property; $('property').dataset.touched = '1'; }
    if (f.authuser != null && f.property) { $('authuser').value = f.authuser; $('authuser').dataset.touched = '1'; }
    if (f.url) $('url').value = f.url;
    // Dry run is deliberately not restored: the panel always opens in Dry run.
    for (const id of ['skip', 'keep']) if (typeof f[id] === 'boolean') $(id).checked = f[id];
    const m = document.querySelector(`input[name="mode"][value="${f.mode}"]`);
    if (m) m.checked = true;
  }
  $('realWarn').hidden = $('dry').checked;
}
function saveForm() {
  chrome.storage.local.set({ [FORM_KEY]: {
    property: $('property').dataset.touched ? $('property').value : '',
    authuser: $('authuser').value,
    url: $('url').value,
    skip: $('skip').checked, keep: $('keep').checked,
    mode: document.querySelector('input[name="mode"]:checked').value,
  } });
}
document.body.addEventListener('change', saveForm);
document.body.addEventListener('input', (e) => { if (e.target.id !== 'capLabel') saveForm(); });
restoreForm().then(refreshContext);

// ------------------------------------------------------------ run control

function params() {
  return {
    propertyId: normalizeProperty($('property').value),
    authuser: Number($('authuser').value) || 0,
    url: $('url').value.trim(),
    dryRun: $('dry').checked,
    skipIndexed: $('skip').checked,
    keepOpen: $('keep').checked,
    mode: document.querySelector('input[name="mode"]:checked').value,
  };
}

// URL-prefix properties are identified with a trailing slash in Search Console.
function normalizeProperty(v) {
  const s = v.trim();
  return /^https?:\/\/[^/]+$/i.test(s) ? s + '/' : s;
}

function validate(p) {
  if (!p.propertyId) return 'Enter the Search Console property (e.g. sc-domain:example.com).';
  if (!/^(sc-domain:|https?:\/\/)/.test(p.propertyId)) return 'Property must start with sc-domain: or https://';
  try { new URL(p.url); } catch { return 'Enter a full URL, including https://'; }
  return null;
}

$('dry').addEventListener('change', () => ($('realWarn').hidden = $('dry').checked));
$('realWarn').hidden = $('dry').checked;

// Real runs need a second click ("Confirm real run") so quota is never spent by accident.
let armed = false;
function disarm() { armed = false; $('run').textContent = 'Run'; $('run').classList.remove('danger'); }
for (const id of ['dry', 'url', 'property']) $(id).addEventListener('input', disarm);

$('run').addEventListener('click', async () => {
  say('');
  const p = params();
  const err = validate(p);
  if (err) return say(err);
  if (!p.dryRun && !armed) {
    armed = true;
    $('run').textContent = 'Confirm real run';
    $('run').classList.add('danger');
    return;
  }
  disarm();
  const r = await chrome.runtime.sendMessage({ type: 'spike:run', params: p }).catch((e) => ({ ok: false, error: e.message }));
  if (!r?.ok) say(r?.error || 'Could not start the run');
});
$('stop').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'spike:stop' }));
$('resume').addEventListener('click', async () => {
  const r = await chrome.runtime.sendMessage({ type: 'spike:resume' }).catch((e) => ({ ok: false, error: e.message }));
  if (!r?.ok) say(r?.error || 'Could not resume');
});

// ------------------------------------------------------------ rendering

const fmt = (t) => new Date(t).toLocaleTimeString([], { hour12: false });

let lastRun = null;
function render(run) {
  lastRun = run;
  $('runCard').hidden = !run;
  if (!run) return;
  if (run.status === 'running' && Date.now() - (run.heartbeatAt || 0) > STALE_MS) {
    run = { ...run, status: 'interrupted' };
  }
  const running = run.status === 'running';
  $('run').disabled = running;
  $('stop').disabled = !running;
  $('resumeRow').hidden = run.status !== 'interrupted';
  $('resumeNote').hidden = $('resumeRow').hidden;
  $('resumeNote').textContent = run.clickedAt
    ? 'It had already clicked Request indexing, so Resume only re-inspects and will not request again.'
    : 'Resume starts the URL again from inspection.';

  const chip = $('status');
  const final = run.result && (RESULT_UI[run.result.kind] || ['warn', run.result.kind]);
  chip.textContent = running ? 'Running' : run.status === 'interrupted' ? 'Interrupted' : final?.[1] || run.status;
  chip.className = 'chip ' + (running ? '' : run.status === 'interrupted' ? 'warn' : final?.[0] || '');

  const res = $('result');
  res.hidden = !run.result;
  if (run.result) {
    const g = run.result.google || {};
    res.className = 'result ' + (final?.[0] || '');
    res.replaceChildren();
    const b = document.createElement('b'); b.textContent = final?.[1] || run.result.kind; res.append(b);
    const lines = [run.result.message, g.verdict && `Google: ${g.verdict}`, g.reason && `Reason: ${g.reason}`,
      g.fields && Object.entries(g.fields).map(([k, v]) => `${k}: ${v}`).join(' · ')].filter(Boolean);
    for (const l of lines) { const d = document.createElement('div'); d.textContent = l; res.append(d); }
  }

  const ol = $('steps');
  ol.replaceChildren();
  for (const s of run.steps.slice().reverse()) {
    const li = document.createElement('li');
    const t = document.createElement('time'); t.textContent = fmt(s.t);
    const m = document.createElement('span'); m.textContent = s.msg + (s.reason ? ` — ${s.reason}` : '');
    li.append(t, m); ol.append(li);
  }
}

async function renderCaptures() {
  const { captures = [] } = await chrome.storage.local.get('captures');
  $('capCount').textContent = captures.length;
  $('download').disabled = !captures.length;
}

chrome.storage.onChanged.addListener((ch) => {
  if (ch.run) render(ch.run.newValue);
  if (ch.captures) renderCaptures();
});
chrome.storage.local.get('run').then(({ run }) => render(run));
// Re-render periodically so a run whose worker died flips to "Interrupted".
setInterval(() => { if (lastRun?.status === 'running') render(lastRun); }, 5000);
renderCaptures();

// ------------------------------------------------------------ evidence

$('capture').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url?.startsWith('https://search.google.com/')) return say('Switch to a Search Console tab first.');
  let snap;
  try { snap = await chrome.tabs.sendMessage(tab.id, { type: 'gsc:probe', full: true }); }
  catch {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['src/content/selectors.js', 'src/content/gsc.js'] });
    snap = await chrome.tabs.sendMessage(tab.id, { type: 'gsc:probe', full: true });
  }
  const label = $('capLabel').value.trim() || 'manual';
  $('capLabel').value = '';
  say(`Captured "${label}".`, 'ok');
  const { captures = [] } = await chrome.storage.local.get('captures');
  captures.push({ at: new Date().toISOString(), label, run: null, snapshot: snap });
  await chrome.storage.local.set({ captures: captures.slice(-40) });
});

$('download').addEventListener('click', async () => {
  const { captures = [] } = await chrome.storage.local.get('captures');
  const blob = new Blob([JSON.stringify(captures, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `gsc-captures-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

$('clear').addEventListener('click', async () => {
  if ($('clear').dataset.armed) {
    delete $('clear').dataset.armed;
    $('clear').textContent = 'Clear';
    await chrome.storage.local.remove('captures');
  } else {
    $('clear').dataset.armed = '1';
    $('clear').textContent = 'Click again to delete';
    setTimeout(() => { delete $('clear').dataset.armed; $('clear').textContent = 'Clear'; }, 4000);
  }
});
