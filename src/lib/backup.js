// Backup and restore of everything the user would hate to lose: properties,
// libraries, queues, quota history, activity, settings. Transient things
// (the live run record, captures, banners) are left out. Pure functions.

import { SCHEMA_VERSION, migrateData } from './migrate.js';

const EXACT = ['settings', 'projects', 'history', 'scheduler', 'clickLedger', 'ui'];
const PREFIX = ['library:', 'queue:', 'quota:'];

export const inBackupScope = (key) => EXACT.includes(key) || PREFIX.some((p) => key.startsWith(p));

export function buildBackup(all, now = Date.now()) {
  const data = {};
  for (const [k, v] of Object.entries(all)) if (inBackupScope(k)) data[k] = v;
  return { app: 'submiturl', schema: SCHEMA_VERSION, exportedAt: now, data };
}

export function summarizeBackup(b) {
  const d = b.data || {};
  let urls = 0;
  for (const [k, v] of Object.entries(d)) if (k.startsWith('library:')) urls += Object.keys(v || {}).length;
  let queued = 0;
  for (const [k, v] of Object.entries(d)) if (k.startsWith('queue:')) queued += Object.keys(v || {}).length;
  return { properties: Object.keys(d.projects || {}).length, libraryUrls: urls, queueItems: queued, events: (d.history || []).length, exportedAt: b.exportedAt };
}

/** @returns {{ok: true, backup} | {ok: false, error}} */
export function parseBackup(text) {
  let b;
  try { b = JSON.parse(text); } catch { return { ok: false, error: "That file isn't a valid backup (not JSON)." }; }
  if (!['submiturl', 'gsc-auto-submit'].includes(b?.app) || typeof b.data !== 'object' || !b.data) return { ok: false, error: "That file isn't a SubmitURL backup." };
  if ((b.schema || 1) > SCHEMA_VERSION) return { ok: false, error: 'This backup is from a newer version of the extension. Update the extension first.' };
  // Bring older backups up to the current shape.
  const m = migrateData({ ...b.data, schemaVersion: b.schema || 1 });
  const data = { ...m.data };
  delete data.schemaVersion;
  return { ok: true, backup: { ...b, schema: SCHEMA_VERSION, data } };
}

/** Keys to remove and values to write so storage matches the backup (replace mode). */
export function restorePlan(currentKeys, backup) {
  const remove = currentKeys.filter((k) => inBackupScope(k) && !(k in backup.data));
  return { remove, set: { ...backup.data, schemaVersion: SCHEMA_VERSION } };
}
