// Versioned storage. Every release that changes the shape of stored data bumps
// SCHEMA_VERSION and adds a step below, so data from older versions is carried
// forward instead of starting from blank. Pure functions (unit-tested).

import { DEFAULT_RULES } from './library.js';

export const SCHEMA_VERSION = 2;

const ITEM_DEFAULTS = {
  priority: 'normal', pinned: false, source: 'manual', note: '', status: 'queued', attempts: 0,
  nextTryAt: 0, lastResult: null, lastMessage: '', lastAttemptAt: null, requestedAt: null, requeuedForUpdate: false,
};

/**
 * @param {Object} all  the whole storage object
 * @returns {{data, changed: boolean, from: number, tooNew: boolean}}
 */
export function migrateData(all) {
  const from = Number(all.schemaVersion) || 1;
  if (from > SCHEMA_VERSION) return { data: all, changed: false, from, tooNew: true };
  if (from === SCHEMA_VERSION) return { data: all, changed: false, from, tooNew: false };

  const data = structuredClone(all);

  if (from < 2) {
    // v1 -> v2: auto-run became opt-in (autoRunOn); projects and queue items gained fields.
    for (const p of Object.values(data.projects || {})) {
      delete p.autoRun;
      p.autoRunOn = p.autoRunOn === true;
      p.rules = { ...structuredClone(DEFAULT_RULES), ...(p.rules || {}) };
      p.sitemaps ||= [];
      p.pendingUpdates ||= [];
      p.lastmodUnreliable = !!p.lastmodUnreliable;
      p.dailyCap ||= 0;
    }
    for (const [k, q] of Object.entries(data)) {
      if (!k.startsWith('queue:') || !q || typeof q !== 'object') continue;
      for (const [url, it] of Object.entries(q)) q[url] = { ...ITEM_DEFAULTS, addedAt: Date.now(), ...it, url };
    }
  }

  // Future versions: `if (from < 3) { ... }`

  data.schemaVersion = SCHEMA_VERSION;
  return { data, changed: true, from, tooNew: false };
}
