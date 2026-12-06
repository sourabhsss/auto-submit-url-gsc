// Multi-URL project runs, sitemap refresh and the scheduler, with a fake chrome
// whose Search Console page reacts to what the extension does.
import test from 'node:test';
import assert from 'node:assert/strict';

const flags = (k) => ({ testing: false, requested: false, quota: false, rejected: false, error: false, [k]: true });
const none = flags('x');
const page = (o = {}) => ({
  lang: 'en', inspection: null, captcha: false, signedOut: false, loading: false,
  coverage: { verdict: null, reason: null, fields: {} }, dialogs: [],
  requestButton: { present: true, disabled: false }, inspectInput: true,
  context: { propertyId: 'sc-domain:a.com', authuser: 0 },
  dialogFlags: none, bodyFlags: none, ...o,
});

const store = {};
const env = { phase: 'start', clicks: [], answer: 'requested', verdict: 'not_on_google', reason: '' };
const listeners = [];
globalThis.chrome = {
  storage: { local: {
    get: async (k) => (k == null ? structuredClone(store) : { [k]: structuredClone(store[k]) }),
    set: async (o) => Object.assign(store, structuredClone(o)),
  } },
  runtime: { onMessage: { addListener: (f) => listeners.push(f) } },
  sidePanel: { setPanelBehavior: async () => {} },
  tabs: {
    create: async () => { env.phase = 'start'; return { id: 1 }; },
    remove: async () => {},
    get: async () => ({ id: 1, url: 'https://search.google.com/x', status: 'complete' }),
    onUpdated: { addListener() {}, removeListener() {} },
    sendMessage: async (_id, msg) => {
      if (msg.type === 'gsc:act') {
        if (msg.action === 'typeInspect') { env.phase = 'inspected'; env.url = msg.value; }
        if (msg.action === 'click') { env.phase = 'clicked'; env.clicks.push(env.url); }
        return { ok: true };
      }
      if (env.phase === 'start') return page();
      if (env.phase === 'inspected') return page({ inspection: env.verdict, coverage: { verdict: 'x', reason: env.reason, fields: {} } });
      const f = env.answer === 'silent' ? none : flags(env.answer);
      return page({ inspection: env.verdict, dialogFlags: f, bodyFlags: f, dialogs: [{ text: env.answer }] });
    },
  },
  scripting: { executeScript: async () => { throw new Error('cannot inject'); } },
  alarms: {
    set: {},
    get: async (n) => chrome.alarms.set[n] || null,
    create: (n, o) => { chrome.alarms.set[n] = o; },
    clear: async (n) => { delete chrome.alarms.set[n]; },
    onAlarm: { addListener() {} },
  },
};
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (f, ms, ...a) => realSetTimeout(f, Math.min(ms, 1), ...a);
globalThis.__GSC_SETTLE_MS = 30;

const { newProject, projectKey } = await import('../src/lib/storage.js');
const { newItem } = await import('../src/lib/queue.js');
const bg = await import('../src/background.js');
const { nextAutoAt } = await import('../src/lib/schedule.js');
const send = (msg) => new Promise((r) => listeners[0](msg, {}, r));

const PK = projectKey(0, 'sc-domain:a.com');
const urls = ['https://a.com/1', 'https://a.com/2', 'https://a.com/3'];
function seed(cap = 2, source = 'sitemap') {
  for (const k of Object.keys(store)) delete store[k];
  store.settings = { run: { minDelaySec: 0, maxDelaySec: 0, refreshSitemaps: false, notify: false }, quota: { dailyCap: cap } };
  store.projects = { [PK]: newProject({ propertyId: 'sc-domain:a.com', authuser: 0, host: 'https://a.com' }) };
  store[`queue:${PK}`] = Object.fromEntries(urls.map((u, i) => [u, newItem(u, { priority: 'normal', source }, i)]));
  Object.assign(env, { phase: 'start', clicks: [], answer: 'requested', verdict: 'not_on_google', reason: '' });
}
async function runProject(opts = {}) {
  let r;
  for (let i = 0; i < 50; i++) { // the previous run releases its lock a tick after it reports done
    r = await send({ type: 'run:project', pk: PK, ...opts });
    if (r.ok) break;
    await new Promise((x) => realSetTimeout(x, 2));
  }
  assert.equal(r.ok, true);
  store.run = { ...store.run, status: 'running' };
  for (let i = 0; i < 20000 && store.run?.status !== 'done' && store.run?.status !== 'error' && store.run?.status !== 'stopped'; i++) await new Promise((x) => realSetTimeout(x, 0));
  return store.run;
}
const q = () => store[`queue:${PK}`];

test('stops at the daily cap, leaves the rest queued, and a second run does nothing', async () => {
  seed(2);
  let run = await runProject();
  assert.equal(run.result.stopReason, 'quota');
  assert.deepEqual(env.clicks, ['https://a.com/1', 'https://a.com/2']);
  assert.equal(q()[urls[0]].status, 'requested');
  assert.equal(q()[urls[2]].status, 'queued');
  assert.equal(store[`quota:${PK}`].sent.length, 2);
  assert.equal(store.history.length, 2);
  env.clicks = [];
  run = await runProject();
  assert.equal(run.result.stopReason, 'quota');
  assert.deepEqual(env.clicks, []);
});

test('Google says quota exceeded: URL keeps its place, project pauses', async () => {
  seed(10);
  env.answer = 'quota';
  const run = await runProject();
  assert.equal(run.result.stopReason, 'quota_hit');
  assert.equal(q()[urls[0]].status, 'queued');
  assert.equal(q()[urls[0]].attempts, 0);
  assert.ok(store[`quota:${PK}`].blockedUntil > Date.now());
  env.clicks = [];
  await runProject();
  assert.deepEqual(env.clicks, []); // blocked: no more requests today
});

test('Google goes silent twice after a click: stops without blocking the property, nothing retried', async () => {
  seed(10);
  env.answer = 'silent';
  const realNow = Date.now;
  // Skip the 180s wall-clock wait for a post-click answer.
  let t = realNow();
  Date.now = () => (t += 40000);
  try {
    const run = await runProject();
    assert.equal(run.result.stopReason, 'no_answer');
  } finally { Date.now = realNow; }
  assert.equal(env.clicks.length, 2);
  assert.equal(q()[urls[0]].status, 'needs'); // outcome unknown: never auto-retried
  assert.equal(q()[urls[2]].status, 'queued');
  assert.ok(!(store[`quota:${PK}`]?.blockedUntil > 0)); // silence isn't proof of the limit
});

test('already indexed, and redirects, use no quota', async () => {
  seed(10);
  env.verdict = 'on_google';
  let run = await runProject();
  assert.equal(run.tally.already_indexed, 3);
  assert.equal(env.clicks.length, 0);
  assert.equal(q()[urls[0]].status, 'indexed');
  seed(10);
  env.reason = 'Page with redirect';
  run = await runProject();
  assert.equal(run.tally.skipped, 3);
  assert.equal(q()[urls[0]].status, 'needs');
  assert.equal((store[`quota:${PK}`]?.sent || []).length, 0);
});

test('pages you added, gave priority, or asked to request again are requested even if on Google', async () => {
  const check = (u) => {
    assert.equal(q()[u].status, 'requested');
    assert.equal(q()[u].requestedAgain, true);
    assert.equal(q()[u].forceRequest, false);
    assert.match(q()[u].lastMessage, /^Requested again/);
  };
  seed(10);
  env.verdict = 'on_google';
  store[`queue:${PK}`][urls[0]].source = 'manual';
  Object.assign(store[`queue:${PK}`][urls[1]], { priority: 'high', userPriority: true });
  store[`queue:${PK}`][urls[2]].priority = 'high'; // from a path rule: still skipped
  let run = await runProject();
  assert.equal(env.clicks.length, 2);
  check(urls[0]); check(urls[1]);
  assert.equal(q()[urls[2]].status, 'indexed'); // plain queued page: still skipped, no quota
  assert.equal(run.tally.submitted, 2);
  assert.equal((store[`quota:${PK}`]?.sent || []).length, 2);

  seed(10);
  env.verdict = 'on_google';
  store[`queue:${PK}`][urls[0]].forceRequest = true;
  store[`queue:${PK}`][urls[1]].pinned = true;
  run = await runProject();
  assert.equal(env.clicks.length, 2);
  check(urls[0]); check(urls[1]);
  assert.equal(q()[urls[2]].status, 'indexed');
});

test('a page you added that is not on Google yet is a normal request', async () => {
  seed(10, 'manual');
  await runProject();
  assert.equal(q()[urls[0]].status, 'requested');
  assert.equal(q()[urls[0]].requestedAgain, false);
});

test('dry run touches nothing: no clicks, queue, quota', async () => {
  seed(10);
  const before = JSON.stringify(q());
  const run = await runProject({ dryRun: true });
  assert.equal(run.done, 3);
  assert.equal(env.clicks.length, 0);
  assert.equal(JSON.stringify(q()), before);
  assert.equal(store[`quota:${PK}`], undefined);
});

test('priority and pinning decide the order', async () => {
  seed(1);
  q()[urls[2]] = { ...q()[urls[2]], priority: 'high' };
  await runProject();
  assert.deepEqual(env.clicks, [urls[2]]);
});

test('sitemap refresh: first import fills the Library only; later new URLs are queued', async () => {
  seed(2);
  store[`queue:${PK}`] = {};
  store.projects[PK].sitemaps = [{ url: 'https://a.com/sitemap.xml' }];
  const xml = (...p) => `<urlset>${p.map((x) => `<url><loc>https://a.com/${x}</loc></url>`).join('')}</urlset>`;
  let body = xml('one', 'two');
  globalThis.fetch = async () => ({ ok: true, text: async () => body, arrayBuffer: async () => new TextEncoder().encode(body).buffer, headers: new Map() });
  let r = await send({ type: 'sitemap:refresh', pk: PK });
  assert.equal(r.ok, true); assert.equal(r.first, true);
  assert.equal(Object.keys(store[`library:${PK}`]).length, 2);
  assert.equal(Object.keys(q()).length, 0);
  body = xml('one', 'two', 'three');
  r = await send({ type: 'sitemap:refresh', pk: PK });
  assert.equal(r.added, 1);
  assert.equal(r.queued, 1);
  assert.equal(q()['https://a.com/three'].status, 'queued');
  assert.equal(store.projects[PK].sitemaps[0].status, 'ok');
  body = 'nope';
  r = await send({ type: 'sitemap:refresh', pk: PK });
  assert.equal(r.ok, false);
});

test('scheduler: runs once a day at the set time, catches up after sleep, not before or too late', () => {
  const s = { schedule: { enabled: true, time: '10:00', catchUpHours: 20 } };
  const p = { autoRunOn: true, autoArmedAt: 0 };
  const at = (h, m = 0, d = 3) => new Date(2026, 11, d, h, m);
  assert.equal(bg.dueFor(s, p, {}, at(9, 59)), false);
  assert.equal(bg.dueFor(s, p, {}, at(10, 0)), true);
  assert.equal(bg.dueFor(s, p, {}, at(15)), true); // woke up at 3pm: catch up
  assert.equal(bg.dueFor(s, { ...p, lastAutoDay: '2026-12-3' }, {}, at(15)), false); // already ran today
  assert.equal(bg.dueFor(s, { ...p, lastAutoDay: '2026-12-2' }, {}, at(15)), true);
  assert.equal(bg.dueFor({ schedule: { ...s.schedule, enabled: false } }, p, {}, at(15)), false);
  assert.equal(bg.dueFor({ schedule: { ...s.schedule, catchUpHours: 2 } }, p, {}, at(15)), false);
  assert.equal(bg.dueFor(s, { ...p, autoRunOn: false }, {}, at(15)), false);
});

test('scheduler: turning auto-run on before today\'s time runs today; after it, tomorrow', () => {
  const s = { schedule: { enabled: true, time: '11:00', catchUpHours: 20 } };
  const at = (h, m = 0, d = 3) => new Date(2026, 11, d, h, m);
  // Turned on at 10:00 for 11:00: runs today at 11:00.
  const on10 = { autoRunOn: true, autoArmedAt: at(10).getTime() };
  assert.equal(bg.dueFor(s, on10, {}, at(10, 59)), false);
  assert.equal(bg.dueFor(s, on10, {}, at(11)), true);
  assert.equal(nextAutoAt(s, on10, {}, at(10)), at(11).getTime());
  // Turned on at 12:00 for 11:00: never fires straight away, waits for tomorrow.
  const on12 = { autoRunOn: true, autoArmedAt: at(12).getTime() };
  assert.equal(bg.dueFor(s, on12, {}, at(12, 15)), false);
  assert.equal(bg.dueFor(s, on12, {}, at(11, 0, 4)), true);
  assert.equal(nextAutoAt(s, on12, {}, at(12)), at(11, 0, 4).getTime());
  // A check earlier today with nothing due (the old shared "ran today" record) doesn't use up today.
  assert.equal(bg.dueFor(s, on10, { lastRunDay: '2026-12-3' }, at(11)), true);
  // Turned on at 10:05 while the time was 10:00, then moved to 11:00: runs today at 11:00.
  const moved = { schedule: { ...s.schedule, timeSetAt: at(10, 6).getTime() } };
  assert.equal(bg.dueFor(moved, { autoRunOn: true, autoArmedAt: at(10, 5).getTime() }, {}, at(11)), true);
  // Time moved to one already gone today: waits for tomorrow instead of firing now.
  const back = { schedule: { ...s.schedule, timeSetAt: at(12).getTime() } };
  assert.equal(bg.dueFor(back, { autoRunOn: true, autoArmedAt: 0 }, {}, at(12, 15)), false);
  // Already ran today, then the time moved later: still once a day.
  assert.equal(bg.dueFor(moved, { autoRunOn: true, autoArmedAt: 0, lastAutoDay: '2026-12-3' }, {}, at(11)), false);
});

test('scheduler: a check with no property due uses up nothing; each property runs once', async () => {
  seed(10);
  env.clicks = [];
  store.settings.schedule = { enabled: true, time: '00:00', catchUpHours: 24 }; // due right now
  await bg.runScheduledNow?.();
  assert.equal(store.scheduler, undefined); // nothing was due, nothing recorded
  assert.equal(store.projects[PK].lastAutoDay, undefined);
  store.projects[PK].autoRunOn = true; store.projects[PK].autoArmedAt = 0;
  await bg.runScheduledNow?.();
  for (let i = 0; i < 20000 && env.clicks.length < 1; i++) await new Promise((x) => realSetTimeout(x, 0));
  assert.ok(env.clicks.length >= 1);
  const day = store.projects[PK].lastAutoDay;
  assert.ok(day);
  for (let i = 0; i < 20000 && store.run?.status === 'running'; i++) await new Promise((x) => realSetTimeout(x, 0));
  const clicks = env.clicks.length;
  await bg.runScheduledNow?.(); // same day: not again
  await new Promise((x) => realSetTimeout(x, 50));
  assert.equal(env.clicks.length, clicks);
});

test('scheduler: an alarm is set for the exact start time, not just the 15-minute check', async () => {
  seed(10);
  const at = new Date(Date.now() + 60 * 60e3); // an hour from now
  const hhmm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  store.settings.schedule = { enabled: true, time: hhmm, catchUpHours: 20 };
  await bg.armNextRun();
  assert.equal(chrome.alarms.set['gsc-next-run'], undefined); // auto-run is off: no alarm
  store.projects[PK].autoRunOn = true; store.projects[PK].autoArmedAt = Date.now();
  await bg.armNextRun();
  const when = chrome.alarms.set['gsc-next-run']?.when;
  const slot = new Date(at); slot.setSeconds(0, 0);
  assert.ok(when >= slot.getTime() && when <= slot.getTime() + 10e3, `alarm at ${new Date(when)}, expected ${slot}`);
  store.projects[PK].autoRunOn = false;
  await bg.armNextRun();
  assert.equal(chrome.alarms.set['gsc-next-run'], undefined); // turned off: alarm cleared
});

test('a new property is never auto-run until the user opts in', async () => {
  seed(10);
  assert.equal(store.projects[PK].autoRunOn, false);
  store.scheduler = {};
  store.settings.schedule = { enabled: true, time: '00:00', catchUpHours: 24 }; // due right now
  await bg.runScheduledNow?.();
  await new Promise((x) => realSetTimeout(x, 50));
  assert.deepEqual(env.clicks, []);
  store.projects[PK].autoRunOn = true;
  store.scheduler = {}; // a new day
  await bg.runScheduledNow?.();
  for (let i = 0; i < 20000 && env.clicks.length < 2; i++) await new Promise((x) => realSetTimeout(x, 0));
  assert.ok(env.clicks.length >= 1);
});

test('after a crash or restart: "Working" URLs are recovered, clicked ones become Needs you, run is marked interrupted', async () => {
  seed(10);
  const w = (url, status = 'working') => ({ ...newItem(url), status });
  store[`queue:${PK}`] = { [urls[0]]: w(urls[0]), [urls[1]]: w(urls[1]), [urls[2]]: w(urls[2], 'queued') };
  store.clickLedger = { [urls[1]]: Date.now() - 60000 }; // we had clicked this one right before dying
  store.run = { kind: 'project', pk: PK, status: 'running', heartbeatAt: Date.now() - 600000 };
  await bg.recoverInterrupted();
  assert.equal(q()[urls[0]].status, 'queued');   // safe to try again
  assert.equal(q()[urls[1]].status, 'needs');    // may already have been requested: never auto-retried
  assert.match(q()[urls[1]].lastMessage, /outcome is unknown/);
  assert.equal(q()[urls[2]].status, 'queued');
  assert.equal(store.run.status, 'interrupted');
});

test('startup migrates old stored data', async () => {
  seed(10);
  store.projects[PK] = { propertyId: 'sc-domain:a.com', authuser: 0, autoRun: true };
  delete store.schemaVersion;
  const r = await bg.migrateStorage();
  assert.equal(r.migrated, true);
  assert.equal(store.projects[PK].autoRunOn, false);
  assert.equal(store.schemaVersion, 2);
});

test('weekly backup: off by default, written when on and due, not repeated within a week', async () => {
  seed(10);
  const calls = [];
  globalThis.chrome.downloads = { download: async (o) => { calls.push(o); return 1; } };
  assert.deepEqual(await bg.autoBackup(), { skipped: 'off' });
  store.settings.backup = { auto: true };
  const r = await bg.autoBackup();
  assert.equal(r.ok, true);
  assert.match(calls[0].filename, /^SubmitURL\/backup-\d{4}-\d{2}-\d{2}\.json$/);
  assert.ok(calls[0].url.startsWith('data:application/json;base64,'));
  assert.deepEqual(await bg.autoBackup(), { skipped: 'recent' });
  assert.equal(calls.length, 1);
  const decoded = JSON.parse(Buffer.from(calls[0].url.split(',')[1], 'base64').toString());
  assert.equal(decoded.app, 'submiturl');
  assert.ok(decoded.data.projects[PK]);
});

test('after the queue is empty, requested URLs are looked up again: no clicks, no quota', async () => {
  seed(10);
  const D = 86400e3;
  const now = Date.now();
  const at = [now - 5 * D, now - 20 * D, now - 1 * D];
  store[`queue:${PK}`] = Object.fromEntries(urls.map((u, i) => [u, { ...newItem(u, {}, i), status: 'requested', requestedAt: at[i] }]));
  store[`library:${PK}`] = Object.fromEntries(urls.map((u) => [u, { url: u, source: 'sitemap' }]));
  env.reason = 'Crawled - currently not indexed';
  const run = await runProject();
  assert.equal(run.result.stopReason, 'empty');
  assert.deepEqual(env.clicks, []);
  assert.equal(store[`quota:${PK}`]?.sent?.length || 0, 0);
  assert.equal(q()[urls[0]].status, 'requested'); // 5 days: still waiting
  assert.ok(q()[urls[0]].lastCheckedAt);
  assert.match(q()[urls[0]].lastMessage, /Not on Google yet: Crawled/);
  assert.equal(q()[urls[1]].status, 'needs'); // 20 days and still missing
  assert.match(q()[urls[1]].lastMessage, /20 days ago and still not on Google/);
  assert.equal(q()[urls[2]].lastCheckedAt, undefined); // too recent to look at
  assert.equal(store[`library:${PK}`][urls[0]].google.indexed, false);
  assert.equal(run.result.tally.recheck, 2);
});

test('"Check now" finds a requested URL on Google and records it on the page list', async () => {
  seed(10);
  const now = Date.now();
  store[`queue:${PK}`] = { [urls[0]]: { ...newItem(urls[0]), status: 'requested', requestedAt: now - 86400e3 } };
  store[`library:${PK}`] = { [urls[0]]: { url: urls[0], source: 'sitemap' } };
  env.verdict = 'on_google';
  env.reason = 'Page is indexed';
  const run = await runProject({ type: 'recheck:project' });
  assert.equal(run.result.stopReason, 'checked');
  assert.deepEqual(env.clicks, []);
  assert.equal(q()[urls[0]].status, 'indexed');
  assert.equal(store[`library:${PK}`][urls[0]].google.indexed, true);
  assert.equal(run.result.tally.nowIndexed, 1);
  assert.equal(store.history.at(-1).kind, 'recheck');
});

test('a real run records Google\'s verdict on the page list', async () => {
  seed(1);
  store[`library:${PK}`] = { [urls[0]]: { url: urls[0], source: 'sitemap' } };
  env.reason = 'Discovered - currently not indexed';
  await runProject();
  assert.deepEqual(store[`library:${PK}`][urls[0]].google && { indexed: store[`library:${PK}`][urls[0]].google.indexed, reason: store[`library:${PK}`][urls[0]].google.reason }, { indexed: false, reason: 'Discovered - currently not indexed' });
});

test('slug address follows the origin most sitemap URLs use', () => {
  assert.equal(bg.dominantOrigin(['https://www.a.com/1', 'https://www.a.com/2', 'https://a.com/3', 'nope']), 'https://www.a.com');
  assert.equal(bg.dominantOrigin([]), null);
});
