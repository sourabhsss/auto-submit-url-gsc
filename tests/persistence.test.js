import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateData, SCHEMA_VERSION } from '../src/lib/migrate.js';
import { buildBackup, parseBackup, restorePlan, summarizeBackup, inBackupScope } from '../src/lib/backup.js';

const v1 = () => ({
  projects: { '0|sc-domain:a.com': { propertyId: 'sc-domain:a.com', authuser: 0, autoRun: true, sitemaps: undefined } },
  'queue:0|sc-domain:a.com': { 'https://a.com/x': { url: 'https://a.com/x', status: 'requested', requestedAt: 5 } },
  'library:0|sc-domain:a.com': { 'https://a.com/x': { url: 'https://a.com/x' } },
  history: [{ at: 1, url: 'https://a.com/x', kind: 'submitted' }],
  run: { status: 'done' },
});

test('v1 data is carried forward: nothing lost, new fields filled, auto-run switched off', () => {
  const m = migrateData(v1());
  assert.equal(m.changed, true);
  assert.equal(m.data.schemaVersion, SCHEMA_VERSION);
  const p = m.data.projects['0|sc-domain:a.com'];
  assert.equal(p.autoRunOn, false); // never turns itself on for old data
  assert.equal('autoRun' in p, false);
  assert.deepEqual(p.sitemaps, []);
  assert.equal(p.rules.updated, 'ask');
  const it = m.data['queue:0|sc-domain:a.com']['https://a.com/x'];
  assert.equal(it.status, 'requested'); assert.equal(it.requestedAt, 5); // existing values kept
  assert.equal(it.priority, 'normal'); assert.equal(it.attempts, 0);     // defaults added
  assert.equal(m.data.history.length, 1);
});

test('migration is idempotent and refuses data from a newer version', () => {
  const once = migrateData(v1()).data;
  assert.equal(migrateData(once).changed, false);
  const future = { schemaVersion: SCHEMA_VERSION + 1, projects: { x: {} } };
  const m = migrateData(future);
  assert.equal(m.tooNew, true); assert.equal(m.changed, false);
  assert.deepEqual(m.data, future); // untouched
});

test('backup keeps what matters and drops transient state', () => {
  const all = { ...migrateData(v1()).data, captures: [1], attention: { a: 1 }, devBridgeUntil: 9, settings: { quota: { dailyCap: 7 } } };
  const b = buildBackup(all, 123);
  assert.ok('projects' in b.data && 'queue:0|sc-domain:a.com' in b.data && 'history' in b.data && 'settings' in b.data);
  for (const k of ['run', 'captures', 'attention', 'devBridgeUntil']) assert.equal(k in b.data, false);
  assert.equal(inBackupScope('quota:x'), true);
  assert.deepEqual(summarizeBackup(b), { properties: 1, libraryUrls: 1, queueItems: 1, events: 1, exportedAt: 123 });
});

test('restore: round trip, old backups upgraded, bad files and newer backups rejected', () => {
  const b = buildBackup(migrateData(v1()).data);
  const r = parseBackup(JSON.stringify(b));
  assert.equal(r.ok, true);
  const plan = restorePlan(['projects', 'queue:other', 'run', 'captures'], r.backup);
  assert.deepEqual(plan.remove, ['queue:other']); // stale data cleared, transient keys left alone
  assert.equal(plan.set.schemaVersion, SCHEMA_VERSION);
  assert.ok(plan.set['queue:0|sc-domain:a.com']);

  // a v1-era backup file is migrated on the way in
  const old = { app: 'gsc-auto-submit', schema: 1, exportedAt: 1, data: v1() };
  const r2 = parseBackup(JSON.stringify(old));
  assert.equal(r2.ok, true);
  assert.equal(r2.backup.data.projects['0|sc-domain:a.com'].autoRunOn, false);

  assert.equal(parseBackup('not json').ok, false);
  assert.equal(parseBackup(JSON.stringify({ hello: 1 })).ok, false);
  assert.match(parseBackup(JSON.stringify({ ...b, schema: SCHEMA_VERSION + 1 })).error, /newer version/);
});
