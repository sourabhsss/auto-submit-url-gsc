/* global GSC_TEXT, chrome */
// Stateless content script for search.google.com.
// It never loops or waits for long: the service worker drives the run with
// short commands. Commands: probe (read page), act (one click / type).
// No Google APIs — it only reads and clicks the page.

(() => {
  if (window.__gscAutoSubmit) return;
  window.__gscAutoSubmit = true;

  const T = GSC_TEXT;
  const lc = (s) => (s || '').toLowerCase();
  const has = (text, list) => list.some((p) => text.includes(p));
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const redact = (s) => s.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]');

  // ------------------------------------------------------------ DOM utils

  function visible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0;
  }

  const bodyText = () => lc(document.body?.innerText);

  function dialogs() {
    return [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],dialog[open],[aria-modal="true"]')]
      .filter(visible);
  }

  const labelOf = (el) => lc(clean(el.innerText || el.getAttribute('aria-label')));

  function buttons(root = document) {
    return [...root.querySelectorAll('button,[role="button"],a,[role="link"],[role="menuitem"],[jsaction]')]
      .filter(visible);
  }

  const isDisabled = (el) => el.disabled || el.getAttribute('aria-disabled') === 'true';

  const SEMANTIC = (el) => (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button' ? 0 : 1);

  /**
   * Best visible button whose label equals / starts with one of `labels`.
   * Prefers: shortest label, then real buttons, then the innermost element
   * (a wrapper div with the same text would swallow the click otherwise).
   */
  function findButton(labels, root = document) {
    let best = null;
    for (const el of buttons(root)) {
      const t = labelOf(el);
      if (!t || t.length > 60) continue;
      if (!labels.some((l) => t === l || t.startsWith(l))) continue;
      const better = !best ||
        t.length < best.t.length ||
        (t.length === best.t.length && SEMANTIC(el) < SEMANTIC(best.el)) ||
        (t.length === best.t.length && SEMANTIC(el) === SEMANTIC(best.el) && best.el.contains(el));
      if (better) best = { el, t };
    }
    return best?.el || null;
  }

  function click(el) {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    const init = {
      bubbles: true, cancelable: true, composed: true, view: window, button: 0,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
    };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...init, pointerType: 'mouse' }));
    el.dispatchEvent(new MouseEvent('mousedown', init));
    el.dispatchEvent(new PointerEvent('pointerup', { ...init, pointerType: 'mouse' }));
    el.dispatchEvent(new MouseEvent('mouseup', init));
    el.dispatchEvent(new MouseEvent('click', init));
  }

  function pressKey(target, key) {
    const code = key === 'Enter' ? 13 : 27;
    const init = { key, code: key, keyCode: code, which: code, bubbles: true, cancelable: true };
    for (const type of ['keydown', 'keypress', 'keyup']) target.dispatchEvent(new KeyboardEvent(type, init));
  }

  function setInputValue(input, value) {
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
    if (setter) setter.call(input, value); else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /** The "Inspect any URL in '<property>'" box in Search Console's top bar. */
  const inspectInput = () =>
    [...document.querySelectorAll('input')].filter(visible)
      .find((i) => /inspect/i.test(`${i.getAttribute('aria-label') || ''} ${i.placeholder || ''}`)) || null;

  // Search Console loads an *invisible* reCAPTCHA whenever you request
  // indexing (seen 2026-12-03), so a reCAPTCHA iframe alone means nothing.
  // Only a challenge you can actually see on screen counts.
  function onScreen(el) {
    if (!visible(el)) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 100 && r.height >= 60 &&
      r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  }
  const captchaPresent = () =>
    location.pathname.startsWith('/sorry') ||
    [...document.querySelectorAll('iframe[src*="recaptcha"][src*="bframe"],iframe[title*="challenge" i],iframe[src*="/sorry/"]')]
      .some(onScreen);

  // ------------------------------------------------------------ reading

  function classifyInspection() {
    const t = bodyText();
    if (has(t, T.notInProperty)) return 'not_in_property';
    if (has(t, T.noAccess)) return 'no_access';
    if (has(t, T.onGoogleWithIssues)) return 'on_google_issues';
    if (has(t, T.notOnGoogle)) return 'not_on_google';
    if (has(t, T.onGoogle)) return 'on_google';
    return null;
  }

  function flagsFor(text) {
    return {
      testing: has(text, T.testingLive),
      requested: has(text, T.requested),
      quota: has(text, T.quota),
      rejected: has(text, T.rejected),
      error: has(text, T.requestError),
    };
  }

  // Search Console renders Material icons as text ligatures ("info",
  // "check_circle", "content_copy") or private-use glyphs. Drop them so they
  // aren't mistaken for values.
  const PUA = /[\uE000-\uF8FF]/g;
  const isIconText = (s) => !s || /^[a-z][a-z0-9_]*$/.test(s);

  function readCoverage() {
    const lines = (document.body?.innerText || '').split('\n')
      .map((s) => clean(s.replace(PUA, '')))
      .filter((s) => s && !isIconText(s));
    const lower = lines.map(lc);
    const out = { verdict: null, reason: null, fields: {} };
    for (let i = 0; i < lower.length; i++) {
      const l = lower[i];
      if (!out.verdict && (has(l, T.onGoogle) || has(l, T.notOnGoogle) || has(l, T.notInProperty))) out.verdict = lines[i];
      if (!out.reason && l.startsWith(T.pageNotIndexedPrefix)) out.reason = lines[i].slice(T.pageNotIndexedPrefix.length).trim();
      if (!out.reason && has(l, T.pageIndexed)) out.reason = lines[i];
      if (T.coverageLabels.includes(l) && lines[i + 1] && !T.coverageLabels.includes(lower[i + 1])) {
        out.fields[lines[i].replace(/\?$/, '')] = lines[i + 1];
      }
    }
    return out;
  }

  function readContext() {
    const u = new URL(location.href);
    let authuser = Number(u.searchParams.get('authuser')) || 0;
    const m = u.pathname.match(/\/u\/(\d+)\//);
    if (m) authuser = Number(m[1]);
    return {
      propertyId: u.searchParams.get('resource_id'),
      authuser,
      page: u.pathname.replace(/.*\/search-console\/?/, '') || 'overview',
      href: location.href,
    };
  }

  function probe({ full = false } = {}) {
    const ds = dialogs();
    const dText = lc(ds.map((d) => d.innerText).join('\n'));
    const bText = bodyText();
    const reqBtn = findButton(T.requestIndexing);
    const text = redact(document.body?.innerText || '');
    return {
      href: location.href.replace(/([?&](authuser|id)=)[^&]*/g, '$1…'),
      context: readContext(),
      lang: document.documentElement.lang || '',
      title: document.title,
      inspection: classifyInspection(),
      coverage: readCoverage(),
      dialogs: ds.map((d) => ({
        text: redact(clean(d.innerText)).slice(0, 600),
        buttons: buttons(d).map(labelOf).filter(Boolean).slice(0, 8),
      })),
      dialogFlags: flagsFor(dText),
      bodyFlags: flagsFor(bText),
      loading: has(bText, T.loading),
      requestButton: reqBtn ? { present: true, disabled: isDisabled(reqBtn) } : { present: false },
      inspectInput: !!inspectInput(),
      buttons: buttons().map(labelOf).filter(Boolean).slice(0, 50),
      captcha: captchaPresent(),
      signedOut: has(bText, T.signedOut) && !classifyInspection(),
      text: full ? text.slice(0, 20000) : text.slice(0, 600),
    };
  }

  // ------------------------------------------------------------ actions

  function act({ action, labels, scope = 'page', value }) {
    if (action === 'click') {
      const root = scope === 'dialog' ? dialogs().at(-1) : document;
      if (!root) return { ok: false, message: 'No dialog open' };
      const el = findButton(labels, root);
      if (!el) return { ok: false, message: `Button not found: ${labels.join(' / ')}` };
      if (isDisabled(el)) return { ok: false, message: 'Button is disabled' };
      click(el);
      return { ok: true, clicked: labelOf(el) };
    }
    if (action === 'dismiss') {
      const d = dialogs().at(-1);
      if (!d) return { ok: true, message: 'Nothing to dismiss' };
      const el = findButton(T.dismiss, d);
      if (el) click(el); else pressKey(document.activeElement || document.body, 'Escape');
      return { ok: true };
    }
    if (action === 'typeInspect') {
      const input = inspectInput();
      if (!input) return { ok: false, message: 'Inspect input not found' };
      setInputValue(input, value);
      pressKey(input, 'Enter');
      return { ok: true };
    }
    if (action === 'markWorker') {
      // Search Console rewrites the title as it navigates: keep ours in front
      // so this background tab is recognisable and doesn't get closed by mistake.
      const mark = 'GSC Auto Submit is working · leave this tab open';
      const keep = () => { if (!document.title.startsWith(mark)) document.title = `${mark} · ${document.title}`; };
      keep();
      const t = document.querySelector('title');
      if (t && !window.__gscMarked) { window.__gscMarked = true; new MutationObserver(keep).observe(t, { childList: true, characterData: true, subtree: true }); }
      return { ok: true };
    }
    return { ok: false, message: `Unknown action ${action}` };
  }

  // ------------------------------------------------------------ messaging

  const handlers = {
    'gsc:ping': () => ({ ok: true, context: readContext() }),
    'gsc:probe': probe,
    'gsc:act': act,
  };

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const h = handlers[msg?.type];
    if (!h) return false;
    try {
      sendResponse(h(msg));
    } catch (e) {
      sendResponse({ ok: false, error: e?.message || String(e) });
    }
    return false;
  });
})();
