# GSC Auto Submit — Design Review & Revised Plan

Written 2026-12-03. This reviews [DESIGN.md](DESIGN.md) (v1) and replaces it where they differ. Research: [RESEARCH.md](RESEARCH.md).

---

## Part 1 — Critique of v1

Ordered by how much damage each would do if left in.

### 1. The riskiest part is untested, and v1 schedules it last
Everything depends on driving the real Search Console page. Yet:
- Every UI string in `selectors.js` comes from third-party code or my memory, not from your Search Console.
- The `inspect?resource_id=…&id=…` deep link is only confirmed by an API example, never opened in the UI.
- v1 planned to test against **fake GSC pages I'd write myself**. Those tests would only confirm my own guesses.

**Fix:** the first milestone is a *spike* run on your real account. Record what the page actually shows in each state, and build test fixtures from those recordings.

### 2. Throughput is tiny, but v1 is designed like a bulk tool
At ~10 requests per project per day, the product's value is **picking the right 10 and never wasting one**, not moving thousands of URLs. v1 imports a whole sitemap into the queue at Normal priority. With a 3,000-URL sitemap the queue is ~300 days long. ETAs become meaningless and key pages get buried.

**Fix:** split **Library** (every known URL, nothing happens to it) from **Queue** (a short, deliberate list of what to submit). URLs enter the queue by your action or by explicit rules (e.g. "new URLs from sitemap", "`/blog/*`").

### 3. v1 shows numbers it can't know
The funnel showed "Indexed 230". But the extension only learns a URL's index status by inspecting it in the UI. That takes ~15–40 s per URL, and inspection has its own daily limit, so inspecting 3,000 URLs is impractical. Untouched URLs are **unknown**, and a dashboard that implies otherwise misleads.

**Fix:** the Library shows **"Not checked"** honestly. Only counts for touched URLs appear. Real coverage numbers stay in Search Console's Pages report, which we link to.

### 4. Background tabs get throttled, and the v1 architecture would stall
v1 has the content script loop with `setTimeout` for up to 3 minutes. Chrome **heavily throttles timers in hidden tabs** (down to about once a minute after 5 minutes). It also stops a service worker that waits too long on one message. v1 worked around this by opening a visible window, which **steals focus** on a scheduled run in the middle of your work.

**Fix:** invert control. The **service worker runs the state machine** (its timers aren't throttled). The content script becomes a set of instant "read the page" / "click X" commands. Each step is a short message, so runs can live in a background tab, survive worker restarts and resume cleanly. A focus-stealing window becomes a fallback setting, not the default.

### 5. Scope is far beyond "lightweight"
v1 had page fingerprinting, bogus-`lastmod` detection, 3/7/14-day re-checks, a property scanner, an all-projects dashboard, Today's-plan drag-and-drop, backup import/export, account-scope learning and fix hints, all in one release. Each is reasonable alone. Together they put a fragile core under a lot of surface area.

**Fix:** a phased plan (Part 2). The MVP keeps only what the daily loop needs.

### 6. Re-checks cost more than v1 admitted
"Quota-free" re-checks still open Search Console pages on your laptop for ~30 s each. 30 a day across projects is 15+ minutes of automation, plus inspection limits.

**Fix:** move re-checks to M2, cap them at 10 a day per project, and run them only inside the daily run.

### 7. Too many states, plus tags on top
Eight statuses plus four overlay tags is hard to read in a 380 px panel, and hard to keep consistent in code.

**Fix:** one clear **status** for "where it is in our process", plus **Google's view** (what Search Console last said) as a separate, plainly labeled field. Fewer statuses, no overlay tags.

### 8. Storage write pattern
One big `urls:<project>` object rewritten on every submission is fine at 10 a day. It gets slow when a 20k-URL sitemap refresh or a status change rewrites megabytes.

**Fix:** store `library:<project>` (big, rarely written) separately from `queue:<project>` (small, written constantly).

### 9. Fragile features in the MVP
- **Scanning the property picker:** detecting properties as you visit them is enough at first.
- **Reading the GSC Sitemaps report** for discovery: `robots.txt` + common paths + "ask the user" covers most sites without automation.
- **Email detection** from `aria-label`: helpful, but it shouldn't **block** a run when it can't find the email; only when it finds a *different* one.

### 10. Missing: a safe way to try it
v1 had no way to run the automation without spending quota.

**Fix:** a **Dry run** mode that inspects but never clicks Request Indexing. It's used in the spike, after Search Console UI changes, and by cautious users.

### 11. Small gaps
- Slugs on a **domain property** are ambiguous (`www.`, `blog.` subdomains), so each project needs a **default host**.
- The side panel is narrow: a table won't fit, so rows must be two-line cards. Header height matters; quota should fit in a single line.
- Account risk: unattended daily automation in your real Google session is a grey area. Keep pacing conservative, never exceed the cap, and stop on any CAPTCHA. That was already in v1 and stays non-negotiable.

---

## Part 2 — Revised plan (v2)

### Architecture (changed)

```
Side panel (UI) ──messages──▶ Service worker (state machine, scheduler, quota, storage)
                                    │  short commands: probe() / click(x) / type(x)
                                    ▼
                          Content script in GSC tab (stateless reader/clicker)
```
- The **service worker** drives every step with timeouts and saves progress after each step (`run` record), so it can resume after a restart.
- The **content script** has no loops and no long waits. It answers `probe` with a snapshot: `{page, inspection state, dialog kind+text, buttons, captcha, lang, email}`. It also executes single actions.
- `selectors.js` is still the single place for Search Console wording. Its strings get **verified in M0**.

### Data model (simplified)

**Library item** (every known URL): `url, source (sitemap/manual), sitemap, lastmod, inSitemap, addedAt, google {verdict, reason, lastCrawl, checkedAt}`

**Queue item** (deliberate, small): `url, priority (high/normal/low), pinned, status, attempts, nextTryAt, lastResult {kind, text, at}, requestedAt`

**Queue statuses (6):**

| Status | Means |
|---|---|
| **Queued** | Waiting its turn (shows position and ETA) |
| **Working** | Live step: Inspecting / Testing live URL / Requesting |
| **Requested** | Search Console said "Indexing requested" (leaves the queue after 7 days → Library keeps it) |
| **Already indexed** | Inspection said it's on Google; no quota used |
| **Retry later** | Temporary problem, auto-retries (max 3) with the reason and next time |
| **Needs you** | Won't succeed without action: rejected by live test, noindex, robots, 404, not in property, gave up after 3 tries. Shows a fix hint + Retry |

**Google's view** (inspection verdict, reason, last crawl) is shown separately on every row that's been checked. Otherwise it reads "Not checked".

### UX (v2)

- **Header (one line + one bar):** project switcher with a Live dot · `7/10 today · resets ~1h 12m` · Run/Stop button. A banner appears only for blockers (CAPTCHA, signed out, account mismatch, no access, non-English UI) or a project mismatch with the open tab.
- **Tabs: Queue · Library · Activity · ⚙**
  - **Queue:** "Next run" group (the URLs that fit today's quota), then the rest. Row = path + status chip + one line of context + ⋯. Bulk select, pin, priority, Submit now, Retry, Remove. Search filters the queue.
  - **Library:** sitemap source bar ("2 sitemaps · 1,284 URLs · refreshed 2 h ago · Refresh"). **Search by slug / path / pattern** (`pricing`, `/blog/*`, `-tag`) → select → **Add to queue (High/Normal)**. Filters: New since refresh · Updated since request · Not in sitemap · Checked/Not checked.
  - **Activity:** day-grouped log with Google's exact text; CSV export.
  - **Settings:** per project (auto-run, cap, default host, queue rules) and global (run time, quota model/scope, delays, run in background tab or window, dry run, notifications).
- **Empty / first-run:** "Open Search Console and pick a property" → once detected, "Looking for your sitemap…" (robots.txt → common paths) → found: "Import 1,284 URLs into your Library" / not found: **sitemap URL input + "Paste URLs instead"**.
- **Add URLs:** paste URLs or slugs (resolved against the default host), choose priority (default High), with optional "Submit now". Out-of-property URLs are flagged inline.

### Change handling (kept, simplified for MVP)
- **Sitemap refresh** (manual + daily before the run) reports `+new · updated · removed` as clickable Library filters.
- **Queue rules** per project (MVP set):
  - *New sitemap URLs → queue (Normal)*: **on** by default
  - *Pattern rules* (`/blog/*` → High)
  - *Updated pages*: **Ask** (a card with "Review / Queue all")
- **Before any re-request**, inspect first. If Google's last crawl is newer than the change, mark it Already indexed and spend no quota.
- **Removed from sitemap** while Queued → removed from the queue (it stays in the Library, flagged).
- **Re-request cooldown** 7 days unless forced, with a confirmation that names the quota cost.

### Milestones

**M0 — Spike: prove the automation (first)**
- Manifest; SW state machine for **one URL**; content-script probe/act; **Dry run**; **"Capture this page"** (saves the visible text plus dialog and button texts, without personal data, for building fixtures).
- You run it on your real account. Steps: Dry run on 3 URLs (indexed / not indexed / not in property) → one real request → a deliberate quota hit if convenient.
- **Exit criteria:** the deep link works; every state we've seen is recognized; it works in a **background tab**; it resumes after a forced SW restart. Fixtures are saved from the real captures.

**M1 — MVP (the daily loop)**
- Project detection + switching; Library from sitemap (robots → defaults → user), with nested indexes and gzip.
- Queue with priority/pin/search/bulk; Add by URL or slug; Submit now; Dry run.
- Every status and blocker from the state table (DESIGN.md §4.3, adapted to 6 statuses).
- Learned quota (rolling default, observed cap, stop-on-quota, silent-failure rule).
- Daily schedule + catch-up; notifications for blockers + daily digest; Activity + CSV.
- Change handling: new/updated/removed + the three queue rules + inspect-before-re-request.
- Tests: `node --test` for logic; content-script tests against **real captured fixtures**.

**M2 — Follow-through**
- Re-checks of Requested URLs (day 3/7/14, ≤10/day/project) → Library "Google's view" updated; *Stuck* filter.
- Submit a sitemap to Search Console + read its status; property picker scan; All-projects overview; JSON backup export/import; fix hints expanded.

**M3 — Nice to have**
- Page fingerprinting for sites without `lastmod`; unreliable-`lastmod` detection; account-scope quota suggestion; non-English Search Console.

### What happens to the code already drafted
- `src/lib/util.js`, `quota.js`, `sitemap.js`: kept; small additions (default host, slug resolution).
- `src/lib/queue.js`: rewritten for the 6 statuses and the Library/Queue split.
- `src/lib/storage.js`: re-keyed to `library:` / `queue:`.
- `src/content/gsc.js`: rewritten as a stateless probe/act script (the waiting loops move to the SW).
- `src/content/selectors.js`: kept, then corrected from the M0 captures.

### Decisions needed from you
1. **Library/Queue split:** sitemap URLs **don't** auto-queue, except *new* URLs (default on). OK?
2. **Run in a background tab by default** (no focus stealing), with a window as fallback. OK?
3. **M0 needs ~15 minutes of your time** on a real property, plus 1–2 real indexing requests. OK?
