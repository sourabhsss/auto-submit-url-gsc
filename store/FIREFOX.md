# Firefox Add-ons submission: SubmitURL 1.0.1

Everything to paste into the Add-on Developer Hub (https://addons.mozilla.org/developers/).
Upload: `store/submiturl-1.0.1-firefox.zip` (rebuild: `node scripts/build.mjs`).

## Upload step

- **How to distribute:** On this site (listed on addons.mozilla.org)
- **Platforms:** Firefox only. Leave **Firefox for Android unchecked**: Android has no sidebar.
- **Source code:** No. Nothing is minified, bundled or transpiled; the zip *is* the source.
- The validator may show warnings; only errors block. The add-on ID (`submiturl@submiturl.me`) and "no data collected" are already in the manifest.

## Describe add-on

**Name** (max 50): SubmitURL: Submit URLs to Google for Indexing

**Add-on URL:** https://addons.mozilla.org/firefox/addon/submiturl/

**Summary** (max 250):
Submit URLs to Google for indexing, automatically. Queue your pages once; SubmitURL requests indexing in Google Search Console within your daily limit, then tells you which pages made it onto Google. No account, no API keys.

**Categories:** Web Development, Search Tools

**Tags:** seo, google, search console, indexing, sitemap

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
• Lives in the Firefox sidebar, next to Search Console
• A queue with an order: priority paths go first, the rest wait their turn, with an estimate of when
• Your sitemap, sorted: hundreds of pages grouped by section, with filters for not queued, not on Google, and changed since indexing
• Every property in one place: domain and URL-prefix properties across Google accounts, each with its own daily limit
• Honest status: Queued, Requested, On Google, or Needs you, with Google's own reason when a page isn't indexed
• Preview: looks up the next three URLs and shows what a real run would do, without requesting anything
• Daily automatic runs, per property (Firefox must be open; a run missed while your computer slept catches up when it wakes)
• Never requests the same URL twice by mistake

PRIVATE BY DESIGN
There is no account, no server and no tracking. Your queue, history and settings stay in your browser. SubmitURL works the way you would, in Search Console, signed in as you. It talks only to Google Search Console and to the sitemap of your own site, when you allow it. It does not use the Google Indexing API, so there are no API keys to set up.

Free and open source: https://github.com/sourabhsss/auto-submit-url-gsc

SubmitURL isn't affiliated with or endorsed by Google. Google Search Console is a trademark of Google LLC.
```

**Homepage:** https://submiturl.me
**Support website:** https://submiturl.me/support
**Support email:** leave empty, or a support address of your choice
**License:** the repo has no LICENSE file yet. Pick one here (MIT is the usual choice for "free and open source") and add the same LICENSE file to the repo, or choose "All Rights Reserved".
**Privacy policy:** optional on AMO because nothing is collected. If you add one, paste the text of https://submiturl.me/privacy (AMO wants the text, not a link).

## Images

- **Icon:** taken from the zip (`icons/icon-128.png`); upload it again if asked.
- **Screenshots** (1280×800, 5): `store/screens/1-queue.png`, `2-submit.png`, `3-track.png`, `4-sitemap.png`, `5-preview.png`
  Captions: Queue your pages · Submit within your daily limit · See what got indexed · Your sitemap, sorted · Preview before you run

## Notes to reviewer

```
SubmitURL automates the Google Search Console website, so a Google account that owns a verified Search Console property is needed to see it work end to end.

To try it without requesting anything: open https://search.google.com/search-console and choose any property you can access, click the SubmitURL toolbar icon (the sidebar opens), click "Add property", add a few URLs or slugs like /pricing, then click "Preview". Preview inspects the next three URLs and shows what a real run would do, without requesting indexing.

Permissions: search.google.com is where the add-on works (a content script inspects URLs and clicks "Request indexing" in the user's own signed-in session). "tabs" and "scripting" open Search Console in a background tab and run that automation there. "storage"/"unlimitedStorage" keep the queue locally (large sitemaps), "alarms" runs the optional daily run, "notifications" reports when a run ends. Access to other sites is optional and requested one site at a time, only to read that site's robots.txt and sitemap. "downloads" is optional, for weekly backups.

The same code runs in Chrome. Calls to chrome.sidePanel (flagged by the validator) run only where that API exists, so in Firefox the sidebar_action in the manifest is used instead.

No remote code, no eval, no analytics. The add-on makes no network requests other than to search.google.com and, if the user allows it, to the user's own site. The code is not minified; the repository is public: https://github.com/sourabhsss/auto-submit-url-gsc
```

## After it's live

- Add the Firefox logo to the "Works in" row on submiturl.me (`src/components/Browsers.astro`), and an "Add to Firefox" link.
- Known differences from Chrome: the sidebar stays open across tabs (it follows the Search Console tab you used last), and property icons show a letter instead of the site's favicon.
