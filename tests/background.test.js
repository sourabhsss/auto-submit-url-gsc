// Drives src/background.js with a fake `chrome` and scripted page snapshots.
import test from 'node:test';
import assert from 'node:assert/strict';

const base = (o = {}) => ({
  lang: 'en', inspection: null, captcha: false, signedOut: false,
  coverage: { verdict: null, reason: null, fields: {} },
  dialogs: [], requestButton: { present: true, disabled: false }, inspectInput: true,
  context: { propertyId: 'sc-domain:a.com', authuser: 0 },
  dialogFlags: { testing: false, requested: false, quota: false, rejected: false, error: false },
  bodyFlags: { testing: false, requested: false, quota: false, rejected: false, error: false },
  ...o,
});
const flags = (k) => ({ ...base().dialogFlags, [k]: true });

function setup() {
  const store = {};
  const listeners = [];
  const env = { script: [], clicks: 0, tabUrl: 'https://search.google.com/search-console/inspect', closed: false, removed: [] };
  globalThis.chrome = {
    storage: { local: {
      get: async (k) => (k == null ? structuredClone(store) : { [k]: structuredClone(store[k]) }),
      set: async (o) => Object.assign(store, structuredClone(o)),
    } },
    runtime: { onMessage: { addListener: (f) => listeners.push(f) }, reload: () => { env.reloaded = true; } },
    sidePanel: { setPanelBehavior: async () => {} },
    windows: { create: async () => ({ id: 9, tabs: [{ id: 1 }] }), remove: async () => env.removed.push('win') },
    tabs: {
      create: async () => ({ id: 1 }),
      remove: async () => env.removed.push('tab'),
      get: async () => { if (env.closed) throw new Error('no tab'); return { id: 1, url: env.tabUrl, status: 'complete' }; },
      onUpdated: { addListener() {}, removeListener() {} },
      sendMessage: async (_id, msg) => {
        if (env.closed || !env.tabUrl.startsWith('https://search.google.com')) throw new Error('no receiver');
        if (msg.type === 'gsc:act') {
          if (msg.action === 'click') env.clicks++;
          if (msg.action === 'typeInspect') env.typed = msg.value;
          return { ok: true };
        }
        const next = env.script.length > 1 ? env.script.shift() : env.script[0];
        return typeof next === 'function' ? next() : next;
      },
    },
    scripting: { executeScript: async () => { throw new Error('cannot inject'); } },
  };
  return { store, listeners, env };
}

// Speed up polling: replace sleep with a microtask.
const util = await import('../src/lib/util.js');
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (f, ms, ...a) => realSetTimeout(f, Math.min(ms, 1), ...a);

globalThis.__GSC_SETTLE_MS = 30; // keep the post-verdict button wait short in tests
const ctx = setup();
await import('../src/background.js');
const send = (msg) => new Promise((r) => ctx.listeners[0](msg, {}, r));
let urlSeq = 0; // each real run needs a fresh URL: the 24h click ledger refuses repeats
async function runToEnd(params, script, envPatch = {}, ready = base()) {
  // Every run first waits for the Inspect box on the property page.
  // A real run re-reads the page once after the verdict (waiting for the button), so repeat the verdict snapshot.
  if (!params.dryRun && script.length) script = [script[0], ...script];
  ctx.env.script = [ready, ...script]; ctx.env.clicks = 0; ctx.env.removed = [];
  Object.assign(ctx.env, { tabUrl: 'https://search.google.com/x', closed: false }, envPatch);
  const r = await send({ type: 'spike:run', params: { propertyId: 'sc-domain:a.com', url: `https://a.com/p${++urlSeq}`, authuser: 0, skipIndexed: true, keepOpen: true, mode: 'tab', ...params } });
  assert.equal(r.ok, true);
  for (let i = 0; i < 5000 && ctx.store.run?.status === 'running'; i++) await new Promise((r) => realSetTimeout(r, 0));
  return ctx.store.run;
}

test('dry run never clicks', async () => {
  const run = await runToEnd({ dryRun: true }, [base({ inspection: 'not_on_google' })]);
  assert.equal(run.result.kind, 'dry_run');
  assert.equal(ctx.env.clicks, 0);
});

test('real run: testing -> indexing requested', async () => {
  const run = await runToEnd({ dryRun: false }, [
    base({ inspection: 'not_on_google' }),
    base({ inspection: 'not_on_google', dialogFlags: flags('testing') }),
    base({ inspection: 'not_on_google', dialogFlags: flags('requested'), dialogs: [{ text: 'Indexing requested' }] }),
  ]);
  assert.equal(run.result.kind, 'submitted');
  assert.equal(ctx.env.clicks, 1); // only Request indexing (dismiss is not a click action)
  assert.ok(run.clickedAt);
  assert.ok(run.steps.some((s) => s.msg.startsWith('Testing live')));
});

test('quota beats other flags; already indexed is skipped', async () => {
  let run = await runToEnd({ dryRun: false }, [base({ inspection: 'not_on_google' }), base({ dialogFlags: { ...flags('quota'), error: true } })]);
  assert.equal(run.result.kind, 'quota_exceeded');
  run = await runToEnd({ dryRun: false }, [base({ inspection: 'on_google' })]);
  assert.equal(run.result.kind, 'already_indexed');
  assert.equal(ctx.env.clicks, 0);
});

test('sign-in redirect, closed tab, missing button', async () => {
  let run = await runToEnd({ dryRun: true }, [base()], { tabUrl: 'https://accounts.google.com/signin' });
  assert.equal(run.result.kind, 'signed_out');
  run = await runToEnd({ dryRun: true }, [base()], { closed: true });
  assert.equal(run.status, 'error');
  assert.match(run.result.message, /closed/);
  run = await runToEnd({ dryRun: false }, [base({ inspection: 'not_on_google', requestButton: { present: false } })]);
  assert.equal(run.result.kind, 'unknown');
  assert.deepEqual(ctx.env.removed, []); // kept open for inspection
});

test('resume after click never requests again', async () => {
  ctx.store.run = { ...ctx.store.run, status: 'running', heartbeatAt: 0, clickedAt: Date.now(), params: { propertyId: 'sc-domain:a.com', url: 'https://a.com/p', dryRun: false, skipIndexed: true, mode: 'tab' } };
  ctx.env.script = [base(), base({ inspection: 'not_on_google' })]; ctx.env.clicks = 0;
  ctx.env.tabUrl = 'https://search.google.com/x'; ctx.env.closed = false;
  await send({ type: 'spike:resume' });
  for (let i = 0; i < 5000; i++) { await new Promise((r) => realSetTimeout(r, 0)); if (ctx.store.run?.status === 'done') break; }
  assert.equal(ctx.store.run.result.kind, 'unknown', JSON.stringify(ctx.store.run.result));
  assert.equal(ctx.env.clicks, 0);
});

test('types the URL into the Inspect box; wrong property is caught', async () => {
  let run = await runToEnd({ dryRun: true }, [base({ inspection: 'on_google' })]);
  assert.equal(run.result.kind, 'dry_run');
  assert.equal(ctx.env.typed, `https://a.com/p${urlSeq}`);
  run = await runToEnd({ dryRun: true }, [], {}, base({ context: { propertyId: 'sc-domain:other.com', authuser: 0 } }));
  assert.equal(run.result.kind, 'no_access');
  assert.match(run.result.message, /other\.com/);
});

test('a hidden reCAPTCHA never beats an "Indexing requested" dialog', async () => {
  // Seen on real Search Console: it loads reCAPTCHA in the background when you request indexing.
  let run = await runToEnd({ dryRun: false }, [
    base({ inspection: 'not_on_google' }),
    base({ inspection: 'not_on_google', captcha: true, dialogFlags: flags('testing') }),
    base({ inspection: 'not_on_google', captcha: true, dialogFlags: flags('requested'), dialogs: [{ text: 'Indexing requested' }] }),
  ]);
  assert.equal(run.result.kind, 'submitted');
  // A one-poll flicker is ignored; a challenge that stays up is reported.
  run = await runToEnd({ dryRun: false }, [
    base({ inspection: 'not_on_google' }),
    base({ captcha: true }), base({ captcha: false }), base({ captcha: true }), base({ captcha: true }),
  ]);
  assert.equal(run.result.kind, 'captcha');
});

test('multiple accounts: a signed-out account index and a property this account does not own', async () => {
  const href = (path) => `https://search.google.com${path}?resource_id=sc-domain%3Aa.com`;
  let run = await runToEnd({ dryRun: true, authuser: 1 }, [], {}, base({ inspectInput: false, href: href('/u/0/search-console') }));
  assert.equal(run.result.kind, 'no_access');
  assert.match(run.result.message, /account 1 isn't signed in.*account 0/);
  run = await runToEnd({ dryRun: true }, [], {}, base({ inspectInput: false, href: href('/u/0/search-console/not-verified') }));
  assert.equal(run.result.kind, 'no_access');
  assert.match(run.result.message, /no access to a\.com/);
  // same account index: unaffected
  run = await runToEnd({ dryRun: true }, [base({ inspection: 'on_google' })], {}, base({ href: href('/u/0/search-console') }));
  assert.equal(run.result.kind, 'dry_run');
});

test('a failure Google reported itself can be retried: the click ledger is cleared', async () => {
  const url = 'https://a.com/ledger-fail';
  const mk = () => ({ propertyId: 'sc-domain:a.com', url, authuser: 0, skipIndexed: true, keepOpen: true, mode: 'tab', dryRun: false });
  const go = async (script) => {
    script = [script[0], ...script]; ctx.env.script = [base(), ...script]; ctx.env.clicks = 0; Object.assign(ctx.env, { tabUrl: 'https://search.google.com/x', closed: false });
    await send({ type: 'spike:run', params: mk() });
    for (let i = 0; i < 5000 && ctx.store.run?.status === 'running'; i++) await new Promise((r) => realSetTimeout(r, 0));
    return ctx.store.run;
  };
  let run = await go([base({ inspection: 'not_on_google' }), base({ inspection: 'not_on_google', dialogFlags: flags('error') })]);
  assert.equal(run.result.kind, 'error');
  assert.equal(ctx.store.clickLedger[url], undefined);
  run = await go([base({ inspection: 'not_on_google' }), base({ inspection: 'not_on_google', dialogFlags: flags('requested'), dialogs: [{ text: 'Indexing requested' }] })]);
  assert.equal(run.result.kind, 'submitted'); // retry was allowed
  assert.equal(ctx.env.clicks, 1);
});
