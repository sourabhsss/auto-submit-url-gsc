// Finding a site's sitemap without asking the user, in this order:
//   1. Sitemap: lines in robots.txt
//   2. common default paths
// Stops at the first host that yields a working sitemap. Network access is
// injected (`fetchFn`) so it can be tested.

import { fetchSitemapTree } from './sitemap.js';

export const DEFAULT_PATHS = [
  '/sitemap.xml',
  '/sitemap_index.xml',
  '/sitemap-index.xml',
  '/wp-sitemap.xml',
  '/sitemap.xml.gz',
  '/sitemap.txt',
];

/** Origins to try for a property. Domain properties try apex and www. */
export function candidateOrigins(propertyId) {
  if (!propertyId) return [];
  if (propertyId.startsWith('sc-domain:')) {
    const d = propertyId.slice('sc-domain:'.length);
    return [`https://${d}`, `https://www.${d}`];
  }
  try { return [new URL(propertyId).origin]; } catch { return []; }
}

async function fetchText(url, fetchFn, ms = 15000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetchFn(url, { credentials: 'omit', cache: 'no-store', signal: ctl.signal, redirect: 'follow' });
    if (!res.ok) return null;
    return await res.text();
  } catch { return null; } finally { clearTimeout(timer); }
}

export function sitemapsFromRobots(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*sitemap:\s*(\S+)/i);
    if (m) out.push(m[1]);
  }
  return out;
}

async function works(url, fetchFn) {
  const r = await fetchSitemapTree(url, { fetchFn, maxDepth: 0, maxUrls: 1 });
  return r.sitemaps.length > 0 && r.errors.length === 0;
}

/**
 * @returns {{found: {url, via}[], tried: string[], origin: string|null}}
 */
export async function discoverSitemaps(propertyId, { fetchFn = fetch } = {}) {
  const tried = [];
  for (const origin of candidateOrigins(propertyId)) {
    const found = [];
    const seen = new Set();
    const consider = async (url, via) => {
      if (seen.has(url)) return;
      seen.add(url);
      tried.push(url);
      if (await works(url, fetchFn)) found.push({ url, via });
    };
    const robots = await fetchText(`${origin}/robots.txt`, fetchFn);
    for (const u of sitemapsFromRobots(robots)) await consider(u, 'robots.txt');
    if (!found.length) for (const p of DEFAULT_PATHS) await consider(origin + p, 'common path');
    if (found.length) return { found, tried, origin };
  }
  return { found: [], tried, origin: null };
}
