// chrome.storage.local wrapper. Everything stays on this machine.
//
// Keys:
//   settings               global settings
//   projects               { [projectKey]: Project }
//   library:<pk>           { [url]: LibraryItem }       big, rarely written
//   queue:<pk>             { [url]: QueueItem }         small, written often
//   quota:<scopeKey>       quota state (see quota.js)
//   history                [{ at, pk, url, kind, message, trigger }]  (capped)
//   attention              { [pk]: { kind, message, at } } blockers needing the user
//   run                    current/last run record
//   scheduler              { lastRunDay, lastRunAt }

import { DEFAULT_QUOTA } from './quota.js';
import { DEFAULT_RULES } from './library.js';

export const HISTORY_CAP = 5000;

export const DEFAULT_SETTINGS = {
  quota: { ...DEFAULT_QUOTA, resetMode: 'rolling', dailyCap: 10 },
  schedule: { enabled: true, time: '10:00', catchUpHours: 20 },
  run: {
    minDelaySec: 8,
    maxDelaySec: 20,
    skipIndexed: true,
    skipRedirects: true,
    maxConsecutiveErrors: 3,
    mode: 'tab', // 'tab' | 'window' (minimized)
    notify: true,
    refreshSitemaps: true,
  },
  backup: { auto: false }, // weekly file in Downloads/GSC-Auto-Submit (needs the optional downloads permission)
};

export const K = {
  settings: 'settings',
  projects: 'projects',
  library: (pk) => `library:${pk}`,
  queue: (pk) => `queue:${pk}`,
  quota: (scope) => `quota:${scope}`,
  history: 'history',
  attention: 'attention',
  run: 'run',
  scheduler: 'scheduler',
  backupMeta: 'backupMeta', // { lastAt, file, error }
};

const area = () => chrome.storage.local;

export async function get(key, fallback) {
  const r = await area().get(key);
  return r[key] === undefined ? fallback : r[key];
}
export const set = (key, value) => area().set({ [key]: value });
export const remove = (keys) => area().remove(keys);

// Serialize read-modify-write per key so concurrent updates don't clobber.
const locks = new Map();
export function update(key, fn, fallback) {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    const cur = await get(key, fallback);
    const val = await fn(structuredClone(cur));
    if (val !== undefined) await set(key, val);
    return val;
  });
  locks.set(key, next);
  return next;
}

function merge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' ? merge(base[k], v) : v;
  }
  return out;
}

export async function getSettings() {
  return merge(DEFAULT_SETTINGS, await get(K.settings, {}));
}

export function newProject({ propertyId, authuser = 0, host = '' }, now = Date.now()) {
  return {
    propertyId,
    authuser,
    host,
    addedAt: now,
    autoRunOn: false, // opt-in: nothing is submitted on a schedule until the user turns this on
    dailyCap: 0, // 0 = use the global cap
    sitemaps: [], // [{ url, via, status: 'ok'|'error', error, lastFetchedAt, count }]
    rules: structuredClone(DEFAULT_RULES),
    lastRefreshAt: 0,
    lastChange: null, // { at, summary }
    pendingUpdates: [],
    lastmodUnreliable: false,
  };
}

export const projectKey = (authuser, propertyId) => `${authuser ?? 0}|${propertyId}`;

/** Effective quota config for a project. */
export function quotaConfig(settings, project) {
  const cfg = { ...settings.quota };
  if (project?.dailyCap > 0) cfg.dailyCap = project.dailyCap;
  return cfg;
}

export function quotaScopeKey(settings, project, pk) {
  return settings.quota.scope === 'account' ? `acct|${project.authuser}` : pk;
}

export async function addHistory(entries) {
  const list = Array.isArray(entries) ? entries : [entries];
  await update(K.history, (h) => [...h, ...list].slice(-HISTORY_CAP), []);
}

export async function setAttention(pk, value) {
  await update(K.attention, (a) => {
    if (value) a[pk] = { ...value, at: Date.now() }; else delete a[pk];
    return a;
  }, {});
}
