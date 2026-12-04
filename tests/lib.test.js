import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSitemap, fetchSitemapTree } from '../src/lib/sitemap.js';
import { quotaUsage, recordSuccess, recordQuotaHit, emptyQuotaState, nextFixedReset, DEFAULT_QUOTA, clearBlock } from '../src/lib/quota.js';
import { urlInProperty, parseGscLocation, gscLinks, normalizeUrl } from '../src/lib/util.js';

test('parseSitemap: urlset, index, entities, CDATA', () => {
  const u = parseSitemap('<urlset><url><loc>https://a.com/x?a=1&amp;b=2</loc><lastmod>2026-01-02</lastmod></url><url><loc><![CDATA[https://a.com/y]]></loc></url></urlset>');
  assert.equal(u.type, 'urlset');
  assert.deepEqual(u.entries.map((e) => e.loc), ['https://a.com/x?a=1&b=2', 'https://a.com/y']);
  assert.equal(u.entries[0].lastmod, '2026-01-02');
  const i = parseSitemap('<sitemapindex><sitemap><loc>https://a.com/s1.xml</loc></sitemap></sitemapindex>');
  assert.equal(i.type, 'index');
  assert.equal(parseSitemap('https://a.com/1\nhttps://a.com/2').entries.length, 2);
});

test('fetchSitemapTree follows indexes, dedupes, reports errors', async () => {
  const files = {
    'https://a.com/i.xml': '<sitemapindex><sitemap><loc>https://a.com/1.xml</loc></sitemap><sitemap><loc>https://a.com/404.xml</loc></sitemap></sitemapindex>',
    'https://a.com/1.xml': '<urlset><url><loc>https://a.com/p</loc></url><url><loc>https://a.com/p</loc></url></urlset>',
  };
  const fetchFn = async (u) => files[u]
    ? { ok: true, arrayBuffer: async () => new TextEncoder().encode(files[u]).buffer }
    : { ok: false, status: 404 };
  const r = await fetchSitemapTree('https://a.com/i.xml', { fetchFn });
  assert.equal(r.urls.length, 1);
  assert.equal(r.errors.length, 1);
});

test('quota: "Quota exceeded" pauses 1h, then 4h, and only a third hit in a row waits for the reset', () => {
  const cfg = { ...DEFAULT_QUOTA, resetMode: 'rolling', dailyCap: 30 };
  const H = 3600e3;
  const now = Date.UTC(2026, 11, 3, 12);
  let s = emptyQuotaState();
  for (const h of [1, 2, 3, 4, 5]) s = recordSuccess(s, now - h * 60e3);
  // First hit: an hour, not a day (Google also says this for a burst).
  s = recordQuotaHit(s, cfg, now);
  let q = quotaUsage(s, cfg, now);
  assert.equal(q.blocked, true);
  assert.equal(q.blockedUntil, now + H);
  assert.equal(q.observedCap, null); // one hit doesn't prove the limit
  assert.equal(quotaUsage(s, cfg, now + H + 1).blocked, false);
  // Second hit in a row: four hours.
  s = recordQuotaHit(s, cfg, now + H + 60e3);
  assert.equal(quotaUsage(s, cfg, now + H + 60e3).blockedUntil, now + H + 60e3 + 4 * H);
  // Third in a row: wait for the oldest request to free up, as before.
  const t3 = now + 6 * H;
  s = recordQuotaHit(s, cfg, t3);
  q = quotaUsage(s, cfg, t3);
  assert.equal(q.blockedUntil, now - 5 * 60e3 + 24 * H);
  assert.equal(q.observedCap, 5);
});

test('quota: a request that goes through resets the back-off', () => {
  const cfg = { ...DEFAULT_QUOTA, resetMode: 'rolling', dailyCap: 30 };
  const now = Date.UTC(2026, 11, 3, 12);
  let s = recordQuotaHit(emptyQuotaState(), cfg, now);
  s = recordSuccess(s, now + 2 * 3600e3); // worked after the pause
  s = recordQuotaHit(s, cfg, now + 3 * 3600e3);
  assert.equal(quotaUsage(s, cfg, now + 3 * 3600e3).blockedUntil, now + 4 * 3600e3); // 1h again
});

test('quota: clearBlock lifts the pause (Try now)', () => {
  const cfg = { ...DEFAULT_QUOTA, resetMode: 'rolling', dailyCap: 30 };
  const now = Date.UTC(2026, 11, 3, 12);
  const s = clearBlock(recordQuotaHit(emptyQuotaState(), cfg, now));
  assert.equal(quotaUsage(s, cfg, now).blocked, false);
});

test('quota: fixed reset 13:00 Pacific (DST aware)', () => {
  // 2026-12-03 12:00 UTC = 04:00 PST -> next reset 13:00 PST = 21:00 UTC same day
  assert.equal(nextFixedReset(Date.UTC(2026, 11, 3, 12), 13, 'America/Los_Angeles'), Date.UTC(2026, 11, 3, 21));
  // July (PDT): 13:00 PDT = 20:00 UTC
  assert.equal(nextFixedReset(Date.UTC(2026, 6, 3, 12), 13, 'America/Los_Angeles'), Date.UTC(2026, 6, 3, 20));
});

test('util: property matching and links', () => {
  assert.ok(urlInProperty('https://blog.a.com/x', 'sc-domain:a.com'));
  assert.ok(!urlInProperty('https://b.com/x', 'sc-domain:a.com'));
  assert.ok(urlInProperty('https://a.com/x', 'https://a.com/'));
  assert.ok(!urlInProperty('https://www.a.com/x', 'https://a.com/'));
  const l = gscLinks.overview('sc-domain:a.com', 2);
  assert.equal(new URL(l).pathname, '/u/2/search-console');
  assert.equal(new URL(gscLinks.overview('sc-domain:a.com', 0)).pathname, '/search-console');
  assert.deepEqual(parseGscLocation(l), { propertyId: 'sc-domain:a.com', authuser: 2, page: 'overview' });
  assert.equal(parseGscLocation('https://search.google.com/u/1/search-console/inspect?resource_id=sc-domain%3Aa.com&id=AbC').page, 'inspect');
  assert.equal(normalizeUrl('a.com/x#f'), 'https://a.com/x');
});
