# SubmitURL

Chrome extension that queues, prioritizes and auto-submits URLs for indexing in Google Search Console, across properties. Local only: no cloud, no Google APIs.

Docs: [RESEARCH.md](RESEARCH.md) · [DESIGN.md](DESIGN.md) · [PLAN.md](PLAN.md) (current plan)

## Status: M1 built and verified live on three real properties

M0 proves the page automation on one URL before anything else is built on it.
It has a Dry run mode (inspects, never clicks Request indexing) and saves page snapshots to turn into test fixtures.

## Load it

1. Open `chrome://extensions`, turn on **Developer mode**.
2. **Load unpacked** → choose this folder.
3. Click the extension icon on a Search Console tab: the side panel opens. On any other tab the icon takes you to Search Console instead; the panel never opens on other sites.
4. Reload any open Search Console tabs once.

## M0 test run (about 15 minutes, your real account)

Use a property you own. Keep the default **Dry run** on until step 4.

| # | Do this | Expect |
|---|---|---|
| 1 | Open Search Console on a property. Panel header shows the property with a green dot. | Property and account index detected |
| 2 | Dry run a URL that **is indexed** | Result "Dry run finished", Google verdict "URL is on Google" |
| 3 | Dry run a URL that is **not indexed**, then one **outside** the property | "URL is not on Google" with reason; second shows "URL not in this property" |
| 4 | Untick Dry run, run the not-indexed URL (uses 1 request) | "Indexing requested" |
| 5 | Repeat as a Dry run in **Minimized window** mode, then in Background tab while you use another tab | Same result; nothing comes over your window, background tab must not stall |
| 6 | While a Dry run is "Waiting for inspection result", open `chrome://extensions` and stop the extension's **service worker**. Within ~20 s the panel shows **Interrupted** | **Resume** starts again from inspection. (If a real run is interrupted *after* clicking Request indexing, Resume only re-inspects and reports "outcome unknown"; it never requests twice.) |
| 7 | If you reach your daily limit, run once more | "Quota exceeded" (a dialog or silence: either is useful) |

After each interesting state click **Capture this page** and label it, then **Download captures** and send me the JSON (emails are redacted; check it before sharing). If a result is "Unknown", "Timed out" or wrong, that file is exactly what I need.

M0 is done when: typing into the "Inspect any URL" box starts the inspection, every state above is recognized, a background tab works, and Resume works.

Found in M0 so far: Search Console has **no inspection deep link** (the `id` in `/inspect?…&id=` is an opaque Google token; a page URL there returns 404). The extension opens the property and types the URL into the Inspect box instead. Accounts use a `/u/N/` path prefix.
Also confirmed on a real property: the success dialog reads "Indexing requested — URL was added to a priority crawl queue" with a **Dismiss** button, and Search Console loads an **invisible reCAPTCHA** when you request indexing, so only an on-screen challenge counts as a CAPTCHA.

## M0 results (2026-12-03, live, one real property on a secondary Google account)

| Check | Result |
|---|---|
| 1 Property/account detection | Pass (read from the tab address) |
| 2 Indexed URL, dry run | Pass, ~6 s: "URL is on Google · Page is indexed" |
| 3 Not-indexed + outside URL | Pass: "URL is unknown to Google"; "URL not in property" |
| 4 Real request | Pass on Google ("Indexing requested", Dismiss button). Extension misread it as CAPTCHA because of Google's invisible reCAPTCHA; fixed + regression test |
| 5 Background tab / separate window | Pass. Separate window came over the user's window on macOS, so it is now a minimized window; minimized dry run passes (~7 s) |
| 6 Interrupt + Resume | Pass: extension reloaded mid-run, shows Interrupted (heartbeat ~24 s old), Resume finishes the dry run in ~7 s |
| 7 Quota exceeded | Not triggered (would mean using up the daily limit); wording gets captured automatically when it happens |


## M1: what is in it (2026-12-03)

Side panel (UI v2, see DESIGN.md §10) with a property switcher that follows the Search Console tab, an always-visible **Add to queue** field, a **Today** block (requests used, Submit, Preview), and three tabs plus a Settings screen:
- **Queue**: status chips (Queued, Requested, On Google, Needs you), search and select mode with bulk actions, priority / "Send first" / retry / remove (all undoable), ETA ("next run", "tomorrow"), plain-English fix hints, "Check now" for requested URLs. Adding happens in the field at the top (full URLs or slugs, outside-property URLs flagged, Send first / Undo). Empty queue after the first sitemap import offers to queue everything or pick pages.
- **Pages**: sitemap sources (find automatically via robots.txt and common paths, or paste one; refresh), pages grouped into collapsible sections by path, search by slug, `/blog/*` globs and `-exclude`, filters (Not queued, Not on Google, Unchecked, New, Changed, Not in sitemap), queue a selection or all matches.
- **Activity**: every result per URL, search and filters, CSV export.
- **Settings** (sliders button): per-property auto-run, limit and rules (new pages, changed pages: ask / auto / ignore, high-priority paths, slug address); defaults for all properties; start time; delays; skip rules; backups.

Behaviour worth knowing:
- First sitemap import fills the page list only; the Queue tab then offers to queue them. Pages added later go to the queue (per-property rule).
- Requested URLs are looked up again after 3 days (inspection only, no quota), at the end of each run or with "Check now". Found → On Google. Still missing after 14 days → Needs you with Google's reason.
- The property menu shows every property's queue and quota, and can submit all ready properties in one go.
- A project run stops at the daily limit, on Google's own "quota exceeded" (URL keeps its place, project waits), or after two silent post-click results (treated as quota). Sign-in, CAPTCHA, no-access and non-English stop the run and show a red banner.
- If Request indexing was clicked but the outcome was never seen, the URL becomes **Needs you**. It is never retried automatically, and a 24-hour click ledger refuses repeats.
- Daily auto-run via `chrome.alarms` (15-minute tick, catches up after sleep, up to 20 hours late). Chrome must be open.
- "Test one URL…" (Settings, Advanced) keeps the M0 single-URL tester.

M0 review (independent) found 9 issues. Fixed: click guard written before the click, no blind retry of a click, post-click results flagged `clicked`, Stop checked before the click, error only from dialogs, wait for the button after the verdict, resume only when interrupted. The dev test bridge was removed. Left: worker-lifetime heartbeat during page load, link-vs-button matching in `findButton`.

## M1 results (2026-12-03, live; three real properties: two domain properties and one URL-prefix property)

| Check | Result |
|---|---|
| "+ Add" on a property: ask for site access, find the sitemap, import | Worked for all three (hundreds of URLs each). Sitemap found via robots.txt, including for the URL-prefix property. |
| Panel follows a property switch in Search Console; unknown property shows "Add it" | Worked. |
| Search, tick, add to queue; add by slug; outside-property URLs skipped | Worked. |
| Project dry run over several URLs | Worked: no clicks, no queue or quota change. |
| Real run | Requests went through ("Indexing requested"); already-indexed pages were skipped without using quota. |
| Wrong Google account (`/u/1/` redirects to `/u/0/`) | Stops with "Google account 1 isn't signed in in this browser (Google opened account 0 instead)". Search Console rewrites the account path after the page is usable, so the check runs on the tab's final address. |
| **Quota exceeded** | Dialog: "Quota exceeded. Sorry, we couldn't process this request because you've exceeded your daily quota. Please try submitting this again tomorrow." Run stopped, URL stayed queued (0 attempts), rest of queue untouched, property blocked about 24 hours. Google's limit can be reached after fewer requests than the extension has sent, because requests made by hand the same day count too. |
| Generic failure | Dialog: "Oops! Something went wrong. We had a problem submitting your indexing request. Please try again later." Treated as a known failure: retry later, not "outcome unknown". |
| Crash recovery | Faked a dead run, restarted the browser: schema upgraded, stuck "Working" URLs recovered, clicked one became Needs you, all data intact. |

Findings worth keeping:
- Auto-run was on by default and the catch-up logic fired a real run right after a reload. Auto-run is now opt-in per property and never fires retroactively when switched on.
- The reset time after a quota hit is an estimate (24 hours from the first request that day). Google only says "tomorrow". Check what actually happens on the first retry.
- Chrome keeps a cached copy of an unpacked extension's service worker script across restarts; clear `Default/Service Worker` in the test profile when testing code changes.

## Your data

Everything is in `chrome.storage.local` (survives panel closes, Chrome and computer restarts, extension updates). Stored data is versioned (`schemaVersion`, see `src/lib/migrate.js`) and upgraded on every start. A run that died is cleaned up on the next start. **Settings > Your data**: back up, restore from file, optional weekly backup to `Downloads/GSC-Auto-Submit`. Removing the extension deletes the data, so keep a backup.

## Testing in a real Chrome (Chrome for Testing)

`.chrome-test/` (git-ignored) holds Chrome for Testing, a throwaway profile and small helpers: `launch.sh`, `restart.sh` (closes the browser, clears the worker cache, relaunches), `cdp.mjs` (drive pages and extension pages over the debugging port). Sign in to Google once in that window. Site-access prompts are native Chrome UI and need a human click.

## Tests

```bash
node --test tests/*.test.js
```

48 tests. `background.test.js`: single-URL flow with a fake `chrome` and scripted page states. `runner.test.js`: multi-URL project runs, quota stops, sitemap refresh, scheduler, crash recovery, weekly backup. `m1-libs.test.js` and `lib.test.js`: queue, library, slugs, discovery, quota maths. `persistence.test.js`: migrations and backup/restore.

UI preview without loading the extension: serve the folder (`python3 -m http.server 8765 --bind 127.0.0.1`) and open `/tests/fixtures/panel-preview.html?state=full|running|checking|blocked|usedup|empty|nosm|newprop|fresh|preview|two&tab=queue|library|activity`.

`tests/fixtures/mock-gsc.html` is a hand-made stand-in used for a smoke test only. It is replaced by real captures after M0.

## License

MIT. See [LICENSE](LICENSE).
