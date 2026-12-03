// Sitemap fetching and parsing. Uses regex parsing on purpose: service
// workers have no DOMParser, and sitemaps are simple, well-formed XML.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
      if (e[0] === '#') {
        const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .trim();
}

function tag(block, name) {
  const m = block.match(new RegExp(`<(?:\\w+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${name}>`, 'i'));
  return m ? decode(m[1]) : null;
}

/**
 * @returns {{type: 'index'|'urlset'|'unknown', entries: {loc: string, lastmod: string|null}[]}}
 */
export function parseSitemap(xml) {
  const isIndex = /<(?:\w+:)?sitemapindex\b/i.test(xml);
  const isUrlset = /<(?:\w+:)?urlset\b/i.test(xml);
  const blockName = isIndex ? 'sitemap' : 'url';
  const re = new RegExp(`<(?:\\w+:)?${blockName}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${blockName}>`, 'gi');
  const entries = [];
  for (const m of xml.matchAll(re)) {
    const loc = tag(m[1], 'loc');
    if (loc) entries.push({ loc, lastmod: tag(m[1], 'lastmod') });
  }
  // Plain-text sitemaps (one URL per line) are valid too.
  if (!isIndex && !isUrlset && !entries.length) {
    for (const line of xml.split(/\r?\n/)) {
      const s = line.trim();
      if (/^https?:\/\//i.test(s)) entries.push({ loc: s, lastmod: null });
    }
    return { type: entries.length ? 'urlset' : 'unknown', entries };
  }
  return { type: isIndex ? 'index' : isUrlset ? 'urlset' : 'unknown', entries };
}

async function readBody(res) {
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf[0] === 0x1f && buf[1] === 0x8b && typeof DecompressionStream !== 'undefined') {
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).text();
  }
  return new TextDecoder().decode(buf);
}

/**
 * Fetch a sitemap and, for sitemap indexes, every child sitemap.
 * @returns {{urls: {loc, lastmod, sitemap}[], sitemaps: string[], errors: {sitemap, error}[]}}
 */
export async function fetchSitemapTree(rootUrl, { fetchFn = fetch, maxDepth = 3, maxUrls = 50000 } = {}) {
  const seen = new Set();
  const urls = new Map();
  const sitemaps = [];
  const errors = [];

  async function visit(url, depth) {
    if (seen.has(url) || depth > maxDepth || urls.size >= maxUrls) return;
    seen.add(url);
    try {
      const res = await fetchFn(url, { credentials: 'omit', cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { type, entries } = parseSitemap(await readBody(res));
      sitemaps.push(url);
      if (type === 'index') {
        for (const e of entries) await visit(e.loc, depth + 1);
      } else if (type === 'urlset') {
        for (const e of entries) {
          if (urls.size >= maxUrls) break;
          if (!urls.has(e.loc)) urls.set(e.loc, { ...e, sitemap: url });
        }
      } else {
        throw new Error('Not a sitemap (no <urlset> or <sitemapindex>)');
      }
    } catch (err) {
      errors.push({ sitemap: url, error: err.message || String(err) });
    }
  }

  await visit(rootUrl, 0);
  return { urls: [...urls.values()], sitemaps, errors };
}
