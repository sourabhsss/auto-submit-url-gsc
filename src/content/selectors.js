// Every piece of Search Console UI text the extension relies on lives here.
// GSC uses obfuscated, frequently-changing class names, so we match on
// visible text and ARIA roles instead. If Google changes wording, fix it here.
// All strings are lowercase; matching is case-insensitive.
// v1 targets the English UI (set Search Console language to English).

// eslint-disable-next-line no-unused-vars
var GSC_TEXT = {
  // Inspection result (before requesting indexing)
  loading: ['retrieving data from google index', 'retrieving data from google'],
  onGoogle: ['url is on google'],
  onGoogleWithIssues: ['url is on google, but has issues'],
  notOnGoogle: ['url is not on google'],
  notInProperty: ['url not in property', "url isn't in the current property", 'not in the current property'],
  noAccess: ["you don't have access to this property", 'you do not have access', 'request access'],
  inspectError: ['something went wrong', 'try again later'],

  // Coverage detail lines we capture as metadata
  pageIndexed: ['page is indexed'],
  pageNotIndexedPrefix: 'page is not indexed:',
  coverageLabels: [
    'discovery',
    'last crawl',
    'crawled as',
    'crawl allowed?',
    'page fetch',
    'indexing allowed?',
    'user-declared canonical',
    'google-selected canonical',
  ],

  // Buttons
  requestIndexing: ['request indexing'],
  dismiss: ['got it', 'dismiss', 'close', 'ok', 'done'],

  // Request Indexing dialog states
  testingLive: ['testing if live url can be indexed', 'testing live url'],
  requested: ['indexing requested', 'url was added to a priority crawl queue', 'priority crawl queue'],
  quota: ['quota exceeded', "you've exceeded your daily quota", 'exceeded your daily quota'],
  rejected: ['indexing request rejected', 'indexing issues were detected'],
  requestError: ['something went wrong', 'try again in a few hours', 'temporarily unavailable', 'hostload exceeded'],

  // Sitemaps page
  sitemapInputLabels: ['enter sitemap url', 'add a new sitemap', 'sitemap url'],
  sitemapSubmit: ['submit'],
  sitemapSubmitted: ['sitemap submitted successfully', 'sitemap submitted'],
  sitemapStatuses: ['success', 'has errors', "couldn't fetch", 'pending', 'general http error'],

  // Account / auth
  signedOut: ['sign in', 'choose an account', 'to continue to search console'],
};
