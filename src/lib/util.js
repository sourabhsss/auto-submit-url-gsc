// Small shared helpers. Pure functions only — safe to import from the
// service worker, the side panel and Node tests.

export const GSC_ORIGIN = 'https://search.google.com';

/** Unique key for a property as seen by one signed-in Google account. */
export function propertyKey(authuser, propertyId) {
  return `${authuser ?? 0}|${propertyId}`;
}

export function splitPropertyKey(key) {
  const i = key.indexOf('|');
  return { authuser: Number(key.slice(0, i)) || 0, propertyId: key.slice(i + 1) };
}

/** Human label: "sc-domain:example.com" -> "example.com", URL-prefix kept as-is. */
export function propertyLabel(propertyId) {
  if (!propertyId) return '';
  if (propertyId.startsWith('sc-domain:')) return propertyId.slice('sc-domain:'.length);
  return propertyId.replace(/^https?:\/\//, '').replace(/\/$/, '');
}

export function isDomainProperty(propertyId) {
  return propertyId?.startsWith('sc-domain:');
}

/** Does `url` belong to the given GSC property? */
export function urlInProperty(url, propertyId) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (isDomainProperty(propertyId)) {
    const domain = propertyId.slice('sc-domain:'.length).toLowerCase();
    const host = u.hostname.toLowerCase();
    return host === domain || host.endsWith('.' + domain);
  }
  return url.startsWith(propertyId);
}

/** Normalize user input into an absolute http(s) URL, or null. */
export function normalizeUrl(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
    if (!/^https?:$/.test(u.protocol)) return null;
    u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

/** Parse resource_id / authuser out of any Search Console page URL. */
export function parseGscLocation(href) {
  let u;
  try { u = new URL(href); } catch { return null; }
  if (u.origin !== GSC_ORIGIN || !u.pathname.includes('/search-console')) return null;
  const propertyId = u.searchParams.get('resource_id');
  let authuser = Number(u.searchParams.get('authuser'));
  const m = u.pathname.match(/\/u\/(\d+)\//);
  if (m) authuser = Number(m[1]);
  return {
    propertyId: propertyId || null,
    authuser: Number.isFinite(authuser) ? authuser : 0,
    page: u.pathname.replace(/.*\/search-console\/?/, '') || 'overview',
  };
}

// Search Console selects the Google account with a /u/N/ path prefix
// (?authuser=N just redirects there).
function gscUrl(path, authuser, params) {
  const prefix = authuser ? `/u/${authuser}` : '';
  const u = new URL(`${GSC_ORIGIN}${prefix}/search-console${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

// Note: there is no inspection deep link. The `id` in
// /search-console/inspect?resource_id=…&id=… is an opaque token Google
// generates (verified 2026-12-03; passing the page URL there returns 404).
// Inspections are started by typing into the "Inspect any URL" box instead.
export const gscLinks = {
  overview: (propertyId, authuser = 0) => gscUrl('', authuser, { resource_id: propertyId }),
  sitemaps: (propertyId, authuser = 0) => gscUrl('/sitemaps', authuser, { resource_id: propertyId }),
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function randomBetween(min, max) {
  return Math.round(min + Math.random() * Math.max(0, max - min));
}

export function csvEscape(v) {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
