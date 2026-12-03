# GSC Auto Submit — Design

Status: **v1, reviewed. See [PLAN.md](PLAN.md)**, which supersedes this file where they differ (architecture, statuses, Library/Queue split, milestones). The state tables in §4.3 and the change rules in §4.7 still apply. Research behind it: [RESEARCH.md](RESEARCH.md).

## 0. Principles

1. **Local only.** No servers, no accounts, no analytics, no Google APIs, no remote code or fonts. Data lives in `chrome.storage.local` in this Chrome profile. Moving between machines is done with **Export / Import backup (JSON)**.
2. **Lightweight.** Plain JavaScript ES modules, no framework, no build step. Load the folder unpacked and it runs. Target is under 150 KB total.
3. **Human-paced and honest.** One URL at a time, with random 8–20 s gaps. It stops at the quota and never tries to get past a CAPTCHA. Every unclear outcome is stored as *unknown*, never guessed as success.
4. **Fail safe on quota.** When in doubt, stop and keep the URL queued. A wasted day of quota costs less than a wrong "submitted" record.

---

## 1. Tech stack

| Layer | Choice | Why / alternatives rejected |
|---|---|---|
| Platform | Chrome Manifest V3, min Chrome 116 | Required for new extensions; 116+ gives a stable side panel and longer-lived service workers. |
| Language | Vanilla JS (ES2022 modules) + JSDoc types, `// @ts-check` | No build step. TypeScript/Vite/React add tooling and weight for a ~2k-line app. |
| UI | **Chrome Side Panel**, hand-written HTML/CSS + a ~40-line `h()` DOM helper | Stays open beside Search Console while you browse, and has more room than a popup. Preact/Lit would be fine but aren't needed. |
| Styling | One CSS file, CSS variables, light/dark via `prefers-color-scheme`, system font | No webfonts. Neutral look; doesn't imitate Google branding. |
| Orchestrator | Service worker (`background.js`) | Owns the queue, scheduler, quota and run lock, and is the **only writer** to storage (no race conditions). |
| Page automation | Content script on `search.google.com` | Reads the page and clicks buttons. All UI text and matching live in **one file** (`selectors.js`). |
| Storage | `chrome.storage.local` + `unlimitedStorage`, sharded per property | The panel reacts to `storage.onChanged`. IndexedDB only becomes worth it past ~20k URLs per property (see limits). |
| Scheduling | `chrome.alarms` (exact daily alarm + 15-min safety tick) | Survives service-worker shutdowns. A missed run (Chrome closed) catches up on next launch. |
| Sitemap fetch | `fetch` from the service worker, with **optional host permission requested per site** | Avoids `<all_urls>` at install. The user sees "Allow access to example.com" once per site. |
| Notifications | `chrome.notifications` | Run summaries and "needs you" alerts. |
| Tests | `node --test` for pure logic; **fake Search Console HTML pages** to test the page automation in a real browser | Search Console itself can't be tested in CI, so the fixtures mirror each dialog state. |

**Known limits:** about 20k URLs per property stay fast. Bigger sitemaps import with a warning, plus include/exclude path filters.

---

## 2. Concepts

- **Account**: a signed-in Google account in this Chrome, identified by `authuser` index **and email**. The index can shift, so the email is the truth.
- **Project**: one Search Console property (`sc-domain:example.com` or `https://example.com/`) under one account.
- **Queue item**: one URL in a project, with priority, status, last result and attempt history.
- **Run**: one pass submitting queued URLs, triggered by the schedule, by "Submit now", or by a single-URL "Submit".
- **Quota window**: how many Request Indexing calls are left (see §5).

---

## 3. UX

### 3.1 Layout (side panel, ~360–420 px)

```
┌───────────────────────────────────────────┐
│ [▼ example.com · you@gmail.com ]  ● Live  │  project switcher (+ "All projects")
│ Viewing blog.example.com in GSC  [Switch] │  shown only when GSC tab ≠ selected project
├───────────────────────────────────────────┤
│ Quota  ███████░░░  7 / 10 today            │
│ Resets ~1h 12m · Next auto-run 10:00       │
│ [ Submit next 3 now ]        Ready ●       │  primary action + project state
├───────────────────────────────────────────┤
│  Queue  ·  Sitemaps  ·  Activity  ·  ⚙     │
├───────────────────────────────────────────┤
│ 🔍 Search URLs or slug…        [+ Add URLs]│
│ Pending 42 · Submitted 18 · Indexed 230 …  │  filter chips with counts
│ ☐ ★ /pricing           High  Pending   ⋯  │
│ ☐   /blog/launch-post  High  Retrying  ⋯  │
│ ☐   /features/ai       Norm  Submitted ⋯  │
└───────────────────────────────────────────┘
```

### 3.2 Project awareness and switching
- When the active tab is on Search Console, the content script reports `resource_id`, `authuser` and email. The panel **auto-follows** that project (a toggle, default on). A green **Live** dot shows when the panel's project matches the open page.
- When they don't match (auto-follow off), a one-line banner offers **Switch**.
- Choosing a project in the switcher while a Search Console tab is active **also moves that tab to the property** (a toggle, default on).
- Projects are added automatically the first time you open them in Search Console. **Scan properties** reads the GSC property picker to add them all at once.
- The **All projects** view is a compact table: project, pending, used/cap, resets in, auto on/off, state. It's the morning dashboard for a multi-project push.

### 3.3 Getting URLs in (sitemap auto-discovery)

When a project is first opened (and on **Refresh**), the extension looks for sitemaps **in this order** and stops at the first that yields URLs:

1. **Sitemaps already submitted in Search Console**: read from the property's Sitemaps report page.
2. **`robots.txt`**: `Sitemap:` lines.
3. **Common defaults**: `/sitemap.xml`, `/sitemap_index.xml`, `/sitemap-index.xml`, `/wp-sitemap.xml`, `/sitemap.txt`.

For a domain property, `https://<domain>` and `https://www.<domain>` are tried.

Outcomes the user sees:

| Result | UI |
|---|---|
| Found | "Found 2 sitemaps · 1,284 URLs" → **Import** (choose filters first, optional) |
| Site blocks the fetch / needs permission | Chrome permission prompt "Allow access to example.com" → retry |
| **Nothing found** | Empty state: *"No sitemap found at the usual places."* plus an input **Sitemap URL** and a **Paste URLs instead** link |
| Found but broken (404, not XML, timeout) | Listed with the error, plus an input to give the right URL |
| URLs outside this property | Dropped and counted ("37 URLs belong to another property, not imported") |

Imports are **idempotent**. Re-importing adds only new URLs and keeps each existing URL's status and priority. With **Daily sitemap refresh** on, new URLs from the sitemap join the queue before each run, and can optionally go first ("New URLs first").

The Sitemaps tab also has **Submit to Search Console** for each sitemap. It drives the Sitemaps page and shows GSC's status (Success / Has errors / Couldn't fetch, discovered URLs).

### 3.4 Finding and prioritizing URLs (search by slug)
- **Search box** matches anywhere in the path (`launch`, `/blog/`, `pricing`). It also supports simple globs (`/blog/*`) and `-exclude`. Typing filters instantly; ⌘/Ctrl-A selects all matches.
- Bulk actions on the selection: **Priority → High / Normal / Low**, **Pin to top**, **Submit now**, **Retry**, **Re-check**, **Remove**.
- Per row: a star (pin), a priority pill (click to cycle), and a ⋯ menu with Submit now, Re-check, Open in Search Console, Copy URL, Remove.
- **Add URLs** dialog: paste full URLs **or bare slugs** (`/pricing`, `pricing`). Slugs resolve against the project's host. URLs outside the property are rejected inline. Choose a priority (default **High**, since manual adds are "key URLs") and optionally **Submit now**.
- **Queue order:** pinned → priority (High › Normal › Low) → *new URLs first* (if on, by sitemap `lastmod`) → oldest added. The row number shows the exact position, so "what goes out next" is never a mystery. The top N that fit in today's quota get a subtle "Next run" marker.

### 3.5 Activity
Activity is a timeline grouped by day, filterable by project and result. Each entry shows the time, the URL, the exact Search Console text and the trigger (scheduled / manual). **Export CSV** is available for one project or all.

### 3.6 Settings (⚙)
- **Project:** auto-submit on/off, daily cap override, skip-indexed, daily sitemap refresh, new-URLs-first, include/exclude path filters.
- **Global:** daily run time, quota model (rolling 24 h / fixed reset hour + time zone), quota scope (per property / per account), weekly cap (off by default), delay range, open runs in a separate window or a background tab, notifications, Export/Import backup, reset data.
- **Diagnostics:** "Test on this page" dumps what the automation sees (state, dialogs, buttons) when Search Console changes its UI.

### 3.7 Empty, first-run and blocking states
- **No Search Console tab ever opened:** a 3-step onboarding card: *Open Search Console → pick a property → we'll find your sitemap*.
- **Project with an empty queue:** the sitemap discovery card (§3.3).
- **Blocking problems** (CAPTCHA, signed out, account changed, UI not English, no permission) show as a **red banner on the project** with one clear action button, plus a desktop notification.

---

## 4. State model

### 4.1 URL statuses (what the user sees)

| Status | Meaning | Auto-submitted again? |
|---|---|---|
| **Queued** | Never tried, waiting its turn | Yes, in order |
| **Submitting** | In progress. Sub-step: *Inspecting → Testing live URL → Requesting* | — |
| **Submitted** | Search Console said "Indexing requested" | No (re-checked later, §4.4) |
| **Indexed** | Search Console says "URL is on Google" | No |
| **Retrying** | Temporary problem; next try at *time* (backoff 1 h → 2 h → 4 h) | Yes, after the backoff |
| **Failed** | Still failing after 3 tries | No, until the user clicks Retry |
| **Needs fix** | Google refused for a page reason (noindex, blocked, 404, live test rejected, not in property) | No, until the user retries or the sitemap `lastmod` changes |
| **Skipped** | Pointless to submit (redirect, alternate/duplicate canonical) or excluded by the user | No |
| **Paused** | Removed from the sitemap or page gone (§4.7); kept but not spent on | No, until it's re-added or "Keep submitting" |

Tags that sit on top of a status: **Updated since request**, **Not in sitemap**, **New**, **Stuck (not indexed after 14 d)**.

Every item also stores `lastResult` (the exact Search Console text), `coverage` (verdict, reason, last crawl, canonical…) and the full attempt list.

### 4.2 Project states

`Ready` · `Running` · `Quota reached (until t)` · `Cooling down (until t)` (Search Console errors) · `Needs you` (blocking issue, §3.7) · `Auto-submit off` · `Nothing queued`

### 4.3 Per-URL flow: every signal and what we do

`Stage → what we see → URL becomes → project/run action`

**A. Before the run**

| Signal | URL | Action |
|---|---|---|
| Browser offline | — | Skip; try at next tick |
| Another run in progress | — | Join the queue. A run lock is stale after 10 min without a heartbeat, and is then taken over |
| Quota left = 0 or project blocked | — | Skip the project; show "resets in…" |
| Project in *Needs you* | — | Skip until the user resolves it |
| Daily sitemap refresh on | — | Fetch sitemaps first; add new URLs; fetch errors are logged, the run continues |

**B. Open the worker tab → inspect link** (`/search-console/inspect?resource_id=…&id=…&authuser=N`)

| Signal | URL | Action |
|---|---|---|
| Redirected to `accounts.google.com` | stays Queued | **Stop all projects for that account**; Needs you: "Sign in to Google" |
| Email on page ≠ project's saved email | stays Queued | Stop the project; Needs you: "Account order changed — open this property once to re-link" |
| Page language not English (`<html lang>`) | stays Queued | Stop all; Needs you: "Set Search Console language to English" |
| "You don't have access to this property" | stays Queued | Stop the project; Needs you: "No access" |
| Page didn't load in 60 s / network error | Retrying | Reload once more first. 3 failures in a row → project *Cooling down* 1 h |
| Content script doesn't answer | Retrying | Inject it again with `scripting`, then retry once |
| User closed the worker window | stays Queued | End the run cleanly ("stopped: window closed") |
| Worker tab navigated by someone else | stays Queued | End the run |

**C. Inspection result** (after "Retrieving data from Google Index…")

| Signal | URL | Action |
|---|---|---|
| "URL is on Google" | **Indexed** (no quota used) | Next URL. *Option:* if the sitemap `lastmod` is newer than "Last crawl", request anyway ("page changed") |
| "URL is on Google, but has issues" | **Indexed** (issues saved) | Next URL |
| Not on Google — *unknown to Google / Discovered – not indexed / Crawled – not indexed* | → request | Continue to D |
| Not on Google — *noindex / blocked by robots.txt / 404 / soft 404 / server error* | → request | Continue to D. The live test re-checks the page now, so a fixed page goes through and a broken one comes back *Rejected* |
| Not on Google — *Page with redirect / Alternate page with proper canonical / Duplicate…* | **Skipped** (reason saved) | Next URL (setting: "Skip redirect/duplicate URLs", on by default) |
| "URL not in property" | **Needs fix** | Next URL (prevented at add time, but still handled) |
| "Quota exceeded" **on inspection** (separate inspection limit) | stays Queued | Project *Quota reached*; logged as an *inspection quota* hit |
| "Something went wrong" on inspection | Retrying | Counts toward the 3-errors-in-a-row stop |
| No result in 60 s (after a typing fallback) | Retrying | Same |

**D. Click "Request indexing" → "Testing if live URL can be indexed" (up to ~2 min)**

| Signal | URL | Action |
|---|---|---|
| Button not present | Retrying | If it's missing on 2 URLs in a row → Needs you: "Your account may lack permission to request indexing" |
| Button disabled | Retrying | Same rule |
| CAPTCHA / "unusual traffic" | stays Queued | **Pause everything.** Notify. The user solves it in the window and clicks **Resume** |
| Still testing after 3 min | **Unknown** → Retrying | We can't tell if quota was used, so the next run re-inspects first |

**E. Outcome dialog**

| Signal | URL | Action |
|---|---|---|
| "Indexing requested" / "added to a priority crawl queue" | **Submitted** | Quota +1; dismiss; wait 8–20 s; next URL |
| "Quota exceeded" | stays Queued (keeps its place at the top) | Stop the project (or the whole account if scope = account). Save *observed cap = requests made this window*. *Quota reached* until the reset. If a project with 0 used hits quota, **suggest switching the scope to "account"** |
| "Indexing request rejected" (live test found issues) | **Needs fix** + Google's message | Next URL. Quota not counted (unknown; learned from later hits) |
| "Something went wrong" / "try again later" | Retrying | 3 in a row → project *Cooling down* 1 h |
| "Hostload exceeded" / temporarily unavailable | Retrying | Project *Cooling down* 3 h |
| No dialog at all (Google says quota failures can be silent) | Unknown → Retrying | **2 silent results in a row → treat as quota reached** (fail safe) |

**F. After the run**: close the worker window (if we opened it), notify "example.com: 8 submitted, 1 needs fix, quota reached — resets ~13:00", and set the next alarm.

### 4.4 After "Submitted": following through
- **Re-check** submitted URLs 3, 7 and 14 days after submission. Re-checking means inspecting without requesting, so it uses no indexing quota. At most 30 re-checks per day, run after the submissions.
  - Now on Google → **Indexed**.
  - Still not indexed after 14 days → stays Submitted with a **"Not indexed after 14 d"** flag, and appears under the filter *Stuck*. One click puts these back in the queue at Low priority.
- A URL whose sitemap `lastmod` changes after it was Indexed/Needs fix can optionally be re-queued ("page changed").

### 4.5 Lifecycle and edge cases

| Situation | Handling |
|---|---|
| Chrome closed at run time | On browser start, if today's run was missed and it's still within 20 h of the scheduled time, run now |
| Laptop asleep | The alarm fires on wake; the same catch-up rule applies |
| Service worker killed mid-run | Run state + heartbeat are saved. The 15-min tick sees a stale run and resumes. The current URL is **re-inspected** first, so it's never blindly re-requested |
| Extension updated/reloaded mid-run | Same as above |
| User is working in Search Console during a run | The run uses its own window. User tabs are never touched |
| Teammate submits for the same property elsewhere | Our count runs low → we hit quota sooner → the observed cap and the stop-on-quota rule handle it |
| Sitemap now has URLs removed | Kept; marked "not in sitemap anymore" (a filter), never auto-deleted |
| Very large sitemap | Path filters on import; warning above 20k URLs |

---

## 4.6 What the user wants to know, per status

People don't think in statuses. They ask three questions: *"Are my important pages getting indexed?"*, *"Is anything stuck or broken that I need to fix?"* and *"When will this URL go out?"* The UI answers those first and shows the raw states underneath.

**Project header: the funnel.** One stacked bar plus counts:
`Indexed 230 · Submitted 18 · Queued 42 · Needs attention 5`
Clicking a segment filters the list. "Needs attention" = Needs fix + Failed + Updated-since-request (§4.7). It also puts a badge on the Queue tab.

**Every row answers "what happens next?"** with one line of context and one primary action:

| Status | Chip | Second line (examples) | Primary action |
|---|---|---|---|
| Queued | grey | "#3 · goes out in the next run" / "≈ Thu (≈4 days at 10/day)" / "Held: quota reached, resumes ~13:00" | Submit now · Pin |
| Submitting | blue, spinner | "Testing if live URL can be indexed…" (live sub-step) | Stop |
| Submitted | teal | "Requested 2 d ago · re-check in 1 d" | Re-check now |
| Indexed | green | "On Google · last crawl 30 Nov" | Open in Search Console |
| Indexed + changed | green + amber dot | "Updated 2 Dec, Google last crawled 30 Nov" | Re-request |
| Retrying | amber | "Retry at 14:00 (2 of 3) · Something went wrong" | Retry now |
| Failed | red | "Gave up after 3 tries · last: Timed out" | Retry |
| Needs fix | red | Google's reason **plus a plain-English fix** (table below) | "I fixed it → Retry" |
| Skipped | grey, struck | "Redirects to /new-url" / "Duplicate, Google chose /x" | Add target URL · Un-skip |

**A row opens a detail drawer** with the full timeline: *added from sitemap.xml (1 Dec) → inspected: Discovered – not indexed → requested → re-checked: indexed (5 Dec)*. It also shows the coverage fields Search Console gave (last crawl, canonicals, crawl/index allowed) and an Open in Search Console link.

**Fix hints for "Needs fix"** (map Google's reason → what to do):

| Google reason | Hint |
|---|---|
| Excluded by 'noindex' tag | Remove the `noindex` meta tag / `X-Robots-Tag` header, then Retry |
| Blocked by robots.txt | Allow this path in robots.txt, then Retry |
| Not found (404) / Soft 404 | The page is missing or looks empty. Fix it or remove it from the sitemap |
| Server error (5xx) | Your server failed when Google fetched it. Check hosting, then Retry |
| Indexing request rejected (live test) | Shows Google's own message + "Open live test in Search Console" |
| URL not in property | It belongs to another project. **Move to project…** |

**Telling people when things will happen.** Each queued row shows its ETA from its position and the daily cap. Adding a High URL after the quota is used says so right away: *"Quota used for today. This goes out first in tomorrow's 10:00 run."* When the queue far exceeds capacity, a quiet hint appears: *"Low-priority URLs won't go out for ~3 weeks. Your submitted sitemap already tells Google about them. Consider submitting only key pages."*

**Today's plan.** At the top of the queue, a collapsible strip lists exactly which URLs the next run will send, in order. Pin or drag there to change it. It answers "what goes out next?"

**Notifications stay rare:** blockers (CAPTCHA, signed out, no access) right away, and **one daily digest** per run (*"3 projects · 24 requested · 2 need attention · quota resets ~13:00"*). Nothing per URL.

## 4.7 When sitemaps or pages change

### Detecting changes
| Signal | How we see it | When |
|---|---|---|
| **New URL in sitemap** | Not in our store | Each sitemap refresh (daily before the run, or manual) |
| **URL removed from sitemap** | In store, missing from the latest fetch | Same |
| **`lastmod` changed** | Sitemap `lastmod` newer than the stored one | Same |
| **Child sitemap changed** | Sitemap-index `lastmod` or the file's ETag/hash differs. Only changed children are re-read | Same (keeps refresh cheap) |
| **Page changed without `lastmod`** (many CMSs don't set it) | *Optional* fingerprint: fetch the page and hash title + meta robots + canonical + H1 + normalized text; also note redirects/404 | Off by default. When on: High/pinned + Needs-fix URLs only, ≤ 50 fetches/day |
| **User says so** | "Mark as updated" on a row or a selection | Anytime |

### What we do with a change, by current status

Core rule: **a changed page is re-checked with a quota-free inspection, and only re-requested if Google hasn't crawled it since the change** (`lastmod`/change time vs "Last crawl"). That keeps "my page changed" from quietly eating the daily quota.

| Current status | Page/sitemap change → | Result |
|---|---|---|
| Queued | lastmod changed | Update `lastmod`; stays queued (moves up if "New/updated first" is on) |
| Submitted < 7 days ago | changed | Just note it: "Updated after request". Google will fetch the new version when it crawls. No new request |
| Submitted ≥ 7 days, still not indexed | changed | Re-queue at the same priority |
| Indexed | changed | Per project setting **"Updated pages"**: **Ask** (default) shows a card "12 indexed pages were updated · Review / Re-request all"; **Auto** re-queues at Normal; **Off** ignores. When it runs: inspect → if last crawl ≥ change → stays Indexed, no quota used |
| Needs fix | changed | **Auto re-queue once** (the fix may have shipped). If rejected again → Needs fix "still failing after update" |
| Failed | changed | Reset attempts; re-queue |
| Skipped (redirect/duplicate) | changed | Re-inspect only (no request). Un-skip if Google's view changed |
| Any | **removed from sitemap** | Tag "Not in sitemap". If Queued → **Paused** (don't spend quota on removed pages), with a one-click "Keep submitting". Indexed/Submitted stay as they are |
| Paused / Not in sitemap | **re-added** | Back to its previous status; tag cleared |
| Any | fingerprint shows **redirect** | Skipped "Redirects to X" + "Add X to queue" |
| Any | fingerprint shows **404/410** | Paused with "Page gone" |
| New URL | appears in sitemap | Queued at the project's default priority (Normal), or first if "New URLs first" is on. Shown in a "New since last refresh" filter for a day |

### Guard rails
- **Re-request cooldown:** a URL isn't re-requested within **7 days** of its last successful request unless the user forces it. Forcing asks: *"Requested 2 days ago. Use 1 of 3 requests left today anyway?"* Google typically ignores rapid repeats, so repeats waste quota.
- **No duplicates:** a URL is one item per project forever. Changes update it in place and append to its timeline.
- **Change summary after every refresh:** *"Sitemap refreshed: +8 new, 12 updated, 3 removed"*, with each number a clickable filter.
- **Bogus `lastmod`:** if more than 80% of a sitemap's URLs change `lastmod` at every refresh (CMS stamps "now"), we flag the sitemap "lastmod unreliable" and stop treating those changes as real. Fingerprinting is offered instead.

## 5. Quota model

- Each successful request is timestamped; each "Quota exceeded" records how many went through in the window (the **observed cap**).
- **Model** (setting): *Rolling 24 h* (default; safest with the evidence) or *Fixed daily reset* at hour + time zone (e.g. 13:00 America/Los_Angeles).
- **Scope** (setting): per property (default) or per account. The app suggests a switch when the data points to account scope.
- **Daily cap** default 10, editable per project. Shows "Observed: 10 on Dec 2".
- **Weekly cap**: off by default, because there's no evidence of one. It's there in case you see one.
- **Displayed:** used/cap, remaining, resets in, weekly used, observed cap, last quota hit.

## 6. Scheduling
- **Daily auto-run** at a user-set local time (default 10:00) for every project with auto-submit on. Projects run one after another, each until its quota or queue runs out.
- **Order:** projects with High-priority items first, then by most remaining quota.
- **Submit now** (project or selected URLs) runs right away, still within quota.
- **Re-checks** (§4.4) run after the submissions.

## 7. Storage layout

```
settings                 global settings
properties               { [acctIdx|propertyId]: {propertyId, authuser, email, label, autoSubmit, dailyCap, filters, sitemaps{}, state, stateUntil, needsYou} }
urls:<projectKey>        { [url]: QueueItem }
quota:<scopeKey>         { sent:[ts], hits:[{at, used}], blockedUntil }
history                  [{at, projectKey, url, kind, message, trigger}]   (last 5,000)
run                      { id, startedAt, heartbeatAt, projectKey, current:{url, stage}, done[], trigger }
```

## 8. Files

```
manifest.json
src/background.js          orchestrator: messages, runner, scheduler, sitemap discovery
src/lib/{util,quota,queue,sitemap,storage}.js
src/content/selectors.js   every Search Console text/label in one place
src/content/gsc.js         context detection + page automation
src/panel/{panel.html,panel.css,panel.js,h.js}
tests/*.test.js            node --test
tests/fixtures/*.html      fake Search Console pages, one per dialog state
```

## 9. Open decisions (defaults in bold)
1. Daily run time: **10:00 local**
2. Quota model: **rolling 24 h** · scope **per property** · cap **10**
3. Runs open in **a separate small window** (a background tab can be throttled by Chrome)
4. Skip redirect/duplicate URLs: **on** · re-request indexed pages whose `lastmod` changed: **off**
5. English-only Search Console for v1: **yes**
6. Updated indexed pages: **Ask** (suggestion card) · re-request cooldown **7 days**
7. Page fingerprinting (for sites without `lastmod`): **off**; when on, High/pinned + Needs-fix only, ≤ 50/day
