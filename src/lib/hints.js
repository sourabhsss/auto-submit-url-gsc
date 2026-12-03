// Plain-English "what do I do about it" for the reasons Search Console gives.
// Matching is on Google's visible wording (lowercase substring).

const HINTS = [
  [/noindex/, 'Remove the noindex meta tag or X-Robots-Tag header, then Retry.'],
  [/blocked by robots\.txt|robots\.txt/, 'Allow this path in robots.txt, then Retry.'],
  [/soft 404/, 'The page looks empty to Google. Add real content or remove it from the sitemap.'],
  [/not found \(404\)|\b404\b/, 'The page is missing. Fix it or remove it from your sitemap.'],
  [/server error|5xx/, 'Your server failed when Google fetched the page. Check hosting, then Retry.'],
  [/page with redirect|redirect/, 'This URL redirects elsewhere. Submit the destination URL instead.'],
  [/alternate page with proper canonical/, 'Google treats this as a copy of another page. Submit the canonical URL instead.'],
  [/duplicate/, 'Google sees this as a duplicate of another page. Submit the canonical URL instead.'],
  [/not in property|not in the current property/, 'This URL belongs to a different property. Move it to the right project.'],
  [/crawled - currently not indexed/, 'Google looked but chose not to index it. Improve the page, then Retry.'],
  [/discovered - currently not indexed/, 'Google knows the URL but has not crawled it yet. Requesting indexing is the right move.'],
  [/live test|indexing issues were detected|rejected/, 'Google\'s live test found a problem. Open the page in Search Console to see it.'],
];

export function fixHint(...texts) {
  const t = texts.filter(Boolean).join(' ').toLowerCase();
  if (!t) return null;
  for (const [re, hint] of HINTS) if (re.test(t)) return hint;
  return null;
}

/** Inspection reasons that mean "not worth requesting": redirects and duplicates. */
export function isSkippableReason(reason) {
  const t = (reason || '').toLowerCase();
  return /page with redirect|alternate page with proper canonical|duplicate/.test(t);
}
