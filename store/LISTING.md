# Chrome Web Store submission: SubmitURL 1.0.0

Everything to paste into the Developer Dashboard (https://chrome.google.com/webstore/devconsole).
Upload: `store/submiturl-1.0.0.zip` (rebuild: `zip -qr store/submiturl-1.0.0.zip manifest.json icons src`).

## Store listing tab

**Name** (taken from the manifest): SubmitURL: Auto Submit URLs to Google Search Console

**Summary** (manifest description, max 132 chars):
Auto submit URLs to Google Search Console. Schedule a daily run that requests indexing for your queued pages within your limit.

**Category:** Developer Tools  (alternative: Productivity)

**Language:** English

**Description:**

```
Submit URLs to Google for indexing, automatically.

SubmitURL does the Search Console routine for you. Queue your pages once, and it requests indexing for each one, up to your daily limit, then checks back to tell you which pages made it onto Google.

Requesting indexing by hand means inspecting one URL, waiting for the result, clicking "Request indexing", and remembering which ones you've done. Google allows about 10 requests per property per day, so a big site takes weeks. SubmitURL keeps the list and does the clicking.

HOW IT WORKS
1. Queue your pages. Paste full URLs or slugs like /pricing, or pick pages from your sitemap, which SubmitURL finds for you.
2. Submit within your limit. Click Submit, or turn on a daily automatic run. It inspects each URL in a background Search Console tab, skips pages Google already has, and requests indexing for the rest until the day's limit.
3. See what got indexed. A few days later it looks each requested URL up again, without using a request. Indexed pages are marked "On Google". Pages Google left out show Google's reason and what to fix.

FEATURES
• A queue with an order: priority paths go first, the rest wait their turn, with an estimate of when
• Your sitemap, sorted: hundreds of pages grouped by section, with filters for not queued, not on Google, and changed since indexing
• Every property in one place: domain and URL-prefix properties across Google accounts, each with its own daily limit
• Honest status: Queued, Requested, On Google, or Needs you, with Google's own reason when a page isn't indexed
• Preview: looks up the next three URLs and shows what a real run would do, without requesting anything
• Daily automatic runs, per property (Chrome must be open; a run missed while your computer slept catches up when it wakes)
• Never requests the same URL twice by mistake

PRIVATE BY DESIGN
There is no account, no server and no tracking. Your queue, history and settings stay in your browser. SubmitURL works the way you would, in Search Console, signed in as you. It talks only to Google Search Console and to the sitemap of your own site, when you allow it. It does not use the Google Indexing API, so there are no API keys to set up.

Free and open source: https://github.com/sourabhsss/auto-submit-url-gsc

SubmitURL isn't affiliated with or endorsed by Google. Google Search Console is a trademark of Google LLC.
```

**Official URL / Homepage:** https://submiturl.me
**Support URL:** https://submiturl.me/support
**Privacy policy URL:** https://submiturl.me/privacy

**Graphics** (all in this folder):
- Icon 128×128: `icons/icon-128.png`
- Screenshots 1280×800 (5): `store/screens/1-queue.png`, `2-submit.png`, `3-track.png`, `4-sitemap.png`, `5-preview.png`
- Small promo tile 440×280: `store/promo-small-440x280.png`
- Marquee promo 1400×560 (optional): `store/promo-marquee-1400x560.png`

Screenshot captions, if asked: Queue, Schedule, Track, Sitemap, Preview. Slide sources are `assets.html` (screenshots) and `promo.html` (tiles).

## Privacy practices tab

**Single purpose description:**
SubmitURL has one purpose: to request indexing of a website owner's URLs in Google Search Console. It keeps a queue of the owner's URLs and, within Google's daily limit, uses the Search Console website in the owner's own browser to request indexing for each one, then checks back on whether each page was indexed.

**Permission justifications**

| Permission | Justification |
|---|---|
| `host: https://search.google.com/*` | The extension's whole job happens on Search Console. A content script on this site inspects a URL and clicks "Request indexing" on the user's behalf, in the user's own signed-in session. |
| `tabs` | Opens Search Console in a background tab to inspect and request each URL, reads the URL of the active tab to know which Search Console property is open (so the side panel follows it), and focuses or opens a Search Console tab when the toolbar icon is clicked. |
| `scripting` | Injects the Search Console automation into the background tab it opened, and sets that tab's title so the user knows to leave it open. |
| `sidePanel` | The extension's interface is a side panel next to Search Console. It is enabled only on search.google.com. |
| `storage` | Saves the user's queue, sitemap page list, history and settings locally on their computer. |
| `unlimitedStorage` | A large site's sitemap can list tens of thousands of pages, plus their inspection results. This keeps them from exceeding the default storage quota. |
| `alarms` | Starts the optional daily automatic run, and the scheduled re-check of requested URLs. |
| `notifications` | Tells the user when a run finishes, hits Google's daily limit, or needs them (for example a CAPTCHA). Can be turned off in Settings. |
| `favicon` | Shows each property's site icon in the property picker, from Chrome's own favicon cache. |
| `optional host: https://*/*, http://*/*` | Requested one site at a time, only when the user adds a property and clicks Allow, so the extension can read that site's `robots.txt` and sitemap to list its pages. Never requested up front. |
| `optional: downloads` | Requested only if the user turns on weekly backups; saves a backup file into Downloads/SubmitURL. |

**Remote code:** No, I am not using remote code. (All code is in the package; no external scripts, no `eval`.)

**Data usage** (what the extension collects): leave every data-type box **unchecked**.
Reasoning: queue, history and settings are saved only in the user's local extension storage and are never transmitted anywhere. The extension has no server and sends nothing to the developer or any third party. If the dashboard's definition makes you want to be conservative, the only candidate is "Website content" (the user's own sitemap URLs), and it still never leaves the device.

**Certifications** (check all three):
- I do not sell or transfer user data to third parties, outside of the approved use cases
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose
- I do not use or transfer user data to determine creditworthiness or for lending purposes

## Distribution tab

- Visibility: Public
- Regions: All regions
- Pricing: Free

## Test instructions (Submit for review, "Notes for reviewer")

```
SubmitURL automates Google Search Console, so a Google account that owns a verified Search Console property is needed to see it work end to end.

To try it without requesting anything: open https://search.google.com/search-console and choose any property you can access, click the SubmitURL toolbar icon (the side panel opens), click "Add property", add a few URLs or slugs like /pricing, then click "Preview". Preview inspects the next three URLs and shows what a real run would do, without requesting indexing.

On any non-Search-Console tab the toolbar icon just opens Search Console. The extension makes no network requests other than to search.google.com and, if the user allows it, to the user's own site (robots.txt and sitemap).
```

## Before you click Submit

1. Developer account: sign in at the dashboard and pay the one-time US$5 registration fee if you haven't.
2. Upload `store/submiturl-1.0.0.zip` under "Add new item".
3. Fill the three tabs above (Store listing, Privacy practices, Distribution), upload the graphics.
4. Submit for review. First reviews usually take a few days; extensions that automate a third-party site and ask for `tabs` + `scripting` can take longer. A rejection email lists the reason; the justifications above are written to answer the usual ones.
5. When it's live, set `STORE_URL` in `../submiturl.me/src/lib/site.ts` so the site's buttons switch to "Add to Chrome".
