# Microsoft Edge Add-ons submission: SubmitURL 1.0.2

Everything to paste into Partner Center (https://partner.microsoft.com/dashboard/microsoftedge/overview).
Upload: `store/submiturl-1.0.2.zip`, the same package as Chrome (rebuild: `node scripts/build.mjs`). Checked against Microsoft's porting guide (https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/port-chrome-extension): no `update_url` in the manifest, no "Chrome" in the name or description, and every API used is on Edge's supported list. Sideload-tested in Edge 153 on 2026-12-05: panel loads with no errors, side panel, alarms, scripting, notifications and site favicons all work, and the panel says "Edge" instead of "Chrome" (since 1.0.2).

## Package

Upload `store/submiturl-1.0.2.zip`. Partner Center reads the name, version and short description from the manifest.

## Availability

- Visibility: Public
- Markets: All markets

## Properties

- **Category:** Developer tools  (alternative: Productivity)
- **Privacy policy:** does the extension access, collect or transmit personal information? **No.** Privacy policy URL anyway: https://submiturl.me/privacy
- **Website URL:** https://submiturl.me
- **Support contact details:** https://submiturl.me/support  (or hellosubmiturl@gmail.com)
- **Mature content:** No

## Store listing (English)

**Description** (min 250 characters):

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
• Daily automatic runs, per property (Edge must be open; a run missed while your computer slept catches up when it wakes)
• Never requests the same URL twice by mistake

PRIVATE BY DESIGN
There is no account, no server and no tracking. Your queue, history and settings stay in your browser. SubmitURL works the way you would, in Search Console, signed in as you. It talks only to Google Search Console and to the sitemap of your own site, when you allow it. It does not use the Google Indexing API, so there are no API keys to set up.

Free. Questions: hellosubmiturl@gmail.com

SubmitURL isn't affiliated with or endorsed by Google or Microsoft. Google Search Console is a trademark of Google LLC.
```

**Search terms** (max 7, each up to 30 characters, 21 words in all):

```
submit url to google
request indexing
google search console
google indexing
index pages
sitemap
seo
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
