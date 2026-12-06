import test from 'node:test';
import assert from 'node:assert/strict';
import { newItem, applyResult, nextBatch, pendingInOrder, etaLabel, compareItems, requeue, inCooldown, requestsAnyway, MAX_ATTEMPTS } from '../src/lib/queue.js';
import { resolveInput, searchMatch, matchPattern } from '../src/lib/slug.js';
import { mergeLibrary, applyChanges, changeSummary, priorityFor } from '../src/lib/library.js';
import { discoverSitemaps, candidateOrigins, sitemapsFromRobots } from '../src/lib/discover.js';
import { fixHint, isSkippableReason } from '../src/lib/hints.js';

const NOW = Date.UTC(2026, 11, 3, 10);
const H = 3600e3, D = 24 * H;

test('queue ordering: pinned, then priority, then oldest', () => {
  const a = newItem('https://a.com/a', { priority: 'low' }, 1);
  const b = newItem('https://a.com/b', { priority: 'high' }, 3);
  const c = newItem('https://a.com/c', { priority: 'high' }, 2);
  const d = newItem('https://a.com/d', { priority: 'low', pinned: true }, 4);
  assert.deepEqual([a, b, c, d].sort(compareItems).map((i) => i.url.slice(-1)), ['d', 'c', 'b', 'a']);
  assert.equal(nextBatch([a, b, c, d], 2, NOW).length, 2);
});

test('applyResult: every outcome lands in the right status', () => {
  const it = newItem('https://a.com/x');
  assert.equal(applyResult(it, { kind: 'submitted' }, NOW).status, 'requested');
  assert.equal(applyResult(it, { kind: 'submitted' }, NOW).requestedAt, NOW);
  assert.equal(applyResult(it, { kind: 'already_indexed' }, NOW).status, 'indexed');
  for (const k of ['rejected', 'not_in_property', 'skipped']) assert.equal(applyResult(it, { kind: k }, NOW).status, 'needs');
  // blockers aren't the URL's fault: keeps its place, no attempt counted
  for (const k of ['quota_exceeded', 'captcha', 'signed_out', 'no_access', 'non_english']) {
    const r = applyResult(it, { kind: k }, NOW);
    assert.equal(r.status, 'queued'); assert.equal(r.attempts, 0);
  }
});

test('retries back off 1h, 2h, then give up as Needs you', () => {
  let it = newItem('https://a.com/x');
  it = applyResult(it, { kind: 'timeout' }, NOW);
  assert.equal(it.status, 'retry'); assert.equal(it.nextTryAt, NOW + H);
  assert.equal(nextBatch([it], 5, NOW).length, 0);            // not yet
  assert.equal(nextBatch([it], 5, NOW + H).length, 1);        // due
  it = applyResult(it, { kind: 'error' }, NOW + H);
  assert.equal(it.nextTryAt, NOW + H + 2 * H);
  for (let i = it.attempts; i < MAX_ATTEMPTS; i++) it = applyResult(it, { kind: 'error', message: 'boom' }, NOW);
  assert.equal(it.status, 'needs'); assert.match(it.lastMessage, /Gave up after 3 tries/);
  assert.equal(requeue(it).status, 'queued'); assert.equal(requeue(it).attempts, 0);
});

test('ETA labels and cooldown', () => {
  assert.equal(etaLabel(0, 10), 'next run');
  assert.equal(etaLabel(9, 10), 'next run');
  assert.equal(etaLabel(10, 10), 'tomorrow');
  assert.equal(etaLabel(35, 10), 'in ~3 days');
  assert.equal(etaLabel(5, 10, 6), 'tomorrow'); // 6 already used today
  const r = applyResult(newItem('https://a.com/x'), { kind: 'submitted' }, NOW);
  assert.ok(inCooldown(r, NOW + 2 * D)); assert.ok(!inCooldown(r, NOW + 8 * D));
});

test('resolveInput: URLs, slugs, bare domains, dupes, outside, invalid', () => {
  const r = resolveInput('https://a.com/x, /pricing\nblog/post a.com/y https://other.com/z  pricing /pricing', 'https://a.com', 'sc-domain:a.com');
  assert.deepEqual(r.urls, ['https://a.com/x', 'https://a.com/pricing', 'https://a.com/blog/post', 'https://a.com/y', 'https://a.com/pricing'].filter((u, i, a) => a.indexOf(u) === i));
  assert.deepEqual(r.outside, ['https://other.com/z']);
  const f = resolveInput('index.html', 'https://a.com', 'sc-domain:a.com'); // a file, not a domain
  assert.deepEqual(f.urls, ['https://a.com/index.html']);
  assert.deepEqual(resolveInput('/x', '', '').invalid, ['/x']); // no base host to resolve a slug against
});

test('searchMatch: substring, glob, exclusion', () => {
  const u = 'https://a.com/blog/launch-post?x=1';
  assert.ok(searchMatch('launch', u));
  assert.ok(searchMatch('/blog/*', u));
  assert.ok(searchMatch('blog launch', u));
  assert.ok(!searchMatch('blog -launch', u));
  assert.ok(!searchMatch('/docs/*', u));
  assert.ok(searchMatch('', u));
  assert.ok(matchPattern('*launch*', u));
});

const entries = (...locs) => locs.map(([loc, lastmod]) => ({ loc, lastmod, sitemap: 'https://a.com/s.xml' }));
const P = 'sc-domain:a.com';

test('mergeLibrary: new, updated, removed, outside; failed sitemap never removes', () => {
  let lib = mergeLibrary({}, entries(['https://a.com/1', '2026-01-01'], ['https://a.com/2', '2026-01-01'], ['https://b.com/x']), { propertyId: P, okSitemaps: ['https://a.com/s.xml'] }, NOW);
  assert.deepEqual(lib.added, ['https://a.com/1', 'https://a.com/2']);
  assert.equal(lib.outside, 1);
  const l2 = mergeLibrary(lib.library, entries(['https://a.com/1', '2026-02-01'], ['https://a.com/3']), { propertyId: P, okSitemaps: ['https://a.com/s.xml'] }, NOW);
  assert.deepEqual(l2.updated, ['https://a.com/1']);
  assert.deepEqual(l2.added, ['https://a.com/3']);
  assert.deepEqual(l2.removed, ['https://a.com/2']);
  assert.equal(l2.library['https://a.com/2'].inSitemap, false);
  // sitemap failed to load -> nothing is declared removed
  const l3 = mergeLibrary(l2.library, [], { propertyId: P, okSitemaps: [] }, NOW);
  assert.deepEqual(l3.removed, []);
  // manual URLs are never removed
  const withManual = { ...l2.library, 'https://a.com/m': { url: 'https://a.com/m', source: 'manual', inSitemap: false } };
  assert.deepEqual(mergeLibrary(withManual, [], { propertyId: P, okSitemaps: ['https://a.com/s.xml'] }, NOW).removed.includes('https://a.com/m'), false);
  assert.match(changeSummary(l2), /\+1 new · 1 updated · 1 removed/);
});

test('mergeLibrary: a sitemap that stamps everything "modified" is flagged, changes ignored', () => {
  const urls = Array.from({ length: 30 }, (_, i) => `https://a.com/p${i}`);
  const first = mergeLibrary({}, urls.map((loc) => ({ loc, lastmod: '2026-01-01', sitemap: 's' })), { propertyId: P, okSitemaps: ['s'] }, NOW);
  const second = mergeLibrary(first.library, urls.map((loc) => ({ loc, lastmod: '2026-03-01', sitemap: 's' })), { propertyId: P, okSitemaps: ['s'] }, NOW);
  assert.equal(second.lastmodUnreliable, true);
  assert.deepEqual(second.updated, []);
});

test('applyChanges: rules decide what touches the queue', () => {
  const rules = { newToQueue: true, newPriority: 'normal', patterns: [{ pattern: '/blog/*', priority: 'high' }], updated: 'ask' };
  assert.equal(priorityFor('https://a.com/blog/x', rules), 'high');
  assert.equal(priorityFor('https://a.com/x', rules), 'normal');

  const at = (status, extra = {}) => ({ ...newItem('u'), status, ...extra });
  const queue = {
    'https://a.com/queued': { ...at('queued'), url: 'https://a.com/queued' },
    'https://a.com/idx': { ...at('indexed'), url: 'https://a.com/idx' },
    'https://a.com/recent': { ...at('requested', { requestedAt: NOW - D }), url: 'https://a.com/recent' },
    'https://a.com/old': { ...at('requested', { requestedAt: NOW - 10 * D }), url: 'https://a.com/old' },
    'https://a.com/needs': { ...at('needs'), url: 'https://a.com/needs' },
    'https://a.com/gone': { ...at('queued'), url: 'https://a.com/gone' },
  };
  const changes = { added: ['https://a.com/blog/new', 'https://a.com/plain'], updated: ['https://a.com/queued', 'https://a.com/idx', 'https://a.com/recent', 'https://a.com/old', 'https://a.com/needs'], removed: ['https://a.com/gone'] };
  const r = applyChanges({ queue, library: {}, changes, rules }, NOW);
  assert.equal(r.queue['https://a.com/blog/new'].priority, 'high');
  assert.equal(r.queue['https://a.com/plain'].priority, 'normal');
  assert.equal(r.queue['https://a.com/gone'], undefined);                       // removed while queued -> dropped
  assert.equal(r.queue['https://a.com/recent'].updatedSinceRequest, true);      // within cooldown: noted only
  assert.equal(r.queue['https://a.com/recent'].status, 'requested');
  assert.deepEqual(r.pendingUpdates.sort(), ['https://a.com/idx', 'https://a.com/old']); // 'ask' -> suggestion card
  assert.equal(r.queue['https://a.com/needs'].status, 'queued');                // fix may have shipped: retry once
  assert.equal(r.queue['https://a.com/needs'].requeuedForUpdate, true);
  // 'auto' requeues instead of asking; 'off' does nothing
  const auto = applyChanges({ queue, library: {}, changes, rules: { ...rules, updated: 'auto' } }, NOW);
  assert.equal(auto.queue['https://a.com/idx'].status, 'queued');
  const off = applyChanges({ queue, library: {}, changes, rules: { ...rules, updated: 'off' } }, NOW);
  assert.equal(off.queue['https://a.com/idx'].status, 'indexed'); assert.deepEqual(off.pendingUpdates, []);
  // needs-you only auto-retries once
  const again = applyChanges({ queue: { ...r.queue, 'https://a.com/needs': { ...r.queue['https://a.com/needs'], status: 'needs' } }, library: {}, changes: { added: [], removed: [], updated: ['https://a.com/needs'] }, rules }, NOW);
  assert.equal(again.queue['https://a.com/needs'].status, 'needs');
});

test('discovery: robots.txt first, then common paths; none found', async () => {
  const xml = '<urlset><url><loc>https://a.com/x</loc></url></urlset>';
  const mk = (files) => async (u) => files[u]
    ? { ok: true, text: async () => files[u], arrayBuffer: async () => new TextEncoder().encode(files[u]).buffer }
    : { ok: false, status: 404 };
  assert.deepEqual(candidateOrigins('sc-domain:a.com'), ['https://a.com', 'https://www.a.com']);
  assert.deepEqual(candidateOrigins('https://a.com/blog/'), ['https://a.com']);
  assert.deepEqual(sitemapsFromRobots('User-agent: *\nSitemap: https://a.com/m.xml\nsitemap:https://a.com/n.xml'), ['https://a.com/m.xml', 'https://a.com/n.xml']);

  let r = await discoverSitemaps(P, { fetchFn: mk({ 'https://a.com/robots.txt': 'Sitemap: https://a.com/custom.xml', 'https://a.com/custom.xml': xml }) });
  assert.deepEqual(r.found, [{ url: 'https://a.com/custom.xml', via: 'robots.txt' }]);
  r = await discoverSitemaps(P, { fetchFn: mk({ 'https://www.a.com/sitemap_index.xml': xml }) }); // only www has it
  assert.deepEqual(r.found, [{ url: 'https://www.a.com/sitemap_index.xml', via: 'common path' }]);
  assert.equal(r.origin, 'https://www.a.com');
  r = await discoverSitemaps(P, { fetchFn: mk({ 'https://a.com/sitemap.xml': '<html>not a sitemap</html>' }) });
  assert.deepEqual(r.found, []);
});

test('hints', () => {
  assert.match(fixHint('Excluded by ‘noindex’ tag'), /noindex/);
  assert.match(fixHint('Blocked by robots.txt'), /robots\.txt/);
  assert.match(fixHint('Discovered - currently not indexed'), /not crawled it yet/);
  assert.equal(fixHint('something unrelated'), null);
  assert.ok(isSkippableReason('Page with redirect'));
  assert.ok(isSkippableReason('Duplicate without user-selected canonical'));
  assert.ok(!isSkippableReason('URL is unknown to Google'));
});

test('a click with an unknown outcome is never retried automatically', () => {
  const r = applyResult(newItem('https://a.com/x'), { kind: 'timeout', clicked: true, message: 'No result' }, NOW);
  assert.equal(r.status, 'needs');
  assert.equal(nextBatch([r], 5, NOW + 99 * D).length, 0);
  assert.equal(applyResult(newItem('https://a.com/x'), { kind: 'quota_exceeded', clicked: true }, NOW).status, 'queued');
});

test('Google\'s own error dialog after a click is a known failure: retry later, not "outcome unknown"', () => {
  const r = applyResult(newItem('https://a.com/x'), { kind: 'error', clicked: true, explicit: true, message: 'We had a problem submitting your indexing request' }, NOW);
  assert.equal(r.status, 'retry');
  assert.equal(r.nextTryAt, NOW + H);
});

test('status re-check: who is due, and what a look at Google changes', async () => {
  const { dueForCheck, applyCheck, googleStatus } = await import('../src/lib/queue.js');
  const D = 86400e3; const now = 100 * D;
  const req = (u, requestedAt, extra = {}) => ({ ...newItem(u), status: 'requested', requestedAt, ...extra });
  const items = [req('a', now - 5 * D), req('b', now - 1 * D), req('c', now - 9 * D, { lastCheckedAt: now - D }), req('d', now - 9 * D, { lastCheckedAt: now - 4 * D }), { ...newItem('e'), status: 'queued' }];
  assert.deepEqual(dueForCheck(items, now).map((i) => i.url), ['a', 'd']);
  assert.deepEqual(dueForCheck(items, now, { minAge: 0.5 * D }).map((i) => i.url), ['a', 'd', 'b', 'c']);

  const seen = (inspection, reason) => ({ kind: 'dry_run', inspection, google: { verdict: 'v', reason } });
  assert.equal(applyCheck(items[0], seen('on_google_issues', 'Page is indexed'), now).status, 'indexed');
  const still = applyCheck(items[0], seen('not_on_google', 'Crawled'), now);
  assert.equal(still.status, 'requested');
  assert.equal(still.lastCheckedAt, now);
  assert.equal(applyCheck(req('x', now - 15 * D), seen('not_on_google', 'Crawled'), now).status, 'needs');
  assert.equal(applyCheck(items[0], { kind: 'timeout', message: 'slow' }, now), items[0]); // nothing learned
  assert.equal(applyCheck(items[0], { kind: 'not_in_property' }, now).status, 'needs');

  assert.equal(googleStatus({ kind: 'already_indexed', google: { verdict: 'URL is on Google', reason: '' } }, 1).indexed, true);
  assert.equal(googleStatus({ kind: 'submitted', google: { verdict: 'URL is not on Google', reason: 'x' } }, 1).indexed, false);
  assert.equal(googleStatus({ kind: 'error' }), null);
});

test('requestsAnyway: only pages the user chose skip the already-on-Google check', () => {
  assert.equal(requestsAnyway(newItem('https://a.com/x', { source: 'sitemap' })), false);
  assert.equal(requestsAnyway(newItem('https://a.com/x', { source: 'library' })), false);
  assert.equal(requestsAnyway(newItem('https://a.com/x', { source: 'manual' })), true);
  assert.equal(requestsAnyway(newItem('https://a.com/x', { source: 'sitemap', priority: 'high' })), false); // path rule
  assert.equal(requestsAnyway({ ...newItem('https://a.com/x', { source: 'sitemap', priority: 'high' }), userPriority: true }), true);
  assert.equal(requestsAnyway(newItem('https://a.com/x', { source: 'library', priority: 'high' })), true); // only set by hand
  assert.equal(requestsAnyway(newItem('https://a.com/x', { source: 'sitemap', pinned: true })), true);
  assert.equal(requestsAnyway({ ...newItem('https://a.com/x', { source: 'sitemap' }), forceRequest: true }), true);
});
