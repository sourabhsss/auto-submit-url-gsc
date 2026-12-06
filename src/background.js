// M0 spike: the service worker drives ONE URL through
//   open property -> type URL into "Inspect any URL" -> inspection result
//   -> (dry run stops here) -> Request indexing -> outcome
// as a state machine. The page script only answers short probe/act commands,
// so this works in a background tab and can resume after a worker restart.

import { gscLinks, sleep, randomBetween, propertyLabel, parseGscLocation } from './lib/util.js';
import * as S from './lib/storage.js';
import { emptyQuotaState, quotaUsage, recordSuccess, recordQuotaHit } from './lib/quota.js';
import { nextBatch, applyResult, newItem, googleStatus, dueForCheck, applyCheck, requestsAnyway } from './lib/queue.js';
import { mergeLibrary, applyChanges, changeSummary } from './lib/library.js';
import { fetchSitemapTree } from './lib/sitemap.js';
import { migrateData } from './lib/migrate.js';
import { buildBackup } from './lib/backup.js';
import { discoverSitemaps } from './lib/discover.js';
import { isSkippableReason } from './lib/hints.js';
import { dayKey, dueFor, nextAutoAt } from './lib/schedule.js';

const RUN = 'run';
const STALE_MS = 20000;
const CAPTURES = 'captures';
const MAX_CAPTURES = 40;

let run = null; // in-memory copy of the persisted run record
let ctl = null; // { abort } for the active flow

const store = {
  get: async (k) => (await chrome.storage.local.get(k))[k],
  set: (k, v) => chrome.storage.local.set({ [k]: v }),
  async update(k, fn, fallback) {
    const cur = (await chrome.storage.local.get(k))[k] ?? fallback;
    const next = fn(structuredClone(cur));
    await chrome.storage.local.set({ [k]: next });
  },
};

// ------------------------------------------------------------ run record

async function persist() {
  run.heartbeatAt = Date.now();
  await store.set(RUN, run);
}

async function step(msg, extra = {}) {
  run.steps.push({ t: Date.now(), msg, ...extra });
  if (run.steps.length > 200) run.steps.shift();
  run.stage = msg;
  await persist();
}

async function capture(label, snap) {
  if (run.captureCount >= 8) return;
  run.captureCount++;
  const list = (await store.get(CAPTURES)) || [];
  list.push({ at: new Date().toISOString(), label, run: run.id, snapshot: snap });
  await store.set(CAPTURES, list.slice(-MAX_CAPTURES));
}

// If the worker is killed mid-run, the heartbeat stops. The panel notices a
// stale heartbeat and offers Resume (see panel.js); nothing to do here.

// ------------------------------------------------------------ tab helpers

function waitTabComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    const done = (ok) => { chrome.tabs.onUpdated.removeListener(onUpd); clearTimeout(timer); resolve(ok); };
    const onUpd = (id, info) => { if (id === tabId && info.status === 'complete') done(true); };
    const timer = setTimeout(() => done(false), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.get(tabId).then((t) => { if (t.status === 'complete') done(true); }).catch(() => done(false));
  });
}

async function openWorker(url, mode) {
  if (mode === 'window') {
    // macOS Chrome ignores `focused: false` and puts a new window on top of
    // yours (seen 2026-12-03), so the window starts minimized in the Dock.
    const w = await chrome.windows.create({ url, focused: false, state: 'minimized' });
    return { tabId: w.tabs[0].id, windowId: w.id };
  }
  const t = await chrome.tabs.create({ url, active: false });
  return { tabId: t.id };
}

async function send(tabId, msg) {
  try {
    return await chrome.tabs.sendMessage(tabId, msg);
  } catch (e) {
    // A click may have been delivered even if the reply was lost: never resend it.
    if (msg.type === 'gsc:act' && msg.action === 'click') throw e;
    // Only retry when no content script answered at all (tab opened before install).
    if (!/receiving end does not exist|could not establish connection/i.test(String(e?.message))) throw e;
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['src/content/selectors.js', 'src/content/gsc.js'],
    });
    return await chrome.tabs.sendMessage(tabId, msg);
  }
}

const probe = (tabId, full = false) => send(tabId, { type: 'gsc:probe', full });
const act = (tabId, a) => send(tabId, { type: 'gsc:act', ...a });

async function pollUntil(tabId, ms, pred, { every = 1000, full = false } = {}) {
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    if (ctl.abort) throw new Error('stopped');
    last = await probe(tabId, full).catch(() => null);
    await persist(); // heartbeat
    if (!last) {
      const off = await offsite(tabId);
      if (off) return { hit: off, snap: null };
    }
    if (last) {
      const r = pred(last);
      if (r) return { hit: r, snap: last };
    }
    await sleep(every);
  }
  return { hit: null, snap: last };
}

/** Why the content script can't answer: tab closed, sign-in, or Google's "unusual traffic" page. */
async function offsite(tabId) {
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch { throw new Error('Worker tab was closed'); }
  let u;
  try { u = new URL(tab.url || tab.pendingUrl || 'about:blank'); } catch { return null; }
  if (u.hostname === 'accounts.google.com') return 'signed_out';
  if (u.pathname.startsWith('/sorry')) return 'captcha';
  if (tab.status === 'complete' && u.hostname !== 'search.google.com') return 'navigated_away';
  return null;
}

const OFFSITE = {
  signed_out: { kind: 'signed_out', message: 'Redirected to Google sign-in' },
  captcha: { kind: 'captcha', message: 'Needs you: Google showed a CAPTCHA / unusual-traffic page in the worker tab' },
  navigated_away: { kind: 'unknown', message: 'Worker tab left Search Console' },
};

const google = (s) => ({ verdict: s?.coverage?.verdict, reason: s?.coverage?.reason, fields: s?.coverage?.fields });

// ------------------------------------------------------------ the flow

async function flow(p) {
  const url = gscLinks.overview(p.propertyId, p.authuser);
  await step('Opening property in Search Console');
  const { tabId, windowId } = await openWorker(url, p.mode);
  run.tabId = tabId;
  let result;
  try {
    result = await inspectAndRequest(tabId, p);
  } finally {
    // Leave the tab open on anything unexpected so you can look at it.
    const ok = ['submitted', 'dry_run', 'already_indexed', 'not_in_property'].includes(result?.kind);
    if (ok || !p.keepOpen) {
      if (windowId) chrome.windows.remove(windowId).catch(() => {});
      else chrome.tabs.remove(tabId).catch(() => {});
    }
  }
  return result;
}

async function inspectAndRequest(tabId, p) {
  const loaded = await waitTabComplete(tabId, 60000);
  const tab = await chrome.tabs.get(tabId).catch(() => { throw new Error('Worker tab was closed'); });
  if (/(^|\.)accounts\.google\.com$/.test(new URL(tab.url || 'about:blank').hostname)) {
    return { kind: 'signed_out', message: 'Redirected to Google sign-in' };
  }
  if (!loaded) await step('Page load slow; continuing to poll');

  // There is no inspection deep link (see util.js), so type the URL into the
  // "Inspect any URL" box like a person would.
  await step('Waiting for the Inspect box');
  const ready = await pollUntil(tabId, 45000, (s) => {
    if (s.captcha) return 'captcha';
    // Google silently sends /u/N/ to another account when N isn't signed in, and shows
    // "you don't have access" for a property this account doesn't own: say so, fast.
    const loc = s.href ? parseGscLocation(s.href) : null;
    if (loc && loc.authuser !== p.authuser) return 'wrong_account';
    if (loc?.page?.startsWith('not-verified')) return 'no_access_page';
    if (s.context?.propertyId && s.context.propertyId !== p.propertyId) return 'wrong_property';
    if (s.inspectInput) return 'ready';
    if (s.inspection === 'no_access') return 'no_access';
    return null;
  });
  if (!ready.hit) {
    await capture('no-inspect-box', ready.snap);
    const lang = ready.snap?.lang || '';
    if (lang && !lang.toLowerCase().startsWith('en')) {
      return { kind: 'non_english', message: `Search Console language is "${lang}"; set it to English` };
    }
    if (ready.snap?.signedOut) return { kind: 'signed_out', message: 'Sign-in page shown' };
    return { kind: 'timeout', message: 'The "Inspect any URL" box never appeared. Check the property and account index.' };
  }
  if (OFFSITE[ready.hit]) return OFFSITE[ready.hit];
  act(tabId, { action: 'markWorker' }).catch(() => {});
  if (ready.hit === 'no_access') return { kind: 'no_access' };
  if (ready.hit === 'wrong_account') {
    const got = parseGscLocation(ready.snap.href)?.authuser;
    return { kind: 'no_access', message: `Google account ${p.authuser} isn't signed in in this browser (Google opened account ${got} instead). Sign in to it, or change the account in this property's settings.` };
  }
  if (ready.hit === 'no_access_page') {
    return { kind: 'no_access', message: `Google account ${p.authuser} has no access to ${propertyLabel(p.propertyId)}. It may belong to a different Google account.` };
  }
  if (ready.hit === 'wrong_property') {
    return { kind: 'no_access', message: `Search Console opened ${ready.snap.context.propertyId} instead. Is this property under account index ${p.authuser}?` };
  }

  // Search Console rewrites /u/N/ client-side shortly after the page is usable, so
  // check the tab's final address once more before typing anything.
  await sleep(globalThis.__GSC_SETTLE_MS ?? 1500);
  const finalTab = await chrome.tabs.get(tabId).catch(() => null);
  const fin = finalTab?.url ? parseGscLocation(finalTab.url) : null;
  await step('Checking account and property', { tabUrl: (finalTab?.url || '').replace(/resource_id=[^&]*/, 'resource_id=…'), expectedAccount: p.authuser, seenAccount: fin?.authuser });
  if (fin && fin.authuser !== p.authuser) {
    return { kind: 'no_access', message: `Google account ${p.authuser} isn't signed in in this browser (Google opened account ${fin.authuser} instead). Sign in to it, or change the account in this property's settings.` };
  }
  if (fin?.page?.startsWith('not-verified')) {
    return { kind: 'no_access', message: `Google account ${p.authuser} has no access to ${propertyLabel(p.propertyId)}. It may belong to a different Google account.` };
  }

  const typed = await act(tabId, { action: 'typeInspect', value: p.url });
  if (!typed.ok) return { kind: 'unknown', message: typed.message };
  await step('Typed URL into Inspect box');

  await step('Waiting for inspection result');
  const insp = await pollUntil(tabId, 90000, (s) => {
    if (s.inspection) return s.inspection;
    if (s.captcha) return 'captcha';
    return null;
  }, { full: true });
  await capture('inspection-result', insp.snap);

  if (!insp.hit) {
    const lang = insp.snap?.lang || '';
    if (lang && !lang.toLowerCase().startsWith('en')) {
      return { kind: 'non_english', message: `Search Console language is "${lang}"; set it to English` };
    }
    if (insp.snap?.signedOut) return { kind: 'signed_out', message: 'Sign-in page shown' };
    return { kind: 'timeout', message: 'Inspection result never appeared', google: google(insp.snap) };
  }
  if (OFFSITE[insp.hit]) return OFFSITE[insp.hit];

  let s = insp.snap;
  await step(`Inspection: ${insp.hit}`, { verdict: s.coverage?.verdict, reason: s.coverage?.reason });

  if (insp.hit === 'not_in_property') return { kind: 'not_in_property', google: google(s) };
  if (insp.hit === 'no_access') return { kind: 'no_access', google: google(s) };

  if (p.skipRedirects && isSkippableReason(s.coverage?.reason || s.coverage?.verdict)) {
    return { kind: 'skipped', message: `Skipped: ${s.coverage?.reason || s.coverage?.verdict}`, google: google(s) };
  }

  const onGoogle = insp.hit === 'on_google' || insp.hit === 'on_google_issues';
  if (p.dryRun) {
    const would = onGoogle && p.skipIndexed
      ? 'skip it (already on Google; no quota used)'
      : !s.requestButton.present ? 'stop: no Request indexing button found'
      : onGoogle ? 'request indexing again (already on Google, but you added it or gave it priority yourself)' : 'request indexing';
    return {
      kind: 'dry_run',
      message: `Dry run: a real run would ${would}`,
      google: google(s),
      requestButton: s.requestButton,
      inspection: insp.hit,
    };
  }

  if (p.skipIndexed && onGoogle) {
    return { kind: 'already_indexed', message: s.coverage?.reason || s.coverage?.verdict || '', google: google(s) };
  }

  // The verdict can render before the button does: give it a moment, and
  // re-read the page so the baseline below is the settled state.
  const settled = await pollUntil(tabId, globalThis.__GSC_SETTLE_MS ?? 8000, (x) => (!x.loading && x.requestButton.present ? 'ready' : null), { every: 500, full: true });
  if (settled.snap) s = settled.snap;
  if (!s.requestButton.present) {
    await capture('no-request-button', s);
    return { kind: 'unknown', message: 'Request indexing button not found', google: google(s) };
  }
  if (s.requestButton.disabled) return { kind: 'unknown', message: 'Request indexing button is disabled', google: google(s) };

  const baseline = s.bodyFlags;
  // Write the guard BEFORE clicking: if we die right after the click, a resume
  // or a new run must know a request may already be in flight.
  if (ctl.abort) throw new Error('stopped');
  run.clickedAt = Date.now();
  await recordClick(p.url);
  await step('Clicking Request indexing');
  let c;
  try { c = await act(tabId, { action: 'click', labels: ['request indexing'] }); }
  catch (e) { return { kind: 'unknown', clicked: true, message: 'Lost contact with the page while clicking; outcome unknown. Check this URL in Search Console.', google: google(s) }; }
  if (!c.ok) { run.clickedAt = null; await clearClick(p.url); return { kind: 'unknown', message: c.message, google: google(s) }; }

  let seenTesting = false;
  let captchaPolls = 0;
  const out = await pollUntil(tabId, 180000, (x) => {
    // Google's answer wins: an on-screen result dialog is the outcome, even if
    // a reCAPTCHA frame is also on the page.
    const d = x.dialogFlags;
    const fresh = (k) => x.bodyFlags[k] && !baseline[k];
    if (d.quota || fresh('quota')) return 'quota_exceeded';
    if (d.rejected || fresh('rejected')) return 'rejected';
    if (d.requested || fresh('requested')) return 'submitted';
    if (d.error) return 'error';
    // A real challenge stays up; require it on 2 polls in a row.
    captchaPolls = x.captcha ? captchaPolls + 1 : 0;
    if (captchaPolls >= 2) return 'captcha';
    if ((d.testing || fresh('testing')) && !seenTesting) {
      seenTesting = true;
      step('Testing live URL…');
    }
    return null;
  }, { every: 700, full: true });

  await capture(`after-click:${out.hit || 'timeout'}`, out.snap);
  // Strip the icon names ("error_outline") and button labels ("Dismiss") the page text carries.
  const msg = (out.snap?.dialogs?.at(-1)?.text || '')
    .replace(/^(error_outline|check_circle|info|warning|error)\s+/i, '')
    .replace(/\s+(Find out more\.?\s*)?Dismiss\s*$/i, '')
    .trim();
  if (out.snap) await act(tabId, { action: 'dismiss' }).catch(() => {});

  if (!out.hit) return { kind: 'timeout', clicked: true, message: 'No result after requesting indexing; outcome unknown', google: google(s) };
  if (OFFSITE[out.hit]) return { ...OFFSITE[out.hit], clicked: true };
  // Google's own dialog said the request did not go through (error, quota, rejected):
  // that is a known failure, so the 24h "already clicked" guard must not hold it back.
  if (['error', 'quota_exceeded', 'rejected'].includes(out.hit)) await clearClick(p.url);
  // `explicit`: Google's own dialog told us the outcome, so it is not an unknown.
  const again = out.hit === 'submitted' && onGoogle;
  return { kind: out.hit, clicked: true, explicit: true, message: again ? `Requested again: it was already on Google${msg ? `. ${msg}` : ''}` : msg, google: google(s), ...(again ? { wasOnGoogle: true } : {}) };
}

const LEDGER = 'clickLedger';
const LEDGER_MS = 24 * 3600e3;
const recordClick = (url) => store.update(LEDGER, (l) => { l[url] = Date.now(); return l; }, {});
const clearClick = (url) => store.update(LEDGER, (l) => { delete l[url]; return l; }, {});

async function runOne(p) {
  if (ctl) return { ok: false, error: 'A run is already in progress' };
  ctl = { abort: false };
  run = {
    id: Date.now(), status: 'running', params: p, startedAt: Date.now(),
    steps: [], stage: 'starting', captureCount: 0, result: null,
  };
  await persist();
  try {
    if (!p.dryRun) {
      const at = ((await store.get(LEDGER)) || {})[p.url];
      if (at && Date.now() - at < LEDGER_MS && !p.resumedAfterClick) {
        run.status = 'done';
        run.result = { kind: 'unknown', message: 'A request for this URL was already clicked in the last 24 hours, so it was not requested again. Use Dry run to re-check it.' };
        return { ok: true };
      }
    }
    const result = await flow(p);
    if (p.resumedAfterClick && result.kind === 'dry_run') {
      result.kind = 'unknown';
      result.message = 'The interrupted run had already clicked Request indexing; outcome unknown, so it was not requested again. Check this URL in Search Console.';
    }
    run.status = 'done';
    run.result = result;
    await step(`Result: ${result.kind}`, { message: result.message });
  } catch (e) {
    const stopped = e.message === 'stopped';
    run.status = stopped ? 'stopped' : 'error';
    run.result = { kind: stopped ? 'stopped' : 'error', message: stopped ? 'Stopped by you' : e.message };
    await step(run.result.message);
  } finally {
    ctl = null;
    await persist();
  }
  return { ok: true };
}

// ------------------------------------------------------------ M1: project runs
// A project run works through that project's queue until the daily quota is
// used up, something needs the user, or the queue is empty. Every URL goes
// through the same verified single-URL flow above.

const sget = (k, fb) => S.get(k, fb);

async function notify(title, message, pk = null) {
  const settings = await S.getSettings();
  if (!settings.run.notify || !chrome.notifications?.create) return;
  // The id carries the property so a click can open it in Search Console.
  const id = `gsc-run|${Date.now()}|${pk || ''}`;
  try { chrome.notifications.create(id, { type: 'basic', iconUrl: 'icons/icon-128.png', title, message, buttons: pk ? [{ title: 'Open in Search Console' }] : [] }); } catch { /* ignore */ }
}

/** Notification click: open (or focus) the property in Search Console, where the panel lives. */
async function openFromNotification(id) {
  const pk = id.split('|').slice(2).join('|');
  const project = pk ? (await sget(S.K.projects, {}))[pk] : null;
  chrome.notifications.clear(id).catch?.(() => {});
  const url = project ? gscLinks.overview(project.propertyId, project.authuser) : 'https://search.google.com/search-console';
  const [open] = await chrome.tabs.query({ url: 'https://search.google.com/*' }).catch(() => []);
  const tab = open ? await chrome.tabs.update(open.id, { active: true, url: project ? url : open.url }) : await chrome.tabs.create({ url });
  if (tab?.windowId) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  chrome.sidePanel?.open?.({ tabId: tab.id }).catch(() => {}); // allowed only if Chrome counts the click as a gesture
}
chrome.notifications?.onClicked?.addListener((id) => { if (id.startsWith('gsc-run|')) openFromNotification(id); });
chrome.notifications?.onButtonClicked?.addListener((id) => { if (id.startsWith('gsc-run|')) openFromNotification(id); });

/** Fetch the project's sitemaps and fold the result into Library and Queue. */
async function refreshProject(pk) {
  const projects = await sget(S.K.projects, {});
  const project = projects[pk];
  if (!project) return { ok: false, error: 'Unknown project' };
  if (!project.sitemaps?.length) return { ok: false, error: 'No sitemap yet. Add one in the Library tab.' };

  const entries = [];
  const okSitemaps = [];
  const sitemaps = [];
  let failed = 0;
  for (const sm of project.sitemaps) {
    const r = await fetchSitemapTree(sm.url);
    entries.push(...r.urls);
    okSitemaps.push(...r.sitemaps);
    const err = r.errors.find((e) => e.sitemap === sm.url) || (r.sitemaps.length ? null : r.errors[0]);
    if (err) failed++;
    sitemaps.push({ ...sm, status: err ? 'error' : 'ok', error: err?.error || '', lastFetchedAt: Date.now(), count: r.urls.length });
  }
  if (failed === project.sitemaps.length) {
    await S.update(S.K.projects, (p) => { if (p[pk]) p[pk].sitemaps = sitemaps; return p; }, {});
    return { ok: false, error: sitemaps[0]?.error || 'Could not read the sitemap' };
  }

  const now = Date.now();
  const lib = await sget(S.K.library(pk), {});
  const first = Object.keys(lib).length === 0;
  const m = mergeLibrary(lib, entries, { propertyId: project.propertyId, okSitemaps }, now);
  // First import fills the Library only: nobody wants 5,000 URLs queued by surprise.
  const changes = { added: first ? [] : m.added, updated: m.updated, removed: m.removed };
  const queue = await sget(S.K.queue(pk), {});
  const applied = applyChanges({ queue, library: m.library, changes, rules: project.rules }, now);

  await S.set(S.K.library(pk), m.library);
  await S.update(S.K.queue(pk), () => applied.queue, {});
  const summary = first ? `${m.added.length} URLs imported` : changeSummary({ ...m, added: m.added });
  await S.update(S.K.projects, (p) => {
    const x = p[pk];
    if (!x) return p;
    x.sitemaps = sitemaps;
    x.lastRefreshAt = now;
    x.lastmodUnreliable = m.lastmodUnreliable;
    // Slugs are typed against the site's real address (www or not), unless you set one.
    if (!x.hostCustom) x.host = dominantOrigin(Object.keys(m.library)) || x.host;
    x.pendingUpdates = [...new Set([...(x.pendingUpdates || []), ...applied.pendingUpdates])];
    if (first || m.added.length || m.updated.length || m.removed.length) x.lastChange = { at: now, summary, queued: applied.counts.queuedNew };
    return p;
  }, {});
  return { ok: true, first, summary, added: m.added.length, updated: m.updated.length, removed: m.removed.length, queued: applied.counts.queuedNew, outside: m.outside };
}

/** The origin most sitemap URLs use, e.g. "https://www.example.com". */
export function dominantOrigin(urls) {
  const n = new Map();
  for (const u of urls) { try { const o = new URL(u).origin; n.set(o, (n.get(o) || 0) + 1); } catch { /* skip */ } }
  let best = null;
  for (const [o, c] of n) if (!best || c > best[1]) best = [o, c];
  return best?.[0] || null;
}

const patchItem = (pk, url, fn) => S.update(S.K.queue(pk), (q) => { if (q[url]) q[url] = fn(q[url]); return q; }, {});

/** Keep what Google said about a page on its Library entry (feeds the Pages tab). */
async function noteGoogle(pk, url, result) {
  const g = googleStatus(result);
  if (!g) return;
  await S.update(S.K.library(pk), (lib) => { if (lib[url]) lib[url] = { ...lib[url], google: g }; return lib; }, {});
}

const BLOCKERS = ['signed_out', 'captcha', 'no_access', 'non_english'];

/**
 * Look again at URLs we requested a while ago: inspect only, never click, no
 * quota. Indexed ones are marked done; ones still missing after two weeks go
 * to Needs you with Google's reason. Returns a stop reason or null.
 */
async function recheckRequested(pk, project, settings, { force = false } = {}) {
  const queue = await sget(S.K.queue(pk), {});
  const due = dueForCheck(Object.values(queue), Date.now(), force ? { minAge: 12 * 3600e3 } : undefined);
  let errorsInRow = 0;
  for (let n = 0; n < due.length; n++) {
    const item = due[n];
    if (ctl.abort) throw new Error('stopped');
    run.current = item.url;
    run.steps = [];
    run.checking = true;
    await step(`Checking ${item.url}`);
    let result;
    try {
      result = await flow({ propertyId: project.propertyId, authuser: project.authuser, url: item.url, dryRun: true, skipIndexed: false, skipRedirects: false, mode: settings.run.mode, keepOpen: false });
    } catch (e) {
      if (e.message === 'stopped') throw e;
      result = { kind: 'error', message: e.message };
    }
    if (BLOCKERS.includes(result.kind)) return result.kind;
    const now = Date.now();
    const next = applyCheck(item, result, now);
    if (next !== item) {
      await patchItem(pk, item.url, (i) => (i.status === 'requested' ? applyCheck(i, result, now) : i));
      await noteGoogle(pk, item.url, result);
      run.tally.recheck = (run.tally.recheck || 0) + 1;
      if (next.status === 'indexed') run.tally.nowIndexed = (run.tally.nowIndexed || 0) + 1;
      errorsInRow = 0;
    } else errorsInRow++;
    await S.addHistory({ at: now, pk, url: item.url, kind: next !== item ? 'recheck' : result.kind, message: next !== item ? next.lastMessage : (result.message || 'Could not read the status'), trigger: run.trigger, dryRun: false, reason: result.google?.reason || '' });
    if (errorsInRow >= settings.run.maxConsecutiveErrors) return null;
    if (n < due.length - 1) {
      await step('Pausing between URLs');
      const end = Date.now() + randomBetween(settings.run.minDelaySec, settings.run.maxDelaySec) * 1000;
      while (Date.now() < end) { if (ctl.abort) throw new Error('stopped'); await persist(); await sleep(Math.min(1000, end - Date.now())); }
    }
  }
  run.checking = false;
  return null;
}

async function runProject(pk, { trigger = 'manual', dryRun = false, checkOnly = false } = {}) {
  await startup;
  if (ctl) return { ok: false, error: 'A run is already in progress' };
  ctl = { abort: false };
  const settings = await S.getSettings();
  const projects = await sget(S.K.projects, {});
  const project = projects[pk];
  if (!project) { ctl = null; return { ok: false, error: 'Unknown project' }; }

  run = {
    id: Date.now(), kind: 'project', status: 'running', pk, trigger, dryRun, checkOnly,
    params: { propertyId: project.propertyId, authuser: project.authuser, dryRun },
    startedAt: Date.now(), steps: [], stage: 'starting', captureCount: 0, result: null,
    done: 0, current: null, tally: {},
  };
  await persist();
  await S.setAttention(pk, null);

  const cfgQ = S.quotaConfig(settings, project);
  const scope = S.quotaScopeKey(settings, project, pk);
  const attempted = new Set();
  let stopReason = 'empty';
  let errorsInRow = 0;
  let silent = 0;
  const maxItems = dryRun ? 3 : Infinity;

  try {
    if (settings.run.refreshSitemaps && project.sitemaps?.length && !dryRun && !checkOnly) {
      await step('Checking the sitemap for changes');
      const r = await refreshProject(pk).catch((e) => ({ ok: false, error: e.message }));
      if (!r.ok) await step(`Sitemap check skipped: ${r.error}`);
    }

    while (!checkOnly && attempted.size < maxItems) {
      if (ctl.abort) throw new Error('stopped');
      const qstate = await sget(S.K.quota(scope), emptyQuotaState());
      const usage = quotaUsage(qstate, cfgQ, Date.now());
      if (!dryRun && usage.remaining <= 0) { stopReason = 'quota'; break; }

      const queue = await sget(S.K.queue(pk), {});
      const [item] = nextBatch(Object.values(queue).filter((i) => !attempted.has(i.url)), 1, Date.now());
      if (!item) { stopReason = 'empty'; break; }
      attempted.add(item.url);

      if (!dryRun) await patchItem(pk, item.url, (i) => ({ ...i, status: 'working' }));
      run.current = item.url;
      run.steps = [];
      run.clickedAt = null;
      await step(`Working on ${item.url}`);

      const p = {
        propertyId: project.propertyId, authuser: project.authuser, url: item.url, dryRun,
        skipIndexed: settings.run.skipIndexed && !requestsAnyway(item), skipRedirects: settings.run.skipRedirects,
        mode: settings.run.mode, keepOpen: false,
      };
      let result;
      try {
        if (!dryRun && ((await store.get(LEDGER)) || {})[item.url] && Date.now() - ((await store.get(LEDGER))[item.url]) < LEDGER_MS) {
          result = { kind: 'unknown', clicked: true, message: 'Already clicked in the last 24 hours; not requested again. Check it in Search Console.' };
        } else {
          result = await flow(p);
        }
      } catch (e) {
        if (e.message === 'stopped') {
          // Stopped mid-URL: if we had already clicked, the outcome is unknown.
          if (!dryRun) await patchItem(pk, item.url, (i) => applyResult({ ...i, status: 'queued' }, run.clickedAt ? { kind: 'unknown', clicked: true, message: 'Stopped right after clicking; outcome unknown. Check it in Search Console.' } : { kind: 'signed_out', message: 'Stopped' }, Date.now()));
          throw e;
        }
        result = { kind: 'error', message: e.message, clicked: !!run.clickedAt };
      }
      if (run.clickedAt && result.kind !== 'submitted') result.clicked = true;

      run.done++;
      run.tally[result.kind] = (run.tally[result.kind] || 0) + 1;
      const now = Date.now();
      await S.addHistory({ at: now, pk, url: item.url, kind: result.kind, message: result.message || '', trigger, dryRun, reason: result.google?.reason || '', ...(result.wasOnGoogle ? { again: true } : {}) });
      await noteGoogle(pk, item.url, result);

      if (!dryRun) {
        await patchItem(pk, item.url, (i) => applyResult(i, result, now));
        if (result.kind === 'submitted') await S.update(S.K.quota(scope), (st) => recordSuccess(st, now), emptyQuotaState());
        if (result.kind === 'quota_exceeded') await S.update(S.K.quota(scope), (st) => recordQuotaHit(st, cfgQ, now), emptyQuotaState());
      }
      await step(`${item.url}: ${result.kind}`, { message: result.message });

      // What to do next depends on what happened.
      silent = result.kind === 'timeout' && result.clicked ? silent + 1 : (result.kind === 'submitted' ? 0 : silent);
      const bad = ['error', 'timeout', 'unknown'].includes(result.kind);
      errorsInRow = bad ? errorsInRow + 1 : 0;

      if (result.kind === 'quota_exceeded') { stopReason = 'quota_hit'; break; }
      if (silent >= 2) {
        // Search Console didn't confirm two requests in a row. That isn't proof
        // the limit is used up, so stop for now without blocking the property;
        // those URLs are looked up again later instead of being requested twice.
        stopReason = 'no_answer';
        break;
      }
      if (result.kind === 'signed_out') { stopReason = 'signed_out'; break; }
      if (['captcha', 'no_access', 'non_english'].includes(result.kind)) { stopReason = result.kind; break; }
      if (errorsInRow >= settings.run.maxConsecutiveErrors) { stopReason = 'errors'; break; }
      if (attempted.size >= maxItems) break;
      if (!nextBatch(Object.values(await sget(S.K.queue(pk), {})).filter((i) => !attempted.has(i.url)), 1, Date.now()).length) { stopReason = 'empty'; break; }

      await step('Pausing between URLs');
      const wait = randomBetween(settings.run.minDelaySec, settings.run.maxDelaySec) * 1000;
      const end = Date.now() + wait;
      while (Date.now() < end) { if (ctl.abort) throw new Error('stopped'); await persist(); await sleep(Math.min(1000, end - Date.now())); }
    }

    // Requests used up (or nothing left): spend the rest of the run on looking
    // at what we requested earlier. Inspection costs no quota.
    if (!dryRun && (checkOnly || ['empty', 'quota', 'quota_hit', 'quota_silent', 'no_answer'].includes(stopReason))) {
      const blocked = await recheckRequested(pk, project, settings, { force: checkOnly });
      if (blocked) stopReason = blocked;
      else if (checkOnly) stopReason = 'checked';
    }

    const needsYou = { signed_out: 'Sign in to Google, then run again.', captcha: 'Google showed a CAPTCHA. Open Search Console, solve it, then run again.', no_access: 'This account cannot open the property.', non_english: 'Set Search Console to English.', errors: 'Several URLs failed in a row. Check the Activity tab.', no_answer: 'Search Console did not confirm the last 2 requests. Stopped for now; they will be checked again.' };
    if (needsYou[stopReason] && !dryRun) {
      const value = { kind: stopReason, message: needsYou[stopReason] };
      if (stopReason === 'signed_out') {
        // The account is signed out, so every project on it is affected.
        for (const [k, pr] of Object.entries(projects)) if (pr.authuser === project.authuser) await S.setAttention(k, value);
      } else await S.setAttention(pk, value);
    }
    run.status = 'done';
    run.result = { kind: 'project_done', stopReason, tally: run.tally, done: run.done };
    await step(`Finished: ${stopReason}`);
    if (!dryRun && run.done) {
      const sent = run.tally.submitted || 0;
      await notify(`${propertyLabel(project.propertyId)}: ${sent} URL${sent === 1 ? '' : 's'} requested`, needsYou[stopReason] || (stopReason === 'quota' ? 'Daily limit reached. The rest will go out next time.' : stopReason === 'quota_hit' ? 'Search Console said "Quota exceeded". It will try again later.' : 'Done.') + (run.tally.nowIndexed ? ` ${run.tally.nowIndexed} earlier request${run.tally.nowIndexed === 1 ? ' is' : 's are'} on Google now.` : ''), pk);
    }
  } catch (e) {
    const stopped = e.message === 'stopped';
    run.status = stopped ? 'stopped' : 'error';
    run.result = { kind: stopped ? 'stopped' : 'error', message: stopped ? 'Stopped by you' : e.message, tally: run.tally, done: run.done };
    await step(run.result.message);
  } finally {
    ctl = null;
    run.current = null;
    run.checking = false;
    await persist();
  }
  return { ok: true, stopReason: run.result?.stopReason };
}

/** Run every project that has auto-run on, one after another. */
async function runAll(trigger, dryRun = false, only = null) {
  const projects = await sget(S.K.projects, {});
  const blockedAccounts = new Set();
  for (const [pk, pr] of Object.entries(projects)) {
    if (trigger === 'schedule' && !pr.autoRunOn) continue;
    if (only && !only.has(pk)) continue;
    if (blockedAccounts.has(pr.authuser)) continue;
    const r = await runProject(pk, { trigger, dryRun });
    if (r.ok === false) break; // something else is running
    if (run?.result?.stopReason === 'signed_out') blockedAccounts.add(pr.authuser);
    if (run?.status === 'stopped') break;
  }
}


// ------------------------------------------------------------ persistence
// Everything lives in chrome.storage.local, which survives panel closes, browser
// and computer restarts, and extension updates. On every worker start we
// (1) upgrade old data to the current shape and (2) clean up after a run that
// was cut short, so nothing is stuck and nothing starts from blank.

export async function migrateStorage() {
  const all = await chrome.storage.local.get(null);
  const m = migrateData(all);
  if (m.tooNew) { await chrome.storage.local.set({ dataTooNew: true }); return { tooNew: true }; }
  if (m.changed) await chrome.storage.local.set(m.data);
  return { migrated: m.changed, from: m.from };
}

/** URLs left as "Working" by a run that died (browser closed, sleep, crash). */
export async function recoverInterrupted() {
  const all = await chrome.storage.local.get(null);
  const ledger = all.clickLedger || {};
  const patch = {};
  for (const [k, q] of Object.entries(all)) {
    if (!k.startsWith('queue:') || !q) continue;
    let touched = false;
    for (const it of Object.values(q)) {
      if (it.status !== 'working') continue;
      const clicked = ledger[it.url] && Date.now() - ledger[it.url] < LEDGER_MS;
      Object.assign(it, clicked
        ? { status: 'needs', lastResult: 'unknown', lastMessage: 'The browser closed right after requesting indexing, so the outcome is unknown. Check it in Search Console.' }
        : { status: 'queued' });
      touched = true;
    }
    if (touched) patch[k] = q;
  }
  if (all.run?.status === 'running' && all.run.kind === 'project' && Date.now() - (all.run.heartbeatAt || 0) > STALE_MS) {
    patch.run = { ...all.run, status: 'interrupted' };
  }
  if (Object.keys(patch).length) await chrome.storage.local.set(patch);
  return Object.keys(patch);
}

const startup = migrateStorage().then(recoverInterrupted).catch((e) => console.warn('startup', e));

const BACKUP_EVERY_MS = 7 * 24 * 3600e3;

/** Write a backup file into Downloads/SubmitURL (needs the optional downloads permission). */
export async function autoBackup(force = false) {
  const settings = await S.getSettings();
  if (!settings.backup.auto && !force) return { skipped: 'off' };
  const meta = await S.get(S.K.backupMeta, {});
  if (!force && Date.now() - (meta.lastAt || 0) < BACKUP_EVERY_MS) return { skipped: 'recent' };
  if (!chrome.downloads?.download) return { skipped: 'no permission' };
  try {
    const json = JSON.stringify(buildBackup(await chrome.storage.local.get(null)));
    const bytes = new TextEncoder().encode(json);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const day = new Date().toISOString().slice(0, 10);
    const file = `SubmitURL/backup-${day}.json`;
    await chrome.downloads.download({ url: `data:application/json;base64,${btoa(bin)}`, filename: file, conflictAction: 'uniquify', saveAs: false });
    await S.set(S.K.backupMeta, { lastAt: Date.now(), file });
    return { ok: true, file };
  } catch (e) {
    await S.set(S.K.backupMeta, { ...meta, error: e.message, errorAt: Date.now() });
    return { error: e.message };
  }
}

// ------------------------------------------------------------ M1: scheduler

const TICK = 'gsc-tick';
export { dueFor };

async function tick() {
  await startup;
  autoBackup().catch(() => {});
  if (ctl) return;
  const settings = await S.getSettings();
  const sched = await sget(S.K.scheduler, {});
  const now = new Date();
  // Each property has its own day: a check with nothing due uses up nothing.
  const due = [];
  await S.update(S.K.projects, (all) => {
    for (const [pk, p] of Object.entries(all || {})) {
      if (dueFor(settings, p, sched, now)) { p.lastAutoDay = dayKey(now); due.push(pk); }
    }
    return all;
  }, {});
  if (!due.length) return armNextRun();
  await S.set(S.K.scheduler, { lastRunDay: dayKey(now), lastRunAt: now.getTime() });
  try { await runAll('schedule', false, new Set(due)); } finally { armNextRun(); }
}

// The 15-minute check alone would start a 13:06 run as late as 13:20, while
// the panel says "in 1 min". So an extra alarm is set for the exact start
// time of the next automatic run; the 15-minute check stays as the backup
// that catches up after sleep.
const NEXT = 'gsc-next-run';
export async function armNextRun() {
  try {
    const settings = await S.getSettings();
    const sched = await sget(S.K.scheduler, {});
    const now = new Date();
    const times = Object.values(await sget(S.K.projects, {}))
      .map((p) => nextAutoAt(settings, p, sched, now)).filter((t) => t != null);
    if (!times.length) return chrome.alarms?.clear?.(NEXT);
    // A few seconds after the minute, so the run is already due when it fires.
    chrome.alarms?.create?.(NEXT, { when: Math.max(Math.min(...times) + 5000, Date.now() + 1000) });
  } catch (e) { console.warn('armNextRun', e); /* the 15-minute check still runs */ }
}

export const runScheduledNow = () => tick();

function ensureAlarm() {
  chrome.alarms?.get?.(TICK).then((a) => { if (!a) chrome.alarms.create(TICK, { periodInMinutes: 15, delayInMinutes: 1 }); });
}
chrome.alarms?.onAlarm?.addListener((a) => { if (a.name === TICK || a.name === NEXT) tick().catch(() => {}); });
// Re-aim the exact alarm whenever auto-run, the start time or a property changes.
chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area === 'local' && (changes[S.K.settings] || changes[S.K.projects])) armNextRun();
});
chrome.runtime.onInstalled?.addListener(ensureAlarm);
chrome.runtime.onStartup?.addListener(ensureAlarm);
ensureAlarm();
armNextRun();

// ------------------------------------------------------------ resume (single-URL tester)

function resumeRun(prev) {
  // If the interrupted run already clicked Request indexing, we can't know
  // whether Google accepted it: re-inspect only, never request again.
  const p = { ...prev.params, dryRun: prev.params.dryRun || !!prev.clickedAt, resumedAfterClick: !!prev.clickedAt };
  return runOne(p);
}

// ------------------------------------------------------------ messages

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'spike:run') {
    if (ctl) { sendResponse({ ok: false, error: 'A run is already in progress' }); return false; }
    runOne(msg.params); // runs in background; panel follows via storage
    sendResponse({ ok: true });
  } else if (msg?.type === 'spike:resume') {
    if (ctl) { sendResponse({ ok: false, error: 'A run is already in progress' }); return false; }
    store.get(RUN).then((prev) => { if (prev?.params && prev.status === 'running') resumeRun(prev); }).catch(() => {});
    sendResponse({ ok: true });
  } else if (msg?.type === 'run:project') {
    if (ctl) { sendResponse({ ok: false, error: 'A run is already in progress' }); return false; }
    runProject(msg.pk, { trigger: 'manual', dryRun: !!msg.dryRun });
    sendResponse({ ok: true });
  } else if (msg?.type === 'recheck:project') {
    if (ctl) { sendResponse({ ok: false, error: 'A run is already in progress' }); return false; }
    runProject(msg.pk, { trigger: 'manual', checkOnly: true });
    sendResponse({ ok: true });
  } else if (msg?.type === 'run:all') {
    if (ctl) { sendResponse({ ok: false, error: 'A run is already in progress' }); return false; }
    runAll('manual', !!msg.dryRun);
    sendResponse({ ok: true });
  } else if (msg?.type === 'backup:run') {
    autoBackup(true).then(sendResponse, (e) => sendResponse({ error: e.message }));
    return true;
  } else if (msg?.type === 'sitemap:refresh') {
    refreshProject(msg.pk).then(sendResponse, (e) => sendResponse({ ok: false, error: e.message }));
    return true;
  } else if (msg?.type === 'sitemap:discover') {
    discoverSitemaps(msg.propertyId).then((r) => sendResponse({ ok: true, ...r }), (e) => sendResponse({ ok: false, error: e.message }));
    return true;
  } else if (msg?.type === 'spike:stop') {
    if (ctl) ctl.abort = true;
    sendResponse({ ok: true });
  }
  return false;
});

// Firefox has no side panel; the panel opens in its sidebar instead, which
// belongs to the window rather than to one tab.
const sidebar = chrome.sidePanel ? null : (globalThis.browser?.sidebarAction || chrome.sidebarAction || null);

// Chrome: the panel lives only on Search Console tabs. Clicking the icon
// anywhere else takes you to Search Console (an open tab if there is one).
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false }).catch(() => {});
chrome.action?.onClicked?.addListener((tab) => {
  if (!tab?.id) return;
  if (sidebar) {
    // open() only works inside the click, so it goes first.
    sidebar.open().catch(() => {});
    if (!isGsc(tab.url)) goToSearchConsole(tab).catch(() => {});
    return;
  }
  if (isGsc(tab.url)) {
    // open() only works inside the click, so nothing is awaited before it.
    chrome.sidePanel.setOptions({ tabId: tab.id, path: 'src/panel/panel.html', enabled: true }).catch(() => {});
    chrome.sidePanel.open({ tabId: tab.id }).catch(() => {});
    return;
  }
  goToSearchConsole(tab).catch(() => {});
});

async function goToSearchConsole(from) {
  const tabs = await chrome.tabs.query({ url: 'https://search.google.com/search-console*' });
  const mine = tabs.find((t) => t.windowId === from.windowId) || tabs[0];
  if (mine) {
    await chrome.tabs.update(mine.id, { active: true });
    if (mine.windowId !== from.windowId) await chrome.windows.update(mine.windowId, { focused: true });
    return;
  }
  const projects = await sget(S.K.projects, {});
  const ui = (await chrome.storage.local.get('ui')).ui || {};
  const p = projects[ui.pk] || Object.values(projects)[0];
  await chrome.tabs.create({ url: p ? gscLinks.overview(p.propertyId, p.authuser) : 'https://search.google.com/search-console', windowId: from.windowId, index: from.index + 1 });
}

const isGsc = (url) => /^https:\/\/search\.google\.com\//.test(url || '');
async function syncPanel(tabId, url) {
  if (!chrome.sidePanel) return;
  try {
    if (isGsc(url)) await chrome.sidePanel.setOptions({ tabId, path: 'src/panel/panel.html', enabled: true });
    else await chrome.sidePanel.setOptions({ tabId, enabled: false });
  } catch { /* tab gone */ }
}
chrome.tabs.query?.({})?.then?.((tabs) => tabs.forEach((t) => syncPanel(t.id, t.url))).catch?.(() => {});
chrome.tabs.onActivated?.addListener(async ({ tabId }) => { const t = await chrome.tabs.get(tabId).catch(() => null); if (t) syncPanel(tabId, t.url); });
chrome.tabs.onUpdated.addListener((tabId, info, tab) => { if (info.url || info.status) syncPanel(tabId, tab?.url || info.url); });

