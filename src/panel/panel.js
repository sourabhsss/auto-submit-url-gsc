// Side panel. Reads everything from chrome.storage (the service worker writes
// run progress there) and asks the worker to do the things that need the
// browser (runs, sitemap fetches). Queue edits are written directly.

import * as S from '../lib/storage.js';
import { parseGscLocation, propertyLabel, csvEscape } from '../lib/util.js';
import { quotaUsage, emptyQuotaState } from '../lib/quota.js';
import { STATUS, RESULT_LABEL, newItem, compareItems, etaLabel, requeue, summarize } from '../lib/queue.js';
import { newLibraryItem, priorityFor } from '../lib/library.js';
import { resolveInput, searchMatch, displayPath } from '../lib/slug.js';
import { fixHint } from '../lib/hints.js';
import { buildBackup, parseBackup, restorePlan, summarizeBackup } from '../lib/backup.js';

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

// ------------------------------------------------------------ state

const st = {
  ui: { pk: null, tab: 'queue' },
  settings: null, projects: {}, library: {}, queue: {}, quota: emptyQuotaState(),
  history: [], attention: {}, run: null, sched: {}, gsc: null,
  filter: 'all', libFilter: 'all', search: '', picked: new Set(), libLimit: 150, armed: false, dry: true,
};

async function load() {
  st.ui = { ...st.ui, ...(await S.get('ui', {})) };
  if (!st.uiRestored) { st.uiRestored = true; st.filter = st.ui.filter || 'all'; st.libFilter = st.ui.libFilter || 'all'; }
  st.settings = await S.getSettings();
  st.projects = await S.get(S.K.projects, {});
  if (!st.projects[st.ui.pk]) st.ui.pk = Object.keys(st.projects)[0] || null;
  const pk = st.ui.pk;
  const project = st.projects[pk];
  st.library = pk ? await S.get(S.K.library(pk), {}) : {};
  st.queue = pk ? await S.get(S.K.queue(pk), {}) : {};
  st.quota = project ? await S.get(S.K.quota(S.quotaScopeKey(st.settings, project, pk)), emptyQuotaState()) : emptyQuotaState();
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
    if (!tab?.url || tab.url.startsWith('chrome-extension://')) {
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

function toast(message, kind = 'ok') {
  const el = h('p', { class: `msg ${kind}` }, message);
  $('banners').prepend(el);
  setTimeout(() => el.remove(), 6000);
}

async function ask(msg) {
  try { return await chrome.runtime.sendMessage(msg); } catch (e) { return { ok: false, error: e.message }; }
}

const mutateQueue = (fn) => S.update(S.K.queue(st.ui.pk), (q) => { fn(q); return q; }, {});

function baseHost(p) {
  if (p.host) return p.host;
  return p.propertyId.startsWith('sc-domain:') ? `https://${p.propertyId.slice(10)}` : p.propertyId.replace(/\/$/, '');
}

// ------------------------------------------------------------ header + banners

function renderHeader() {
  const sel = $('projectSelect');
  sel.replaceChildren();
  const keys = Object.keys(st.projects);
  if (!keys.length) sel.append(h('option', { value: '' }, 'No projects yet'));
  for (const k of keys) {
    const p = st.projects[k];
    sel.append(h('option', { value: k, selected: k === st.ui.pk }, propertyLabel(p.propertyId) + (p.authuser ? ` (account ${p.authuser})` : '')));
  }
  const g = st.gsc;
  const live = g && pkOf(g) === st.ui.pk;
  $('liveDot').classList.toggle('live', !!live);
  const known = g && st.projects[pkOf(g)];
  $('addProject').hidden = !g || !!known;
}

function renderBanners() {
  const box = $('banners');
  box.replaceChildren();
  const g = st.gsc;
  if (g && st.projects[pkOf(g)] && pkOf(g) !== st.ui.pk) {
    box.append(h('div', { class: 'banner info' }, h('span', {}, `You are viewing ${propertyLabel(g.propertyId)} in Search Console.`),
      h('button', { onclick: () => selectProject(pkOf(g)) }, 'Switch')));
  }
  if (g && !st.projects[pkOf(g)]) {
    box.append(h('div', { class: 'banner info' }, h('span', {}, `${propertyLabel(g.propertyId)} isn't added yet.`),
      h('button', { class: 'primary', onclick: addCurrentProperty }, 'Add it')));
  }
  const p = proj();
  const a = st.attention[st.ui.pk];
  if (a) {
    box.append(h('div', { class: 'banner bad' }, h('span', {}, h('b', {}, 'Needs you: '), a.message),
      h('button', { onclick: async () => { await S.setAttention(st.ui.pk, null); } }, 'Dismiss')));
  }
  if (p?.pendingUpdates?.length) {
    const n = p.pendingUpdates.length;
    box.append(h('div', { class: 'banner warn' }, h('span', {}, `${plural(n, 'page')} changed in your sitemap since they were indexed. Request indexing again?`),
      h('span', { class: 'row' },
        h('button', { onclick: () => requestAgain(p.pendingUpdates) }, 'Yes'),
        h('button', { class: 'ghost', onclick: dismissUpdates }, 'No'))));
  }
  if (p?.lastmodUnreliable) {
    box.append(h('div', { class: 'banner info' }, 'This sitemap marks almost every page as changed on every build, so "updated" detection is switched off for it.'));
  }
  if (isInterrupted()) {
    box.append(h('div', { class: 'banner warn' }, 'The last run was interrupted (browser or worker restarted). It will continue from the queue next time. URLs already clicked are never requested twice.'));
  }
}

async function requestAgain(urls) {
  await mutateQueue((q) => { for (const u of urls) if (q[u]) q[u] = requeue({ ...q[u], note: 'Updated page' }); });
  await S.update(S.K.projects, (all) => { all[st.ui.pk].pendingUpdates = []; return all; }, {});
}
const dismissUpdates = () => S.update(S.K.projects, (all) => { all[st.ui.pk].pendingUpdates = []; return all; }, {});

// ------------------------------------------------------------ status card (quota + run)

function renderStatus() {
  const box = $('status');
  box.replaceChildren();
  const p = proj();
  if (!p) {
    box.append(h('section', { class: 'card empty' },
      h('b', {}, 'Add your first property'),
      'Open a property in Search Console in this browser, then click ',
      h('b', { style: 'display:inline' }, '+ Add'), ' above.'));
    return;
  }
  const cfg = S.quotaConfig(st.settings, p);
  const u = quotaUsage(st.quota, cfg, Date.now());
  const sum = summarize(Object.values(st.queue));
  const running = isRunning() && st.run.kind === 'project' && st.run.pk === st.ui.pk;
  const otherRunning = isRunning() && !running;

  const card = h('section', { class: 'card' });
  card.append(h('div', { class: 'row between' },
    h('div', {}, h('span', { class: 'big' }, `${u.used} of ${u.cap}`), h('span', { class: 'muted' }, ' requests used')),
    h('span', { class: `chip ${u.blocked ? 'bad' : u.remaining ? 'ok' : 'warn'}` }, u.blocked ? 'Limit reached' : u.remaining ? `${u.remaining} left` : 'Used up')));
  card.append(h('div', { class: `bar ${u.remaining ? '' : 'full'}` }, h('i', { style: `width:${Math.min(100, (u.used / Math.max(1, u.cap)) * 100)}%` })));
  const lines = [];
  if (u.resetsAt && (u.used || u.blocked)) lines.push(u.blocked ? `Google's limit hit. Tries again ${until(u.blockedUntil)}.` : `Oldest request frees up ${until(u.resetsAt)}.`);
  if (u.observedCap && u.observedCap !== cfg.dailyCap) lines.push(`Google stopped you at ${u.observedCap} before. Consider setting the limit to ${u.observedCap}.`);
  if (st.settings.schedule.enabled && p.autoRunOn) lines.push(`Daily auto-run at ${st.settings.schedule.time}.`);
  else lines.push('Auto-run is off. Turn it on in Settings.');
  card.append(h('p', { class: 'muted small' }, lines.join(' ')));

  if (running) {
    const r = st.run;
    card.append(h('div', { class: 'result' }, h('b', {}, r.dryRun ? 'Dry run in progress' : 'Submitting'),
      r.current ? `${displayPath(r.current, '')}` : 'Starting', h('div', { class: 'muted small' }, `${plural(r.done || 0, 'URL')} done. ${r.stage || ''}`)));
    card.append(h('div', { class: 'actions' }, h('button', { onclick: () => ask({ type: 'spike:stop' }) }, 'Stop')));
  } else {
    const canGo = sum.queued + sum.retry > 0 && !otherRunning;
    const label = st.dry ? 'Dry run (first 3)' : (st.armed ? 'Confirm real run' : `Submit ${Math.min(u.remaining, sum.queued + sum.retry)} now`);
    card.append(h('div', { class: 'actions' },
      h('button', {
        class: st.dry ? 'primary' : (st.armed ? 'danger' : 'primary'), disabled: !canGo || (!st.dry && u.remaining <= 0),
        onclick: async () => {
          if (!st.dry && !st.armed) { st.armed = true; return render(); }
          st.armed = false;
          const r = await ask({ type: 'run:project', pk: st.ui.pk, dryRun: st.dry });
          if (!r?.ok) toast(r?.error || 'Could not start', 'bad');
          render();
        },
      }, label),
      h('label', { class: 'check', style: 'margin:0;align-self:center' },
        h('input', { type: 'checkbox', checked: st.dry, onchange: (e) => { st.dry = e.target.checked; st.armed = false; render(); } }),
        h('span', {}, 'Dry run'))));
    if (!st.dry) card.append(h('p', { class: 'warn' }, 'Real run: this clicks Request indexing in Search Console and uses your daily limit.'));
    if (sum.queued + sum.retry === 0 && !otherRunning) card.append(h('p', { class: 'muted small' }, 'Nothing queued. Add URLs or pick some from the Library.'));
    if (st.run?.status === 'done' && st.run.kind === 'project' && st.run.pk === st.ui.pk && st.run.result) {
      const t = st.run.result.tally || {};
      const parts = Object.entries(t).map(([k, n]) => `${RESULT_LABEL[k] || k} ×${n}`);
      card.append(h('p', { class: 'muted small' }, `Last run ${ago(st.run.startedAt)}${st.run.dryRun ? ' (dry run)' : ''}: ${parts.join(' · ') || 'nothing to do'}.`));
    }
  }
  box.append(card);
}

// ------------------------------------------------------------ tabs

function renderTabs() {
  for (const b of $('tabs').children) b.setAttribute('aria-selected', String(b.dataset.tab === st.ui.tab));
}

function renderView() {
  const view = $('view');
  view.replaceChildren();
  if (!proj() && st.ui.tab !== 'settings') return;
  ({ queue: viewQueue, library: viewLibrary, activity: viewActivity, settings: viewSettings })[st.ui.tab](view);
}

// ---------------- Queue

const STATUS_CLASS = { queued: '', working: '', requested: 'ok', indexed: 'ok', retry: 'warn', needs: 'bad' };

function viewQueue(view) {
  const items = Object.values(st.queue).sort(compareItems);
  const sum = summarize(items);
  const cfg = S.quotaConfig(st.settings, proj());
  const used = quotaUsage(st.quota, cfg, Date.now()).used;

  view.append(h('div', { class: 'row between', style: 'margin-bottom:8px' },
    h('div', { class: 'chips', style: 'margin:0' },
      ...[['all', `All ${sum.total}`], ['queued', `Queued ${sum.queued + sum.retry}`], ['requested', `Requested ${sum.requested}`], ['indexed', `On Google ${sum.indexed}`], ['needs', `Needs you ${sum.needs}`]]
        .map(([k, label]) => h('button', { class: 'chipbtn', 'aria-pressed': String(st.filter === k), onclick: () => { st.filter = k; saveUi(); render(); } }, label))),
    h('button', { class: 'primary', onclick: openAddDialog }, '+ Add URLs')));

  if (!items.length) {
    view.append(h('div', { class: 'empty' }, h('b', {}, 'The queue is empty'), 'Add URLs or slugs, or pick pages from the Library.'));
    return;
  }
  const shown = items.filter((i) => st.filter === 'all' || (st.filter === 'queued' ? ['queued', 'retry', 'working'].includes(i.status) : i.status === st.filter));
  if (st.filter === 'needs' && shown.length > 1) {
    view.append(h('div', { class: 'actions', style: 'margin:0 0 6px' }, h('button', { onclick: () => mutateQueue((q) => { for (const i of shown) q[i.url] = requeue(q[i.url]); }) }, `Retry all ${shown.length}`)));
  }
  let pos = 0;
  const list = h('section', { class: 'card' });
  for (const it of shown.slice(0, 300)) {
    const pending = ['queued', 'retry'].includes(it.status);
    const waiting = it.status === 'retry' && it.nextTryAt > Date.now();
    const eta = pending && !waiting ? etaLabel(pos++, cfg.dailyCap, used) : '';
    const hint = it.status === 'needs' ? fixHint(it.google?.reason, it.google?.verdict, it.lastMessage) : null;
    list.append(h('div', { class: 'item' },
      h('div', { class: 'row between' },
        h('span', { class: 'path' }, it.pinned ? '📌 ' : '', displayPath(it.url, new URL(baseHost(proj())).host)),
        h('span', { class: `chip ${STATUS_CLASS[it.status]}` }, STATUS[it.status])),
      h('div', { class: 'meta' }, [
        pending && it.priority !== 'normal' ? `${it.priority} priority` : '',
        eta,
        it.status === 'retry' && it.nextTryAt > Date.now() ? `retry ${until(it.nextTryAt)}` : '',
        it.status === 'requested' && it.requestedAt ? `requested ${ago(it.requestedAt)}${it.updatedSinceRequest ? ' · page updated since' : ''}` : '',
        it.status === 'indexed' ? (it.google?.reason || 'already on Google') : '',
        it.note,
      ].filter(Boolean).join(' · ')),
      it.status === 'needs' || it.status === 'retry' ? h('div', { class: 'hint' }, it.lastMessage || RESULT_LABEL[it.lastResult] || '', hint ? ` ${hint}` : '') : null,
      h('div', { class: 'acts' },
        pending ? h('button', { onclick: () => mutateQueue((q) => { q[it.url].priority = it.priority === 'high' ? 'normal' : 'high'; }) }, it.priority === 'high' ? 'Normal priority' : 'Make high') : null,
        pending ? h('button', { onclick: () => mutateQueue((q) => { q[it.url].pinned = !it.pinned; }) }, it.pinned ? 'Unpin' : 'Do first') : null,
        ['needs', 'retry'].includes(it.status) ? h('button', { onclick: () => mutateQueue((q) => { q[it.url] = requeue(q[it.url]); }) }, 'Retry') : null,
        it.status === 'requested' || it.status === 'indexed' ? h('button', { onclick: () => mutateQueue((q) => { q[it.url] = requeue(q[it.url], {}); }) }, 'Request again') : null,
        h('button', { class: 'ghost', onclick: () => mutateQueue((q) => { delete q[it.url]; }) }, 'Remove'))));
  }
  view.append(list);
  if (shown.length > 300) view.append(h('p', { class: 'muted small' }, `Showing the first 300 of ${shown.length}.`));
}

function openAddDialog(preset = '') {
  const dlg = $('dlg');
  const p = proj();
  const ta = h('textarea', { placeholder: '/pricing\nblog/new-post\nhttps://example.com/some-page', value: typeof preset === 'string' ? preset : '' });
  const prio = h('select', { class: 'sm' }, ...['high', 'normal', 'low'].map((v) => h('option', { value: v }, v[0].toUpperCase() + v.slice(1))));
  const note = h('p', { class: 'muted small' }, `Slugs are added to ${baseHost(p)}.`);
  dlg.replaceChildren(
    h('h3', {}, 'Add URLs to the queue'),
    h('p', { class: 'muted small' }, 'Paste full URLs or just the path (slug), one per line.'),
    ta,
    h('div', { class: 'field row' }, h('span', {}, 'Priority'), prio),
    note,
    h('div', { class: 'actions' },
      h('button', {
        class: 'primary', onclick: async () => {
          const r = resolveInput(ta.value, baseHost(p), p.propertyId);
          if (!r.urls.length) { note.textContent = r.outside.length ? 'Those URLs are outside this property.' : 'Nothing to add yet.'; return; }
          await addToQueue(r.urls, prio.value, 'manual');
          const extra = [r.outside.length ? `${r.outside.length} outside this property were skipped` : '', r.invalid.length ? `${r.invalid.length} not understood` : ''].filter(Boolean).join(', ');
          dlg.close();
          toast(`Added ${plural(r.urls.length, 'URL')}${extra ? ` (${extra})` : ''}`);
        },
      }, 'Add'),
      h('button', { onclick: () => dlg.close() }, 'Cancel')));
  dlg.showModal();
  ta.focus();
}

async function addToQueue(urls, priority, source) {
  const now = Date.now();
  await S.update(S.K.library(st.ui.pk), (lib) => { for (const u of urls) if (!lib[u]) lib[u] = newLibraryItem(u, { source: 'manual' }, now); return lib; }, {});
  await mutateQueue((q) => {
    urls.forEach((u, i) => {
      if (q[u] && !['queued', 'retry'].includes(q[u].status)) q[u] = requeue(q[u]);
      else if (!q[u]) q[u] = newItem(u, { priority, source }, now + i);
      if (q[u] && priority === 'high') q[u].priority = 'high';
    });
  });
}

// ---------------- Library

function viewLibrary(view) {
  const p = proj();
  const sms = p.sitemaps || [];
  const bar = h('section', { class: 'card' });
  bar.append(h('div', { class: 'row between' }, h('strong', {}, 'Sitemaps'),
    sms.length ? h('button', { onclick: refresh }, 'Refresh now') : null));
  if (!sms.length) {
    bar.append(h('p', { class: 'muted' }, 'No sitemap yet. I can look for it on your site, or you can paste its address.'));
    bar.append(h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: findSitemap }, 'Find sitemap'), h('button', { onclick: () => openSitemapDialog() }, 'Paste address')));
  }
  for (const s of sms) {
    bar.append(h('div', { class: 'sm-row' },
      h('span', { class: 'small', style: 'word-break:break-all' }, s.url),
      h('span', { class: `chip ${s.status === 'error' ? 'bad' : 'ok'}`, title: s.error || '' }, s.status === 'error' ? 'Problem' : `${s.count ?? 0} URLs`)));
    if (s.status === 'error') bar.append(h('p', { class: 'small', style: 'color:var(--bad)' }, s.error));
  }
  if (sms.length) bar.append(h('div', { class: 'actions' }, h('button', { onclick: () => openSitemapDialog() }, 'Add another sitemap'), h('button', { onclick: findSitemap }, 'Find again')));
  if (p.lastRefreshAt) bar.append(h('p', { class: 'muted small' }, `Checked ${ago(p.lastRefreshAt)}${p.lastChange ? ` · last change: ${p.lastChange.summary}` : ''}`));
  view.append(bar);

  const items = Object.values(st.library);
  if (!items.length) {
    view.append(h('div', { class: 'empty' }, h('b', {}, 'No URLs yet'), 'Load a sitemap above, or add URLs by hand from the Queue tab.'));
    return;
  }
  const search = h('input', { placeholder: 'Search: slug, /blog/*, -draft', value: st.search, spellcheck: false });
  search.addEventListener('input', () => { st.search = search.value; st.libLimit = 150; renderLibList(); });
  view.append(h('div', { class: 'chips' }, ...[['all', 'All'], ['new', 'New'], ['updated', 'Updated'], ['gone', 'Not in sitemap'], ['unqueued', 'Not queued']]
    .map(([k, l]) => h('button', { class: 'chipbtn', 'aria-pressed': String(st.libFilter === k), onclick: () => { st.libFilter = k; saveUi(); render(); } }, l))));
  view.append(search, h('div', { id: 'libList' }), h('div', { id: 'libBar' }));
  renderLibList();
}

function libMatches() {
  const since = Date.now() - 7 * 86400e3;
  const upd = new Set(proj().pendingUpdates || []);
  return Object.values(st.library)
    .filter((i) => searchMatch(st.search, i.url))
    .filter((i) => ({
      all: true,
      new: i.addedAt > since && i.source === 'sitemap',
      updated: upd.has(i.url) || st.queue[i.url]?.updatedSinceRequest,
      gone: i.inSitemap === false && i.source === 'sitemap',
      unqueued: !st.queue[i.url],
    })[st.libFilter])
    .sort((a, b) => a.url.localeCompare(b.url));
}

function renderLibList() {
  const list = $('libList');
  if (!list) return;
  const all = libMatches();
  const shown = all.slice(0, st.libLimit);
  const host = new URL(baseHost(proj())).host;
  list.replaceChildren(h('p', { class: 'muted small' }, `${plural(all.length, 'URL')}${st.search ? ' match' : ''}`),
    h('section', { class: 'card' }, shown.length ? shown.map((i) => {
      const q = st.queue[i.url];
      return h('div', { class: 'item' }, h('div', { class: 'row between' },
        h('label', { class: 'check', style: 'margin:0' },
          h('input', { type: 'checkbox', checked: st.picked.has(i.url), onchange: (e) => { e.target.checked ? st.picked.add(i.url) : st.picked.delete(i.url); renderLibBar(); } }),
          h('span', { class: 'path' }, displayPath(i.url, host))),
        q ? h('span', { class: `chip ${STATUS_CLASS[q.status]}` }, STATUS[q.status]) : i.inSitemap === false && i.source === 'sitemap' ? h('span', { class: 'chip warn' }, 'Not in sitemap') : null),
      i.lastmod ? h('div', { class: 'meta' }, `modified ${i.lastmod.slice(0, 10)}`) : null);
    }) : h('div', { class: 'empty' }, 'Nothing matches.')));
  if (all.length > shown.length) list.append(h('button', { onclick: () => { st.libLimit += 200; renderLibList(); } }, `Show more (${all.length - shown.length} left)`));
  renderLibBar(all);
}

function renderLibBar(all = libMatches()) {
  const bar = $('libBar');
  if (!bar) return;
  const pickable = (u) => !st.queue[u] || !['queued', 'retry', 'working'].includes(st.queue[u].status);
  const sel = [...st.picked].filter((u) => st.library[u]);
  const prio = h('select', { class: 'sm' }, ...['high', 'normal', 'low'].map((v) => h('option', { value: v, selected: v === 'high' }, v[0].toUpperCase() + v.slice(1) + ' priority')));
  const target = sel.length ? sel : (st.search ? all.map((i) => i.url) : []);
  bar.replaceChildren(h('div', { class: 'sticky' },
    h('span', { class: 'small muted', style: 'flex:1' }, sel.length ? `${sel.length} selected` : st.search ? `All ${all.length} matches` : 'Tick pages, or search to act on every match'),
    prio,
    h('button', {
      class: 'primary', disabled: !target.filter(pickable).length, onclick: async () => {
        const urls = target.filter(pickable);
        await addToQueue(urls, prio.value, 'library');
        st.picked.clear();
        toast(`Queued ${plural(urls.length, 'URL')}`);
      },
    }, 'Add to queue')));
}

async function refresh() {
  toast('Checking the sitemap…', 'ok');
  const r = await ask({ type: 'sitemap:refresh', pk: st.ui.pk });
  toast(r?.ok ? `Sitemap: ${r.first ? `${r.added} URLs imported` : (r.summary || 'no changes')}` : (r?.error || 'Could not read the sitemap'), r?.ok ? 'ok' : 'bad');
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
  if (!granted) return openSitemapDialog("I need access to your site to look for its sitemap. You can allow it and retry, or paste the sitemap address yourself.");
  toast('Looking for your sitemap…');
  const r = await ask({ type: 'sitemap:discover', propertyId: p.propertyId });
  if (!r?.ok || !r.found?.length) {
    return openSitemapDialog(`I couldn't find a sitemap for ${propertyLabel(p.propertyId)}${r?.tried?.length ? ` (tried robots.txt and ${r.tried.length} addresses)` : ''}. Paste its address below.`);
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

function openSitemapDialog(reason = 'Paste your sitemap address, one per line.') {
  const dlg = $('dlg');
  const ta = h('textarea', { placeholder: 'https://example.com/sitemap.xml', spellcheck: false });
  const err = h('p', { class: 'msg bad', hidden: true });
  dlg.replaceChildren(
    h('h3', {}, 'Add your sitemap'), h('p', { class: 'muted' }, reason), ta, err,
    h('div', { class: 'actions' },
      h('button', {
        class: 'primary', onclick: async () => {
          const r = await saveSitemaps(ta.value);
          if (r.error) { err.textContent = r.error; err.hidden = false; return; }
          dlg.close();
          await refresh();
        },
      }, 'Add and load'),
      h('button', { onclick: () => dlg.close() }, 'Cancel')));
  dlg.showModal();
  ta.focus();
}

const findSitemap = async () => autoDiscover(await requestSiteAccess(proj()));

// ---------------- Activity

function viewActivity(view) {
  const rows = st.history.filter((e) => e.pk === st.ui.pk).slice(-200).reverse();
  view.append(h('div', { class: 'row between', style: 'margin-bottom:8px' }, h('strong', {}, `${plural(rows.length, 'event')}`),
    h('button', { disabled: !st.history.length, onclick: exportCsv }, 'Export CSV')));
  if (!rows.length) return view.append(h('div', { class: 'empty' }, h('b', {}, 'Nothing yet'), 'Every URL the extension handles shows up here.'));
  const card = h('section', { class: 'card' });
  for (const e of rows) {
    const bad = ['error', 'timeout', 'unknown', 'rejected', 'quota_exceeded', 'captcha', 'signed_out', 'no_access', 'non_english'].includes(e.kind);
    card.append(h('div', { class: 'item' },
      h('div', { class: 'row between' }, h('span', { class: 'path' }, displayPath(e.url, '')),
        h('span', { class: `chip ${e.kind === 'submitted' || e.kind === 'already_indexed' ? 'ok' : bad ? 'bad' : ''}` }, (RESULT_LABEL[e.kind] || e.kind) + (e.dryRun ? ' (dry)' : ''))),
      h('div', { class: 'meta' }, `${ago(e.at)} · ${e.trigger || 'manual'}${e.message ? ` · ${e.message}` : ''}`)));
  }
  view.append(card);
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

function viewSettings(view) {
  const set = st.settings;
  const save = async (patch) => { await S.update(S.K.settings, (s) => ({ ...s, ...Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, { ...(s[k] || {}), ...v }])) }), {}); };
  const num = (v, min = 0) => Math.max(min, Math.floor(Number(v) || 0));
  const row = (label, el, hint) => h('div', { class: 'field' }, h('span', {}, label), el, hint ? h('div', { class: 'muted small' }, hint) : null);
  const chk = (label, checked, on) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked, onchange: (e) => on(e.target.checked) }), h('span', {}, label));

  const g = h('section', { class: 'card' }, h('h3', {}, 'Daily limit'),
    row('Requests per day', h('input', { type: 'number', min: 1, value: set.quota.dailyCap, onchange: (e) => save({ quota: { dailyCap: num(e.target.value, 1) } }) }),
      'Google allows about 10 a day per property. It is not published, so this is your own setting. The extension also learns the real number if Google stops you earlier.'),
    row('Limit resets', h('select', { class: 'sm', onchange: (e) => save({ quota: { resetMode: e.target.value } }) },
      h('option', { value: 'rolling', selected: set.quota.resetMode === 'rolling' }, '24 hours after each request'),
      h('option', { value: 'fixed', selected: set.quota.resetMode === 'fixed' }, `Once a day at ${set.quota.resetHour}:00 Pacific`))),
    row('Count the limit', h('select', { class: 'sm', onchange: (e) => save({ quota: { scope: e.target.value } }) },
      h('option', { value: 'property', selected: set.quota.scope === 'property' }, 'Per property'),
      h('option', { value: 'account', selected: set.quota.scope === 'account' }, 'Per Google account'))));

  const sch = h('section', { class: 'card' }, h('h3', {}, 'Automatic runs'),
    chk('Run every day', set.schedule.enabled, (v) => save({ schedule: { enabled: v } })),
    row('Start time', h('input', { type: 'time', class: 'sm', value: set.schedule.time, onchange: (e) => save({ schedule: { time: e.target.value || '10:00' } }) }),
      'Chrome must be open. If the computer was asleep, the run starts when it wakes (up to 20 hours late).'),
    chk('Notify me when a run finishes or needs me', set.run.notify, (v) => save({ run: { notify: v } })));

  const beh = h('section', { class: 'card' }, h('h3', {}, 'How it runs'),
    chk('Skip pages already on Google', set.run.skipIndexed, (v) => save({ run: { skipIndexed: v } })),
    chk('Skip redirects and duplicates', set.run.skipRedirects, (v) => save({ run: { skipRedirects: v } })),
    chk('Check the sitemap before each run', set.run.refreshSitemaps, (v) => save({ run: { refreshSitemaps: v } })),
    row('Work in', h('select', { class: 'sm', onchange: (e) => save({ run: { mode: e.target.value } }) },
      h('option', { value: 'tab', selected: set.run.mode === 'tab' }, 'A background tab'), h('option', { value: 'window', selected: set.run.mode === 'window' }, 'A minimized window'))),
    row('Pause between URLs', h('span', {}, h('input', { type: 'number', class: 'sm', style: 'width:64px', min: 3, value: set.run.minDelaySec, onchange: (e) => save({ run: { minDelaySec: num(e.target.value, 3) } }) }), ' to ',
      h('input', { type: 'number', class: 'sm', style: 'width:64px', min: 3, value: set.run.maxDelaySec, onchange: (e) => save({ run: { maxDelaySec: Math.max(num(e.target.value, 3), set.run.minDelaySec) } }) }), ' seconds')));
  view.append(g, sch, beh);

  const p = proj();
  if (p) {
    const upd = (fn) => S.update(S.K.projects, (all) => { fn(all[st.ui.pk]); return all; }, {});
    view.append(h('section', { class: 'card' }, h('h3', {}, propertyLabel(p.propertyId)),
      chk('Run this property automatically every day', p.autoRunOn, async (v) => {
        if (v && !confirm(`Turn on daily auto-run for ${propertyLabel(p.propertyId)}? From now on, at ${set.schedule.time} each day it will request indexing for queued URLs, up to ${set.quota.dailyCap} per day, using your Search Console account.`)) return render(true);
        // Switching on must never fire immediately because today's time has already passed.
        if (v) { const [hh, mm] = String(set.schedule.time).split(':').map(Number); const n = new Date(); const at = new Date(n); at.setHours(hh || 0, mm || 0, 0, 0); if (n >= at) await S.set(S.K.scheduler, { lastRunDay: `${n.getFullYear()}-${n.getMonth() + 1}-${n.getDate()}`, lastRunAt: Date.now() }); }
        await upd((x) => { x.autoRunOn = v; });
      }),
      row('Limit for this property', h('input', { type: 'number', min: 0, value: p.dailyCap || '', placeholder: `${set.quota.dailyCap} (default)`, onchange: (e) => upd((x) => { x.dailyCap = num(e.target.value); }) })),
      row('New pages in the sitemap', h('select', { class: 'sm', onchange: (e) => upd((x) => { x.rules.newToQueue = e.target.value === 'queue'; }) },
        h('option', { value: 'queue', selected: p.rules.newToQueue }, 'Add to the queue automatically'), h('option', { value: 'library', selected: !p.rules.newToQueue }, 'Only add to the Library'))),
      row('Pages that changed after they were indexed', h('select', { class: 'sm', onchange: (e) => upd((x) => { x.rules.updated = e.target.value; }) },
        ...[['ask', 'Ask me'], ['auto', 'Request again automatically'], ['off', 'Ignore']].map(([v, l]) => h('option', { value: v, selected: p.rules.updated === v }, l)))),
      row('High-priority paths', h('textarea', { placeholder: '/blog/*\n/pricing', value: (p.rules.patterns || []).map((r) => r.pattern).join('\n'), onchange: (e) => upd((x) => { x.rules.patterns = e.target.value.split('\n').map((s) => s.trim()).filter(Boolean).map((pattern) => ({ pattern, priority: 'high' })); }) }),
        'New pages matching these go to the front. One per line; * is a wildcard.'),
      row('Default address for slugs', h('input', { value: baseHost(p), spellcheck: false, onchange: (e) => upd((x) => { x.host = e.target.value.trim().replace(/\/$/, ''); }) })),
      h('div', { class: 'actions' }, h('button', { class: 'danger', onclick: removeProject }, 'Remove this property'))));
  }
  view.append(dataCard());
  view.append(h('section', { class: 'card' }, h('h3', {}, 'Advanced'),
    h('p', { class: 'muted small' }, 'Everything stays in this browser. Nothing is sent anywhere except to Google Search Console and your own sitemap.'),
    h('div', { class: 'actions' }, h('button', { onclick: () => chrome.windows.create({ url: chrome.runtime.getURL('src/panel/spike.html'), type: 'popup', width: 440, height: 760 }) }, 'Test one URL…'))));
}

async function removeProject() {
  if (!confirm('Remove this property and its queue, library and history from this extension? Nothing changes in Search Console.')) return;
  const pk = st.ui.pk;
  await S.update(S.K.projects, (all) => { delete all[pk]; return all; }, {});
  await S.remove([S.K.library(pk), S.K.queue(pk)]);
  st.ui.pk = null;
}

// ------------------------------------------------------------ project actions

async function selectProject(pk) { st.ui.pk = pk; st.picked.clear(); await saveUi(); await render(true); }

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
  st.ui.pk = pk; st.ui.tab = 'library';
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
    // Follow the Search Console tab when it shows a known property.
    renderHeader(); renderBanners(); renderStatus(); renderTabs();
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

$('projectSelect').addEventListener('change', (e) => selectProject(e.target.value));
$('addProject').addEventListener('click', addCurrentProperty);
$('tabs').addEventListener('click', async (e) => {
  const t = e.target.closest('button')?.dataset.tab;
  if (!t) return;
  st.ui.tab = t; await saveUi(); render(false);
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
    const all = tab?.url?.startsWith('chrome-extension://') ? await chrome.tabs.query({ url: 'https://search.google.com/*' }) : [tab];
    const sig = all.map((t) => t?.url).join('|');
    if (sig !== lastUrl) { lastUrl = sig; soon(); }
  } catch { /* ignore */ }
}, 1000); // keeps "in 5 min" labels and stale-run detection fresh

render(true).then(async () => {
  // First open on a Search Console tab with no projects yet: offer it straight away.
  if (!Object.keys(st.projects).length && st.gsc) toast(`Click "+ Add" to start with ${propertyLabel(st.gsc.propertyId)}.`);
  // Follow the tab on first open.
  if (st.gsc && st.projects[pkOf(st.gsc)] && st.ui.pk !== pkOf(st.gsc)) selectProject(pkOf(st.gsc));
});

// ------------------------------------------------------------ your data (backup / restore)

function dataCard() {
  const card = h('section', { class: 'card' }, h('h3', {}, 'Your data'));
  const meta = st.backupMeta || {};
  const note = h('p', { class: 'muted small' }, 'Loading…');
  const msg = h('p', { class: 'msg', hidden: true });
  const say = (t, kind = 'ok') => { msg.textContent = t; msg.className = `msg ${kind}`; msg.hidden = !t; };
  chrome.storage.local.get(null).then((all) => {
    const sum = summarizeBackup(buildBackup(all));
    note.textContent = `${plural(sum.properties, 'property')} · ${sum.libraryUrls.toLocaleString()} library URLs · ${plural(sum.queueItems, 'queue item')} · ${plural(sum.events, 'activity event')}. Saved in this browser: it survives closing Chrome, restarting the computer and extension updates. Removing the extension deletes it, so keep a backup.`;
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
    const when = sum.exportedAt ? new Date(sum.exportedAt).toLocaleString() : 'unknown date';
    if (!confirm(`Restore this backup from ${when}?\n\n${plural(sum.properties, 'property')}, ${sum.libraryUrls.toLocaleString()} library URLs, ${plural(sum.queueItems, 'queue item')}, ${plural(sum.events, 'event')}.\n\nThis replaces what is in the extension now. A copy of the current data is saved first.`)) return;
    await download('before-restore');
    const keys = Object.keys(await chrome.storage.local.get(null));
    const plan = restorePlan(keys, r.backup);
    if (plan.remove.length) await chrome.storage.local.remove(plan.remove);
    await chrome.storage.local.set(plan.set);
    st.uiRestored = false;
    say('Restored. Your properties, queues and history are back.');
    render(true);
  });

  const auto = h('input', { type: 'checkbox', checked: !!st.settings.backup?.auto });
  auto.addEventListener('change', async () => {
    if (auto.checked) {
      let ok = false;
      try { ok = await chrome.permissions.request({ permissions: ['downloads'] }); } catch { /* ignore */ }
      if (!ok) { auto.checked = false; return say('Chrome needs your OK to save backup files to Downloads.', 'bad'); }
      await S.update(S.K.settings, (x) => ({ ...x, backup: { auto: true } }), {});
      const r = await ask({ type: 'backup:run' });
      say(r?.file ? `Saved ${r.file}` : (r?.error || 'Backup turned on'), r?.error ? 'bad' : 'ok');
    } else {
      await S.update(S.K.settings, (x) => ({ ...x, backup: { auto: false } }), {});
    }
  });

  card.append(...[note,
    h('div', { class: 'actions' }, h('button', { onclick: () => download('gsc-auto-submit-backup') }, 'Back up now'), h('button', { onclick: () => file.click() }, 'Restore from file…'), file),
    h('label', { class: 'check' }, auto, h('span', {}, 'Save a backup automatically every week (to Downloads/GSC-Auto-Submit)')),
    meta.lastAt ? h('p', { class: 'muted small' }, `Last automatic backup ${ago(meta.lastAt)}: ${meta.file}`) : null,
    meta.error ? h('p', { class: 'small', style: 'color:var(--bad)' }, `Last backup failed: ${meta.error}`) : null,
    msg].filter(Boolean));
  return card;
}
