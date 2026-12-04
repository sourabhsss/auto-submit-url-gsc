// Request Indexing quota bookkeeping.
//
// Google does not publish the quota, so we keep it configurable and learn from
// what happens: every successful request is timestamped, and every
// "Quota exceeded" records how many requests had gone through in the window.
//
// Two window models are supported:
//   fixed   — resets daily at `resetHour` in `resetTz` (default 13:00 Pacific)
//   rolling — a request "frees up" 24h after it was made

const DAY = 24 * 60 * 60 * 1000;
const KEEP_MS = 8 * DAY;

export const DEFAULT_QUOTA = {
  dailyCap: 10,
  weeklyCap: 0, // 0 = no weekly limit
  resetMode: 'fixed',
  resetHour: 13,
  resetTz: 'America/Los_Angeles',
  scope: 'property', // 'property' | 'account'
};

export function emptyQuotaState() {
  return { sent: [], hits: [], blockedUntil: 0 };
}

// ---- time-zone helpers (no libraries) ------------------------------------

function zonedParts(ts, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ts));
  const o = {};
  for (const p of parts) if (p.type !== 'literal') o[p.type] = Number(p.value);
  return o;
}

function tzOffset(ts, tz) {
  const p = zonedParts(ts, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ts / 1000) * 1000;
}

/** UTC timestamp for a wall-clock time in `tz` (handles DST). */
export function zonedToUtc(y, m, d, h, tz) {
  const guess = Date.UTC(y, m - 1, d, h);
  const off1 = tzOffset(guess, tz);
  let res = guess - off1;
  const off2 = tzOffset(res, tz);
  if (off2 !== off1) res = guess - off2;
  return res;
}

export function lastFixedReset(now, hour, tz) {
  const p = zonedParts(now, tz);
  let t = zonedToUtc(p.year, p.month, p.day, hour, tz);
  if (t > now) t = zonedToUtc(p.year, p.month, p.day - 1, hour, tz);
  return t;
}

export function nextFixedReset(now, hour, tz) {
  const last = lastFixedReset(now, hour, tz);
  const p = zonedParts(last, tz);
  return zonedToUtc(p.year, p.month, p.day + 1, hour, tz);
}

// ---- usage ----------------------------------------------------------------

export function windowStart(cfg, now) {
  return cfg.resetMode === 'rolling' ? now - DAY : lastFixedReset(now, cfg.resetHour, cfg.resetTz);
}

/**
 * Summarize quota for display / scheduling.
 * @returns {{used, cap, remaining, weeklyUsed, weeklyCap, resetsAt, blockedUntil, blocked, observedCap}}
 */
export function quotaUsage(state, cfg, now = Date.now()) {
  state = state || emptyQuotaState();
  const start = windowStart(cfg, now);
  const inWindow = state.sent.filter((t) => t >= start && t <= now);
  const used = inWindow.length;
  const weeklyUsed = state.sent.filter((t) => t >= now - 7 * DAY).length;

  let resetsAt;
  if (cfg.resetMode === 'rolling') {
    resetsAt = inWindow.length ? Math.min(...inWindow) + DAY : null;
  } else {
    resetsAt = nextFixedReset(now, cfg.resetHour, cfg.resetTz);
  }

  const blocked = (state.blockedUntil || 0) > now;
  let remaining = Math.max(0, cfg.dailyCap - used);
  if (cfg.weeklyCap > 0) remaining = Math.min(remaining, Math.max(0, cfg.weeklyCap - weeklyUsed));
  if (blocked) remaining = 0;

  return {
    used,
    cap: cfg.dailyCap,
    remaining,
    weeklyUsed,
    weeklyCap: cfg.weeklyCap,
    resetsAt: blocked ? state.blockedUntil : resetsAt,
    blockedUntil: blocked ? state.blockedUntil : 0,
    blocked,
    observedCap: observedCap(state),
    lastHitAt: state.hits.length ? state.hits[state.hits.length - 1].at : null,
  };
}

export function observedCap(state) {
  // Only a hit that ended a streak of three counts as a real daily limit.
  const withUse = (state?.hits || []).filter((h) => h.used > 0 && h.final);
  return withUse.length ? withUse[withUse.length - 1].used : null;
}

function prune(state, now) {
  state.sent = state.sent.filter((t) => t >= now - KEEP_MS);
  state.hits = state.hits.slice(-50);
  return state;
}

export function recordSuccess(state, now = Date.now()) {
  state = structuredClone(state || emptyQuotaState());
  state.sent.push(now);
  return prune(state, now);
}

/**
 * Search Console said "Quota exceeded". Google's message is not always the
 * daily limit: it also shows it for a burst of requests, and people can often
 * request again a few hours later. So the first hit pauses for an hour, a
 * second in a row for four hours, and only a third in a row waits for the
 * window to reset. A request that goes through in between starts over.
 */
export const BACKOFF_MS = [60 * 60 * 1000, 4 * 60 * 60 * 1000];

export function hitStreak(state, now = Date.now()) {
  const lastSent = Math.max(0, ...(state?.sent || []));
  return (state?.hits || []).filter((h) => h.at > lastSent && h.at > now - DAY).length;
}

export function recordQuotaHit(state, cfg, now = Date.now()) {
  state = structuredClone(state || emptyQuotaState());
  const start = windowStart(cfg, now);
  const inWindow = state.sent.filter((t) => t >= start && t <= now);
  state.hits.push({ at: now, used: inWindow.length });
  const streak = hitStreak(state, now); // includes this hit
  let until;
  if (streak <= BACKOFF_MS.length) until = now + BACKOFF_MS[streak - 1];
  else if (cfg.resetMode === 'rolling') {
    until = inWindow.length ? Math.max(Math.min(...inWindow) + DAY, now + 60 * 60 * 1000) : now + 6 * 60 * 60 * 1000;
  } else until = nextFixedReset(now, cfg.resetHour, cfg.resetTz);
  if (streak > BACKOFF_MS.length) state.hits[state.hits.length - 1].final = true;
  state.blockedUntil = until;
  return prune(state, now);
}

export function clearBlock(state) {
  state = structuredClone(state || emptyQuotaState());
  state.blockedUntil = 0;
  return state;
}
