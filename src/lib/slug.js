// Turning what people paste into full URLs, and searching/filtering URLs by
// slug, path or simple glob patterns. Pure functions.

import { normalizeUrl, urlInProperty } from './util.js';

const FILE_EXT = /\.(html?|php|aspx?|xml|txt|jsp|pdf|json)$/i;

function looksLikeDomain(s) {
  const first = s.split(/[/?#]/)[0];
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(first)) return false;
  return !FILE_EXT.test(first);
}

/**
 * @param {string} text   pasted URLs / slugs, separated by newlines, commas or spaces
 * @param {string} base   default host for slugs, e.g. "https://example.com"
 * @param {string} propertyId  used to flag URLs outside the property
 * @returns {{urls: string[], outside: string[], invalid: string[]}}
 */
export function resolveInput(text, base, propertyId) {
  const out = { urls: [], outside: [], invalid: [] };
  const seen = new Set();
  const origin = String(base || '').replace(/\/+$/, '');
  for (const raw of String(text || '').split(/[\s,]+/)) {
    const tok = raw.trim();
    if (!tok) continue;
    let url = null;
    if (/^https?:\/\//i.test(tok)) url = normalizeUrl(tok);
    else if (looksLikeDomain(tok)) url = normalizeUrl(tok);
    else if (origin) url = normalizeUrl(origin + (tok.startsWith('/') ? tok : '/' + tok));
    if (!url) { out.invalid.push(tok); continue; }
    if (seen.has(url)) continue;
    seen.add(url);
    if (propertyId && !urlInProperty(url, propertyId)) out.outside.push(url);
    else out.urls.push(url);
  }
  return out;
}

function globToRegExp(glob) {
  const esc = glob.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*+/g, '.*');
  return new RegExp('^' + esc + '$', 'i');
}

/** Path + query of a URL, e.g. "/blog/post?x=1". */
export function pathOf(url) {
  try { const u = new URL(url); return u.pathname + u.search; } catch { return url; }
}

/** Does `url` match a single pattern? "*" = wildcard; otherwise substring of path. */
export function matchPattern(pattern, url) {
  const p = pattern.trim().toLowerCase();
  if (!p) return true;
  const path = pathOf(url).toLowerCase();
  const full = url.toLowerCase().replace(/^https?:\/\//, '');
  if (p.includes('*')) {
    const re = globToRegExp(p.startsWith('/') ? p : '*' + p);
    return re.test(path) || re.test(full);
  }
  return path.includes(p) || full.includes(p);
}

/** "pricing -tag /blog/*": every term must match; terms starting with "-" must not. */
export function searchMatch(query, url) {
  const terms = String(query || '').split(/\s+/).filter(Boolean);
  for (const t of terms) {
    if (t.startsWith('-') && t.length > 1) { if (matchPattern(t.slice(1), url)) return false; }
    else if (!matchPattern(t, url)) return false;
  }
  return true;
}

/** Short label for a row: path (or the host too when it differs from the base). */
export function displayPath(url, baseHost) {
  try {
    const u = new URL(url);
    const p = u.pathname + u.search;
    return baseHost && u.host !== baseHost ? u.host + p : p;
  } catch { return url; }
}
