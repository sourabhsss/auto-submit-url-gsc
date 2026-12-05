# Microsoft Edge Add-ons submission: SubmitURL 1.0.2

Everything to paste into Partner Center (https://partner.microsoft.com/dashboard/microsoftedge/overview).
Upload: `store/submiturl-1.0.2.zip`, the same package as Chrome (rebuild: `node scripts/build.mjs`). Checked against Microsoft's porting guide (https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/port-chrome-extension): no `update_url` in the manifest, no "Chrome" in the name or description, and every API used is on Edge's supported list. Sideload-tested in Edge 153 on 2026-12-05: panel loads with no errors, side panel, alarms, scripting, notifications and site favicons all work, and the panel says "Edge" instead of "Chrome" (since 1.0.2).

## Package

Upload `store/submiturl-1.0.2.zip`. Partner Center reads the name, version and short description from the manifest. Name: "SubmitURL: Auto Submit URLs to Google Search Console". Short description: "Auto submit URLs to Google Search Console. Schedule a daily run that requests indexing for your queued pages within your limit."

## Availability

- Visibility: Public
- Markets: All markets

## Properties

- **Category:** Developer tools  (alternative: Productivity)
- **Privacy policy:** does the extension access, collect or transmit personal information? **No.** Privacy policy URL anyway: https://submiturl.me/privacy
- **Website URL:** https://submiturl.me
- **Support contact details:** https://submiturl.me/support  (or hellosubmiturl@gmail.com)
- **Mature content:** No

## Privacy

**Single purpose description:**
SubmitURL has one purpose: to request indexing of a website owner's URLs in Google Search Console. It keeps a queue of the owner's URLs and, within Google's daily limit, uses the Search Console website in the owner's own browser to request indexing for each one, by hand or on a daily schedule the owner sets, then checks back on whether each page was indexed.

**Permission justifications:**
- storage: Saves the user's queue, sitemap page list, history and settings locally on their computer. Nothing is sent anywhere.
- unlimitedStorage: A large site's sitemap can list tens of thousands of pages, plus their inspection results. This keeps them from exceeding the default storage quota.
- alarms: Starts the optional daily automatic run at the time the user picks, and the scheduled re-check of requested URLs.
- tabs: Opens Search Console in a background tab to inspect and request each URL, reads the URL of the active tab to know which Search Console property is open (so the side panel follows it), and focuses or opens a Search Console tab when the toolbar icon is clicked.
- scripting: Injects the Search Console automation into the background tab it opened, and sets that tab's title so the user knows to leave it open.
- sidePanel: The extension's interface is a side panel next to Search Console. It is enabled only on search.google.com.
- notifications: Tells the user when a run finishes, hits Google's daily limit, or needs them (for example a CAPTCHA). Can be turned off in Settings.
- favicon: Shows each Search Console property's site icon in the property picker, from the browser's own favicon cache. No network request is made for it.
- Host permission: https://search.google.com/* is where the extension's whole job happens: a content script on Search Console inspects a URL and clicks "Request indexing" on the user's behalf, in the user's own signed-in session. The optional https://*/* and http://*/* permissions are requested one site at a time, only when the user adds a property and clicks Allow, so the extension can read that site's robots.txt and sitemap to list its pages. They are never requested up front. (The optional "downloads" permission is requested only if the user turns on weekly backups, to save a backup file into Downloads/SubmitURL.)

**Remote code:** No, I am not using remote code. Justification (optional): All code is in the package. No external scripts, no eval, no remotely loaded modules.

**Data usage:** leave every box unchecked. Queue, history and settings stay in the browser's local extension storage and are never transmitted; there is no server.

**Privacy policy URL:** https://submiturl.me/privacy

**Certify:** check all three boxes.

## Store listing (English)

**Description** (min 250 characters):

```
Auto submit URLs to Google Search Console. Schedule a daily run and SubmitURL requests indexing for your queued pages every day, within Google's limit, while you get on with your work.

Requesting indexing by hand means inspecting one URL, waiting, clicking "Request indexing", and remembering which ones you've done. Google allows about 10 requests per property per day, so a big site takes weeks of daily clicking. SubmitURL keeps the queue and does the clicking for you, automatically.

HOW IT WORKS
1. Queue your pages. Paste full URLs or slugs like /pricing, or pick pages from your sitemap, which SubmitURL finds for you. New sitemap pages can join the queue automatically.
2. Schedule it, or submit now. Turn on the daily automatic run and pick a start time, or click Submit. Each run inspects every URL in a background Search Console tab, skips pages Google already has, and requests indexing for the rest, up to the day's limit. Tomorrow it carries on where it stopped.
3. See what got indexed. A few days later it looks each requested URL up again, without using a request. Indexed pages are marked "On Google". Pages Google left out show Google's reason and what to fix.

FEATURES
• Daily auto-submit, per property: pick a start time and it requests indexing every day on its own (Edge must be open; a run missed while your computer slept catches up when it wakes)
• A queue with an order: priority pages go first, the rest wait their turn, each with an estimate of the day it goes
• Daily limit handled for you: counts requests, stops at your limit, and never requests the same URL twice
• Your sitemap, sorted: pages grouped by section, with filters for not queued, not on Google, and changed since indexing; new pages can join the queue on their own
• Every property in one place: domain and URL-prefix properties across Google accounts, each with its own schedule and daily limit
• Honest status: Queued, Requested, On Google, or Needs you, with Google's own reason when a page isn't indexed
• Preview: looks up the next three URLs and shows what a scheduled run would do, without requesting anything
• Notifications when a run finishes, hits the daily limit, or needs you

PRIVATE BY DESIGN
There is no account, no server and no tracking. Your queue, schedule and history stay in your browser. SubmitURL works the way you would, in Search Console, signed in as you. It talks only to Google Search Console and to the sitemap of your own site, when you allow it. It does not use the Google Indexing API, so there are no API keys to set up.

Free. Questions: hellosubmiturl@gmail.com

SubmitURL isn't affiliated with or endorsed by Google or Microsoft. Google Search Console is a trademark of Google LLC.
```

**Search terms** (max 7, each up to 30 characters, 21 words in all):

```
auto submit urls
submit url to google
google search console
auto request indexing
schedule indexing
daily indexing
bulk submit urls
```

**Graphics** (all in `store/`):
- Extension logo 300×300: `store/logo-300x300.png`
- Small promotional tile 440×280: `store/promo-small-440x280.png`
- Large promotional tile 1400×560 (optional): `store/promo-marquee-1400x560.png`
- Screenshots 1280×800 (5): `store/screens/1-queue.png`, `2-submit.png`, `3-track.png`, `4-sitemap.png`, `5-preview.png`
- YouTube video URL: leave empty

## Notes for certification

```
SubmitURL automates Google Search Console, so a Google account that owns a verified Search Console property is needed to see it work end to end.

To try it without requesting anything: open https://search.google.com/search-console and choose any property you can access, click the SubmitURL toolbar icon (the side panel opens), click "Add property", add a few URLs or slugs like /pricing, then click "Preview". Preview inspects the next three URLs and shows what a real run would do, without requesting indexing.

On any non-Search-Console tab the toolbar icon just opens Search Console. The extension makes no network requests other than to search.google.com and, if the user allows it, to the user's own site (robots.txt and sitemap). No remote code: all code is in the package.

The same extension is published on the Chrome Web Store: https://chromewebstore.google.com/detail/ipfkggljfolmbffmhhbmgknnbkhbdinp
```

## Steps

1. Register as an Edge extension developer in Partner Center (free; sign in with a Microsoft account, individual account type).
2. Click "Create new extension" and upload `store/submiturl-1.0.2.zip`.
3. Fill in Availability, Properties and Store listings from this file, and upload the graphics.
4. Paste the certification notes and click Publish. Review usually takes up to 7 business days.
5. When it's live, add the Edge store link to the site (`src/components/Browsers.astro`), as a secondary link like Firefox; the main CTA stays Chrome.

## Updates

Edge keeps its own version. For later versions, upload the same Chrome zip under the extension's "Package" page in Partner Center and click Publish again.
