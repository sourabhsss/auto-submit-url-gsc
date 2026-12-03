// The Library holds every URL we know about (from sitemaps or added by hand).
// It does nothing on its own. This file works out what changed after a sitemap
// refresh and which of those changes should touch the Queue. Pure functions.

import { urlInProperty } from './util.js';
import { matchPattern } from './slug.js';
import { newItem, requeue, REREQUEST_COOLDOWN_MS } from './queue.js';

const t = (s) => { const n = Date.parse(s); return Number.isFinite(n) ? n : null; };

export function newLibraryItem(url, { source = 'manual', sitemap = null, lastmod = null } = {}, now = Date.now()) {
  return { url, source, sitemap, lastmod, inSitemap: source === 'sitemap', addedAt: now, google: null, removedAt: null };
}

/**
 * Merge a fresh sitemap fetch into the library.
 * @param {Object} lib  { [url]: LibraryItem }
 * @param {{loc, lastmod, sitemap}[]} entries  everything fetched
 * @param {string[]} okSitemaps  sitemap files that were fetched successfully
 *        (URLs from a file that failed are never marked removed)
 * @returns {{library, added, updated, removed, outside, lastmodUnreliable}}
 */
export function mergeLibrary(lib, entries, { propertyId, okSitemaps = [] }, now = Date.now()) {
  const next = { ...lib };
  const added = [];
  let updated = [];
  const removed = [];
  let outside = 0;
  const seen = new Set();
  const ok = new Set(okSitemaps);

  for (const e of entries) {
    const url = String(e.loc || '').trim();
    if (!url) continue;
    if (propertyId && !urlInProperty(url, propertyId)) { outside++; continue; }
    seen.add(url);
    const cur = lib[url];
    if (!cur) {
      next[url] = newLibraryItem(url, { source: 'sitemap', sitemap: e.sitemap, lastmod: e.lastmod }, now);
      added.push(url);
      continue;
    }
    const before = t(cur.lastmod), after = t(e.lastmod);
    if (before != null && after != null && after > before) updated.push(url);
    next[url] = { ...cur, sitemap: e.sitemap, lastmod: e.lastmod || cur.lastmod, inSitemap: true, removedAt: null };
    if (cur.source !== 'sitemap' && e.sitemap) next[url].source = 'sitemap';
  }

  for (const [url, cur] of Object.entries(lib)) {
    if (seen.has(url) || cur.source !== 'sitemap' || cur.inSitemap === false) continue;
    if (!ok.has(cur.sitemap)) continue; // its sitemap didn't load this time: don't guess
    next[url] = { ...cur, inSitemap: false, removedAt: now };
    removed.push(url);
  }

  // Some CMSs stamp every URL "modified now" on every build; that is noise.
  const existing = entries.filter((e) => lib[e.loc]).length;
  const lastmodUnreliable = existing >= 20 && updated.length / existing > 0.8;
  if (lastmodUnreliable) updated = [];

  return { library: next, added, updated, removed, outside, lastmodUnreliable };
}

export const DEFAULT_RULES = {
  newToQueue: true,
  newPriority: 'normal',
  patterns: [], // [{ pattern: '/blog/*', priority: 'high' }]
  updated: 'ask', // 'ask' | 'auto' | 'off'
};

export function priorityFor(url, rules) {
  for (const r of rules.patterns || []) if (r.pattern && matchPattern(r.pattern, url)) return r.priority || 'normal';
  return rules.newPriority || 'normal';
}

/**
 * Decide what a sitemap change does to the queue.
 * @returns {{queue, pendingUpdates: string[], counts}}
 */
export function applyChanges({ queue, library, changes, rules }, now = Date.now()) {
  const q = { ...queue };
  const pending = [];
  const counts = { queuedNew: 0, removedFromQueue: 0, requeued: 0, asked: 0, noted: 0 };
  const r = { ...DEFAULT_RULES, ...rules };

  for (const url of changes.added) {
    if (!r.newToQueue || q[url]) continue;
    q[url] = newItem(url, { priority: priorityFor(url, r), source: 'sitemap', note: 'New in sitemap' }, now);
    counts.queuedNew++;
  }

  for (const url of changes.removed) {
    const it = q[url];
    if (it && (it.status === 'queued' || it.status === 'retry')) {
      delete q[url];
      counts.removedFromQueue++;
    }
  }

  for (const url of changes.updated) {
    const it = q[url];
    if (!it) {
      // Not in the queue: only worth a suggestion if Google already shows it as indexed.
      if (library[url]?.google?.indexed && r.updated === 'ask') { pending.push(url); counts.asked++; }
      continue;
    }
    switch (it.status) {
      case 'queued':
      case 'retry':
        q[url] = { ...it, note: 'Updated in sitemap' };
        break;
      case 'requested':
        if (it.requestedAt && now - it.requestedAt < REREQUEST_COOLDOWN_MS) {
          q[url] = { ...it, updatedSinceRequest: true };
          counts.noted++;
        } else if (r.updated === 'auto') { q[url] = requeue(it, { now }); counts.requeued++; }
        else if (r.updated === 'ask') { pending.push(url); counts.asked++; }
        break;
      case 'indexed':
        if (r.updated === 'auto') { q[url] = requeue({ ...it, note: 'Updated page' }, { now }); counts.requeued++; }
        else if (r.updated === 'ask') { pending.push(url); counts.asked++; }
        break;
      case 'needs':
        // The fix may have shipped: try once more automatically.
        if (!it.requeuedForUpdate) {
          q[url] = { ...requeue(it, { now }), requeuedForUpdate: true, note: 'Updated: retrying' };
          counts.requeued++;
        }
        break;
      default:
    }
  }
  return { queue: q, pendingUpdates: pending, counts };
}

/** One-line summary: "+8 new · 12 updated · 3 removed". */
export function changeSummary(c) {
  const parts = [];
  if (c.added.length) parts.push(`+${c.added.length} new`);
  if (c.updated.length) parts.push(`${c.updated.length} updated`);
  if (c.removed.length) parts.push(`${c.removed.length} removed`);
  if (c.outside) parts.push(`${c.outside} outside this property`);
  return parts.join(' · ') || 'no changes';
}
