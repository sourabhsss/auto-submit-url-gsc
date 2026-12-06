// Side panel. Reads everything from chrome.storage (the service worker writes
// run progress there) and asks the worker to do the things that need the
// browser (runs, sitemap fetches). Queue edits are written directly.
// Layout and design decisions: DESIGN.md §10.

import * as S from '../lib/storage.js';
import { parseGscLocation, propertyLabel, csvEscape, gscLinks } from '../lib/util.js';
import { quotaUsage, emptyQuotaState, clearBlock } from '../lib/quota.js';
import { RESULT_LABEL, newItem, compareItems, etaLabel, requeue, summarize, nextBatch } from '../lib/queue.js';
import { newLibraryItem } from '../lib/library.js';
import { resolveInput, searchMatch, displayPath } from '../lib/slug.js';
import { fixHint } from '../lib/hints.js';
import { buildBackup, parseBackup, restorePlan, summarizeBackup } from '../lib/backup.js';
import { icon } from './icons.js';
import { nextAutoAt } from '../lib/schedule.js';

// Firefox runs the same code; a few things differ (no site favicons, wording).
const IS_FIREFOX = chrome.runtime.getURL('').startsWith('moz-extension:');
const BROWSER = IS_FIREFOX ? 'Firefox' : /\bEdg\//.test(navigator.userAgent) ? 'Edge' : 'Chrome';
const isExtUrl = (url) => /^(chrome|moz)-extension:/.test(url || '');
const GSC_ORIGIN = 'https://search.google.com/*';

const $ = (id) => document.getElementById(id);
const STALE_MS = 20000;

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}
const btn = (cls, label, onclick, { icon: ic, ...extra } = {}) => h('button', { class: `btn ${cls}`, onclick, ...extra }, ic ? icon(ic) : null, label);
const iconBtn = (name, title, onclick, extra = {}) => h('button', { class: `icon-btn ${extra.cls || ''}`, title, 'aria-label': title, onclick, disabled: extra.disabled }, icon(name));

// ------------------------------------------------------------ state

const st = {
  ui: { pk: null, tab: 'queue' },
  settings: null, projects: {}, library: {}, queue: {}, quota: emptyQuotaState(),
  history: [], attention: {}, run: null, sched: {}, gsc: null,
  filter: 'all', libFilter: 'all', search: '', picked: new Set(), libLimit: 150, open: new Set(), prevTab: 'queue',
  qsearch: '', qselect: false, qpicked: new Set(), flash: new Set(), libOpen: new Set(), groupLimit: {},
  actFilter: 'all', actSearch: '', all: {},
};

async function load() {
  st.ui = { ...st.ui, ...(await S.get('ui', {})) };
  if (!st.uiRestored) { st.uiRestored = true; st.filter = st.ui.filter || 'all'; st.libFilter = st.ui.libFilter || 'all'; }
  if (st.ui.tab === 'settings' && !st.settingsOpened) st.ui.tab = 'queue'; // always open on the main screen
  st.settings = await S.getSettings();
  st.projects = await S.get(S.K.projects, {});
  if (!st.projects[st.ui.pk]) st.ui.pk = Object.keys(st.projects)[0] || null;
  const pk = st.ui.pk;
  const project = st.projects[pk];
  st.library = pk ? await S.get(S.K.library(pk), {}) : {};
  st.queue = pk ? await S.get(S.K.queue(pk), {}) : {};
  st.quota = project ? await S.get(S.K.quota(S.quotaScopeKey(st.settings, project, pk)), emptyQuotaState()) : emptyQuotaState();
  st.all = {};
  for (const [k, x] of Object.entries(st.projects)) {
    const q = k === pk ? st.queue : await S.get(S.K.queue(k), {});
    const cfg = S.quotaConfig(st.settings, x);
    const qs = k === pk ? st.quota : await S.get(S.K.quota(S.quotaScopeKey(st.settings, x, k)), emptyQuotaState());
    const u = quotaUsage(qs, cfg, Date.now());
    const items = Object.values(q);
    const eligible = nextBatch(items, Infinity).length;
    st.all[k] = { u, waiting: items.filter((i) => ['queued', 'retry'].includes(i.status)).length, needs: items.filter((i) => i.status === 'needs').length, ready: Math.min(u.remaining, eligible) };
  }
  st.history = await S.get(S.K.history, []);
  st.attention = await S.get(S.K.attention, {});
  st.run = await S.get(S.K.run, null);
  st.sched = await S.get(S.K.scheduler, {});
  st.backupMeta = await S.get(S.K.backupMeta, {});
}

const saveUi = () => S.set('ui', { pk: st.ui.pk, tab: st.ui.tab, filter: st.filter, libFilter: st.libFilter });
const pkOf = (g) => S.projectKey(g.authuser, g.propertyId);

async function detectGsc() {
  try {
    let [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    // Opened as a page (not a side panel): look at the most recently used Search Console tab instead.
    if (!tab?.url || isExtUrl(tab.url)) {
      const all = await chrome.tabs.query({ url: 'https://search.google.com/*' });
      tab = all.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0] || tab;
    }
    const g = tab?.url ? parseGscLocation(tab.url) : null;
    st.gsc = g?.propertyId ? g : null;
  } catch { st.gsc = null; }
}

// ------------------------------------------------------------ helpers

function until(ts) {
  const ms = ts - Date.now();
  if (ms <= 0) return 'now';
  const m = Math.round(ms / 60000);
  if (m < 60) return `in ${Math.max(1, m)} min`;
  const hrs = Math.floor(m / 60);
  if (hrs < 24) return `in ${hrs}h ${m % 60}m`;
  return `in ${Math.round(hrs / 24)} days`;
}
const cfgOf = (project) => S.quotaConfig(st.settings, project);
// The limit counts the last 24 hours unless it resets at a fixed time each day.
const usedWindow = (cfg) => (cfg.resetMode === 'rolling' ? 'requests used in the last 24 h' : 'requests used today');
const ago = (ts) => {
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  if (m < 1440) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
};
const plural = (n, w) => `${n} ${n === 1 ? w : w.endsWith('y') ? w.slice(0, -1) + 'ies' : w + 's'}`;
const proj = () => st.projects[st.ui.pk];
const isRunning = () => {
  const r = st.run;
  return r?.status === 'running' && Date.now() - (r.heartbeatAt || 0) < STALE_MS;
};
const isInterrupted = () => st.run?.status === 'interrupted' || (st.run?.status === 'running' && !isRunning());
const propType = (id) => (id.startsWith('sc-domain:') ? 'Domain property' : 'URL-prefix property');
const multiAccount = () => new Set(Object.values(st.projects).map((p) => p.authuser || 0)).size > 1;

async function ask(msg) {
  try { return await chrome.runtime.sendMessage(msg); } catch (e) { return { ok: false, error: e.message }; }
}

const mutateQueue = (fn) => S.update(S.K.queue(st.ui.pk), (q) => { fn(q); return q; }, {});

function baseHost(p) {
  if (p.host) return p.host;
  return p.propertyId.startsWith('sc-domain:') ? `https://${p.propertyId.slice(10)}` : p.propertyId.replace(/\/$/, '');
}
const hostOf = (p) => { try { return new URL(baseHost(p)).host; } catch { return ''; } };

function favicon(propertyId, cls = '') {
  const label = propertyLabel(propertyId);
  const box = h('span', { class: `fav ${cls}`, 'aria-hidden': 'true' }, label.replace(/^www\./, '')[0] || '?');
  if (IS_FIREFOX) return box; // Firefox has no favicon service for extensions: the letter stays.
  try {
    const host = propertyId.startsWith('sc-domain:') ? `https://${propertyId.slice(10)}` : new URL(propertyId).origin;
    const img = h('img', { alt: '', src: chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(host)}&size=32`) });
    img.addEventListener('load', () => { if (img.naturalWidth > 0) box.replaceChildren(img); });
  } catch { /* letter stays */ }
  return box;
}

// ------------------------------------------------------------ snackbar + dialogs

let snackTimer;
function snack(message, { action, onAction, actions = [], kind = 'ok', ms = 6000 } = {}) {
  const el = $('snack');
  el.className = `snackbar ${kind}`;
  const acts = action ? [[action, onAction], ...actions] : actions;
  el.replaceChildren(h('span', { class: 'grow' }, message),
    ...acts.map(([label, fn]) => btn('ghost', label, () => { hide(); fn?.(); })));
  const hide = () => el.classList.remove('show');
  el.classList.toggle('above', !!document.querySelector('.actionbar'));
  requestAnimationFrame(() => el.classList.add('show'));
  clearTimeout(snackTimer);
  snackTimer = setTimeout(hide, ms);
}

function openDialog(...children) {
  const dlg = $('dlg');
  dlg.onclose = null;
  dlg.replaceChildren(...children.flat().filter(Boolean));
  const title = dlg.querySelector('h3');
  if (title) { title.id = 'dlgTitle'; dlg.setAttribute('aria-labelledby', 'dlgTitle'); }
  if (!dlg.open) dlg.showModal();
  return dlg;
}

/** Promise-based confirm in the panel's own style (no native confirm()). */
function confirmDialog({ title, body, ok = 'OK', danger = false }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; if (dlg.open) dlg.close(); resolve(v); };
    const dlg = openDialog(
      h('h3', {}, title),
      h('div', { class: 'body' }, ...[].concat(body).map((b) => (typeof b === 'string' ? h('p', {}, b) : b))),
      h('div', { class: 'acts' }, btn('ghost', 'Cancel', () => finish(false)), btn(`primary ${danger ? 'danger' : ''}`, ok, () => finish(true))));
    dlg.onclose = () => finish(false);
  });
}

const STOP_NOTE = {
  quota: 'Stopped at your daily limit.',
  quota_hit: 'Search Console said "Quota exceeded".',
  quota_silent: 'Search Console stopped answering after requests.',
  no_answer: "Search Console didn't confirm the last 2 requests. Stopped for now; they'll be looked up again.",
  signed_out: 'Stopped: signed out of Google.',
  captcha: 'Stopped: Google showed a CAPTCHA.',
  no_access: "Stopped: this account can't open the property.",
  non_english: 'Stopped: Search Console is not in English.',
  errors: 'Stopped after several failures in a row.',
  checked: 'Looked up the status of requested URLs. No requests used.',
};

// ------------------------------------------------------------ app bar + property menu

function renderAppBar() {
  const p = proj();
  const picker = $('picker');
  picker.replaceChildren(
    p ? favicon(p.propertyId) : h('span', { class: 'fav' }, '+'),
    h('span', { class: 'names' },
      h('span', { class: 'name' }, p ? propertyLabel(p.propertyId) : 'Choose a property'),
      h('span', { class: 'eyebrow' }, p ? propType(p.propertyId) + (multiAccount() ? ` · acct ${p.authuser || 0}` : '') : 'Open one in Search Console')),
    icon('chevron'));
  $('openSettings').replaceChildren(icon(st.ui.tab === 'settings' ? 'close' : 'sliders'));
  $('openSettings').title = st.ui.tab === 'settings' ? 'Close settings' : 'Settings';
  $('openSettings').setAttribute('aria-label', $('openSettings').title);
  if (st.ui.tab === 'settings') { $('view').removeAttribute('role'); $('view').removeAttribute('aria-labelledby'); }
  else { $('view').setAttribute('role', 'tabpanel'); $('view').setAttribute('aria-labelledby', `tab-${st.ui.tab}`); }

  const menu = $('propMenu');
  const g = st.gsc;
  const keys = Object.keys(st.projects);
  const pick = (k) => { menu.hidePopover(); selectProject(k); };
  const unknown = g && !st.projects[pkOf(g)];
  menu.replaceChildren(...[
    h('div', { class: 'eyebrow' }, keys.length ? `Your properties · ${keys.length}` : 'No properties yet'),
    ...keys.map((k) => {
      const x = st.projects[k];
      const live = g && pkOf(g) === k;
      const a = st.all[k];
      const sub = a ? [`${a.waiting} queued · ${a.u.used}/${a.u.cap} ${cfgOf(x).resetMode === 'rolling' ? 'in 24 h' : 'today'}`, multiAccount() ? ` · acct ${x.authuser || 0}` : '', a.needs ? ' · ' : '', a.needs ? h('span', { class: 'needs-n' }, `${a.needs} need you`) : null].filter(Boolean) : [propType(x.propertyId)];
      return h('button', { class: 'menu-item', 'aria-current': k === st.ui.pk ? 'true' : null, onclick: () => pick(k) },
        favicon(x.propertyId, 'sm'),
        h('span', { class: 'names' }, h('div', { class: 't' }, propertyLabel(x.propertyId)),
          h('div', { class: 'sub' }, ...sub)),
        live ? h('span', { class: 'live-dot', role: 'img', title: 'Open in the Search Console tab', 'aria-label': 'Open in the Search Console tab' }) : null);
    }),
    readyKeys().length > 1 ? h('button', { class: 'menu-item', onclick: () => { menu.hidePopover(); submitAll(); } },
      h('span', { class: 'names' }, h('div', { class: 't' }, `Submit all ready properties · ${readyKeys().length}`), h('div', { class: 'sub' }, 'One after another, each within its own limit'))) : null,
    unknown ? h('hr') : null,
    unknown ? h('button', { class: 'menu-item', onclick: () => { menu.hidePopover(); addCurrentProperty(); } },
      h('span', { class: 'fav sm' }, '+'), h('span', { class: 'names' }, h('div', { class: 't' }, `Add ${propertyLabel(g.propertyId)}`), h('div', { class: 'sub' }, 'Open in Search Console now'))) : null,
    p ? h('hr') : null,
    p ? h('button', { class: 'menu-item', onclick: () => { menu.hidePopover(); chrome.tabs.create({ url: gscLinks.overview(p.propertyId, p.authuser) }); } },
      h('span', { class: 'names' }, h('div', { class: 't' }, 'Open in Search Console')), icon('external')) : null,
  ].filter(Boolean));
}

const readyKeys = () => Object.keys(st.projects).filter((k) => st.all[k]?.ready > 0 && !st.attention[k]);

async function submitAll() {
  const keys = readyKeys();
  const total = keys.reduce((n, k) => n + st.all[k].ready, 0);
  const ok = await confirmDialog({
    title: `Request indexing for ${plural(total, 'URL')}?`,
    body: [
      'Runs each property in turn, using only the requests it has left today. Pages already on Google are skipped and don\'t count.',
      h('ul', { class: 'url-list plain' }, ...keys.map((k) => h('li', {}, h('span', {}, `${propertyLabel(st.projects[k].propertyId)}: ${plural(st.all[k].ready, 'URL')}`)))),
      'Runs in a background tab. Leave it open; you can keep browsing.',
    ],
    ok: 'Request indexing',
  });
  if (!ok) return;
  const r = await ask({ type: 'run:all' });
  if (!r?.ok) snack(r?.error || 'Could not start', { kind: 'bad' });
  render();
}

$('propMenu').addEventListener('beforetoggle', (e) => {
  if (e.newState !== 'open') return;
  const r = $('picker').getBoundingClientRect();
  Object.assign($('propMenu').style, { top: `${r.bottom + 6}px`, left: `${Math.max(8, r.left)}px` });
});

// ------------------------------------------------------------ notices (ruled, labelled, no icons)

function notice(kind, label, body, actions = []) {
  return h('div', { class: `notice ${kind}`, role: kind === 'error' ? 'alert' : null },
    h('div', { class: 'eyebrow' }, label), h('div', {}, body),
    actions.length ? h('div', { class: 'acts' }, ...actions) : null);
}

function renderBanners() {
  const box = $('banners');
  box.replaceChildren();
  if (st.ui.tab === 'settings') return;
  // Firefox lets people take back site access after install; without it nothing can run.
  if (st.gscAccess === false) {
    box.append(notice('error', 'Allow Search Console', `SubmitURL needs access to search.google.com to request indexing. ${BROWSER} will ask you once.`,
      [btn('sm', 'Allow access', async () => {
        try { st.gscAccess = await chrome.permissions.request({ origins: [GSC_ORIGIN] }); } catch { /* ignore */ }
        render(true);
      })]));
  }
  const g = st.gsc;
  const p = proj();
  const a = st.attention[st.ui.pk];
  if (a) {
    box.append(notice('error', 'Needs you', a.message, [
      p ? btn('sm', 'Open Search Console', () => chrome.tabs.create({ url: gscLinks.overview(p.propertyId, p.authuser) })) : null,
      btn('ghost sm', 'Dismiss', () => S.setAttention(st.ui.pk, null))].filter(Boolean)));
  }
  if (g && st.projects[pkOf(g)] && pkOf(g) !== st.ui.pk) {
    box.append(notice('info', 'Search Console', `The open tab shows ${propertyLabel(g.propertyId)}.`, [btn('sm', 'Switch to it', () => selectProject(pkOf(g)))]));
  }
  if (g && !st.projects[pkOf(g)] && p) {
    box.append(notice('info', 'New property', `${propertyLabel(g.propertyId)} is open in Search Console but not added here.`, [btn('sm', 'Add it', addCurrentProperty)]));
  }
  if (p?.pendingUpdates?.length) {
    const n = p.pendingUpdates.length;
    box.append(notice('warn', 'Changed pages', `${plural(n, 'page')} changed in your sitemap after Google indexed ${n === 1 ? 'it' : 'them'}. Request indexing again?`,
      [btn('sm', 'Add to queue', () => requestAgain(p.pendingUpdates)), btn('ghost sm', 'Not now', dismissUpdates)]));
  }
  if (p?.lastmodUnreliable) {
    box.append(notice('info', 'Sitemap', 'This sitemap marks almost every page as changed on every build, so changed-page detection is off for it.'));
  }
  const stoppedAt = st.run?.heartbeatAt || st.run?.startedAt || 0;
  if (isInterrupted() && !st.run.dismissed && Date.now() - stoppedAt < 24 * 3600e3) {
    box.append(notice('warn', 'Run stopped early', `A run stopped ${ago(stoppedAt)} because ${BROWSER} or the extension closed. The rest stays queued, and URLs already clicked are never requested twice.`,
      [btn('ghost sm', 'Dismiss', () => S.update(S.K.run, (r) => (r ? { ...r, dismissed: true } : r), null))]));
  }
}

async function requestAgain(urls) {
  await mutateQueue((q) => { for (const u of urls) if (q[u]) q[u] = requeue({ ...q[u], note: 'Updated page' }); });
  await S.update(S.K.projects, (all) => { all[st.ui.pk].pendingUpdates = []; return all; }, {});
  snack(`${plural(urls.length, 'page')} added back to the queue`);
}
const dismissUpdates = () => S.update(S.K.projects, (all) => { all[st.ui.pk].pendingUpdates = []; return all; }, {});

// ------------------------------------------------------------ add bar (built once, so typing is never interrupted)

const addTa = h('textarea', { rows: 1, spellcheck: false, 'aria-label': 'Add URLs or slugs to the queue' });
const addGo = btn('primary sm', 'Add', () => submitAdd(), { hidden: true });
const addHint = h('p', { class: 'addhint', id: 'addHint', 'aria-live': 'polite' });
addTa.setAttribute('aria-describedby', 'addHint');
const addWrap = h('div', { class: 'addwrap' },
  h('div', { class: 'eyebrow' }, 'Add to queue'),
  h('div', { class: 'addbar' }, addTa, addGo), addHint);

function grow() {
  addTa.style.height = '40px';
  addTa.style.height = `${Math.min(160, addTa.scrollHeight)}px`;
  addGo.hidden = !addTa.value.trim();
}
addTa.addEventListener('input', () => { grow(); setAddHint(); });
addTa.addEventListener('focus', () => setAddHint());
addTa.addEventListener('blur', () => { if (!addHint.classList.contains('err')) setAddHint(); });
document.addEventListener('keydown', (e) => {
  // "/" jumps to the add field from anywhere that isn't a text field.
  if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
  const t = e.target;
  if (t.closest?.('input,textarea,select,[contenteditable],dialog') || !addTa.isConnected) return;
  e.preventDefault();
  addTa.focus();
});
addTa.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submitAdd(); }
  if (e.key === 'Escape') { addTa.value = ''; grow(); addTa.blur(); }
});

function setAddHint(error = null) {
  const p = proj();
  addHint.classList.toggle('err', !!error);
  addTa.setAttribute('aria-invalid', String(!!error));
  if (!p) return;
  const lines = addTa.value.split('\n').filter((l) => l.trim()).length;
  const focused = document.activeElement === addTa;
  addHint.textContent = error || (lines > 1
    ? `${lines} lines. Enter adds them all. Shift+Enter for a new line.`
    : focused ? `Full URLs or slugs like /pricing (on ${hostOf(p)}), one per line. Enter adds.`
      : 'URLs or slugs, one per line. Press / to jump here.');
}

async function submitAdd() {
  const p = proj();
  if (!p || !addTa.value.trim()) return;
  const r = resolveInput(addTa.value, baseHost(p), p.propertyId);
  if (!r.urls.length) {
    return setAddHint(r.outside.length ? `${r.outside.length === 1 ? 'That URL is' : 'Those URLs are'} outside ${propertyLabel(p.propertyId)}.` : "That doesn't look like a URL or a slug.");
  }
  // URLs already waiting in the queue aren't "added" again, so don't count them.
  const already = r.urls.filter((u) => st.queue[u] && ['queued', 'retry', 'working'].includes(st.queue[u].status)).length;
  const created = await addToQueue(r.urls, 'normal', 'manual');
  addTa.value = ''; grow(); setAddHint();
  const skipped = [already ? `${already} already queued` : '', r.outside.length ? `${r.outside.length} outside this property skipped` : '', r.invalid.length ? `${r.invalid.length} not understood` : ''].filter(Boolean).join(', ');
  const added = r.urls.length - already;
  if (st.filter !== 'all' && st.filter !== 'queued') { st.filter = 'all'; saveUi(); }
  st.qsearch = '';
  if (st.ui.tab !== 'queue') { st.ui.tab = 'queue'; saveUi(); }
  flashRows(r.urls);
  const other = skipped.replace(/^\d+ already queued(, )?/, '');
  snack(added ? `Added ${plural(added, 'URL')}${skipped ? ` (${skipped})` : ''}` : `Already in the queue${other ? ` (${other})` : ''}`, { actions: [
    ['Send first', () => mutateQueue((q) => { for (const u of r.urls) if (q[u] && ['queued', 'retry'].includes(q[u].status)) q[u].pinned = true; })],
    created.length ? ['Undo', () => mutateQueue((q) => { for (const u of created) if (q[u]?.status === 'queued') delete q[u]; })] : null,
  ].filter(Boolean) });
}

/** Briefly mark rows that were just added, and bring the first into view. */
function flashRows(urls) {
  st.flash = new Set(urls);
  st.flashScroll = true;
  clearTimeout(st.flashTimer);
  st.flashTimer = setTimeout(() => { st.flash.clear(); render(false); }, 2600);
}

/** @returns {string[]} URLs that were not in the queue before (for Undo) */
async function addToQueue(urls, priority, source) {
  const now = Date.now();
  const created = [];
  await S.update(S.K.library(st.ui.pk), (lib) => { for (const u of urls) if (!lib[u]) lib[u] = newLibraryItem(u, { source: 'manual' }, now); return lib; }, {});
  await mutateQueue((q) => {
    urls.forEach((u, i) => {
      if (q[u] && !['queued', 'retry'].includes(q[u].status)) q[u] = requeue(q[u]);
      else if (!q[u]) { q[u] = newItem(u, { priority, source }, now + i); created.push(u); }
      // Pasted by hand: request it even if Google has it, whatever queued it first.
      if (q[u] && source === 'manual' && q[u].source !== 'manual') q[u].forceRequest = true;
      if (q[u] && priority === 'high') { q[u].priority = 'high'; q[u].userPriority = true; }
    });
  });
  return created;
}

// ------------------------------------------------------------ top: add bar + today card

const todayBox = h('section', { class: 'today' });

function renderTop() {
  const top = $('top');
  const p = proj();
  const settings = st.ui.tab === 'settings';
  $('tabs').hidden = settings || !p;
  if (settings) return top.replaceChildren();
  if (!p) return top.replaceChildren(onboarding());
  if (!top.contains(addWrap)) top.replaceChildren(addWrap, todayBox);
  addTa.placeholder = 'Paste URLs, or a slug like /pricing';
  if (!addHint.classList.contains('err')) setAddHint();
  renderToday();
}

function onboarding() {
  const g = st.gsc;
  return h('section', { class: 'onboard' },
    h('div', { class: 'eyebrow' }, 'Get started'),
    h('h2', {}, 'Request indexing on autopilot.'),
    h('ol', {}, h('li', {}, 'Open Search Console in this browser.'), h('li', {}, 'Pick a property there.'), h('li', {}, 'Add it here. Its sitemap is found for you.')),
    g ? h('div', { class: 'found' }, favicon(g.propertyId), h('div', { class: 'grow' }, h('div', { class: 'ellipsis', style: 'font-weight:600' }, propertyLabel(g.propertyId)), h('div', { class: 'eyebrow' }, propType(g.propertyId))),
      btn('primary', 'Add property', addCurrentProperty))
      : h('div', {}, btn('primary', 'Open Search Console', () => chrome.tabs.create({ url: 'https://search.google.com/search-console' }))));
}

function queueNumbers() {
  const p = proj();
  const cfg = S.quotaConfig(st.settings, p);
  const u = quotaUsage(st.quota, cfg, Date.now());
  const items = Object.values(st.queue);
  const eligible = nextBatch(items, Infinity);
  return { cfg, u, items, eligible, nextN: Math.min(u.remaining, eligible.length) };
}

/** The daily limit as slots: one per request. Falls back to a bar for big limits. */
function meter(used, cap, { blocked = false } = {}) {
  if (cap > 0 && cap <= 30) {
    return h('div', { class: `slots ${blocked ? 'blocked' : ''}`, style: `--n:${cap}`, role: 'img', 'aria-label': `${used} of ${cap} requests used` },
      ...Array.from({ length: cap }, (_, i) => h('i', { class: i < used ? 'on' : '' })));
  }
  return h('div', { class: `bar ${blocked ? 'blocked' : ''}` }, h('i', { style: `width:${blocked ? 100 : Math.min(100, (used / Math.max(1, cap)) * 100)}%` }));
}

function renderToday() {
  const p = proj();
  const { cfg, u, eligible, nextN } = queueNumbers();
  const running = isRunning() && st.run.kind === 'project' && st.run.pk === st.ui.pk;
  const otherRunning = isRunning() && !running;
  const kids = [];
  const auto = st.settings.schedule.enabled && p.autoRunOn;
  const nextAuto = () => nextAutoAt(st.settings, p, st.sched);

  if (running) {
    const r = st.run;
    const checking = r.checkOnly || r.checking;
    kids.push(h('div', { class: 'today-head' }, h('span', { class: 'eyebrow', style: 'color:var(--iris)' }, r.dryRun ? 'Previewing · nothing is submitted' : checking ? 'Checking status · no requests used' : 'Requesting indexing'),
      h('span', { class: 'eyebrow' }, checking ? `${(r.tally?.recheck || 0)} checked` : `${r.done || 0} done`)));
    kids.push(h('div', { class: 'bar run', role: 'progressbar', 'aria-label': 'Run in progress', 'aria-valuetext': `${r.done || 0} URLs done` }, h('i')));
    kids.push(h('div', { 'aria-live': 'polite' }, h('div', { class: 'running-path' }, r.current ? displayPath(r.current, hostOf(p)) : 'Starting…'),
      h('div', { class: 'small muted' }, r.stage || 'Opening Search Console'),
      h('div', { class: 'small muted' }, `Works in a background ${st.settings.run.mode === 'window' ? 'window' : 'tab'}. Leave it open; you can keep browsing.`)));
    kids.push(h('div', { class: 'actions' }, btn('', 'Stop', () => ask({ type: 'spike:stop' }))));
    return todayBox.replaceChildren(...kids);
  }

  kids.push(h('div', { class: 'today-head' }, h('span', { class: 'eyebrow' }, cfg.resetMode === 'rolling' ? 'Last 24 hours' : 'Today'),
    h('button', { class: 'linkish small', onclick: openSettings, title: auto ? `Every day at ${st.settings.schedule.time}. Change in settings` : 'Change in settings', 'aria-label': `Automatic runs ${auto ? `on, next ${until(nextAuto())}` : 'off'}. Open settings` }, auto ? `Auto-run ${until(nextAuto())}` : 'Auto-run off')));
  kids.push(h('div', { class: 'count' },
    h('span', { class: 'big' }, String(u.used), h('span', {}, `/${u.cap}`)),
    h('span', { class: 'lbl' }, `${usedWindow(cfg)}${u.blocked ? ' · paused by Google' : u.remaining ? ` · ${u.remaining} left` : ''} · `,
      h('button', { class: 'linkish', onclick: explainLimit }, 'What counts?'))));
  kids.push(meter(u.used, u.cap, { blocked: u.blocked }));

  const facts = [];
  if (u.blocked) {
    facts.push(h('span', { class: 'hot' }, `Search Console said "Quota exceeded". Trying again ${until(u.blockedUntil)}.`));
    facts.push(h('span', {}, 'If you can still request indexing by hand, ', h('button', { class: 'linkish', onclick: tryNow }, 'try now'), '.'));
  }
  else if (u.resetsAt && u.used) facts.push(u.remaining ? `Oldest request frees up ${until(u.resetsAt)}.` : `Limit used. Next request frees up ${until(u.resetsAt)}.`);
  if (u.observedCap && u.observedCap !== cfg.dailyCap) facts.push(`Google stopped you at ${u.observedCap} before. A limit of ${u.observedCap} may suit this property.`);
  if (otherRunning) facts.push(`Another property is running (${propertyLabel(st.projects[st.run.pk]?.propertyId || '')}).`);
  else if (!eligible.length && Object.keys(st.queue).length) facts.push('Nothing waiting. Add URLs above or pick pages from your sitemap.');
  if (facts.length) kids.push(h('div', { class: 'facts' }, ...facts.map((f) => h('div', {}, f))));

  kids.push(h('div', { class: 'actions' },
    btn('primary', nextN ? `Submit ${plural(nextN, 'URL')}` : !eligible.length ? 'Nothing to submit' : u.blocked ? 'Paused by Search Console' : 'No requests left today', confirmSubmit, { disabled: !nextN || otherRunning }),
    btn('', eligible.length ? `Preview ${Math.min(3, eligible.length)}` : 'Preview', startPreview, { disabled: !eligible.length || otherRunning, title: `Look up the next ${Math.min(3, eligible.length) || 3} URLs in Search Console without requesting indexing` })));

  const lr = st.run;
  if (lr && lr.kind === 'project' && lr.pk === st.ui.pk && ['done', 'stopped', 'error'].includes(lr.status) && lr.result) {
    const t = lr.result.tally || {};
    const short = { submitted: 'requested', already_indexed: 'already on Google', dry_run: 'looked up', recheck: 'status checked', nowIndexed: 'now on Google' };
    const parts = Object.entries(t).map(([k, n]) => `${n} ${short[k] || (RESULT_LABEL[k] || k).toLowerCase()}`);
    const why = lr.status === 'stopped' ? 'You stopped it.'
      : lr.status === 'error' ? `It failed: ${lr.result.message || 'unknown error'}.`
      : STOP_NOTE[lr.result.stopReason] || '';
    const bad = lr.status === 'error' || ['quota_hit', 'quota_silent', 'no_answer', 'signed_out', 'captcha', 'no_access', 'non_english', 'errors'].includes(lr.result.stopReason);
    kids.push(h('div', { class: 'lastrun' }, `${lr.dryRun ? 'Last preview' : 'Last run'} ${ago(lr.startedAt)}: ${parts.join(', ') || 'nothing to do'}. `,
      why ? h('span', { class: bad ? 'hot' : '', style: bad ? 'color:var(--coral)' : '' }, `${why} `) : null,
      h('button', { class: 'linkish', onclick: () => setTab('activity') }, 'See activity')));
    // A preview's findings belong right here, not three taps away.
    if (lr.dryRun && Date.now() - lr.startedAt < 6 * 3600e3) {
      const found = st.history.filter((e) => e.pk === st.ui.pk && e.dryRun && e.at >= lr.startedAt).sort((a, b) => a.at - b.at);
      if (found.length) {
        kids.push(h('ul', { class: 'preview-list', 'aria-label': 'Preview results' }, ...found.map((e) => {
          const would = e.message.replace(/^Dry run: a real run would /, '');
          const skip = /^skip/.test(would);
          return h('li', {}, h('span', { class: 'path', title: e.url }, displayPath(e.url, hostOf(p))),
            h('span', { class: 'li-meta' }, h('span', { class: `st ${e.kind !== 'dry_run' ? kindClass(e.kind) : skip ? 'k-indexed' : 'k-queued'}` }, e.kind !== 'dry_run' ? (RESULT_LABEL[e.kind] || e.kind) : skip ? 'Would skip' : /^request/.test(would) ? 'Would request' : 'Would stop'),
              e.reason ? h('span', { class: 'why' }, e.reason) : null));
        })));
      }
    }
  }
  todayBox.replaceChildren(...kids);
}

// The user knows better than our guess: lift the pause Search Console's
// "Quota exceeded" set, so the next Submit or automatic run tries again.
async function tryNow() {
  const p = proj();
  if (!p) return;
  const key = S.K.quota(S.quotaScopeKey(st.settings, p, st.ui.pk));
  await S.update(key, (q) => clearBlock(q), emptyQuotaState());
  snack('Pause lifted. The next run will try again.');
}

function explainLimit() {
  const p = proj();
  const cfg = S.quotaConfig(st.settings, p);
  const dlg = openDialog(
    h('h3', {}, 'What counts against the limit'),
    h('div', { class: 'body' },
      h('p', {}, `Only a click on Request indexing uses one of the ${cfg.dailyCap} requests a day for ${propertyLabel(p.propertyId)}.`),
      h('ul', { class: 'plain-list' },
        h('li', {}, h('b', {}, 'Counts: '), 'a request that goes through, and requests you make by hand in Search Console the same day (Google counts those too).'),
        h('li', {}, h('b', {}, 'Free: '), 'pages already on Google (skipped), Preview, status checks of requested URLs, and sitemap checks.'),
        h('li', {}, h('b', {}, 'Resets: '), st.settings.quota.resetMode === 'fixed' ? `daily at ${st.settings.quota.resetHour}:00 Pacific.` : '24 hours after each request.')),
      h('p', { class: 'small muted' }, 'Google doesn\'t publish the limit. If it stops you earlier, the panel shows where it stopped.')),
    h('div', { class: 'acts' }, btn('primary', 'Got it', () => dlg.close())));
}

async function confirmSubmit() {
  const p = proj();
  const { u, eligible, nextN } = queueNumbers();
  if (!nextN) return;
  const list = eligible.slice(0, nextN);
  const ok = await confirmDialog({
    title: `Request indexing for ${plural(nextN, 'URL')}?`,
    body: [
      `Uses up to ${nextN} of the ${u.remaining} requests left today for ${propertyLabel(p.propertyId)}. Pages already on Google are skipped and don't count.`,
      h('ul', { class: 'url-list' }, ...list.map((i) => h('li', { title: i.url }, h('span', {}, displayPath(i.url, hostOf(p)))))),
      'Runs in a background tab. You can keep working.',
    ],
    ok: 'Request indexing',
  });
  if (!ok) return;
  const r = await ask({ type: 'run:project', pk: st.ui.pk, dryRun: false });
  if (!r?.ok) snack(r?.error || 'Could not start', { kind: 'bad' });
  render();
}

async function startPreview() {
  const r = await ask({ type: 'run:project', pk: st.ui.pk, dryRun: true });
  const n = Math.min(3, queueNumbers().eligible.length);
  snack(r?.ok ? `Previewing the next ${plural(n, 'URL')}. Nothing is submitted.` : (r?.error || 'Could not start'), { kind: r?.ok ? 'ok' : 'bad' });
  render();
}

// ------------------------------------------------------------ tabs

function setTab(t) {
  if (t === 'settings' && st.ui.tab !== 'settings') st.prevTab = st.ui.tab;
  (st.scroll ||= {})[st.ui.tab] = window.scrollY;
  st.ui.tab = t;
  saveUi();
  render(false);
  // Coming back to a tab puts you where you were (expanded rows are kept too).
  window.scrollTo(0, t === 'settings' ? 0 : Math.min(st.scroll[t] || 0, document.documentElement.scrollHeight));
}
function openSettings() { st.settingsOpened = true; setTab('settings'); }

function renderTabs() {
  for (const b of $('tabs').children) {
    const on = b.dataset.tab === st.ui.tab;
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1; // roving focus: arrow keys move between tabs
  }
}
$('tabs').addEventListener('keydown', (e) => {
  const tabs = [...$('tabs').children];
  const i = tabs.indexOf(document.activeElement);
  if (i < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  e.preventDefault();
  const j = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  setTab(tabs[j].dataset.tab);
  tabs[j].focus();
});

function renderView() {
  const view = $('view');
  view.replaceChildren();
  if (st.ui.tab === 'settings') return viewSettings(view);
  if (!proj()) return;
  ({ queue: viewQueue, library: viewLibrary, activity: viewActivity })[st.ui.tab]?.(view);
}

// ---------------- Queue

const ST_LABEL = { queued: 'Queued', working: 'Working', retry: 'Retry later', requested: 'Requested', indexed: 'On Google', needs: 'Needs you' };
const FILTERS = [
  ['all', 'All', (s) => s.total],
  ['queued', 'Queued', (s) => s.queued + s.retry + s.working],
  ['requested', 'Requested', (s) => s.requested],
  ['indexed', 'On Google', (s) => s.indexed],
  ['needs', 'Needs you', (s) => s.needs],
];

/** Snapshot some queue entries so a bulk change can be undone. */
async function undoable(urls, fn, message) {
  const before = Object.fromEntries(urls.map((u) => [u, st.queue[u] ? { ...st.queue[u] } : undefined]));
  await mutateQueue((q) => fn(q));
  snack(message, { action: 'Undo', onAction: () => mutateQueue((q) => { for (const [u, v] of Object.entries(before)) { if (v) q[u] = v; else delete q[u]; } }) });
}

function firstImport(view) {
  const p = proj();
  const pages = Object.values(st.library).filter((i) => i.inSitemap !== false);
  if (!pages.length) {
    const finding = !p.sitemaps?.length;
    view.append(h('div', { class: 'empty' }, h('b', {}, 'Nothing queued yet.'),
      h('span', {}, finding ? 'Paste a URL or slug above. Your sitemap can also be found for you.' : 'Paste a URL or slug above, or pick pages from your sitemap.'),
      finding ? btn('', 'Find sitemap', findSitemap) : btn('', 'Open pages', () => setTab('library'))));
    return;
  }
  const onGoogle = pages.filter((i) => i.google?.indexed).length;
  const todo = pages.filter((i) => !i.google?.indexed).map((i) => i.url);
  view.append(h('section', { class: 'first-import' },
    h('div', { class: 'eyebrow' }, 'Your sitemap is in'),
    h('p', { class: 'lead' }, `${plural(pages.length, 'page')} found${onGoogle ? `, ${onGoogle} already on Google` : ''}.`),
    h('p', { class: 'small muted' }, `Queue them all and they go out ${S.quotaConfig(st.settings, p).dailyCap} a day. Pages Google already has are skipped and don't use a request.`),
    h('div', { class: 'actions' },
      btn('primary', `Queue ${plural(todo.length, 'page')}`, async () => {
        const created = await addToQueue(todo, 'normal', 'library');
        snack(`Queued ${plural(created.length, 'page')}`, { action: 'Undo', onAction: () => mutateQueue((q) => { for (const u of created) if (q[u]?.status === 'queued') delete q[u]; }) });
      }, { disabled: !todo.length }),
      btn('', 'Pick pages', () => setTab('library')))));
}

function viewQueue(view) {
  const { cfg, u, items } = queueNumbers();
  items.sort(compareItems);
  const sum = summarize(items);

  if (!items.length) return firstImport(view);

  // Search and select only earn their space once the list is long.
  if (items.length > 8 || st.qsearch || st.qselect) {
    const search = h('input', { placeholder: 'Search: slug, /blog/*', value: st.qsearch, spellcheck: false, 'aria-label': 'Search the queue' });
    search.addEventListener('input', () => { st.qsearch = search.value; renderQueueBody(); });
    view.append(h('div', { class: 'qtools' },
      h('div', { class: 'search' }, icon('search'), search),
      btn(`sm ${st.qselect ? 'primary' : ''}`, st.qselect ? 'Done' : 'Select', () => { st.qselect = !st.qselect; st.qpicked.clear(); render(false); }, { 'aria-pressed': String(st.qselect) })));
  }

  view.append(h('div', { class: 'chips', role: 'group', 'aria-label': 'Filter by status' }, ...FILTERS.map(([k, label, count]) =>
    h('button', { class: `chip k-${k}`, 'aria-pressed': String(st.filter === k), onclick: () => { st.filter = k; saveUi(); render(false); } },
      label, h('span', { class: 'n' }, String(count(sum)))))));
  view.append(h('div', { id: 'qBody' }), h('div', { id: 'qBar' }));
  renderQueueBody();
}

function renderQueueBody() {
  const body = $('qBody');
  if (!body) return;
  const { cfg, u, items } = queueNumbers();
  items.sort(compareItems);

  // "Up next" is what fits in today's remaining requests, numbered in send order.
  const sec = { needs: [], next: [], later: [], requested: [], indexed: [] };
  let pos = 0;
  for (const it of items) {
    if (it.status === 'needs') sec.needs.push([it, '']);
    else if (it.status === 'requested') sec.requested.push([it, '']);
    else if (it.status === 'indexed') sec.indexed.push([it, '']);
    else if (it.status === 'working') sec.next.push([it, 'now']);
    else if (it.status === 'retry' && it.nextTryAt > Date.now()) sec.later.push([it, '']);
    else {
      const eta = etaLabel(pos, cfg.dailyCap, u.used);
      if (pos < u.remaining) sec.next.push([it, String(pos + 1).padStart(2, '0')]);
      else sec.later.push([it, u.blocked && eta === 'next run' ? 'after reset' : eta]);
      pos++;
    }
  }
  const NEXT = ['next', "Up next · fits today's limit"];
  const match = (it) => searchMatch(st.qsearch, it.url);
  for (const k of Object.keys(sec)) sec[k] = sec[k].filter(([it]) => match(it));
  const want = {
    all: [['needs', 'Needs you'], NEXT, ['later', 'Later'], ['requested', 'Requested'], ['indexed', 'On Google']],
    queued: [NEXT, ['later', 'Later']],
    requested: [['requested', 'Requested']], indexed: [['indexed', 'On Google']], needs: [['needs', 'Needs you']],
  }[st.filter] || [];

  const box = h('div', { style: 'margin-top:14px' });
  let shown = 0;
  const CAP = 300;
  for (const [key, title] of want) {
    const rows = sec[key];
    if (!rows.length) continue;
    const urls = rows.map(([i]) => i.url);
    const g = h('section', { class: 'group' }, h('div', { class: `group-head k-${key}` }, h('span', { class: 'eyebrow' }, `${title} · ${rows.length}`),
      st.qselect ? btn('ghost sm', urls.every((x) => st.qpicked.has(x)) ? 'Clear' : 'Select all', () => { const all = urls.every((x) => st.qpicked.has(x)); for (const x of urls) all ? st.qpicked.delete(x) : st.qpicked.add(x); renderQueueBody(); })
        : key === 'needs' && rows.length > 1 ? btn('ghost sm', 'Retry all', () => undoable(urls, (q) => { for (const x of urls) if (q[x]) q[x] = requeue(q[x]); }, `${plural(urls.length, 'URL')} back in the queue`))
          : key === 'requested' ? btn('ghost sm', 'Check now', checkStatus, { title: 'Look up these URLs in Search Console. Uses no requests.' }) : null));
    for (const [it, mark] of rows) {
      if (shown++ >= CAP) break;
      g.append(queueRow(it, key, mark));
    }
    box.append(g);
  }
  if (!box.children.length) box.append(h('div', { class: 'empty' }, h('span', {}, st.qsearch ? 'Nothing in the queue matches.' : 'Nothing with this status.')));
  if (shown > CAP) box.append(h('p', { class: 'small muted', style: 'margin-top:10px' }, `Showing the first ${CAP}. Search to narrow it down.`));
  body.replaceChildren(box);
  renderQueueBar();
  if (st.flashScroll) { st.flashScroll = false; body.querySelector('.li.flash')?.scrollIntoView({ block: 'center' }); }
}

function renderQueueBar() {
  const bar = $('qBar');
  if (!bar) return;
  const sel = [...st.qpicked].filter((x) => st.queue[x]);
  if (!st.qselect || !sel.length) return bar.replaceChildren();
  const pend = sel.filter((x) => ['queued', 'retry'].includes(st.queue[x].status));
  const stuck = sel.filter((x) => ['needs', 'retry', 'requested', 'indexed'].includes(st.queue[x].status));
  const done = (fn, msg) => undoable(sel, fn, msg).then(() => { st.qpicked.clear(); });
  bar.replaceChildren(h('div', { class: 'actionbar multi', role: 'toolbar', 'aria-label': 'Selected URLs' },
    h('span', { class: 'grow' }, `${sel.length} selected`),
    pend.length ? btn('ghost sm', 'Send first', () => done((q) => { for (const x of pend) q[x].pinned = true; }, `${plural(pend.length, 'URL')} moved to the front`)) : null,
    pend.length ? btn('ghost sm', 'High', () => done((q) => { for (const x of pend) { q[x].priority = 'high'; q[x].userPriority = true; } }, `${plural(pend.length, 'URL')} set to high priority`)) : null,
    stuck.length ? btn('ghost sm', 'Queue again', () => done((q) => { for (const x of stuck) q[x] = requeue(q[x]); }, `${plural(stuck.length, 'URL')} back in the queue`)) : null,
    btn('sm', 'Remove', () => done((q) => { for (const x of sel) delete q[x]; }, `${plural(sel.length, 'URL')} removed`))));
}

async function checkStatus() {
  const r = await ask({ type: 'recheck:project', pk: st.ui.pk });
  snack(r?.ok ? 'Looking up requested URLs in Search Console. No requests used.' : (r?.error || 'Could not start'), { kind: r?.ok ? 'ok' : 'bad' });
  render();
}

function queueRow(it, section, mark) {
  const host = hostOf(proj());
  const open = st.open.has(it.url);
  const waiting = it.status === 'retry' && it.nextTryAt > Date.now();
  const pending = ['queued', 'retry'].includes(it.status);
  const status = {
    queued: section === 'later' ? (mark || 'later') : 'queued',
    working: 'working…',
    retry: waiting ? `retry ${until(it.nextTryAt)}` : 'retry',
    requested: `requested ${ago(it.requestedAt || it.lastAttemptAt || Date.now())}${it.lastCheckedAt ? ` · checked ${ago(it.lastCheckedAt)}` : ''}`,
    indexed: 'on Google',
    needs: 'needs you',
  }[it.status];
  const why = {
    queued: it.note || (it.source === 'sitemap' || it.source === 'library' ? 'From sitemap' : 'Added by you'),
    working: 'In Search Console now',
    retry: it.lastMessage || RESULT_LABEL[it.lastResult] || '',
    requested: it.updatedSinceRequest ? 'Page changed since' : it.lastResult === 'recheck' ? it.lastMessage : '',
    indexed: it.indexedAt ? `Found on Google ${ago(it.indexedAt)}` : it.google?.reason || '',
    needs: needsSummary(it).text,
  }[it.status];

  if (st.qselect) {
    return h('label', { class: 'li-check' },
      h('input', { type: 'checkbox', checked: st.qpicked.has(it.url), onchange: (e) => { e.target.checked ? st.qpicked.add(it.url) : st.qpicked.delete(it.url); renderQueueBar(); } }),
      h('span', { class: 'li-text' }, h('span', { class: 'path', title: it.url }, displayPath(it.url, host)),
        h('span', { class: 'li-meta' }, h('span', { class: `st k-${it.status}` }, status), why ? h('span', { class: 'why' }, why) : null)));
  }
  const row = h('div', { class: `li ${open ? 'open' : ''} ${st.flash.has(it.url) ? 'flash' : ''}` });
  row.append(h('button', { class: 'li-main', 'aria-expanded': String(open), onclick: () => { open ? st.open.delete(it.url) : st.open.add(it.url); render(false); } },
    section === 'next' ? h('span', { class: 'pos' }, mark) : null,
    h('span', { class: 'li-text' },
      h('span', { class: 'li-title' }, h('span', { class: 'path', title: it.url }, displayPath(it.url, host)),
        it.pinned && pending ? h('span', { class: 'flag first' }, 'First') : null,
        it.priority === 'high' && pending ? h('span', { class: 'flag high' }, 'High') : null,
        it.priority === 'low' && pending ? h('span', { class: 'flag' }, 'Low') : null,
        it.forceRequest && pending ? h('span', { class: 'flag' }, 'Request again') : null,
        it.requestedAgain && ['requested', 'indexed'].includes(it.status) ? h('span', { class: 'flag', title: 'It was already on Google and was requested again' }, 'Requested again') : null),
      h('span', { class: 'li-meta' }, ['needs', 'indexed'].includes(it.status) || (it.status === 'queued' && section === 'next') ? null : h('span', { class: `st k-${it.status}` }, status), why ? h('span', { class: `why ${it.status === 'needs' ? 'st-text-needs' : ''}` }, why) : null)),
    icon('chevron', 'chev')));
  if (it.status === 'needs' && !open) {
    const n = needsSummary(it);
    row.append(h('div', { class: 'li-quick' }, btn('sm', n.label, () => needsAction(it, n.act))));
  }
  if (open) row.append(queueDetail(it));
  return row;
}

// What a "Needs you" URL needs, in our words, and the one action that helps.
// Google's own status ("Discovered – currently not indexed") stays in the details.
function needsSummary(it) {
  const g = it.google?.reason;
  const r = it.lastResult;
  if (r === 'not_in_property') return { text: 'Not in this Search Console property', label: 'Remove', act: 'remove' };
  if (r === 'skipped') return { text: `Skipped: ${g || 'Google flagged this page'}. Requesting won't help until it's fixed.`, label: 'Remove', act: 'remove' };
  if (r === 'rejected') return { text: `Google rejected the request${g ? `: ${g}` : ''}`, label: 'I fixed it, retry', act: 'retry' };
  if (r === 'recheck') return { text: `Requested 2 weeks ago, still not on Google${g ? `: ${g}` : ''}`, label: 'Request again', act: 'retry' };
  if (/^Gave up/.test(it.lastMessage || '')) return { text: "Didn't go through after 3 tries", label: 'Retry', act: 'retry' };
  if (['unknown', 'timeout'].includes(r)) return { text: "Search Console didn't confirm this request", label: 'Retry', act: 'retry' };
  if (r === 'error') return { text: "Didn't go through: Search Console showed an error", label: 'Retry', act: 'retry' };
  return { text: it.lastMessage || g || RESULT_LABEL[r] || 'Needs a look', label: 'Retry', act: 'retry' };
}

async function needsAction(it, act) {
  if (act === 'remove') {
    const before = st.queue[it.url];
    await mutateQueue((q) => { delete q[it.url]; });
    return snack('Removed from the queue', { action: 'Undo', onAction: () => mutateQueue((q) => { q[it.url] = before; }) });
  }
  return undoable([it.url], (q) => { q[it.url] = requeue(q[it.url]); }, 'Back in the queue');
}

function queueDetail(it) {
  const pending = ['queued', 'retry'].includes(it.status);
  const hint = it.status === 'needs' ? fixHint(it.google?.reason, it.google?.verdict, it.lastMessage) : null;
  // Redirects, duplicates, 404s and wrong-property URLs won't change on a retry: say so.
  const retryHelps = !hint || /retry|right move|open the page/i.test(hint);
  const facts = [
    it.google?.verdict || it.google?.reason ? ['Google', [it.google.verdict, it.google.reason].filter(Boolean).join(' · ')] : null,
    it.lastResult ? ['Result', it.lastMessage || RESULT_LABEL[it.lastResult]] : null,
    it.lastAttemptAt ? ['Tried', `${ago(it.lastAttemptAt)} · ${plural(it.attempts || 0, 'attempt')}`] : null,
    it.lastCheckedAt ? ['Checked', `${ago(it.lastCheckedAt)} (status only, no request used)`] : null,
    ['Added', `${ago(it.addedAt)} · ${it.source === 'sitemap' ? 'from sitemap' : it.source === 'library' ? 'picked from sitemap' : 'by you'}`],
    ['URL', it.url],
  ].filter(Boolean);
  const edit = (fn) => mutateQueue((q) => { if (q[it.url]) fn(q[it.url], q); });
  return h('div', { class: 'li-detail' },
    hint ? h('div', { class: 'hint' }, hint) : null,
    h('dl', {}, ...facts.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
    h('div', { class: 'acts' },
      ['needs', 'retry'].includes(it.status) ? btn(retryHelps ? 'sm' : 'ghost sm', !hint ? 'Retry' : retryHelps ? 'I fixed it, retry' : 'Retry anyway', () => undoable([it.url], (q) => { q[it.url] = requeue(q[it.url]); }, 'Back in the queue')) : null,
      ['requested', 'indexed'].includes(it.status) ? btn('sm', 'Request again', () => undoable([it.url], (q) => { q[it.url] = { ...requeue(q[it.url], {}), forceRequest: true }; }, 'Back in the queue. It is requested even if it\'s on Google, and uses a request.')) : null,
      pending ? btn('sm', it.pinned ? 'Not first' : 'Send first', () => edit((x) => { x.pinned = !x.pinned; })) : null,
      pending ? btn('sm', it.priority === 'high' ? 'Normal priority' : 'High priority', () => edit((x) => { x.priority = x.priority === 'high' ? 'normal' : 'high'; x.userPriority = x.priority === 'high'; })) : null,
      btn('ghost sm', 'Copy URL', async () => { try { await navigator.clipboard.writeText(it.url); snack('URL copied'); } catch { snack('Could not copy', { kind: 'bad' }); } }),
      btn('ghost sm danger', 'Remove', async () => {
        const before = st.queue[it.url];
        await mutateQueue((q) => { delete q[it.url]; });
        st.open.delete(it.url);
        snack('Removed from the queue', { action: 'Undo', onAction: () => mutateQueue((q) => { q[it.url] = before; }) });
      })));
}

// ---------------- Sitemap (library)

function viewLibrary(view) {
  const p = proj();
  const sms = p.sitemaps || [];
  const host = hostOf(p);
  const bad = sms.filter((x) => x.status === 'error');
  // Sources are a small header: one line when all is well, the full list on demand or on error.
  const full = st.showSources || bad.length || !sms.length;
  const g = h('section', { class: 'sources' });
  if (!sms.length) {
    g.append(h('div', { class: 'empty' }, h('b', {}, 'No sitemap yet.'), h('span', {}, 'It can be found on your site, or you can paste its address.'),
      h('div', { class: 'actions' }, btn('primary', 'Find sitemap', findSitemap), btn('', 'Paste address', () => openSitemapDialog()))));
  } else {
    const total = sms.reduce((n, x) => n + (x.count || 0), 0);
    g.append(h('div', { class: 'src-line' },
      h('span', { class: 'eyebrow' }, sms.length > 1 ? `${sms.length} sitemaps` : 'Sitemap'),
      h('span', { class: 'grow small muted ellipsis' }, `${plural(total, 'URL')}${p.lastRefreshAt ? ` · checked ${ago(p.lastRefreshAt)}` : ''}`),
      bad.length ? h('span', { class: 'st bad-t' }, `${bad.length} failed`) : null,
      h('button', { class: 'icon-btn', title: 'Check sitemaps now', 'aria-label': 'Check sitemaps now', onclick: refresh, style: 'width:28px;height:28px' }, icon('refresh')),
      h('button', { class: 'linkish small', 'aria-expanded': String(!!full), onclick: () => { st.showSources = !full; render(false); } }, full ? 'Hide' : 'Manage')));
    if (full) {
      for (const s of sms) {
        const err = s.status === 'error';
        g.append(h('div', { class: 'src' },
          h('div', { class: 'grow' }, h('div', { class: 'u', title: s.url }, displayPath(s.url, host)),
            h('div', { class: 'small muted ellipsis', title: s.error || '' }, err ? s.error : [s.count != null ? plural(s.count, 'URL') : '', s.via ? `found via ${s.via}` : ''].filter(Boolean).join(' · '))),
          h('span', { class: `st ${err ? 'bad-t' : 'ok-t'}` }, err ? "Couldn't fetch" : 'OK')));
      }
      g.append(h('div', { class: 'src-foot' },
        p.lastChange ? h('span', { class: 'small muted' }, `Last change ${ago(p.lastChange.at)}: ${p.lastChange.summary}`) : null,
        btn('sm', 'Add sitemap', () => openSitemapDialog()), btn('ghost sm', 'Find again', findSitemap)));
    }
  }
  view.append(g);

  const items = Object.values(st.library);
  if (!items.length) return;

  const search = h('input', { placeholder: 'Search: slug, /blog/*, -draft', value: st.search, spellcheck: false, 'aria-label': 'Search pages' });
  const clear = h('button', { class: 'icon-btn', title: 'Clear search', 'aria-label': 'Clear search', style: 'width:32px;height:32px', onclick: () => { st.search = ''; search.value = ''; clear.hidden = true; renderLibList(); } }, icon('close'));
  clear.hidden = !st.search;
  search.addEventListener('input', () => { st.search = search.value; st.libLimit = 150; clear.hidden = !st.search; renderLibList(); });
  const n = libCounts();
  view.append(h('div', { class: 'eyebrow', style: 'margin:18px 0 8px' }, 'Pick pages to queue'));
  view.append(h('div', { class: 'search' }, icon('search'), search, clear));
  view.append(h('div', { class: 'chips', role: 'group', 'aria-label': 'Filter pages', style: 'margin-top:10px' }, ...LIB_FILTERS
    .filter(([k]) => k === 'all' || k === 'unqueued' || n[k] || st.libFilter === k)
    .map(([k, l]) => h('button', { class: 'chip', 'aria-pressed': String(st.libFilter === k), onclick: () => { st.libFilter = k; st.libLimit = 150; saveUi(); render(false); } }, l, h('span', { class: 'n' }, String(n[k]))))));
  view.append(h('div', { id: 'libList', style: 'margin-top:14px' }), h('div', { id: 'libBar' }));
  renderLibList();
}

const LIB_FILTERS = [['all', 'All'], ['unqueued', 'Not queued'], ['offgoogle', 'Not on Google'], ['unchecked', 'Unchecked'], ['new', 'New'], ['updated', 'Changed'], ['gone', 'Not in sitemap']];

function libTest() {
  const since = Date.now() - 7 * 86400e3;
  const upd = new Set(proj().pendingUpdates || []);
  const onGoogle = (i) => i.google?.indexed || st.queue[i.url]?.status === 'indexed';
  return {
    all: () => true,
    new: (i) => i.addedAt > since && i.source === 'sitemap',
    updated: (i) => upd.has(i.url) || st.queue[i.url]?.updatedSinceRequest,
    gone: (i) => i.inSitemap === false && i.source === 'sitemap',
    unqueued: (i) => !st.queue[i.url],
    offgoogle: (i) => !!i.google && !onGoogle(i),
    unchecked: (i) => !i.google && !st.queue[i.url]?.google,
  };
}

function libCounts() {
  const t = libTest();
  const items = Object.values(st.library);
  return Object.fromEntries(LIB_FILTERS.map(([k]) => [k, items.filter(t[k]).length]));
}

function libMatches() {
  const test = libTest()[st.libFilter] || (() => true);
  return Object.values(st.library)
    .filter((i) => searchMatch(st.search, i.url))
    .filter(test)
    .sort((a, b) => a.url.localeCompare(b.url, undefined, { numeric: true }));
}

/**
 * Sections by first path segment (/blog/…, /docs/…), biggest first. Pages at
 * the top level and sections too small to be worth a heading go in "Other".
 */
function libSections(items, host) {
  const parts = (i) => {
    try {
      const u = new URL(i.url);
      return { pre: u.host !== host ? u.host : '', seg: u.pathname.split('/').filter(Boolean) };
    } catch { return { pre: '', seg: [] }; }
  };
  const deep = new Set(items.map(parts).filter((x) => x.seg.length > 1).map((x) => `${x.pre}/${x.seg[0]}/`));
  const by = new Map();
  for (const i of items) {
    const { pre, seg } = parts(i);
    const own = seg.length ? `${pre}/${seg[0]}/` : '';
    const key = seg.length > 1 || deep.has(own) ? own : pre ? `${pre}/` : ''; // "/blog" goes with "/blog/…"
    if (!by.has(key)) by.set(key, []);
    by.get(key).push(i);
  }
  const other = by.get('') || [];
  for (const [k, v] of [...by]) if (k && v.length < 3) { by.delete(k); other.push(...v); }
  const list = [...by].filter(([k]) => k).map(([key, rows]) => ({ key, rows })).sort((x, y) => y.rows.length - x.rows.length);
  if (other.length) list.push({ key: '', rows: other.sort((x, y) => x.url.localeCompare(y.url, undefined, { numeric: true })) });
  return list;
}

function libRow(i, host) {
  const q = st.queue[i.url];
  const gone = i.inSitemap === false && i.source === 'sitemap';
  const g = i.google;
  const google = !q && g ? (g.indexed ? h('span', { class: 'st k-indexed', title: `Checked ${ago(g.at)}` }, 'On Google') : h('span', { class: 'st k-warn', title: `Checked ${ago(g.at)}` }, 'Not on Google')) : null;
  return h('label', { class: 'li-check' },
    h('input', { type: 'checkbox', checked: st.picked.has(i.url), onchange: (e) => { e.target.checked ? st.picked.add(i.url) : st.picked.delete(i.url); renderLibBar(); } }),
    h('span', { class: 'li-text' }, h('span', { class: 'path', title: i.url }, displayPath(i.url, host)),
      h('span', { class: 'li-meta' },
        q ? h('span', { class: `st k-${q.status}` }, ST_LABEL[q.status]) : null,
        google,
        gone ? h('span', { class: 'st k-warn' }, 'Not in sitemap') : null,
        h('span', { class: 'why' }, g && !g.indexed && !q && g.reason ? g.reason : i.lastmod ? `Modified ${i.lastmod.slice(0, 10)}` : (i.source === 'sitemap' ? '' : 'Added by you')))));
}

function renderLibList() {
  const box = $('libList');
  if (!box) return;
  const all = libMatches();
  const host = hostOf(proj());
  const sections = st.search || all.length <= 40 ? null : libSections(all, host);

  if (!sections) {
    const shown = all.slice(0, st.libLimit);
    const g = h('section', { class: 'group' }, h('div', { class: 'group-head' }, h('span', { class: 'eyebrow' }, `${plural(all.length, 'page')}${st.search ? ' match' : ''}`),
      shown.length ? btn('ghost sm', 'Select shown', () => { for (const i of shown) st.picked.add(i.url); renderLibList(); }) : null));
    if (!shown.length) g.append(h('div', { class: 'empty' }, h('span', {}, 'No pages match.')));
    for (const i of shown) g.append(libRow(i, host));
    if (all.length > shown.length) g.append(h('div', { class: 'more' }, btn('sm', `Show ${Math.min(200, all.length - shown.length)} more`, () => { st.libLimit += 200; renderLibList(); })));
    box.replaceChildren(g);
    return renderLibBar(all);
  }

  const wrap = h('div', { class: 'sections' },
    h('div', { class: 'group-head' }, h('span', { class: 'eyebrow' }, `${plural(all.length, 'page')} in ${plural(sections.length, 'section')}`)));
  for (const { key, rows } of sections) {
    const open = st.libOpen.has(key) || sections.length === 1;
    const queued = rows.filter((i) => st.queue[i.url]).length;
    const urls = rows.map((i) => i.url);
    const picked = urls.filter((x) => st.picked.has(x)).length;
    const id = `sec-${btoa(unescape(encodeURIComponent(key || 'other'))).replace(/[^a-z0-9]/gi, '')}`;
    const head = h('div', { class: `sec-head ${open ? 'open' : ''}` },
      h('button', { class: 'sec-toggle', 'aria-expanded': String(open), 'aria-controls': id, onclick: () => { open ? st.libOpen.delete(key) : st.libOpen.add(key); renderLibList(); } },
        icon('chevron', 'chev'),
        h('span', { class: 'sec-name' }, key || 'Other pages'),
        h('span', { class: 'sec-n' }, [`${rows.length}`, queued ? `${queued} queued` : '', picked ? `${picked} picked` : ''].filter(Boolean).join(' · '))),
      btn('ghost sm', picked === urls.length ? 'Clear' : 'Select all', () => { const all2 = picked === urls.length; for (const x of urls) all2 ? st.picked.delete(x) : st.picked.add(x); renderLibList(); }, { 'aria-label': `${picked === urls.length ? 'Clear' : 'Select all'} in ${key || 'Other pages'}` }));
    const sec = h('section', { class: 'sec' }, head);
    if (open) {
      const lim = st.groupLimit[key] || 100;
      const list = h('div', { id }, ...rows.slice(0, lim).map((i) => libRow(i, host)));
      if (rows.length > lim) list.append(h('div', { class: 'more' }, btn('sm', `Show ${Math.min(200, rows.length - lim)} more`, () => { st.groupLimit[key] = lim + 200; renderLibList(); })));
      sec.append(list);
    }
    wrap.append(sec);
  }
  box.replaceChildren(wrap);
  renderLibBar(all);
}

function renderLibBar(all = libMatches()) {
  const bar = $('libBar');
  if (!bar) return;
  const pickable = (u) => !st.queue[u] || !['queued', 'retry', 'working'].includes(st.queue[u].status);
  const sel = [...st.picked].filter((u) => st.library[u]);
  const target = (sel.length ? sel : (st.search ? all.map((i) => i.url) : [])).filter(pickable);
  if (!sel.length && !st.search) return bar.replaceChildren();
  const base = sel.length || all.length;
  bar.replaceChildren(h('div', { class: 'actionbar' },
    h('span', { class: 'grow' }, sel.length ? `${sel.length} selected` : `${all.length} matches`, target.length < base ? ` (${base - target.length} in queue)` : ''),
    sel.length ? btn('ghost sm', 'Clear', () => { st.picked.clear(); renderLibList(); }) : null,
    btn('sm', target.length ? `Queue ${target.length}` : 'Queue', async () => {
      const created = await addToQueue(target, 'normal', 'library');
      st.picked.clear();
      renderLibList();
      snack(`Queued ${plural(target.length, 'page')}`, { actions: [
        ['View', () => { st.filter = 'queued'; flashRows(target); setTab('queue'); }],
        created.length ? ['Undo', () => mutateQueue((q) => { for (const u of created) if (q[u]?.status === 'queued') delete q[u]; })] : null,
      ].filter(Boolean) });
    }, { disabled: !target.length })));
}

async function refresh() {
  snack('Checking the sitemap…', { ms: 20000 });
  const r = await ask({ type: 'sitemap:refresh', pk: st.ui.pk });
  snack(r?.ok ? `Sitemap: ${r.first ? `${r.added} URLs imported` : (r.summary || 'no changes')}` : (r?.error || 'Could not read the sitemap'), { kind: r?.ok ? 'ok' : 'bad' });
}

async function ensureHostAccess(url) {
  let origin;
  try { origin = new URL(url).origin + '/*'; } catch { return false; }
  try {
    if (await chrome.permissions.contains({ origins: [origin] })) return true;
    return await chrome.permissions.request({ origins: [origin] });
  } catch { return false; }
}

function siteOrigins(p) {
  return p.propertyId.startsWith('sc-domain:')
    ? [`https://${p.propertyId.slice(10)}/*`, `https://www.${p.propertyId.slice(10)}/*`]
    : [new URL(p.propertyId).origin + '/*'];
}

/** Needs a user gesture the first time, so call it straight from a click. */
async function requestSiteAccess(p) {
  try {
    const origins = siteOrigins(p);
    if (await chrome.permissions.contains({ origins })) return true;
    return await chrome.permissions.request({ origins });
  } catch { return false; }
}

/**
 * Look for the sitemap on its own (robots.txt, then common paths). If that
 * fails, ask the person to confirm: they paste the address(es) and we add them.
 */
async function autoDiscover(granted) {
  const p = proj();
  if (!p) return;
  if (!granted) return openSitemapDialog('Access to your site is needed to look for its sitemap. Allow it and try again, or paste the sitemap address yourself.');
  snack('Looking for your sitemap…', { ms: 20000 });
  const r = await ask({ type: 'sitemap:discover', propertyId: p.propertyId });
  if (!r?.ok || !r.found?.length) {
    snack('No sitemap found', { kind: 'bad' });
    return openSitemapDialog(`No sitemap was found for ${propertyLabel(p.propertyId)}${r?.tried?.length ? ` (checked robots.txt and ${r.tried.length} usual addresses)` : ''}. Paste its address below.`);
  }
  await S.update(S.K.projects, (all) => { all[st.ui.pk].sitemaps = r.found.map((f) => ({ url: f.url, via: f.via, status: 'ok' })); return all; }, {});
  await refresh();
}

async function saveSitemaps(text) {
  const urls = [...new Set(text.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean))];
  const good = [];
  for (const u of urls) { try { good.push(new URL(u).href); } catch { return { error: `"${u}" isn't a full address. Start with https://` }; } }
  if (!good.length) return { error: 'Paste at least one sitemap address.' };
  for (const u of good) if (!(await ensureHostAccess(u))) return { error: `Access to ${new URL(u).host} is needed to read its sitemap.` };
  await S.update(S.K.projects, (all) => {
    const have = (all[st.ui.pk].sitemaps || []).filter((s) => !good.includes(s.url));
    all[st.ui.pk].sitemaps = [...have, ...good.map((url) => ({ url, via: 'you', status: 'ok' }))];
    return all;
  }, {});
  return { ok: true, n: good.length };
}

function openSitemapDialog(reason = 'Paste your sitemap address. One per line if you have several.') {
  const ta = h('textarea', { class: 'field', placeholder: `${baseHost(proj())}/sitemap.xml`, spellcheck: false });
  const err = h('p', { class: 'err', hidden: true });
  const dlg = openDialog(
    h('h3', {}, 'Add your sitemap'),
    h('div', { class: 'body' }, h('p', {}, reason), ta, err),
    h('div', { class: 'acts' },
      btn('ghost', 'Cancel', () => dlg.close()),
      btn('primary', 'Add and load', async () => {
        const r = await saveSitemaps(ta.value);
        if (r.error) { err.textContent = r.error; err.hidden = false; return; }
        dlg.close();
        await refresh();
      })));
  ta.focus();
}

const findSitemap = async () => autoDiscover(await requestSiteAccess(proj()));

// ---------------- Activity

const BAD_KINDS = ['error', 'timeout', 'unknown', 'rejected', 'quota_exceeded', 'captcha', 'signed_out', 'no_access', 'non_english', 'not_in_property'];
const kindClass = (k, msg = '') => (k === 'submitted' ? 'k-requested' : k === 'already_indexed' ? 'k-indexed' : k === 'skipped' ? 'k-skipped'
  : k === 'recheck' ? (/^On Google/.test(msg) ? 'k-indexed' : 'k-warn') : BAD_KINDS.includes(k) ? 'k-needs' : '');
const ACT_FILTERS = [
  ['all', 'All', () => true],
  ['requested', 'Requested', (e) => e.kind === 'submitted' && !e.dryRun],
  ['indexed', 'On Google', (e) => e.kind === 'already_indexed' || (e.kind === 'recheck' && /^On Google/.test(e.message || ''))],
  ['problems', 'Problems', (e) => BAD_KINDS.includes(e.kind) || e.kind === 'skipped'],
  ['checks', 'Status checks', (e) => e.kind === 'recheck'],
  ['previews', 'Previews', (e) => e.dryRun],
];

function dayLabel(ts) {
  const d = new Date(ts); const t = new Date();
  const y = new Date(); y.setDate(t.getDate() - 1);
  if (d.toDateString() === t.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

function viewActivity(view) {
  const mine = st.history.filter((e) => e.pk === st.ui.pk);
  if (!mine.length) {
    return view.append(h('div', { class: 'empty' }, h('b', {}, 'No activity yet.'), h('span', {}, 'Every URL the extension checks or submits shows up here.')));
  }
  const search = h('input', { placeholder: 'Search: slug, /blog/*', value: st.actSearch, spellcheck: false, 'aria-label': 'Search activity' });
  search.addEventListener('input', () => { st.actSearch = search.value; renderActList(); });
  view.append(h('div', { class: 'search' }, icon('search'), search),
    h('div', { class: 'chips', role: 'group', 'aria-label': 'Filter activity', style: 'margin-top:10px' }, ...ACT_FILTERS
      .map(([k, l, f]) => [k, l, mine.filter(f).length])
      .filter(([k, , n]) => k === 'all' || n || st.actFilter === k)
      .map(([k, l, n]) => h('button', { class: 'chip', 'aria-pressed': String(st.actFilter === k), onclick: () => { st.actFilter = k; render(false); } }, l, h('span', { class: 'n' }, String(n))))),
    h('div', { id: 'actList', style: 'margin-top:14px' }));
  renderActList();
}

function renderActList() {
  const box = $('actList');
  if (!box) return;
  const f = (ACT_FILTERS.find(([k]) => k === st.actFilter) || ACT_FILTERS[0])[2];
  const rows = st.history.filter((e) => e.pk === st.ui.pk && f(e) && searchMatch(st.actSearch, e.url)).sort((a, b) => b.at - a.at).slice(0, 300);
  const host = hostOf(proj());
  box.replaceChildren();
  if (!rows.length) return box.append(h('div', { class: 'empty' }, h('span', {}, 'Nothing matches.')));
  const view = box;
  let g = null; let day = '';
  for (const e of rows) {
    const d = dayLabel(e.at);
    if (d !== day) {
      day = d;
      const first = !g;
      g = h('section', { class: 'group' }, h('div', { class: 'group-head' }, h('span', { class: 'eyebrow' }, d),
        first ? h('button', { class: 'icon-btn', title: 'Export all activity as CSV', 'aria-label': 'Export all activity as CSV', onclick: exportCsv, style: 'width:28px;height:28px' }, icon('download')) : null));
      view.append(g);
    }
    const label = e.kind === 'dry_run' ? 'Looked up · preview' : e.kind === 'recheck' ? (/^On Google/.test(e.message || '') ? 'Now on Google' : 'Status checked') : (RESULT_LABEL[e.kind] || e.kind) + (e.dryRun ? ' · preview' : '');
    const extra = e.kind === 'recheck' && /^On Google/.test(e.message || '') ? '' : e.reason || (e.message && e.message !== RESULT_LABEL[e.kind] ? e.message : '');
    g.append(h('div', { class: 'li' }, h('div', { class: 'li-main static' },
      h('span', { class: 'li-text' }, h('span', { class: 'path', title: e.url }, displayPath(e.url, host)),
        h('span', { class: 'li-meta' }, h('span', { class: `st ${kindClass(e.kind, e.message)}` }, label), extra ? h('span', { class: 'why', title: extra }, extra) : null)),
      h('span', { class: 'act-time' }, new Date(e.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }), h('br'), e.trigger === 'schedule' ? 'auto' : 'manual'))));
  }
}

function exportCsv() {
  const head = ['time', 'property', 'url', 'result', 'message', 'google_reason', 'trigger', 'dry_run'];
  const lines = [head.join(',')];
  for (const e of st.history) {
    const p = st.projects[e.pk];
    lines.push([new Date(e.at).toISOString(), p ? p.propertyId : e.pk, e.url, e.kind, e.message, e.reason, e.trigger, e.dryRun ? 'yes' : ''].map(csvEscape).join(','));
  }
  const a = h('a', { href: URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' })), download: `gsc-activity-${new Date().toISOString().slice(0, 10)}.csv` });
  document.body.append(a); a.click(); a.remove();
}

// ---------------- Settings

function sw(checked, on, label) {
  const input = h('input', { type: 'checkbox', role: 'switch', checked, 'aria-label': label, onchange: (e) => on(e.target.checked, e.target) });
  return h('span', { class: 'switch' }, input, h('span', { class: 'track-s' }), h('span', { class: 'thumb' }));
}
function setRow(label, sub, control, stack = false) {
  const fields = control?.matches?.('input,select,textarea') ? [control] : [...(control?.querySelectorAll?.('input,select,textarea') || [])];
  fields.forEach((f, i) => { if (!f.getAttribute('aria-label')) f.setAttribute('aria-label', fields.length > 1 ? `${label} (${i ? 'to' : 'from'})` : label); });
  return h('div', { class: `set-row ${stack ? 'stack' : ''}` },
    h('div', { class: 'lbl' }, h('div', {}, label), sub ? h('div', { class: 'sub' }, sub) : null), control);
}
const sel = (value, options, on) => h('select', { class: 'field', onchange: (e) => on(e.target.value) },
  ...options.map(([v, l]) => h('option', { value: v, selected: v === value }, l)));

function viewSettings(view) {
  const set = st.settings;
  const save = async (patch) => { await S.update(S.K.settings, (s) => ({ ...s, ...Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, { ...(s[k] || {}), ...v }])) }), {}); };
  const num = (v, min = 0) => Math.max(min, Math.floor(Number(v) || 0));
  const group = (title, ...rows) => h('section', { class: 'sgroup' }, h('div', { class: 'eyebrow' }, title), ...rows.flat().filter(Boolean));

  view.append(h('div', { class: 'settings-head' }, iconBtn('back', 'Back', () => setTab(st.prevTab || 'queue')), h('h2', {}, 'Settings')));
  const wrap = h('div', { style: 'margin-top:18px' });
  view.append(wrap);

  const p = proj();
  if (p) {
    const upd = (fn) => S.update(S.K.projects, (all) => { fn(all[st.ui.pk]); return all; }, {});
    wrap.append(group(propertyLabel(p.propertyId),
      setRow('Run automatically every day', `Up to ${S.quotaConfig(set, p).dailyCap} requests a day at the start time below, using your Search Console account. ${BROWSER} must be open.`,
      sw(p.autoRunOn && set.schedule.enabled, async (v, input) => {
        const first = new Date(nextAutoAt({ ...set, schedule: { ...set.schedule, enabled: true } }, { ...p, autoRunOn: true, autoArmedAt: Date.now() }, st.sched));
        const firstDay = first.toDateString() === new Date().toDateString() ? 'today' : 'tomorrow';
        if (v && !(await confirmDialog({
          title: 'Turn on automatic runs?',
          body: `From now on, at ${set.schedule.time} each day, the extension requests indexing for queued URLs of ${propertyLabel(p.propertyId)}, up to ${S.quotaConfig(set, p).dailyCap} a day, using your Search Console account. The first run is ${firstDay} at ${set.schedule.time}. ${BROWSER} must be open.`,
          ok: 'Turn on',
        }))) { input.checked = false; return; }
        // Arming now means a run time already gone today waits for tomorrow,
        // and a later one today still runs today (see lib/schedule.js).
        await upd((x) => { x.autoRunOn = v; if (v) x.autoArmedAt = Date.now(); });
        if (v && !set.schedule.enabled) await save({ schedule: { enabled: true } });
      }, 'Run this property automatically')),
      setRow('Start time', 'The same time for all your properties. After sleep, the run starts when the computer wakes (up to 20 hours late).',
        h('input', { class: 'field', type: 'time', value: set.schedule.time, 'aria-label': 'Start time for automatic runs', onchange: (e) => save({ schedule: { time: e.target.value || '10:00', timeSetAt: Date.now() } }) })),
      setRow('Daily limit', `Requests a day for this property. Empty uses the default (${set.quota.dailyCap}).`,
        h('input', { class: 'field', type: 'number', min: 0, value: p.dailyCap || '', placeholder: String(set.quota.dailyCap), onchange: (e) => upd((x) => { x.dailyCap = num(e.target.value); }) })),
      setRow('New pages in the sitemap', null, sel(p.rules.newToQueue ? 'queue' : 'library', [['queue', 'Add to the queue'], ['library', 'Only list them']], (v) => upd((x) => { x.rules.newToQueue = v === 'queue'; }))),
      setRow('Pages that changed after indexing', null, sel(p.rules.updated, [['ask', 'Ask me'], ['auto', 'Request again'], ['off', 'Ignore']], (v) => upd((x) => { x.rules.updated = v; }))),
      setRow('High-priority paths', 'New pages matching these go first. One per line; * is a wildcard.',
        h('textarea', { class: 'field', placeholder: '/blog/*\n/pricing', value: (p.rules.patterns || []).map((r) => r.pattern).join('\n'), onchange: (e) => upd((x) => { x.rules.patterns = e.target.value.split('\n').map((s) => s.trim()).filter(Boolean).map((pattern) => ({ pattern, priority: 'high' })); }) }), true),
      setRow('Address for slugs', 'A slug like /pricing is added to this address. Follows your sitemap unless you change it.',
        h('input', { class: 'field full', value: baseHost(p), spellcheck: false, onchange: (e) => upd((x) => { const v = e.target.value.trim().replace(/\/$/, ''); x.host = v || undefined; x.hostCustom = !!v; }) }), true),
      h('div', { class: 'set-row' }, h('div', { class: 'lbl' }, h('div', {}, 'Remove this property'), h('div', { class: 'sub' }, 'Deletes its queue, page list and history here. Nothing changes in Search Console.')),
        btn('danger sm', 'Remove', removeProject))));
  }

  wrap.append(group('Defaults for all properties',
    setRow('Default daily limit', 'Google allows about 10 a day per property. It isn\'t published, so this is your own setting. If Google stops you earlier, you\'ll see it here.',
      h('input', { class: 'field', type: 'number', min: 1, value: set.quota.dailyCap, onchange: (e) => save({ quota: { dailyCap: num(e.target.value, 1) } }) })),
    setRow('Limit resets', null, sel(set.quota.resetMode, [['rolling', '24 h after each request'], ['fixed', `Daily at ${set.quota.resetHour}:00 Pacific`]], (v) => save({ quota: { resetMode: v } }))),
    setRow('Count the limit', null, sel(set.quota.scope, [['property', 'Per property'], ['account', 'Per Google account']], (v) => save({ quota: { scope: v } })))));

  wrap.append(group('Notifications',
    setRow('Notifications', 'When a run finishes or needs you.', sw(set.run.notify, (v) => save({ run: { notify: v } }), 'Notifications'))));

  wrap.append(group('How it runs',
    setRow('Skip pages already on Google', 'Queued pages Google already has don\'t use a request. Pages you add yourself, set to high priority or send first are requested anyway.', sw(set.run.skipIndexed, (v) => save({ run: { skipIndexed: v } }), 'Skip pages already on Google')),
    setRow('Skip redirects and duplicates', null, sw(set.run.skipRedirects, (v) => save({ run: { skipRedirects: v } }), 'Skip redirects and duplicates')),
    setRow('Check the sitemap before each run', null, sw(set.run.refreshSitemaps, (v) => save({ run: { refreshSitemaps: v } }), 'Check the sitemap before each run')),
    setRow('Work in', null, sel(set.run.mode, [['tab', 'A background tab'], ['window', 'A minimized window']], (v) => save({ run: { mode: v } }))),
    setRow('Pause between URLs', 'Seconds, picked at random in this range.', h('span', { class: 'row' },
      h('input', { class: 'field', type: 'number', min: 3, style: 'width:64px', value: set.run.minDelaySec, onchange: (e) => save({ run: { minDelaySec: num(e.target.value, 3) } }) }), '–',
      h('input', { class: 'field', type: 'number', min: 3, style: 'width:64px', value: set.run.maxDelaySec, onchange: (e) => save({ run: { maxDelaySec: Math.max(num(e.target.value, 3), set.run.minDelaySec) } }) })))));

  wrap.append(dataGroup());
  wrap.append(group('Advanced',
    setRow('Test one URL', 'Checks a single URL step by step, with a log. Useful when Search Console changes.',
      btn('sm', 'Open', () => chrome.windows.create({ url: chrome.runtime.getURL('src/panel/spike.html'), type: 'popup', width: 440, height: 760 }), { icon: 'external' })),
    h('div', { class: 'set-row' }, h('div', { class: 'lbl sub small muted' }, 'Everything stays in this browser. Nothing is sent anywhere except to Google Search Console and your own sitemap.'))));
}

async function removeProject() {
  const p = proj();
  if (!(await confirmDialog({ title: `Remove ${propertyLabel(p.propertyId)}?`, body: 'Its queue, page list and history are deleted from this extension. Nothing changes in Search Console.', ok: 'Remove', danger: true }))) return;
  const pk = st.ui.pk;
  await S.update(S.K.projects, (all) => { delete all[pk]; return all; }, {});
  await S.remove([S.K.library(pk), S.K.queue(pk)]);
  st.ui.pk = null;
  setTab('queue');
}

// ------------------------------------------------------------ your data (backup / restore)

function dataGroup() {
  const meta = st.backupMeta || {};
  const note = h('div', { class: 'sub' }, 'Counting…');
  const msg = h('div', { class: 'set-row', hidden: true });
  const say = (t, kind = 'ok') => { msg.replaceChildren(h('div', { class: 'lbl small', style: kind === 'bad' ? 'color:var(--error)' : '' }, t)); msg.hidden = !t; };
  chrome.storage.local.get(null).then((all) => {
    const sum = summarizeBackup(buildBackup(all));
    note.textContent = `${plural(sum.properties, 'property')} · ${sum.libraryUrls.toLocaleString()} pages · ${plural(sum.queueItems, 'queue item')} · ${plural(sum.events, 'activity event')}. Kept through restarts and updates. Removing the extension deletes it, so keep a backup.`;
  });

  const download = async (prefix) => {
    const b = buildBackup(await chrome.storage.local.get(null));
    const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(b)], { type: 'application/json' })), download: `${prefix}-${new Date().toISOString().slice(0, 10)}.json` });
    document.body.append(a); a.click(); a.remove();
  };

  const file = h('input', { type: 'file', accept: 'application/json,.json', hidden: true });
  file.addEventListener('change', async () => {
    const f = file.files[0];
    file.value = '';
    if (!f) return;
    const r = parseBackup(await f.text());
    if (!r.ok) return say(r.error, 'bad');
    const sum = summarizeBackup(r.backup);
    const when = sum.exportedAt ? new Date(sum.exportedAt).toLocaleString() : 'an unknown date';
    if (!(await confirmDialog({
      title: 'Restore this backup?',
      body: [`From ${when}: ${plural(sum.properties, 'property')}, ${sum.libraryUrls.toLocaleString()} pages, ${plural(sum.queueItems, 'queue item')}, ${plural(sum.events, 'event')}.`,
        'This replaces what is in the extension now. A copy of the current data is downloaded first.'],
      ok: 'Restore',
    }))) return;
    await download('before-restore');
    const keys = Object.keys(await chrome.storage.local.get(null));
    const plan = restorePlan(keys, r.backup);
    if (plan.remove.length) await chrome.storage.local.remove(plan.remove);
    await chrome.storage.local.set(plan.set);
    st.uiRestored = false;
    say('Restored. Your properties, queues and history are back.');
    render(true);
  });

  const auto = sw(!!st.settings.backup?.auto, async (on, input) => {
    if (on) {
      let ok = false;
      try { ok = await chrome.permissions.request({ permissions: ['downloads'] }); } catch { /* ignore */ }
      if (!ok) { input.checked = false; return say(`${BROWSER} needs your OK to save backup files to Downloads.`, 'bad'); }
      await S.update(S.K.settings, (x) => ({ ...x, backup: { auto: true } }), {});
      const r = await ask({ type: 'backup:run' });
      say(r?.file ? `Saved ${r.file}` : (r?.error || 'Weekly backup is on'), r?.error ? 'bad' : 'ok');
    } else {
      await S.update(S.K.settings, (x) => ({ ...x, backup: { auto: false } }), {});
    }
  }, 'Weekly backup');

  const autoSub = [meta.lastAt ? `Last saved ${ago(meta.lastAt)}: ${meta.file}` : 'Saved to Downloads/SubmitURL.', meta.error ? ` Last backup failed: ${meta.error}` : ''].join('');
  return h('section', { class: 'sgroup' }, h('div', { class: 'eyebrow' }, 'Your data'),
    h('div', { class: 'set-row' }, h('div', { class: 'lbl' }, h('div', {}, 'Stored in this browser'), note)),
    h('div', { class: 'set-row' }, h('div', { class: 'lbl' }, h('div', {}, 'Backup')),
      h('span', { class: 'row' }, btn('sm', 'Back up', () => download('submiturl-backup'), ), btn('sm', 'Restore…', () => file.click()), file)),
    setRow('Weekly backup', autoSub, auto),
    msg);
}

// ------------------------------------------------------------ project actions

async function selectProject(pk) { st.ui.pk = pk; st.picked.clear(); st.open.clear(); await saveUi(); await render(true); }

async function addCurrentProperty() {
  const g = st.gsc;
  if (!g) return;
  const pk = pkOf(g);
  if (st.projects[pk]) return selectProject(pk);
  const p = S.newProject({ propertyId: g.propertyId, authuser: g.authuser });
  p.host = g.propertyId.startsWith('sc-domain:') ? `https://${g.propertyId.slice(10)}` : g.propertyId.replace(/\/$/, '');
  // Ask for site access first, while the click still counts as a user gesture.
  const granted = await requestSiteAccess(p);
  await S.update(S.K.projects, (all) => { all[pk] = p; return all; }, {});
  st.ui.pk = pk; st.ui.tab = 'queue';
  await saveUi();
  await render(true);
  await autoDiscover(granted);
}

// ------------------------------------------------------------ render loop

let rendering = false;
let again = null; // a render asked for while one was running: run it after, never drop it
async function render(reload = true) {
  if (rendering) { again = again || reload; return; }
  rendering = true;
  try {
    if (reload) {
      st.gscAccess = await chrome.permissions.contains({ origins: [GSC_ORIGIN] }).catch(() => true);
      await detectGsc();
      // Follow Search Console: when the property in the tab changes to a known project, switch to it.
      const gpk = st.gsc ? pkOf(st.gsc) : null;
      if (gpk && gpk !== st.lastGscPk) {
        st.lastGscPk = gpk;
        const known = await S.get(S.K.projects, {});
        if (known[gpk]) { const ui = await S.get('ui', {}); await S.set('ui', { ...ui, pk: gpk }); }
      }
      await load();
    }
    renderAppBar(); renderBanners(); renderTop(); renderTabs();
    const focused = document.activeElement;
    const typing = focused && $('view').contains(focused) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(focused.tagName) && focused.type !== 'checkbox';
    if (!typing || !reload) renderView();
    // A property with no sitemap and site access already granted: look for it once, without asking.
    const p = proj();
    if (p && st.ui.tab === 'library' && !p.sitemaps?.length && !st.triedDiscover?.has(st.ui.pk)) {
      (st.triedDiscover ||= new Set()).add(st.ui.pk);
      chrome.permissions.contains({ origins: siteOrigins(p) }).then((ok) => { if (ok) autoDiscover(true); }).catch(() => {});
    }
  } finally {
    rendering = false;
    if (again !== null) { const r = again; again = null; render(r); }
  }
}

let timer;
const soon = () => { clearTimeout(timer); timer = setTimeout(() => render(true), 120); };

$('openSettings').addEventListener('click', () => (st.ui.tab === 'settings' ? setTab(st.prevTab || 'queue') : openSettings()));
$('tabs').addEventListener('click', (e) => {
  const t = e.target.closest('button')?.dataset.tab;
  if (t) setTab(t);
});

chrome.storage.onChanged.addListener((_c, area) => { if (area === 'local') soon(); });
chrome.tabs.onActivated.addListener(soon);
chrome.tabs.onUpdated.addListener((_id, info) => { if (info.url || info.status === 'complete') soon(); });
setInterval(() => { if (isRunning()) soon(); }, 5000);
// Search Console switches property without a full page load. Watch the active
// tab's URL directly as well, in case a tab event is missed.
let lastUrl = '';
setInterval(async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const all = isExtUrl(tab?.url) ? await chrome.tabs.query({ url: 'https://search.google.com/*' }) : [tab];
    const sig = all.map((t) => t?.url).join('|');
    if (sig !== lastUrl) { lastUrl = sig; soon(); }
  } catch { /* ignore */ }
}, 1000);
setInterval(soon, 60000); // keeps "in 5 min" labels fresh

render(true).then(() => {
  // Follow the tab on first open.
  if (st.gsc && st.projects[pkOf(st.gsc)] && st.ui.pk !== pkOf(st.gsc)) selectProject(pkOf(st.gsc));
});
