// Queue model: six statuses, ordering, and how a submission result changes an
// item. Pure functions, no chrome.* calls (unit-tested in Node).

export const STATUS = {
  queued: 'Queued',
  working: 'Working',
  requested: 'Requested',
  indexed: 'Already indexed',
  retry: 'Retry later',
  needs: 'Needs you',
};

export const PRIORITY = { high: 3, normal: 2, low: 1 };
export const MAX_ATTEMPTS = 3;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
export const REREQUEST_COOLDOWN_MS = 7 * DAY;

/** Outcomes the runner can report for one URL. */
export const RESULT_LABEL = {
  submitted: 'Indexing requested',
  already_indexed: 'URL is on Google',
  skipped: 'Skipped',
  rejected: 'Indexing request rejected',
  not_in_property: 'URL not in property',
  quota_exceeded: 'Quota exceeded',
  error: 'Something went wrong',
  timeout: 'Timed out',
  unknown: 'Unknown state',
  captcha: 'CAPTCHA: needs you',
  signed_out: 'Signed out of Google',
  no_access: 'No access to property',
  non_english: 'Search Console is not in English',
  dry_run: 'Dry run',
  recheck: 'Status checked',
};

export const RECHECK_AFTER_MS = 3 * DAY;   // first look a few days after the request
export const GIVE_UP_AFTER_MS = 14 * DAY;  // still not on Google after this: tell the user
export const RECHECK_MAX = 10;             // per run; inspection uses no quota but takes time

export function newItem(url, { priority = 'normal', source = 'manual', pinned = false, note = '' } = {}, now = Date.now()) {
  return {
    url,
    priority,
    pinned,
    source,
    note,
    status: 'queued',
    attempts: 0,
    addedAt: now,
    nextTryAt: 0,
    lastResult: null,
    lastMessage: '',
    lastAttemptAt: null,
    requestedAt: null,
    requeuedForUpdate: false,
  };
}

/**
 * Pages the user chose (added by hand, set to high priority by hand, or sent
 * first) and pages they asked to request again are requested even when Google
 * already has them. "Skip pages already on Google" only applies to the rest of
 * the queue. High priority from a path rule doesn't count: only sitemap pages
 * get rule priority, so on any other page high priority was set by hand.
 */
export function requestsAnyway(item) {
  const handPriority = item.priority === 'high' && (item.userPriority || item.source !== 'sitemap');
  return item.source === 'manual' || handPriority || !!item.pinned || !!item.forceRequest;
}

export function compareItems(a, b) {
  if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
  const p = (PRIORITY[b.priority] || 0) - (PRIORITY[a.priority] || 0);
  if (p) return p;
  return (a.addedAt || 0) - (b.addedAt || 0);
}

export function isEligible(item, now = Date.now()) {
  return (item.status === 'queued' || item.status === 'retry') && (item.nextTryAt || 0) <= now;
}

/** Items waiting for a turn, in the order they will go out. */
export function pendingInOrder(items) {
  return items.filter((i) => i.status === 'queued' || i.status === 'retry').sort(compareItems);
}

export function nextBatch(items, n, now = Date.now()) {
  return items.filter((i) => isEligible(i, now)).sort(compareItems).slice(0, Math.max(0, n));
}

/** "Today" / "Tomorrow" / "in ~N days" for the item at `position` (0-based) given `cap` requests a day. */
export function etaLabel(position, cap, used = 0) {
  if (!cap || cap < 1) return '';
  const day = Math.floor((position + used) / cap);
  if (day <= 0) return 'next run';
  if (day === 1) return 'tomorrow';
  return `in ~${day} days`;
}

/** Return a new item reflecting `result` ({kind, message, coverage}). */
export function applyResult(item, result, now = Date.now()) {
  const it = {
    ...item,
    lastAttemptAt: now,
    lastResult: result.kind,
    lastMessage: result.message || '',
  };
  if (result.google) it.google = result.google;
  // We clicked Request indexing but never saw Google's answer. It may have gone
  // through, so never retry automatically (that could spend quota twice).
  if (result.clicked && !result.explicit && !['submitted', 'quota_exceeded', 'rejected'].includes(result.kind)) {
    it.status = 'needs';
    it.attempts += 1;
    it.lastMessage = result.message || 'Clicked Request indexing but the outcome is unknown. Check it in Search Console.';
    return it;
  }
  switch (result.kind) {
    case 'submitted':
      it.status = 'requested';
      it.requestedAt = now;
      it.attempts += 1;
      it.requestedAgain = !!result.wasOnGoogle; // it was already on Google
      it.forceRequest = false;
      break;
    case 'already_indexed':
      it.status = 'indexed';
      break;
    case 'skipped':
    case 'rejected':
    case 'not_in_property':
      it.status = 'needs';
      it.attempts += 1;
      break;
    case 'quota_exceeded':
    case 'captcha':
    case 'signed_out':
    case 'no_access':
    case 'non_english':
      // Not the URL's fault: it keeps its place.
      it.status = 'queued';
      break;
    default: // error, timeout, unknown
      it.attempts += 1;
      if (it.attempts >= MAX_ATTEMPTS) {
        it.status = 'needs';
        it.lastMessage = `Gave up after ${it.attempts} tries. Last: ${result.message || RESULT_LABEL[result.kind] || result.kind}`;
      } else {
        it.status = 'retry';
        it.nextTryAt = now + HOUR * 2 ** (it.attempts - 1);
      }
  }
  return it;
}

/** Put an item back in line (manual Retry, or the page changed). */
export function requeue(item, { resetAttempts = true, now = Date.now() } = {}) {
  return {
    ...item,
    status: 'queued',
    attempts: resetAttempts ? 0 : item.attempts,
    nextTryAt: 0,
    lastMessage: item.lastMessage,
    requeuedAt: now,
  };
}

/**
 * Re-request guard: a URL requested within the cooldown shouldn't go out again
 * unless forced (Google ignores quick repeats and it wastes quota).
 */
export function inCooldown(item, now = Date.now()) {
  return item.status === 'requested' && item.requestedAt && now - item.requestedAt < REREQUEST_COOLDOWN_MS;
}

export function summarize(items) {
  const s = { total: items.length };
  for (const k of Object.keys(STATUS)) s[k] = 0;
  for (const i of items) s[i.status] = (s[i.status] || 0) + 1;
  return s;
}

/** What Google said about a page, in the short form kept on Library and Queue items. */
export function googleStatus(result, now = Date.now()) {
  if (!result?.google || !(result.google.verdict || result.google.reason)) return null;
  const verdict = result.google.verdict || '';
  const indexed = result.kind === 'already_indexed'
    || (result.inspection ? /^on_google/.test(result.inspection) : /^URL is on Google/i.test(verdict));
  return { indexed, verdict, reason: result.google.reason || '', at: now };
}

/** Requested items whose status is worth checking again, oldest look first. */
export function dueForCheck(items, now = Date.now(), { minAge = RECHECK_AFTER_MS, max = RECHECK_MAX } = {}) {
  return items
    .filter((i) => i.status === 'requested' && i.requestedAt && now - i.requestedAt >= minAge && now - (i.lastCheckedAt || i.requestedAt) >= minAge)
    .sort((a, b) => (a.lastCheckedAt || a.requestedAt) - (b.lastCheckedAt || b.requestedAt))
    .slice(0, max);
}

/** Fold an inspect-only look at a Requested item into it. Never spends quota. */
export function applyCheck(item, result, now = Date.now()) {
  const g = googleStatus(result, now);
  if (result.kind === 'not_in_property') {
    return { ...item, status: 'needs', lastCheckedAt: now, lastResult: 'not_in_property', lastMessage: 'Google says this URL is not in the property.' };
  }
  if (!g) return item; // nothing learned (timeout, error): try again next run
  const it = { ...item, google: { verdict: g.verdict, reason: g.reason }, lastCheckedAt: now };
  if (g.indexed) return { ...it, status: 'indexed', indexedAt: now, lastResult: 'recheck', lastMessage: 'On Google now' };
  const days = Math.round((now - (item.requestedAt || now)) / DAY);
  if (now - (item.requestedAt || now) >= GIVE_UP_AFTER_MS) {
    return { ...it, status: 'needs', lastResult: 'recheck', lastMessage: `Requested ${days} days ago and still not on Google${g.reason ? `: ${g.reason}` : ''}.` };
  }
  return { ...it, lastResult: 'recheck', lastMessage: `Not on Google yet${g.reason ? `: ${g.reason}` : ''}` };
}
