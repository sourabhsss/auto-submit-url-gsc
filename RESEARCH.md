# GSC URL Auto-Submit — Research & Proposed Design

_Researched 2026-12-03. Constraint: **no Google APIs**. Everything runs in the user's own signed-in Chrome by driving the Search Console (GSC) web UI._

## 1. The problem

During a marketing push the team manages many GSC properties. Sitemaps can be submitted, but key URLs still have to be pushed one at a time through **URL Inspection → Request Indexing**, which has a small daily cap. Nobody keeps reliable track of what was submitted, what failed, and why.

## 2. What we know about GSC (facts that drive the design)

### Request Indexing quota
| Item | What's known | Confidence |
|---|---|---|
| Daily cap | ~10–12 requests/day is the common figure; one 2026 log saw 8–16. Google confirms a limit exists but publishes no number. | Medium |
| Scope | Usually reported **per property**; one log claims it's **per account** (shared). | Low — must measure |
| Reset | Two competing claims: **rolling 24h after use**, or **fixed 1 PM Pacific** (used by the `ogamaniuk/GSC-URL-Indexer` extension). | Low — must measure |
| Weekly limit | No credible source for a separate weekly cap. | — |
| Failure mode | Google: quota failures can be **silent** or show a generic "Quota exceeded" dialog. "Something went wrong" / "temporarily unavailable" also appear. | Medium |

**Design consequence:** never hard-code the cap or reset time. Treat them as *learned* values per property (and per account): record every success, and every quota failure with a timestamp, then derive "observed cap" and "observed reset". Show both the learned value and an editable default (10/day, 1 PM PT reset) in settings.

### URL Inspection states we need to detect (UI text)
Inspection result (before requesting):
- `URL is on Google` → already indexed (skip by default, but allow force)
- `URL is on Google, but has issues`
- `URL is not on Google` + reason (e.g. "Discovered – currently not indexed", "Crawled – currently not indexed", "URL is unknown to Google", "Excluded by noindex", "Blocked by robots.txt", redirect, 404…)
- "URL not in property" (URL doesn't belong to the open property)

Request Indexing flow (transient + final):
- `Testing if live URL can be indexed` (spinner, can take 1–2 min)
- `Indexing requested` / "URL was added to a priority crawl queue" → **success**
- `Quota exceeded` → stop the property's queue for this quota window
- `Something went wrong` / temporarily unavailable → retry later
- "Live test" failures (page can't be indexed: noindex, blocked, 4xx/5xx) → **failed, not retryable until fixed**
- No dialog / timeout → unknown, retry

"How Google sees your page" / "View crawled page" / "Test live URL" are just extra panels. We can capture the coverage details (last crawl, crawl allowed, indexing allowed, canonical) as metadata.

### Deep links (no API needed)
- Property home: `https://search.google.com/search-console?resource_id=<encoded property>`
- Inspect a URL directly: `https://search.google.com/search-console/inspect?resource_id=<prop>&id=<encoded url>`
- Sitemaps page: `https://search.google.com/search-console/sitemaps?resource_id=<prop>`
- Property id formats: `sc-domain:example.com` (domain property) or `https://example.com/` (URL-prefix property)
- Multiple Google accounts: `authuser=N` query param selects the account.

### Sitemaps
- The Sitemaps report has an "Add a new sitemap" input + Submit. Submitting needs **owner** permission.
- Status per sitemap: Success / Has errors / Couldn't fetch, plus "Discovered pages" count and last read date. We can scrape this table.
- Sitemaps may be **sitemap indexes** (nested). We need recursive fetching.

## 3. Prior art (open source / Web Store)

| Tool | Approach | Gaps vs. our goal |
|---|---|---|
| `nasratulnayem/google-search-console-bulk-indexer` (MV3) | Content script drives inspect box, multi-language text matching, detects quota/already-indexed, dismisses dialogs | Single property, manual run, no scheduler or history |
| `ogamaniuk/GSC-URL-Indexer` (MV3) | Service worker + sitemap fetch (handles indexes) + per-URL status store + quota window (1 PM PT) | One property at a time, no priorities, no daily auto-run |
| GSC Auto Indexer, GSC Bulk Indexing (Posty5), GSC Index, GoogleIndexNow… (Web Store) | Same UI-automation idea | Closed source, mostly single-property, paid tiers |

**What's missing everywhere (our differentiators):** multi-property awareness, priority queue, daily scheduler across all properties, a full per-URL submission history with failure reasons, and learned quota/reset tracking.

Lessons from the reference code:
- Match on **visible text + ARIA roles**, not class names (GSC uses obfuscated, changing classes). Keep all selectors/strings in one `selectors.js` so a GSC UI change is a one-file fix.
- Support localized UI strings (or require English UI for v1 — simpler).
- Use real-looking pointer/mouse event sequences for clicks; wait for dialogs with MutationObserver + timeouts.
- Stop after N consecutive errors to avoid burning quota.

## 4. Risks & constraints

- **Fragility:** GSC UI changes will break selectors. Mitigation: centralized selectors, a "self-test" button, clear "unknown state" status rather than guessing.
- **Google ToS / account risk:** automating the UI is a grey area. Keep it human-paced (randomized delays of several seconds, one URL at a time, stay under the cap), never bypass CAPTCHA — if one appears, pause and notify the user.
- **Chrome must be running & signed in** for daily auto-submit. MV3 `chrome.alarms` persists across restarts and fires on next launch if missed.
- **Permissions:** `host_permissions` for `search.google.com`. To fetch sitemaps from arbitrary domains, request **optional host permissions per domain at runtime** (better for Web Store review than `<all_urls>`).
- **Account must have Owner/Full access** for Request Indexing and sitemap submission.

## 5. Proposed design

### Components (Manifest V3)
- **Service worker (`background.js`)** — the orchestrator: scheduler (`chrome.alarms`), queue, quota bookkeeping, sitemap fetching/parsing, opens/reuses a GSC worker tab.
- **Content script on `search.google.com/search-console*`** —
  1. *Context detector:* reads `resource_id` + `authuser` from the URL and the property picker, reports "you are in property X" to the extension; watches for property switches (URL changes via SPA navigation).
  2. *Property discovery:* scrapes the property dropdown to list every property the account can see.
  3. *Inspector/submitter:* runs one URL: inspect → read state → Request Indexing → wait → classify result.
  4. *Sitemap submitter/scraper:* submits a sitemap path and reads the Sitemaps table.
- **Side panel / popup UI** — project switcher, URL table, queue, quota meters, history log, settings.
- **Storage:** `chrome.storage.local` (with `unlimitedStorage`) or IndexedDB for history.

### Data model (sketch)
```
Account   { authuser, email }
Property  { id ("sc-domain:x.com"), authuser, label, sitemaps[], settings{ dailyCap, autoSubmit, resetMode } }
UrlItem   { url, propertyId, source: sitemap|manual, priority (0-100 / pinned),
            status: pending|submitted|indexed|failed|skipped,
            lastState (exact GSC state text), coverage{…}, attempts[], nextEligibleAt }
Attempt   { at, result: success|quota_exceeded|error|live_test_failed|timeout|captcha, message }
QuotaLog  { propertyId, authuser, windowStart, used, quotaHitAt, observedResetAt }
```

### Core flows
1. **Detect context:** user opens GSC → content script reports property + account → panel auto-selects that project (and switches when the user switches in GSC). Panel switcher can also navigate the GSC tab to another property.
2. **Import URLs:** paste/upload sitemap URL(s) → fetch recursively → dedupe → add as `pending`. Manual URL add with priority. Optional: "Submit sitemap to GSC" button drives the Sitemaps page and records its status.
3. **Prioritize:** drag-to-reorder / priority number / pin; queue order = pinned → priority → newest `lastmod` → oldest added.
4. **Daily auto-submit:** alarm fires (user-chosen time, or "just after observed reset") → for each property with auto-submit on and quota left → open worker tab → submit top-N URLs until cap/quota hit → log everything → desktop notification summary.
5. **Track:** every attempt is stored; dashboard shows Submitted / Pending / Failed (with reason) / Indexed, per-property quota used today, time until reset, and full history export (CSV).
6. **Re-check (optional):** periodically re-inspect submitted URLs (inspection doesn't consume the indexing quota) to flip them to `indexed`.

### Open questions for you
1. Will users be signed into **multiple Google accounts** in the same Chrome? (affects `authuser` handling)
2. Is **English GSC UI** acceptable for v1, or must it be multi-language?
3. Auto-submit window: run in a **background tab** of the existing window, or a separate minimized window?
4. Should already-indexed URLs be skipped automatically (saves quota) — default yes?
5. UI surface: **Chrome side panel** (persistent, roomy — recommended) or popup?

## Sources
- [GSC Indexing Quota: 8-16 a Day, Rolling 24 Hours (DEV)](https://dev.to/eye_java_420f1faa10ae8b86/gsc-indexing-quota-8-16-a-day-rolling-24-hours-1g4a)
- [Search Console Quota Exceeded: Request Indexing Fix](https://talhaaslan.com/en/blog/search-console-quota-exceeded-request-indexing/)
- [Google Search Console Request Indexing: Limits, Time, Steps & Fixes](https://alevdigital.com/blog/google-search-console-request-indexing/)
- [Request Indexing in GSC: What It Does and Its Limits (IndexBolt)](https://www.indexbolt.com/blog/request-indexing-google-search-console)
- [Google Search Console Quota (Incremys)](https://www.incremys.com/en/resources/blog/google-search-console-quota)
- [SER: The Google Request Indexing Quota Seems To Be Enforced](https://www.seroundtable.com/google-request-indexing-limit-quota-enforced-25225.html)
- [GSC Help forum: Indexing request results in quota exceeded](https://support.google.com/webmasters/thread/76080485/indexing-request-results-in-quota-exceeded?hl=en)
- [Search Engine Land: "failed: hostload exceeded" spike](https://searchengineland.com/google-sees-spike-in-failed-hostload-exceeded-error-in-search-console-433589)
- [URL Inspection tool (Google Help)](https://support.google.com/webmasters/answer/9012289?hl=en)
- [Page indexing report (Google Help)](https://support.google.com/webmasters/answer/7440203?hl=en)
- [Sitemaps report (Google Help)](https://support.google.com/webmasters/answer/7451001?hl=en)
- [UrlInspectionResult — inspectionResultLink format](https://developers.google.com/webmaster-tools/v1/urlInspection.index/UrlInspectionResult)
- [nasratulnayem/google-search-console-bulk-indexer](https://github.com/nasratulnayem/google-search-console-bulk-indexer)
- [ogamaniuk/GSC-URL-Indexer](https://github.com/ogamaniuk/GSC-URL-Indexer)
- [GSC Auto Indexer (Chrome Web Store)](https://chromewebstore.google.com/detail/gsc-auto-indexer/knebebcdlafmgaimjfggblabknmfeamd)
- [GSC Bulk Indexing Posty5 (Chrome Web Store)](https://chromewebstore.google.com/detail/gsc-bulk-indexing-posty5/dfbfikanmghceecbiaapcblheplmfncg)
