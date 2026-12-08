// ==UserScript==
// @name         ProofSet (IO multi-user proofs)
// @namespace    bluecore.cam.proofset
// @version      1.2.0
// @description  Bluecore-style proof set inside the InsiderOne email editor: previews the email for a sample of customers in the campaign audience, 8 at a time.
// @author       Aditya Anmol
// @match        https://*.inone.useinsider.com/*
// @run-at       document-idle
// @grant        none
// @homepageURL  https://github.com/adityanmol/ProofSet
// @updateURL    https://raw.githubusercontent.com/adityanmol/ProofSet/main/ProofSet.user.js
// @downloadURL  https://raw.githubusercontent.com/adityanmol/ProofSet/main/ProofSet.user.js
// ==/UserScript==

/*
 * How it works
 *
 * 1. Audience
 *    - On the campaign Recipients step, ProofSet reads the selected Static / Dynamic
 *      segment rule from the page and resolves its id. Saved per panel + campaign in
 *      localStorage (no PII, only segment id + name).
 *    - Override: paste a segment link (/dynamic-segments/76 or /static-segments/2)
 *      in the ProofSet drawer.
 *
 * 2. Users
 *    - "Refresh Proofs" pulls the segment's first page of users (panel's own
 *      /contact/proxy/... records request), picks 10 at random and stores them in
 *      sessionStorage (insider_id + masked email only).
 *    - If sessionStorage already has users for this campaign + audience, those same
 *      users are reused every time the drawer opens. Otherwise the drawer shows the
 *      Refresh Proofs CTA.
 *
 * 3. Proofs
 *    - For each user, calls the same request "Previewing As" uses:
 *      POST /newsletter/dynamic-content-preview/get-preview-content
 *      with the current (unsaved) template HTML, subject and preheader from the editor.
 *    - The response has fully rendered HTML (Liquid resolved), resolved subject and a
 *      screenshot thumbnail URL. ProofSet renders the HTML in a sandboxed iframe
 *      (no scripts) and falls back to the thumbnail if HTML is empty.
 *
 * Internal panel endpoints are undocumented and may change without notice.
 */

(function () {
  'use strict';

  // Release channel. 'prod' in ProofSet.user.js; build.js writes 'pre-prod' into ProofSet.preprod.user.js.
  const CHANNEL = 'prod';
  const IS_PROD = CHANNEL === 'prod';
  // Must match @version in the header (build.js checks this).
  const VERSION = '1.2.0';
  const UPDATE_URL = IS_PROD
    ? 'https://raw.githubusercontent.com/adityanmol/ProofSet/main/ProofSet.user.js'
    : 'https://raw.githubusercontent.com/adityanmol/ProofSet/pre-prod/ProofSet.preprod.user.js';

  const CFG = {
    sampleSize: 8, // proofs per batch; "Load more proofs" adds another batch
    concurrency: 2, // preview renders in flight at once
    pollTries: 8, // segment users: at most 8 checks...
    pollDelayMs: 2000, // ...2 s apart, then give up (only after a user click)
    tickMs: 1000, // page watcher runs at most once a second, only on campaign Recipients/Design
    gmailClipKB: 102,
    cardMaxHeight: 900,
  };

  const PANEL = location.hostname.split('.')[0];
  const LS_AUDIENCE = (cid) => `proofset:audience:${PANEL}:${cid}`; // legacy (v0.1 to v0.5)
  const LS_CAMPAIGN_AUD = (cid) => `proofset:campaign-audience:${PANEL}:${cid}`; // captured from Recipients
  const LS_OVERRIDE_AUD = (cid) => `proofset:override-audience:${PANEL}:${cid}`; // pasted segment link
  const SS_USERS = (cid, aud) => `proofset:users:${PANEL}:${cid}:${aud.type}_${aud.id}`;
  const fnv = (str) => { let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); };
  const SS_EMAILS = (cid, id) => `proofset:rule-emails:${PANEL}:${cid}:${id}`;
  // How an audience is described in tooltips.
  const audDesc = (a) => (a.type === 'emails' ? `${a.name}, from the Recipients step` : `${a.name} (${a.type} segment #${a.id})`);

  /* ---------------- helpers ---------------- */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const csrf = () => document.querySelector('meta[name="csrf-token"]')?.content || '';
  const headers = () => ({
    'Content-Type': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    'X-CSRF-TOKEN': csrf(),
  });
  const b64enc = (s) => btoa(unescape(encodeURIComponent(s || '')));
  const b64dec = (s) => {
    if (!s) return '';
    try { return decodeURIComponent(escape(atob(s))); } catch (e) { try { return atob(s); } catch (e2) { return ''; } }
  };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const maskEmail = (e) => {
    if (!e || !e.includes('@')) return e ? e.slice(0, 1) + '***' : '(no email)';
    const [u, d] = e.split('@');
    return `${u.slice(0, 1)}***@${d}`;
  };
  const kb = (bytes) => (bytes / 1024).toFixed(2);

  function campaignInfo() {
    const m = location.pathname.match(/\/email\/(\d+)\/(recipients|design|launch)/);
    return m ? { id: m[1], step: m[2] } : null;
  }

  function vueVms() {
    const set = new Set();
    document.querySelectorAll('body *').forEach((el) => { if (el.__vue__) set.add(el.__vue__); });
    return [...set];
  }

  // The editor's Vuex store lives as long as the page, so it is looked up once (the lookup walks the DOM).
  let storeCache = null;
  function store() {
    if (storeCache && storeCache.getters) return storeCache;
    const vm = vueVms()[0];
    storeCache = (vm && vm.$root && vm.$root.$store) || null;
    return storeCache;
  }

  // True when the Design step has an email to preview (HTML with visible text, an image or a table).
  // Checked on each page-watcher tick; the parse is skipped while the HTML is unchanged.
  let tplCheck = { html: null, ok: false };
  function hasTemplate() {
    let html = '';
    try { const g = store() && store().getters; html = (g && g['EMAIL_LOCALIZATION_STORE/getTemplateHTML']) || ''; } catch (e) { /* not ready */ }
    if (html === tplCheck.html) return tplCheck.ok;
    let ok = false;
    if (html && html.trim()) {
      try {
        const body = new DOMParser().parseFromString(html, 'text/html').body;
        ok = !!body && (/\S/.test(body.textContent || '') || !!body.querySelector('img,table'));
      } catch (e) { ok = true; }
    }
    tplCheck = { html, ok };
    return ok;
  }
  function paintCtaState() {
    const btn = document.getElementById(`ps-btn-${CHANNEL}`);
    if (!btn) return;
    const ok = hasTemplate();
    if (btn.disabled === !ok) return;
    btn.disabled = !ok;
    btn.parentElement.title = ok ? '' : 'Add or build a design for this email first; ProofSet previews the design.'; // disabled buttons get no hover in some browsers
    btn.title = ok
      ? "Preview this email for customers in this campaign's audience" + (IS_PROD ? '' : ' (pre-prod build)')
      : 'Add or build a design for this email first; ProofSet previews the design.';
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, { credentials: 'include', headers: headers(), ...opts });
    let json = null;
    try { json = await res.json(); } catch (e) { /* non-JSON */ }
    return { status: res.status, json };
  }

  async function pool(items, limit, worker) {
    const out = new Array(items.length);
    let i = 0;
    const run = async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await worker(items[idx], idx);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
    return out;
  }

  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  /* ---------------- audience ---------------- */

  const readLS = (k) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } };

  // One-time move of the old single key into the campaign / override keys.
  function migrateAudience(cid) {
    const old = readLS(LS_AUDIENCE(cid));
    if (!old) return;
    const key = old.source === 'manual' ? LS_OVERRIDE_AUD(cid) : LS_CAMPAIGN_AUD(cid);
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(old));
    localStorage.removeItem(LS_AUDIENCE(cid));
  }
  // The campaign's own audience, as set on its Recipients step.
  function getCampaignAudience(cid) { migrateAudience(cid); return readLS(LS_CAMPAIGN_AUD(cid)); }
  function setCampaignAudience(cid, aud) { localStorage.setItem(LS_CAMPAIGN_AUD(cid), JSON.stringify({ ...aud, source: 'campaign' })); }
  // A segment the user chose instead, via "Change audience".
  function getOverrideAudience(cid) { migrateAudience(cid); return readLS(LS_OVERRIDE_AUD(cid)); }
  function setOverrideAudience(cid, aud) { localStorage.setItem(LS_OVERRIDE_AUD(cid), JSON.stringify({ ...aud, source: 'manual' })); }
  function clearOverrideAudience(cid) { localStorage.removeItem(LS_OVERRIDE_AUD(cid)); }
  const sameAud = (a, b) => !!a && !!b && a.type === b.type && Number(a.id) === Number(b.id);
  // Audience in use: the user's choice if any, otherwise the campaign's own.
  function getAudience(cid) { return getOverrideAudience(cid) || getCampaignAudience(cid); }

  async function staticSegmentList() {
    const all = [];
    for (let page = 1; page <= 20; page++) {
      const { json } = await api(`/segmentation/saved-segments/static-segment?page=${page}`);
      (json?.data || []).forEach((s) => all.push({ id: s.value, name: s.text }));
      if (!json?.links?.next) break;
    }
    return all;
  }

  async function dynamicSegmentList() {
    const all = [];
    for (let page = 1; page <= 20; page++) {
      const { json } = await api(`/segmentation/saved-segments/dynamic-segment?per_page=100&page=${page}`);
      (json?.data || []).forEach((s) => all.push({ id: s.id, name: s.name, def: s.segments }));
      if (!json?.next_page_url) break;
    }
    return all;
  }

  // Reads the segment rule shown on the Recipients step (e.g. "Static Segment Name is X").
  // Also picks up "Attributes: Email Address is / contains a@x.com, b@y.com" conditions: full email
  // addresses listed in the rule (type 'emails'). Partial values such as "@brand.com" are ignored.
  const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

  /* ---------------- test send ---------------- */
  // Same request as IO's own "Save and Send" in Preview and Test Message:
  //   POST /newsletter/{campaignId}/test-campaign  { email: "a@x.com, b@y.com", variation, receiveAs? }
  // receiveAs = Profile ID of the customer the test is personalized as; without it IO sends as Anonymous.
  // IO sends the campaign's SAVED design, so ProofSet only sends when the editor has no unsaved changes.
  const TEST_MAX = 15; // IO's own limit per test send
  let lastTestRecipients = null; // remembered for this page only
  function ioRememberedRecipients() {
    for (const k of ['rememberEmailsList', 'test-email-addresses']) {
      try {
        const v = JSON.parse(localStorage.getItem(k) || 'null');
        if (Array.isArray(v)) { const ok = v.filter((e) => EMAIL_RE.test(String(e))); if (ok.length) return ok.slice(0, TEST_MAX); }
      } catch (e) { /* ignore */ }
    }
    return [];
  }
  const editorVm = () => vueVms().find((v) => v.$options && v.$options.methods && v.$options.methods.hasUnsavedPageChanges);
  function designHasUnsavedChanges() {
    const v = editorVm();
    if (v) { try { return !!v.hasUnsavedPageChanges(); } catch (e) { /* fall through */ } }
    const g = store() && store().getters;
    return !!(g && g['COMMON_STORE/getInitialStateChanged']);
  }
  // IO's own save of the Design step (validates, saves, shows IO's message; stays on the page).
  async function saveDesignInIO() {
    const v = editorVm();
    if (!v || typeof v.save !== 'function') throw new Error("ProofSet couldn't reach IO's save. Save the design in IO, then send the test.");
    const ok = await v.save();
    if (ok !== true || designHasUnsavedChanges()) throw new Error('IO did not save the design (check the messages in IO), so the test was not sent.');
  }
  function testSendBlockedReason() {
    const g = store() && store().getters;
    const role = String((g && g['COMMON_STORE_NEW/getUserRole']) || '');
    if (/view|read/i.test(role)) return "Your IO role can't send test messages.";
    if (!(g && g['EMAIL_LOCALIZATION_STORE/getActiveVariationId'])) return "ProofSet couldn't read this campaign's active variation.";
    return '';
  }
  async function sendTestEmail(campaignId, emails, receiveAs) {
    const g = store() && store().getters;
    const variation = Number(g && g['EMAIL_LOCALIZATION_STORE/getActiveVariationId']);
    if (!variation) throw new Error("ProofSet couldn't read this campaign's active variation.");
    const body = { email: emails.join(', '), variation };
    if (receiveAs) body.receiveAs = receiveAs;
    const { status, json } = await api(`/newsletter/${encodeURIComponent(campaignId)}/test-campaign`, { method: 'POST', body: JSON.stringify(body) });
    if (status !== 200 || !json || json.status !== 'success') throw new Error((json && json.message) || `The test could not be sent (HTTP ${status}).`);
    return json.message || 'Your test message has been sent successfully.';
  }
  function readRecipientRule() {
    for (const vm of vueVms()) {
      const qd = vm.$data && vm.$data.queryDescriptions;
      if (!qd || !Array.isArray(qd.groups)) continue;
      const found = [];
      qd.groups.flat().forEach((c) => {
        if (!c || !c.title || !c.value) return;
        const negated = /not/i.test(c.operator || '');
        const type = /static segment/i.test(c.title) ? 'static' : /dynamic segment/i.test(c.title) ? 'dynamic' : null;
        if (type) { found.push({ type, name: c.value, negated }); return; }
        if (/attribute/i.test(c.title) && /e-?mail/i.test(c.name || '') && /^(is|equals?|contains|in|is one of)$/i.test(String(c.operator || '').trim())) {
          const emails = [...new Set(String(c.value).split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter((e) => EMAIL_RE.test(e)))];
          if (emails.length) found.push({ type: 'emails', emails, negated });
        }
      });
      if (found.length) return found;
    }
    return null;
  }

  let lastCapturedKey = '';
  async function captureAudienceOnRecipients() {
    const ci = campaignInfo();
    if (!ci || ci.step !== 'recipients') return;
    const rule = readRecipientRule();
    if (!rule) return;
    // A saved segment wins; otherwise the email addresses listed in an Email Address attribute rule.
    const include = rule.find((r) => !r.negated && r.type !== 'emails');
    if (!include) {
      const emails = [...new Set(rule.filter((r) => !r.negated && r.type === 'emails').flatMap((r) => r.emails))];
      if (!emails.length) return;
      const key = `${ci.id}:emails:${emails.join(',')}`;
      if (key === lastCapturedKey) return;
      lastCapturedKey = key;
      // The addresses stay in this tab only (sessionStorage); localStorage keeps just a count and an id.
      const id = fnv(emails.join(','));
      sessionStorage.setItem(SS_EMAILS(ci.id, id), JSON.stringify(emails));
      setCampaignAudience(ci.id, { type: 'emails', id, name: `Email Address rule (${emails.length} address${emails.length === 1 ? '' : 'es'})`, count: emails.length });
      return;
    }
    const key = `${ci.id}:${include.type}:${include.name}`;
    if (key === lastCapturedKey) return;
    lastCapturedKey = key;
    const list = include.type === 'static' ? await staticSegmentList() : await dynamicSegmentList();
    const match = list.find((s) => s.name === include.name);
    if (!match) return;
    // Always record the campaign's own audience (silently). A manual override, if any, stays in
    // use until the user resets it, but Reset needs to know what the real audience is.
    setCampaignAudience(ci.id, { type: include.type, id: match.id, name: match.name });
  }

  async function audienceFromLink(link) {
    const m = String(link).match(/\/(dynamic|static)-segments\/(\d+)/);
    if (!m) throw new Error('Paste a /dynamic-segments/ID or /static-segments/ID link.');
    const type = m[1];
    const id = Number(m[2]);
    const list = type === 'static' ? await staticSegmentList() : await dynamicSegmentList();
    const match = list.find((s) => Number(s.id) === id);
    return { type, id, name: match ? match.name : `${type} segment ${id}`, source: 'manual' };
  }

  /* ---------------- audience size ---------------- */

  // How many customers the audience holds, for "Showing 8 of N" under the proofs.
  // Static segments: the count IO returns with the segment's records. Dynamic segments and
  // "all contacts": IO's own Estimated Audience (POST /segmentation/count-bubble, the request the
  // segment page makes), so the figure matches what IO shows. Cached for 10 minutes.
  const sizeCache = new Map();
  async function countBubble(segment) {
    const body = { requestType: 'estimated', segment, productType: 'dynamic-segment', journeyId: [], subProduct: [], controlGroupId: [], language: [], customParams: {}, invalidateCache: false };
    for (let t = 0; t < 12; t++) {
      const { status, json } = await api('/segmentation/count-bubble', { method: 'POST', body: JSON.stringify(body) });
      if (status !== 200) return null;
      if (json?.meta?.status === 'done') { const n = Number(json?.data?.count); return Number.isFinite(n) ? n : null; }
      await sleep(1500);
    }
    return null;
  }
  async function audienceSize(aud) {
    if (!aud) return null;
    if (aud.type === 'emails') return aud.count ? { n: aud.count, exact: true } : null;
    const key = aud.type === 'all' ? 'all' : `${aud.type}_${aud.id}`;
    const hit = sizeCache.get(key);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit;
    let res = null;
    try {
      if (aud.type === 'all') {
        const n = await countBubble({ segments: [], mainGroup: { condition: 'and', filter_groups: [{ condition: 'and', event_filters: [], attr_filters: [] }] } });
        if (n != null) res = { n, exact: false };
      } else if (aud.type === 'dynamic') {
        const seg = (await dynamicSegmentList()).find((x) => Number(x.id) === Number(aud.id));
        let def = seg && seg.def;
        if (typeof def === 'string') { try { def = JSON.parse(def); } catch (e) { def = null; } }
        const n = def && def.mainGroup ? await countBubble(def) : null;
        if (n != null) res = { n, exact: false };
      }
    } catch (e) { res = null; }
    if (res) sizeCache.set(key, { at: Date.now(), ...res });
    return res || sizeCache.get(key) || null; // static: filled in when the records are read
  }

  /* ---------------- users ---------------- */

  async function fetchSegmentContacts(aud) {
    const url = aud.type === 'static'
      ? `/contact/proxy/static-segment/${aud.id}/records`
      : '/contact/proxy/dynamic-segment/records';
    const body = (invalidateCache) => aud.type === 'static'
      ? { invalidateCache, advancedFilter: {}, searchFilter: [], id: String(aud.id) }
      : { invalidateCache, searchFilter: [], id: Number(aud.id) };

    let primed = false;
    for (let t = 0; t < CFG.pollTries; t++) {
      const { status, json } = await api(url, { method: 'POST', body: JSON.stringify(body(false)) });
      if (status !== 200) throw new Error(`Segment users request failed (HTTP ${status}).`);
      const contacts = json?.data?.contacts || [];
      const st = json?.meta?.status;
      if (contacts.length) {
        const d = json.data;
        // Static segments: IO returns the whole list (no "next") with its count, or a page plus totalCount.
        const total = Number(d.totalCount) || (!d.next && Number(d.count)) || 0;
        if (aud.type === 'static' && total) sizeCache.set(`static_${aud.id}`, { at: Date.now(), n: total, exact: !!(d.totalCount || !d.next) });
        return contacts;
      }
      if (st === 'done' && !primed) {
        // Cache is empty: ask IO to build it once, then keep polling.
        await api(url, { method: 'POST', body: JSON.stringify(body(true)) });
        primed = true;
      } else if (st === 'done' && primed) {
        return [];
      }
      await sleep(CFG.pollDelayMs);
    }
    throw new Error('Timed out waiting for segment users.');
  }

  // Shown when there is no usable audience, so the drawer is never blank. Not a real customer.
  const TEST_EMAIL = 'test@useinsider.com';
  const TEST_USER = { dummy: true, insiderId: '', email: TEST_EMAIL, label: TEST_EMAIL };
  const userKey = (u) => (u.dummy || u.byEmail ? `em:${u.email}` : u.insiderId);
  const audError = (code, message) => Object.assign(new Error(message), { code });

  function getStoredUsers(cid, aud) {
    try { return JSON.parse(sessionStorage.getItem(SS_USERS(cid, aud)) || 'null'); } catch (e) { return null; }
  }

  // Segment users are reused for 10 minutes, so "Refresh Proofs" picks new customers without asking
  // IO's segment service again.
  const contactsCache = new Map();
  async function pickRandomUsers(cid, aud) {
    if (aud.type === 'emails') {
      // Email addresses typed into the campaign's rule: no segment call, previewed by email address.
      let emails = null;
      try { emails = JSON.parse(sessionStorage.getItem(SS_EMAILS(cid, aud.id)) || 'null'); } catch (e) { /* ignore */ }
      if (!emails || !emails.length) throw audError('stale', "The campaign's Recipients rule lists email addresses, but ProofSet hasn't read them in this tab yet. Open the Recipients step once, then come back.");
      const order = shuffle(emails.slice()).map((e) => ({ byEmail: true, email: e, insiderId: '', label: maskEmail(e) }));
      const st = { order, shown: Math.min(CFG.sampleSize, order.length), pool: order.length, at: Date.now() };
      sessionStorage.setItem(SS_USERS(cid, aud), JSON.stringify(st));
      return storedView(st);
    }
    const ck = `${aud.type}_${aud.id}`;
    const hit = contactsCache.get(ck);
    const contacts = hit && Date.now() - hit.at < 10 * 60 * 1000 ? hit.contacts : await fetchSegmentContacts(aud);
    if (contacts.length && (!hit || hit.contacts !== contacts)) contactsCache.set(ck, { at: Date.now(), contacts });
    if (!contacts.length) throw audError('empty', 'No customers were found in this segment.');
    // An email can only go to customers with an email address; a segment with none is not valid here.
    const usable = contacts.filter((c) => c.insider_id && /@/.test(c.email || ''));
    if (!usable.length) throw audError('noemail', "This seems to be an invalid segment: it doesn't contain email addresses for this partner.");
    // The whole loaded pool is shuffled once; batches of CFG.sampleSize are shown from it in order.
    const order = shuffle(usable).map((c) => ({ insiderId: c.insider_id, label: maskEmail(c.email) }));
    const st = { order, shown: Math.min(CFG.sampleSize, order.length), pool: usable.length, at: Date.now() };
    sessionStorage.setItem(SS_USERS(cid, aud), JSON.stringify(st));
    return storedView(st);
  }
  // Customers currently shown, from the session store. Samples saved by versions before 1.2.0
  // (a fixed 10, no batches) are ignored, so a fresh sample of 8 with "Load more" is gathered instead.
  function storedView(st) {
    if (!st || !st.order || !st.order.length) return null;
    const shown = Math.max(1, Math.min(st.shown || CFG.sampleSize, st.order.length));
    return { users: st.order.slice(0, shown), pool: st.pool, more: st.order.length > shown, total: st.order.length };
  }
  // Back to the first batch (drawer opened again, or audience reset). Same customers, same order.
  function firstBatchView(cid, aud) {
    const st = getStoredUsers(cid, aud);
    if (!st || !st.order || !st.order.length) return null;
    st.shown = Math.min(CFG.sampleSize, st.order.length);
    sessionStorage.setItem(SS_USERS(cid, aud), JSON.stringify(st));
    return storedView(st);
  }
  // Adds the next batch of customers from the same shuffled pool (no new segment call).
  function loadMoreUsers(cid, aud) {
    const st = getStoredUsers(cid, aud);
    if (!st || !st.order) return storedView(st);
    st.shown = Math.min(st.order.length, st.shown + CFG.sampleSize);
    sessionStorage.setItem(SS_USERS(cid, aud), JSON.stringify(st));
    return storedView(st);
  }

  /* ---------------- rendering ---------------- */

  function currentTemplate() {
    const s = store();
    const g = s && s.getters;
    if (!g) throw new Error('Could not read the email editor state. Open the Design step and try again.');
    const html = g['EMAIL_LOCALIZATION_STORE/getTemplateHTML'];
    if (!html) throw new Error('No template HTML found in the editor.');
    return {
      html,
      subject: g['EMAIL_LOCALIZATION_STORE/getMailSubject']
        || (g['EMAIL_LOCALIZATION_STORE/getActiveVariation'] || {}).originalSubject || '',
      preHeader: g['EMAIL_LOCALIZATION_STORE/getMailPreHeaderText'] || '',
      isLiquid: !!g['EMAIL_LOCALIZATION_STORE/getIsLiquidSyntax'],
      // Sent by IO's own "Previewing As" too. Product recommendation blocks (drag & drop editor) are
      // filled from these feed URLs; without them IO returns the email with those blocks emptied.
      plainText: g['EMAIL_LOCALIZATION_STORE/getPlainText'] || '',
      recUrls: g['EMAIL_LOCALIZATION_STORE/getRecommendationUrls'] || {},
    };
  }

  // Renders are cached for the page's lifetime: reopening ProofSet with the same customers and an
  // unchanged design shows the cached proofs and makes no new calls to IO.
  const renderCache = new Map();
  async function renderForUser(tpl, user) {
    const key = `${userKey(user)}|${fnv(`${tpl.isLiquid}|${tpl.subject}|${tpl.preHeader}|${JSON.stringify(tpl.recUrls)}|${tpl.html}`)}`;
    if (renderCache.has(key)) return { ...renderCache.get(key), user };
    const r = await renderFromIO(tpl, user);
    if (!r.error) {
      if (renderCache.size >= 60) renderCache.delete(renderCache.keys().next().value);
      renderCache.set(key, r);
    }
    return r;
  }
  async function renderFromIO(tpl, user) {
    const body = {
      couponListId: 0,
      isLiquidSyntax: tpl.isLiquid,
      // The test profile has no Profile ID, so it is previewed by email address, like IO's own picker.
      user: user.dummy || user.byEmail ? { identifierType: 'em', identifierValue: user.email } : { identifierType: 'insider_id', identifierValue: user.insiderId },
      subject: b64enc(tpl.subject),
      preHeader: b64enc(tpl.preHeader),
      html: b64enc(tpl.html),
      plainText: tpl.plainText,
      recommendationCampaignUrls: tpl.recUrls,
    };
    try {
      const { status, json } = await api('/newsletter/dynamic-content-preview/get-preview-content', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      if (status !== 200 || !json || json.type === 'error') {
        return { user, error: (json && json.message) || `HTTP ${status}` };
      }
      const html = b64dec(json.html);
      return {
        user,
        html,
        subject: b64dec(json.subject),
        preHeader: b64dec(json.preHeader),
        thumbnail: b64dec(json.thumbnail),
        profileId: typeof json.insiderId === 'string' ? json.insiderId : '', // IO's Profile ID for the previewed person
        bytes: new Blob([html]).size,
      };
    } catch (e) {
      return { user, error: e.message };
    }
  }

  function flagsFor(r) {
    const f = [];
    if (r.error) return [{ level: 'err', text: r.error }];
    if (!r.html && r.thumbnail) f.push({ level: 'warn', text: 'HTML empty, showing screenshot' });
    if (r.bytes / 1024 > CFG.gmailClipKB) f.push({ level: 'err', text: `Over ${CFG.gmailClipKB} KB (Gmail clips)` });
    else if (r.bytes / 1024 > CFG.gmailClipKB * 0.9) f.push({ level: 'warn', text: 'Close to Gmail clip limit' });
    if (/\{\{|\{%/.test(r.html || '')) f.push({ level: 'warn', text: 'Unrendered Liquid left in output' });
    return f;
  }

  /* ---------------- design comparison ---------------- */

  // Two proofs count as the same design when what the customer SEES is the same:
  // visible text (email addresses treated as one placeholder) and visible images. Link destinations are
  // not compared. Per-customer tracking is ignored: query strings / fragments on images, and tracking pixels (tiny or hidden images,
  // or hosts that look like trackers). Raw HTML always differs because of tracking codes
  // such as srccode / promotion params and pixel URLs carrying the partner code.
  const TRACKER_HOST = /(^|\.)(pxl|pixel|trk|track|tracking|open|beacon|mon-trk)[.-]|mon-trk\.com|doubleclick|google-analytics/i;
  const stripUrl = (u) => String(u || '').trim().split('#')[0].split('?')[0];
  function isTrackingAttrs(src, width, height, style) {
    const w = parseInt(width || '', 10);
    const h = parseInt(height || '', 10);
    const st = (style || '').replace(/\s/g, '').toLowerCase();
    if ((w && w <= 3) || (h && h <= 3)) return true;
    if (/display:none|visibility:hidden|width:[0-3]px|height:[0-3]px|max-height:0/.test(st)) return true;
    try { return TRACKER_HOST.test(new URL(src || '', 'https://x.invalid').hostname); } catch (e) { return false; }
  }
  function isTrackingImg(img) {
    return isTrackingAttrs(img.getAttribute('src'), img.getAttribute('width'), img.getAttribute('height'), img.getAttribute('style'));
  }

  // Display copies of a proof must not fire tracking pixels: viewing a proof would count as an open,
  // and some tracker hosts never answer, which keeps the page loading forever. Tracking images get a
  // blank 1x1 instead. Size, design grouping and checks still use the untouched HTML.
  const BLANK_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const neutralCache = new Map();
  function neutralizeTrackers(html) {
    if (!html) return html;
    if (neutralCache.has(html)) return neutralCache.get(html);
    const attr = (tag, name) => {
      const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(["'])([^"']*)\\1`, 'i')) || tag.match(new RegExp(`\\s${name}\\s*=\\s*([^\\s>]+)`, 'i'));
      return m ? (m.length > 2 ? m[2] : m[1]) : '';
    };
    const out = html.replace(/<img\b[^>]*>/gi, (tag) => {
      const src = attr(tag, 'src');
      if (!src || src.startsWith('data:')) return tag;
      if (!isTrackingAttrs(src, attr(tag, 'width'), attr(tag, 'height'), attr(tag, 'style'))) return tag;
      return tag.replace(/(\ssrc\s*=\s*)(["'])[^"']*\2/i, `$1$2${BLANK_GIF}$2`).replace(/^<img/i, '<img data-ps-tracker="removed"');
    });
    neutralCache.set(html, out);
    return out;
  }
  // What makes two proofs "the same design": the visible text and the images (tracking stripped).
  // Link destinations are NOT compared: they differ for every customer (personal tracking, unsubscribe and
  // view-in-browser links), so they would make every proof unique. Email addresses in the text are
  // recognised as emails and treated as one placeholder, so "sent to a@x.com" vs "sent to b@y.com" is the
  // same design.
  const partsCache = new Map();
  const EMAIL_IN_TEXT = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi;
  function designParts(html) {
    if (!html) return null;
    if (partsCache.has(html)) return partsCache.get(html);
    const d = new DOMParser().parseFromString(html, 'text/html');
    d.querySelectorAll('script,style,title,meta,link').forEach((n) => n.remove());
    const fullText = (d.body ? d.body.textContent : '').replace(/\s+/g, ' ').trim();
    const emails = fullText.match(EMAIL_IN_TEXT) || [];
    const text = fullText.replace(EMAIL_IN_TEXT, '[email]');
    const imgEls = [...d.images].filter((i) => !isTrackingImg(i));
    const out = {
      text,
      emails,
      imgs: imgEls.map((i) => stripUrl(i.getAttribute('src'))),
    };
    if (partsCache.size > 200) partsCache.clear();
    partsCache.set(html, out);
    return out;
  }
  function designSignature(html) {
    const p = designParts(html);
    return p ? JSON.stringify([p.text, p.imgs]) : '';
  }
  // True when two image URLs show the same picture (same size, near-identical pixels on a 16x16 sample).
  // Used only to word the design tooltips: two files with different names can hold the same picture
  // (e.g. a partner logo saved under each partner's code). Unreadable images count as different.
  const imgLookCache = new Map();
  function imgFingerprint(url) {
    if (imgLookCache.has(url)) return imgLookCache.get(url);
    const pr = new Promise((resolve) => {
      const im = new Image();
      const t = setTimeout(() => resolve(null), 8000);
      im.crossOrigin = 'anonymous';
      im.referrerPolicy = 'no-referrer';
      im.onload = () => {
        clearTimeout(t);
        try {
          const c = document.createElement('canvas');
          c.width = 16; c.height = 16;
          const x = c.getContext('2d');
          x.drawImage(im, 0, 0, 16, 16);
          resolve({ w: im.naturalWidth, h: im.naturalHeight, px: x.getImageData(0, 0, 16, 16).data });
        } catch (e) { resolve(null); } // canvas blocked (no CORS): cannot tell
      };
      im.onerror = () => { clearTimeout(t); resolve(null); };
      im.src = url;
    });
    if (imgLookCache.size > 300) imgLookCache.clear();
    imgLookCache.set(url, pr);
    return pr;
  }
  async function imagesLookSame(a, b) {
    if (a === b) return true;
    if (!/^https?:\/\//i.test(a) || !/^https?:\/\//i.test(b)) return false;
    const [fa, fb] = await Promise.all([imgFingerprint(a), imgFingerprint(b)]);
    if (!fa || !fb || fa.w !== fb.w || fa.h !== fb.h) return false;
    let diff = 0;
    for (let i = 0; i < fa.px.length; i++) diff += Math.abs(fa.px[i] - fb.px[i]);
    return diff / fa.px.length < 2; // average difference under 2 of 255 per channel
  }

  // Design letters A, B, ... Z, AA, AB ... Colors differ in lightness as well as hue; white letters pass 4.5:1.
  const DESIGN_COLORS = ['#0a2ecc', '#b45309', '#047857', '#7c3aed', '#be123c', '#0e7490', '#4d7c0f', '#a21caf'];
  const designLetter = (i) => (i >= 26 ? String.fromCharCode(65 + Math.floor(i / 26) - 1) : '') + String.fromCharCode(65 + (i % 26));


  /* ---------------- view in browser ---------------- */

  // IO's "View in browser" link is https://email.useinsider.com/view-in-browser/<%ins_view_in_browser%>.
  // <%ins_view_in_browser%> is a SEND-TIME token: IO fills it (and creates the hosted copy) only when
  // an email is actually sent. Preview renders, including IO's own "Previewing As", return it unfilled,
  // so the link leads nowhere. In ProofSet's full-size view we point it at this customer's own rendered
  // proof instead, opened in a new tab with scripts blocked.
  // Matches the token raw, HTML-escaped or percent-encoded: <%ins_view_in_browser%>, &lt;%...%&gt;,
  // %3C%ins_view_in_browser%%3E, %3C%25ins_view_in_browser%25%3E.
  const VIB_TOKEN = /(?:<|&lt;|%3C)\s*(?:%25|%)\s*ins_view_in_browser\s*(?:%25|%)\s*(?:>|&gt;|%3E)/i;
  const proofUrls = new Map(); // rendered html -> blob: URL, revoked when the drawer closes
  function proofBlobUrl(original) {
    if (proofUrls.has(original)) return proofUrls.get(original);
    const html = neutralizeTrackers(original);
    // The blob page lives on the panel's origin, so block every script in it.
    const csp = '<meta http-equiv="Content-Security-Policy" content="script-src \'none\'; object-src \'none\'; base-uri \'none\'">';
    const head = csp + (/<title[\s>]/i.test(html) ? '' : '<title>Proof preview (ProofSet)</title>');
    const doc = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + head) : head + html;
    const url = URL.createObjectURL(new Blob([doc], { type: 'text/html' }));
    proofUrls.set(original, url);
    return url;
  }
  function revokeProofUrls() {
    proofUrls.forEach((u) => URL.revokeObjectURL(u));
    proofUrls.clear();
    neutralCache.clear();
  }
  // Returns the proof HTML ready for the full-size view: unfilled view-in-browser links point at this
  // customer's proof, and every link opens in a new tab. Done on the HTML string BEFORE it is shown,
  // so it does not depend on the iframe finishing loading (heavy emails with remote images or slow
  // tracking pixels can keep the document loading for a long time).
  function prepareForDisplay(html) {
    let n = 0;
    let out = neutralizeTrackers(html).replace(/(href\s*=\s*)(["'])([^"']*)\2/gi, (m, pre, q, val) => {
      if (!VIB_TOKEN.test(val)) return m;
      n++;
      return `${pre}${q}${proofBlobUrl(html)}${q}`;
    });
    if (!/<base[\s>]/i.test(out)) {
      const base = '<base target="_blank">';
      out = /<head[^>]*>/i.test(out) ? out.replace(/<head[^>]*>/i, (m) => m + base) : base + out;
    }
    return { html: out, vibFixed: n };
  }

  /* ---------------- iframe sizing ---------------- */

  // The width an email template is built at: the widest table width declared in its HTML
  // (width="700", width:700px or max-width:700px), between 320 and 1400px. Defaults to 600.
  // Mobile view is drawn as a phone (CSS only): bezel, Dynamic Island, status bar, home indicator.
  // The email iframe always sits inside this wrapper (moving an iframe would reload it); in Desktop view
  // the wrapper has no styling and the phone parts are hidden.
  const PHONE_STATUS_ICONS = '<svg width="18" height="11" viewBox="0 0 18 11" aria-hidden="true"><rect x="0" y="7" width="3" height="4" rx="1"/><rect x="5" y="5" width="3" height="6" rx="1"/><rect x="10" y="2.5" width="3" height="8.5" rx="1"/><rect x="15" y="0" width="3" height="11" rx="1"/></svg>'
    + '<svg width="16" height="11" viewBox="0 0 16 11" aria-hidden="true"><path d="M8 2.2c2.3 0 4.4.9 6 2.4l1.1-1.2A10.2 10.2 0 0 0 8 .6 10.2 10.2 0 0 0 .9 3.4L2 4.6a8.6 8.6 0 0 1 6-2.4Zm0 3.3c1.4 0 2.7.5 3.7 1.4l1.1-1.2A7.1 7.1 0 0 0 8 3.9a7.1 7.1 0 0 0-4.8 1.8l1.1 1.2A5.5 5.5 0 0 1 8 5.5Zm0 3.3c.6 0 1.1.2 1.5.6L8 11 6.5 9.4c.4-.4.9-.6 1.5-.6Z"/></svg>'
    + '<span class="ps-batt" aria-hidden="true"><span></span></span>';
  // Status bar clock: the viewer's own local time (hours:minutes, like a phone), kept current while shown.
  const phoneTime = () => new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s?[AaPp]\.?[Mm]\.?$/, '');
  let phoneClock = null;
  function startPhoneClock() {
    const paint = () => {
      const els = document.querySelectorAll('.ps-dev-time');
      if (!els.length) { clearInterval(phoneClock); phoneClock = null; return; }
      const t = phoneTime();
      els.forEach((e) => { if (e.textContent !== t) e.textContent = t; });
    };
    paint();
    if (!phoneClock) phoneClock = setInterval(paint, 15000);
  }
  const phoneWrap = (inner) => `<div class="ps-dev"><div class="ps-dev-screen"><div class="ps-dev-status"><span class="ps-dev-time">${phoneTime()}</span><span class="ps-dev-island"></span><span class="ps-dev-icons">${PHONE_STATUS_ICONS}</span></div>${inner}<div class="ps-dev-home"></div></div></div>`;
  // Real phone proportions, as in Chrome's device toolbar (iPhone 12 / 13 / 14: 390 x 844 CSS px).
  // The phone is never squashed: when there's less room it is scaled down as a whole (CSS zoom).
  const PHONE_W = 390, PHONE_H = 844, PHONE_BEZEL = 12, PHONE_STATUS_H = 50;
  function fitPhone(dev, ifr, availPx) {
    startPhoneClock();
    ifr.style.width = PHONE_W + 'px';
    ifr.style.height = (PHONE_H - PHONE_STATUS_H) + 'px';
    const zoom = Math.max(0.45, Math.min(1, availPx / (PHONE_H + 2 * PHONE_BEZEL)));
    if (dev) dev.style.zoom = String(Math.round(zoom * 1000) / 1000);
  }
  function unfitPhone(dev) { if (dev) dev.style.zoom = ''; }

  // Scrollbars hidden inside the displayed email (it still scrolls); used for the popup and the proof page.
  const NO_SCROLLBAR_CSS = '<style data-ps>html,body{scrollbar-width:none;-ms-overflow-style:none}html::-webkit-scrollbar,body::-webkit-scrollbar{display:none;width:0;height:0}</style>';
  const withHiddenScrollbars = (html) => (/<\/head>/i.test(html) ? html.replace(/<\/head>/i, NO_SCROLLBAR_CSS + '</head>') : NO_SCROLLBAR_CSS + html);
  function builtWidth(html) {
    let w = 0;
    const take = (v) => { const n = parseInt(v, 10); if (n >= 320 && n <= 1400 && n > w) w = n; };
    (html.match(/<table\b[^>]*>/gi) || []).forEach((t) => {
      const a = t.match(/\swidth\s*=\s*["']?(\d{3,4})(?!\s*%)/i);
      if (a) take(a[1]);
      const st = (t.match(/\sstyle\s*=\s*(["'])([^"']*)\1/i) || [])[2] || '';
      const m = st.match(/(?:^|;)\s*(?:max-)?width\s*:\s*(\d{3,4})px/gi) || [];
      m.forEach((x) => take(x.replace(/\D+/g, ' ').trim().split(' ').pop()));
    });
    return w || 600;
  }
  // Width a proof is rendered at for its desktop layout. Never below 640px: many templates switch to
  // their mobile layout at "max-width: 600px", so rendering a 600px template in a 600px frame would show
  // the mobile version. Cards and popups then scale this desktop render down to fit, like Bluecore.
  // Also stays above the template's own widest mobile breakpoint (e.g. "max-width: 700px").
  const DESKTOP_MIN_W = 640;
  function desktopWidth(html) {
    let bp = 0;
    (String(html).match(/@media[^{]*max-width\s*:\s*(\d{3,4})px/gi) || []).forEach((m) => {
      const n = parseInt(m.replace(/^[\s\S]*max-width\s*:\s*/i, ''), 10);
      if (n <= 1000 && n > bp) bp = n;
    });
    return Math.max(builtWidth(html), DESKTOP_MIN_W, bp ? bp + 20 : 0);
  }

  // Natural content size of a same-origin (sandboxed, no scripts) srcdoc iframe.
  function contentSize(ifr) {
    try {
      const d = ifr.contentDocument;
      if (!d || !d.body) return null;
      let bottom = 0;
      let right = 0;
      [...d.body.children].forEach((c) => {
        const r = c.getBoundingClientRect();
        bottom = Math.max(bottom, r.bottom);
        right = Math.max(right, r.right);
      });
      const h = Math.ceil(bottom || d.body.scrollHeight || 0);
      const w = Math.ceil(Math.max(right, d.body.scrollWidth || 0, d.documentElement.scrollWidth || 0));
      return { w, h };
    } catch (e) { return null; }
  }

  // Calls onSize whenever the email's size settles or changes (late images, fonts).
  function watchSize(ifr, onSize) {
    let last = '';
    let ro = null;
    const check = () => {
      const s = contentSize(ifr);
      if (!s || !s.h) return;
      const key = s.w + 'x' + s.h;
      if (key !== last) { last = key; onSize(s); }
    };
    ifr.addEventListener('load', () => {
      check();
      try {
        ro = new ResizeObserver(check);
        ro.observe(ifr.contentDocument.body);
        [...ifr.contentDocument.images].forEach((im) => im.addEventListener('load', check));
      } catch (e) { /* ignore */ }
    });
    // Safety net while images load.
    let n = 0;
    const t = setInterval(() => { check(); if (++n > 20 || !ifr.isConnected) clearInterval(t); }, 300);
  }

  /* ---------------- IO look ---------------- */

  // Icons from the panel's own sprite (same files IO uses), so they match IO exactly.
  const ioIcon = (id, size = 20) => `<svg width="${size}" height="${size}" class="icon" style="min-width:${size}px;fill:currentColor" aria-hidden="true"><use href="/sprite.svg#${id}"></use></svg>`;
  // IO's customer profile page; the Profile ID comes with the segment list, so no extra call.
  const profileUrl = (insiderId) => `/user-profiles/${encodeURIComponent(insiderId || '')}`;

  /* ---------------- UI ---------------- */

  // Proofly logo shown under the ProofSet wordmark (official logo, tagline removed,
  // embedded as a data: URI so no network call is needed).
  const PROOFLY_LOGO_SRC = 'data:image/png;base64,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';
  const PROOFLY_LOGO = PROOFLY_LOGO_SRC
    ? `<span class="pf-logo"><img src="${PROOFLY_LOGO_SRC}" alt="Proofly"></span>`
    : '<span class="pf-logo" aria-label="Proofly"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="13" height="10" rx="1.5"></rect><rect x="16" y="8" width="6" height="12" rx="1.5"></rect><path d="M6 18h6"></path></svg>Proofly</span>';

  const CSS = `
  /* Theme follows the IO panel: primary #0a2ecc, subtle #dae1fb, text #2c3546 / #656f85, Figtree, 4px radius */
  .ps-cta{position:relative;display:flex;align-items:center;margin-right:12px}
  .ps-btn{position:relative}
  .ps-upd{position:absolute;top:-10px;right:-10px;z-index:2;border:2px solid #fff;border-radius:10px;padding:2px 7px;background:#f79009;color:#fff;font:700 9.5px/1.2 Figtree,system-ui,-apple-system,sans-serif;letter-spacing:.3px;white-space:nowrap;cursor:pointer;box-shadow:0 1px 3px rgba(0,0,0,.2)}
  .ps-upd.is-refresh{background:#0a2ecc}
  .ps-upd.is-done{background:#12b76a;cursor:default}
  .ps-pop{position:absolute;bottom:calc(100% + 12px);right:0;width:300px;box-sizing:border-box;z-index:2147482999;background:#fff;border:1px solid #e1e5ea;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.18);padding:14px 16px;font:13px/1.45 Figtree,system-ui,-apple-system,sans-serif;color:#2c3546;text-align:left}
  .ps-pop.below{bottom:auto;top:calc(100% + 12px)}
  .ps-pop h4{margin:0 0 6px;font-size:14px;font-weight:600;color:#2c3546}
  .ps-pop p{margin:0 0 12px;color:#656f85}
  .ps-pop .row{display:flex;justify-content:flex-end;gap:8px}
  .ps-pop .ps-b{height:32px;font-size:13px}
  /* Proofly re-inserts its CTA right before "Preview and Test Message"; keep it visually first
     so the footer reads: Proofly | ProofSet | Preview and Test Message | Save and Continue. */
  #ecp-cta{order:-1}
  .ps-btn{display:flex;align-items:center;gap:8px;height:40px;padding:8px 14px;box-sizing:border-box;border-radius:4px;border:1px solid #0a2ecc;background:#fff;color:#0a2ecc;font-family:Figtree,system-ui,-apple-system,sans-serif;font-size:15px;font-weight:400;cursor:pointer;white-space:nowrap;line-height:1}
  .ps-btn:hover:not(:disabled){background:#eef1fd}
  .ps-btn:disabled{border-color:#c9d0d9;color:#9aa3b2;background:#f7f8fa;cursor:not-allowed}
  .ps-btn:disabled .ps-pre{background:#9aa3b2}
  .ps-btn svg{flex:none}
  .ps-btn .ps-pre{font-size:9px;font-weight:700;letter-spacing:.72px;background:#0a2ecc;color:#fff;border-radius:4px;padding:2px 4px;position:relative;top:-4.5px}
  .ps-btn.is-pre{border-style:dashed}
  #ps-overlay{position:fixed;inset:0;background:rgba(17,24,39,.55);z-index:2147483000;display:flex;justify-content:flex-end}
  #ps-drawer{width:min(100vw,96vw);height:100%;background:#fff;overflow:auto;padding:28px 36px;box-sizing:border-box;font-family:Figtree,system-ui,-apple-system,sans-serif;color:#2c3546}
  .ps-brand{display:inline-flex;flex-direction:column;align-items:flex-start;gap:2px}
  .ps-logo{position:relative;margin:0;font-size:32px;line-height:1.05;font-weight:700;letter-spacing:-.5px;color:#0a2ecc}
  .ps-logo sup{position:absolute;left:100%;top:2px;margin-left:4px;font-size:8px;line-height:1;font-weight:600;letter-spacing:.8px;text-transform:uppercase;color:#656f85;white-space:nowrap}
  .ps-brand-sub{align-self:flex-end;display:flex;align-items:center;white-space:nowrap}
  .ps-b,.ps-link{white-space:nowrap}
  .ps-vtag{font-size:8px;font-weight:600;letter-spacing:.8px;text-transform:uppercase;color:#656f85;cursor:pointer}
  .ps-vtag:hover{color:#0a2ecc}
  .ps-by{font-size:12px;color:#656f85}
  .ps-by{display:inline-flex;align-items:center;gap:5px}
  .ps-by .pf-logo{display:inline-flex;align-items:center;gap:5px;color:#b54708;font-weight:700;font-size:16px}
  .ps-by .pf-logo img{height:16px;width:auto;display:block}
  .ps-top{display:flex;justify-content:space-between;align-items:flex-start;gap:16px}
  .ps-actions{display:flex;gap:14px;align-items:center}
  .ps-b{height:36px;padding:0 14px;border-radius:4px;border:1px solid #0a2ecc;background:#0a2ecc;color:#fff;font-family:inherit;font-size:14px;font-weight:400;cursor:pointer}
  .ps-b:hover:not(:disabled){background:#0823a3;border-color:#0823a3}
  .ps-b.sec{background:#dae1fb;border-color:#dae1fb;color:#0a2ecc}
  .ps-b.sec:hover:not(:disabled){background:#c9d3f9;border-color:#c9d3f9;color:#0823a3}
  .ps-b:disabled{opacity:.5;cursor:default}
  .ps-x{border:none;background:none;font-size:28px;cursor:pointer;color:#6b7280;line-height:1}
  .ps-bar{display:flex;justify-content:space-between;align-items:flex-end;gap:12px;margin:20px 0 14px;flex-wrap:wrap}
  .ps-meta{font-size:15px;color:#374151;min-width:0}
  .ps-meta .l2{font-size:12px;color:#6b7280;margin-top:4px}
  .ps-meta .l2 b{color:#111827}
  .ps-sort{display:flex;align-items:center;gap:6px;font-size:12px;color:#656f85;white-space:nowrap}
  .ps-sort[hidden]{display:none}
  .ps-seg button:disabled{opacity:.45;cursor:not-allowed;background:#fff}
  .ps-seg{display:inline-flex;border:1px solid #b7c3f7;border-radius:4px;overflow:hidden}
  .ps-seg button{height:26px;padding:0 10px;border:0;background:#fff;color:#0a2ecc;font-family:inherit;font-size:12px;cursor:pointer}
  .ps-seg button + button{border-left:1px solid #b7c3f7}
  .ps-seg button:hover{background:#eef1fd}
  .ps-seg button.on{background:#0a2ecc;color:#fff}
  .ps-audpick{position:relative}
  .ps-audbtn{display:inline-flex;align-items:center;gap:6px;max-width:260px;border:0;background:none;padding:0;color:#0a2ecc;font-family:inherit;font-size:13px;cursor:pointer}
  .ps-audbtn .lbl{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ps-audbtn:hover .lbl{text-decoration:underline}
  .ps-audbtn:disabled{color:#9aa3b2;cursor:default}
  .ps-audbtn .car{flex:none;width:0;height:0;border-left:4px solid transparent;border-right:4px solid transparent;border-top:5px solid currentColor;transition:transform .15s ease}
  .ps-audbtn.open .car{transform:rotate(180deg)}
  .ps-aud{position:absolute;top:calc(100% + 8px);right:0;z-index:20;width:min(420px,calc(100vw - 32px));box-sizing:border-box;padding:10px;background:#fff;border:1px solid #e1e5ea;border-radius:6px;box-shadow:0 10px 30px rgba(0,0,0,.15);font-size:13px;color:#656f85;text-align:left}
  .ps-aud[hidden]{display:none}
  .ps-aud .ps-combo{display:block;max-width:none}
  .ps-aud .ps-aud-list{position:static;margin-top:6px;max-height:300px;border:0;border-top:1px solid #eef0f3;border-radius:0;box-shadow:none;padding:4px 0 0}
  .ps-aud-hint{margin-top:6px;font-size:11px;color:#8a93a5}
  .ps-combo{position:relative;flex:1 1 360px;max-width:560px;min-width:0;display:flex}
  .ps-aud-list{position:absolute;top:calc(100% + 4px);left:0;right:0;z-index:10;max-height:280px;overflow:auto;background:#fff;border:1px solid #c9d0d9;border-radius:4px;box-shadow:0 8px 24px rgba(0,0,0,.12);padding:4px 0}
  .ps-aud-list[hidden]{display:none}
  .ps-opt{display:flex;align-items:center;gap:8px;padding:7px 10px;font-size:13px;color:#2c3546;cursor:pointer}
  .ps-opt.hi,.ps-opt:hover{background:#eef1fd}
  .ps-opt .nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ps-opt .ty{flex:none;font-size:11px;color:#656f85}
  .ps-opt .cur{flex:none;font-size:11px;color:#0a2ecc;font-weight:600}
  .ps-opt-empty{padding:8px 10px;font-size:13px;color:#656f85}
  .ps-aud input{display:block;box-sizing:border-box;width:100%;min-width:0;height:32px;border:1px solid #c9d0d9;border-radius:4px;padding:0 8px;font-family:inherit;color:#2c3546;background:#fff}
  .ps-aud input:focus{outline:none;border-color:#0a2ecc;box-shadow:0 0 0 2px #dae1fb}
  .ps-link{border:0;background:none;padding:0;color:#0a2ecc;font-family:inherit;font-size:13px;cursor:pointer}
  .ps-link:hover{text-decoration:underline}
  .ps-link[hidden]{display:none}
  .ps-meta .aud{font-weight:600;color:#2c3546}
  .ps-grid{padding-top:10px;display:grid;row-gap:28px;grid-template-columns:repeat(auto-fill,minmax(min(310px,100%),1fr));column-gap:18px}
  .ps-card{position:relative;padding:5px;border:1px solid #e5e7eb;border-radius:6px;overflow:visible;background:#fff;display:flex;flex-direction:column}
  .ps-card .ps-ver{position:absolute;top:0;right:12px;transform:translateY(-50%);z-index:1;line-height:0}
  .ps-card .ps-ver .ps-flag{display:inline-block;line-height:1.4;border:1px solid #fff;box-shadow:0 0 0 1px #c9d3f9}
  .ps-card .ps-frame{border-radius:0 0 6px 6px}
  .ps-ch{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid #e5e7eb;font-size:14px}
  .ps-ch .em{color:#0a2ecc;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-decoration:none}
  .ps-ch .em:hover,.ps-mtitle .who:hover{text-decoration:underline}
  .ps-chr{display:flex;align-items:center;gap:8px;flex:none}
  .ps-card{border-color:#e1e5ea!important;transition:0.5s}
  .ps-card:hover{box-shadow:5px 10px 20px 0px #00000033;transform:translateY(-10px);cursor:pointer !important}
  .ps-card .ps-frame{cursor:pointer !important}
  .ps-sub{padding:8px 12px;font-size:13px;border-bottom:1px solid #f3f4f6}
  .ps-flags{padding:8px 12px 0;display:flex;flex-wrap:wrap;gap:4px}
  .ps-flags:empty{display:none}
  .ps-sub{border-bottom:1px solid #e1e5ea!important}
  .ps-flag{font-size:11px;border-radius:10px;padding:2px 8px}
  .ps-flag.err{background:#fee2e2;color:#b91c1c}.ps-flag.warn{background:#fef3c7;color:#92400e}.ps-flag.info{background:#e0e7ff;color:#3730a3}.ps-flag.ver{background:#dae1fb;color:#0a2ecc;font-weight:600}
  .ps-ver:empty{display:none}
  .ps-busy{display:flex;flex-direction:column;align-items:center;gap:10px}
  .ps-stage{font-weight:600;color:#111827}.ps-fun{font-size:13px;color:#6b7280;font-style:italic}
  .ps-spin{width:28px;height:28px;border:3px solid #dae1fb;border-top-color:#0a2ecc;border-radius:50%;animation:ps-r .8s linear infinite}
  .ps-spin.sm{display:inline-block;width:12px;height:12px;border-width:2px;vertical-align:-1px;margin-right:6px}
  @keyframes ps-r{to{transform:rotate(360deg)}}
  .ps-aud input:disabled{background:#f9fafb}
  .ps-frame{position:relative;overflow:hidden;cursor:pointer;background:#fafafa}
  .ps-frame iframe{border:0;transform-origin:0 0;pointer-events:none;background:#fff;display:block}
  .ps-frame img{width:100%;display:block}
  .ps-load{padding:40px 12px;text-align:center;color:#6b7280;font-size:13px}
  .ps-more{display:flex;flex-direction:column;align-items:center;gap:10px;margin:28px 0 8px}
  .ps-count{font-size:13px;color:#656f85}
  .ps-dz{display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 10px 0 3px;border-radius:12px;background:#fff;border:1px solid #fff;box-shadow:0 0 0 1px #c9d3f9;font-size:12px;font-weight:600;color:#2c3546;line-height:1;white-space:nowrap}
  .ps-dz i{font-style:normal;display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 3px;box-sizing:border-box;border-radius:9px;background:var(--dc);color:#fff;font-size:11px}
  .ps-dz.solo{font-weight:500;color:#656f85;box-shadow:0 0 0 1px #e1e5ea}
  .ps-dsel{height:30px;border:1px solid #c9d0d9;border-radius:4px;padding:0 8px;font-family:inherit;font-size:13px;color:#2c3546;background:#fff}
  .ps-dnote{padding:8px 12px 0;font-size:12px;color:#656f85}
  .ps-dnote:empty{display:none}
  .ps-card.ps-dim{opacity:.3}
  .ps-card.ps-hl{box-shadow:0 0 0 3px var(--dc)}
  .ps-card.ps-off,.ps-card.ps-stk{display:none}
  .ps-ghead{grid-column:1/-1;display:flex;align-items:center;gap:10px;padding-top:6px;border-top:1px solid #e1e5ea;margin-bottom:-14px}
  .ps-ghead:first-child{border-top:0;padding-top:0}
  .ps-ghead .t{font-size:14px;font-weight:600;color:#2c3546}
  .ps-ghead .n{font-size:12px;color:#656f85}
  .ps-ghead[hidden],.ps-gmore[hidden],.ps-dchips[hidden]{display:none}
  .ps-gmore{border:1px dashed #b7c3f7;border-radius:6px;background:#fff;color:#0a2ecc;font-family:inherit;cursor:pointer;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;min-height:160px}
  .ps-gmore:hover{background:#eef1fd}
  .ps-gmore b{font-size:22px}.ps-gmore span{font-size:12px;color:#656f85}
  .ps-dchips{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:-4px 0 14px;font-size:12px;color:#656f85}
  .ps-dchips button{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 10px 0 4px;border-radius:15px;border:1px solid #c9d0d9;background:#fff;color:#2c3546;font-family:inherit;font-size:12px;font-weight:600;cursor:pointer}
  .ps-dchips button.all{padding:0 12px}
  .ps-dchips button.on{border-color:#2c3546;box-shadow:0 0 0 1px #2c3546;background:#f3f5fa}
  .ps-dchips button i{font-style:normal;display:inline-flex;align-items:center;justify-content:center;min-width:22px;height:22px;padding:0 4px;box-sizing:border-box;border-radius:11px;background:var(--dc);color:#fff;font-size:11px}
  .ps-card.ps-new{animation:ps-in .4s cubic-bezier(.2,.8,.2,1) backwards}
  @keyframes ps-in{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
  @media (prefers-reduced-motion:reduce){.ps-card.ps-new{animation:none}}
  .ps-warn{margin:0 0 20px;padding:12px 14px;border:1px solid #f5d38a;border-left:4px solid #e8a317;border-radius:4px;background:#fff8e6;color:#5c4400;font-size:14px;line-height:1.45}
  .ps-ch .em.dummy,.ps-mtitle .who.dummy{overflow:visible;color:#2c3546;cursor:help;text-decoration:none}
  .ps-mtitle h3.has-tip{overflow:visible}
  .ps-ch .em.dummy::after,.ps-mtitle .who.dummy::after{font-weight:400}
  .ps-empty{border:1px dashed #d1d5db;border-radius:8px;padding:48px;text-align:center;color:#4b5563}
  #ps-zoom{position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:2147483001;display:flex;justify-content:center;align-items:center;padding:24px;box-sizing:border-box}
  /* Proof popup: 800px wide, 20px body padding and 10px inside the bordered box = 740px for the email.
     Fixed height so moving between proofs never resizes it; only the email area scrolls. */
  .ps-modal{width:min(800px,100%);height:100%;max-height:100%;display:flex;flex-direction:column;background:#fff;border-radius:8px;box-shadow:0 10px 40px rgba(0,0,0,.35);box-sizing:border-box;overflow:hidden;font-family:Figtree,system-ui,-apple-system,sans-serif;color:#2c3546}
  .ps-mh{position:relative;z-index:3;flex:none;padding:20px 20px 14px;border-bottom:1px solid #e1e5ea;background:#fff}
  /* Subject + slider: outside the scrolling area. Subject wraps after 60% of the row; slider stays right. */
  .ps-msubbar{position:relative;z-index:2;flex:none;display:flex;align-items:flex-start;gap:16px;padding:14px 20px;border-bottom:1px solid #e1e5ea;background:#fff}
  .ps-msubbar .ps-mnav{margin-left:auto}
  .ps-mtitle{display:flex;justify-content:space-between;align-items:center;gap:12px}
  .ps-mtitlewrap{min-width:0}
  .ps-mcamp{font-size:12px;color:#656f85;margin-bottom:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ps-mtitle h3{margin:0;min-width:0;font-size:20px;font-weight:600;line-height:1.3;color:#2c3546;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ps-mtitle .who{color:#0a2ecc;text-decoration:none}
  .ps-mnav{display:flex;align-items:center;gap:4px;flex:none;font-size:13px;color:#656f85;white-space:nowrap}
  .ps-mnav button{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;padding:0;border:1px solid #e1e5ea;border-radius:4px;background:#fff;color:#0a2ecc;cursor:pointer}
  .ps-mnav button:hover:not(:disabled){background:#eef1fd}
  .ps-mnav button:disabled{color:#c9d0d9;cursor:default}
  .ps-mnav .pos{min-width:52px;text-align:center}
  .ps-mclose{flex:none;margin-left:8px;border:0;background:none;padding:0 2px;font-size:26px;line-height:1;color:#656f85;cursor:pointer}
  .ps-mclose:hover{color:#2c3546}
  .ps-mtools{display:flex;justify-content:space-between;align-items:center;gap:10px 16px;margin-top:12px;flex-wrap:wrap}
  .ps-mchips{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:12px;color:#656f85}
  .ps-mchips .kb{font-weight:600;color:#2c3546}
  .ps-mright{display:flex;align-items:center;gap:8px}
  .ps-ibtn{display:inline-flex;align-items:center;justify-content:center;width:34px;height:30px;box-sizing:border-box;padding:0;border:1px solid #b7c3f7;border-radius:4px;background:#fff;color:#0a2ecc;cursor:pointer;text-decoration:none}
  .ps-ibtn:hover:not(:disabled){background:#eef1fd}
  .ps-ibtn.on,.ps-ibtn.on:hover:not(:disabled){background:#0a2ecc;border-color:#0a2ecc;color:#fff;cursor:default}
  .ps-ibtn:disabled{color:#c9d0d9;border-color:#e1e5ea;cursor:not-allowed}
  .ps-igrp{display:inline-flex}
  .ps-igrp .ps-ibtn{border-radius:0}
  .ps-igrp .ps-ibtn:first-child{border-radius:4px 0 0 4px}
  .ps-igrp .ps-ibtn:last-child{border-radius:0 4px 4px 0;border-left:0}
  .ps-mb{flex:1;min-height:0;overflow:auto;padding:20px;background:#fff}
  .ps-mslide{will-change:transform,opacity}
  .ps-msubj{flex:0 1 auto;max-width:60%;min-width:0;will-change:transform,opacity}
  .ps-msub{font-size:14px;line-height:1.4;word-break:break-word}
  .ps-mpre{margin-top:2px;font-size:12px;color:#656f85;word-break:break-word}
  /* Inner border drawn as an outline so it never adds width; 10px breathing space around the email. */
  .ps-mframe{min-width:100%;width:max-content;box-sizing:border-box;padding:10px;outline:1px solid #e1e5ea;border-radius:6px;overflow:hidden}
  /* Tooltips for the popup's icon controls (shown below the control). */
  .ps-tip{position:relative}
  .ps-tip::after{content:attr(data-tip);position:absolute;top:calc(100% + 6px);left:50%;z-index:5;padding:5px 8px;border-radius:4px;background:#2c3546;color:#fff;font:400 12px/1.3 Figtree,system-ui,-apple-system,sans-serif;white-space:nowrap;opacity:0;pointer-events:none;transform:translate(-50%,-2px);transition:opacity .12s ease,transform .12s ease}
  .ps-tip:hover::after{opacity:1;transform:translate(-50%,0)}
  .ps-tip.tip-r::after{left:auto;right:0;transform:translateY(-2px)}
  .ps-tip.tip-r:hover::after{transform:translateY(0)}
  .ps-tipwrap{display:inline-flex}
  /* IO's stylesheet gives many elements "transition: .5s", which made layout changes (Desktop <-> Mobile)
     slide across the screen. ProofSet's elements opt out; its own deliberate transitions come back below. */
  #ps-overlay,#ps-overlay *,#ps-zoom,#ps-zoom *,#ps-page,#ps-page *,#ps-toast,#ps-toast *{transition:none}
  #ps-overlay .ps-card{transition:.5s}
  #ps-overlay .ps-tip::after,#ps-zoom .ps-tip::after,#ps-page .ps-tip::after{transition:opacity .12s ease,transform .12s ease}
  #ps-page .ps-copy{transition:background .15s ease,transform .08s ease}
  #ps-overlay .ps-audbtn .car{transition:transform .15s ease}
  /* Phone frame (Mobile view). */
  .ps-dev{position:relative;margin:0 auto;width:max-content}
  .ps-dev-status,.ps-dev-home{display:none}
  .ps-dev-screen{position:relative}
  .is-mobile .ps-mframe{outline:0;padding:4px 0 20px;background:none;min-width:0;width:auto;overflow:visible} /* room for the phone's shadow */
  .is-mobile .ps-dev{padding:12px;border-radius:60px;background:linear-gradient(145deg,#c9ccd2,#9ea2aa);box-shadow:inset 0 0 0 2px #d9dce1,inset 0 0 0 6px #8e929a,0 0 0 1px #8a8e96,0 14px 30px rgba(17,24,39,.18)}
  .is-mobile .ps-dev::before{content:"";position:absolute;right:-3px;top:190px;width:3px;height:96px;border-radius:0 3px 3px 0;background:#a6aab1}
  .is-mobile .ps-dev::after{content:"";position:absolute;left:-3px;top:150px;width:3px;height:140px;border-radius:3px 0 0 3px;background:linear-gradient(#a6aab1 0 38%,transparent 38% 52%,#a6aab1 52%)}
  .is-mobile .ps-dev-screen{border-radius:48px;box-shadow:0 0 0 2px #2c2f35;overflow:hidden;background:#fff}
  .is-mobile .ps-dev-status{display:flex;justify-content:space-between;align-items:center;height:50px;padding:0 26px 0 34px;box-sizing:border-box;background:#fff;color:#000;font:600 15px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text",Figtree,sans-serif}
  .ps-dev-island{position:absolute;top:11px;left:50%;transform:translateX(-50%);width:112px;height:32px;border-radius:20px;background:#000}
  .ps-dev-icons{display:inline-flex;align-items:center;gap:6px}.ps-dev-icons svg{fill:#000}
  .ps-batt{position:relative;display:inline-block;width:24px;height:11px;border:1.5px solid rgba(0,0,0,.4);border-radius:3.5px;box-sizing:border-box;margin-left:1px}
  .ps-batt::after{content:"";position:absolute;right:-4px;top:2.5px;width:2px;height:4px;border-radius:0 1px 1px 0;background:rgba(0,0,0,.4)}
  .ps-batt span{position:absolute;inset:1px;width:75%;border-radius:1.5px;background:#000}
  .is-mobile .ps-dev-home{display:block;position:absolute;bottom:8px;left:50%;transform:translateX(-50%);width:134px;height:5px;border-radius:3px;background:rgba(0,0,0,.82);pointer-events:none}
  .is-mobile .ps-dev iframe{display:block;margin:0}
  /* Mobile view: scrolling stays, scrollbars hidden. */
  #ps-zoom.is-mobile .ps-mb,#ps-page.is-mobile .ps-pframe,#ps-page.is-mobile .ps-pbody{scrollbar-width:none;-ms-overflow-style:none}
  #ps-zoom.is-mobile .ps-mb::-webkit-scrollbar,#ps-page.is-mobile .ps-pframe::-webkit-scrollbar,#ps-page.is-mobile .ps-pbody::-webkit-scrollbar{display:none;width:0;height:0}
  /* Proof page (new tab): proof on the left, customer + Send test on the right. */
  #ps-page{position:fixed;inset:0;z-index:2147483000;display:flex;flex-direction:column;background:#f7f8fa;font-family:Figtree,system-ui,-apple-system,sans-serif;color:#2c3546}
  .ps-ph{display:flex;align-items:center;gap:24px;padding:14px 28px;background:#fff;border-bottom:1px solid #e1e5ea;flex:none}
  .ps-ph .ps-logo{font-size:26px}
  .ps-pbrand{display:inline-flex;flex-direction:column;align-items:center;gap:1px;flex:none}
  .ps-pbrand .ps-by{justify-content:center}
  .ps-pver{font-size:9px;font-weight:600;letter-spacing:.8px;text-transform:uppercase;color:#656f85}
  .ps-ptitle{flex:1;min-width:0;padding-left:24px;border-left:1px solid #e1e5ea;font-size:1.6em;font-weight:600;line-height:1.25;overflow-wrap:anywhere}
  .ps-pacts{display:flex;align-items:center;gap:10px;flex:none}
  .ps-pacts .ps-b{height:36px;display:inline-flex;align-items:center;gap:6px;text-decoration:none;box-sizing:border-box}
  .ps-b .icon{flex:none}
  .ps-sharehd{display:flex;justify-content:space-between;align-items:flex-start;gap:8px}
  .ps-shareclose{border:0;background:none;padding:2px;margin:-4px -4px 0 0;color:#656f85;cursor:pointer;border-radius:4px;display:inline-flex}
  .ps-shareclose:hover{background:#f1f3f6;color:#2c3546}
  .ps-copy{display:inline-flex;align-items:center;gap:5px;transition:background .15s ease,transform .08s ease}
  .ps-copy:active{transform:scale(.96)}
  .ps-sharerow .ps-copy.done,.ps-sharerow .ps-copy.done:hover:not(:disabled){background:#047857;border-color:#047857;color:#fff}
  .ps-share{position:relative}
  .ps-sharepop{position:absolute;top:calc(100% + 8px);right:0;z-index:5;width:min(420px,calc(100vw - 32px));box-sizing:border-box;padding:14px;background:#fff;border:1px solid #e1e5ea;border-radius:6px;box-shadow:0 10px 30px rgba(0,0,0,.15);font-size:13px}
  .ps-sharepop[hidden]{display:none}
  .ps-sharet{font-size:15px;font-weight:600;margin-bottom:4px}
  .ps-sharen{color:#656f85;line-height:1.4;margin-bottom:10px}
  .ps-sharerow{display:flex;gap:8px}
  .ps-shareurl{flex:1;min-width:0;height:32px;border:1px solid #c9d0d9;border-radius:4px;padding:0 8px;font:12px/1 ui-monospace,Menlo,monospace;color:#2c3546;background:#f7f8fa}
  .ps-sharerow .ps-b{height:32px;font-size:13px}
  .ps-tip.show-tip::after{opacity:1;transform:translateY(0)}
  .ps-pfor{margin:0 0 4px;font-size:18px;font-weight:600;color:#2c3546}
  .ps-pfor a{color:#0a2ecc;text-decoration:none}.ps-pfor a:hover{text-decoration:underline}
  .ps-pmeta .ps-pnote{margin:8px 0 0}
  .ps-pbody{flex:1;min-height:0;display:flex;gap:24px;padding:24px 28px;overflow:auto;box-sizing:border-box}
  .ps-pbody > .ps-empty{flex:1;align-self:flex-start;background:#fff}
  .ps-pleft{flex:1;min-width:0;display:flex;flex-direction:column;gap:12px}
  .ps-pmeta{background:#fff;border:1px solid #e1e5ea;border-radius:6px;padding:14px 16px}
  .ps-prow{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-top:10px;flex-wrap:wrap}
  .ps-ptop{margin-top:0}.ps-ptop .ps-pfor{margin:0}
  .ps-psize{margin:4px 0 8px}
  .ps-pframe{background:#fff;border:1px solid #e1e5ea;border-radius:6px;padding:16px;overflow:auto}
  .ps-pframe iframe{display:block;margin:0 auto;border:0;background:#fff}
  .ps-pside{flex:0 0 380px;display:flex;flex-direction:column;gap:16px;align-self:flex-start;position:sticky;top:0}
  .ps-pcard{background:#fff;border:1px solid #e1e5ea;border-radius:6px;padding:14px 16px}
  .ps-pcust{font-size:16px;font-weight:600;margin-bottom:6px}.ps-pcust a{color:#0a2ecc;text-decoration:none}.ps-pcust a:hover{text-decoration:underline}
  .ps-pnote{font-size:12px;color:#656f85;line-height:1.45;margin-top:4px}
  .ps-pside .ps-tpanel{width:auto;box-shadow:none;border:1px solid #e1e5ea;border-radius:6px}
  .ps-pside .ps-tas{display:none} /* the customer is already named on the left */
  @media (max-width:960px){.ps-pbody{flex-direction:column}.ps-pside{flex:none;position:static;align-self:stretch}.ps-ph{padding:12px 16px;gap:12px}.ps-pbody{padding:16px}}
  /* Send test panel, under the popup's icons. */
  .ps-tback{position:fixed;inset:0;z-index:10;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(17,24,39,.35)}
  .ps-tback[hidden]{display:none}
  .ps-tpanel{width:min(440px,100%);box-sizing:border-box;padding:18px;background:#fff;border-radius:8px;box-shadow:0 10px 40px rgba(0,0,0,.3);font-family:Figtree,system-ui,-apple-system,sans-serif;font-size:13px;color:#2c3546}
  .ps-th{font-size:17px;font-weight:600;margin-bottom:4px}
  .ps-tas{color:#656f85;margin-bottom:10px;line-height:1.4}
  .ps-tlbl{display:block;font-size:12px;font-weight:600;margin-bottom:4px}.ps-tlbl span{font-weight:400;color:#656f85}
  .ps-tchips{display:flex;flex-wrap:wrap;gap:6px;min-height:36px;max-height:120px;overflow:auto;padding:5px;border:1px solid #c9d0d9;border-radius:4px;box-sizing:border-box;cursor:text}
  .ps-tchips:focus-within{border-color:#0a2ecc;box-shadow:0 0 0 2px #dae1fb}
  .ps-tchips input{flex:1 1 140px;min-width:120px;border:0;outline:0;font:inherit;padding:3px 2px;color:#2c3546;background:transparent}
  .ps-tchip{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:2px 4px 2px 8px;border:1px solid #b7c3f7;border-radius:4px;background:#eef1fd;color:#0a2ecc;font-size:12px}
  .ps-tchip span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ps-tchip button{border:0;background:none;padding:0 2px;color:inherit;font-size:14px;line-height:1;cursor:pointer}
  .ps-tchip.bad{border-color:#f5b5b5;background:#fee2e2;color:#b91c1c}
  .ps-tauth{display:flex;align-items:center;gap:6px;margin:10px 0 4px;cursor:pointer}
  .ps-tnote{font-size:11px;color:#8a93a5}
  .ps-tstatus{margin-top:8px;font-size:12px;line-height:1.4}.ps-tstatus:empty{display:none}
  .ps-tstatus.ok{color:#047857}.ps-tstatus.err{color:#b91c1c}.ps-tstatus.warn{color:#92400e}
  .ps-tstatus .ps-link{font-size:12px;margin-left:2px}
  .ps-tfoot{display:flex;justify-content:flex-end;gap:8px;margin-top:12px}
  .ps-tfoot .ps-b{height:32px;font-size:13px}
  .ps-tfoot .ps-b:disabled{opacity:.5;cursor:not-allowed}
  .ps-mb iframe{display:block;margin:0 auto;border:0;background:#fff}
  @media (max-width:768px){
    #ps-drawer{width:100vw;padding:16px}
    .ps-logo{font-size:26px}
    .ps-by{font-size:12px}
    .ps-top{align-items:center;flex-wrap:wrap;row-gap:10px}
    .ps-actions{margin-left:auto}
    .ps-bar{margin-top:14px}
    .ps-b{height:34px;padding:0 10px;font-size:13px}
    .ps-meta{font-size:14px}
    .ps-bar{align-items:flex-start}
    .ps-empty{padding:28px 16px}
    #ps-zoom{padding:8px}
  }
  #ps-toast{position:fixed;right:24px;bottom:24px;display:flex;align-items:center;gap:12px;max-width:min(560px,calc(100vw - 48px));box-sizing:border-box;padding:14px 16px 14px 18px;background:#fff;color:#2c3546;border-left:4px solid #1f8f4e;border-radius:4px;box-shadow:0 4px 16px rgba(44,53,70,.18);z-index:2147483002;font-family:Figtree,system-ui,-apple-system,sans-serif;font-size:15px;line-height:1.4;word-break:break-word;animation:ps-toast-in .2s ease-out}
  #ps-toast .ps-ticon{display:inline-flex;flex:none;color:#1f8f4e}
  #ps-toast .ps-tmsg{flex:1;min-width:0}
  #ps-toast .ps-tx{display:inline-flex;flex:none;border:0;background:none;padding:2px;margin-left:8px;color:#2c3546;cursor:pointer;border-radius:4px}
  #ps-toast .ps-tx:hover{background:#f1f3f6}
  #ps-toast.err{border-left-color:#d92d20}#ps-toast.err .ps-ticon{color:#d92d20}
  #ps-toast.info{border-left-color:#0a2ecc}#ps-toast.info .ps-ticon{color:#0a2ecc}
  @keyframes ps-toast-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
  `;

  function injectCss() {
    if (document.getElementById(`ps-css-${CHANNEL}`)) return;
    const s = document.createElement('style');
    s.id = `ps-css-${CHANNEL}`;
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  // IO-style toast (white card, coloured left edge and icon, close button), bottom right.
  function toast(msg, kind = 'ok') {
    injectCss();
    document.getElementById('ps-toast')?.remove();
    const t = document.createElement('div');
    t.id = 'ps-toast';
    t.className = kind;
    t.setAttribute('role', kind === 'err' ? 'alert' : 'status');
    const icon = kind === 'err' ? 'line-close-circle' : 'filled-check-circle';
    t.innerHTML = `<span class="ps-ticon">${ioIcon(icon, 22)}</span><span class="ps-tmsg"></span><button type="button" class="ps-tx" aria-label="Close">${ioIcon('line-close-netural', 20)}</button>`;
    t.querySelector('.ps-tmsg').textContent = msg;
    t.querySelector('.ps-tx').onclick = () => t.remove();
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 6000);
  }

  /* ---------------- send test form (popup dialog and proof page) ---------------- */

  // Profile the test is personalized as: the proof's customer, or none (IO's Anonymous) for the test profile
  // and for listed addresses that have no IO profile.
  const receiveAsFor = (r) => (r.user.dummy ? '' : r.user.insiderId || r.profileId || '');
  let testFormSeq = 0;
  // Builds the "Send a test email" form. getResult() returns the proof being sent; onSent(shownText) runs
  // after IO accepts the send; onCancel closes the dialog (omitted on the proof page).
  function createTestForm({ getResult, onSent, onCancel }) {
    const fid = `ps-tinput-${++testFormSeq}`;
    const el = document.createElement('div');
    el.className = 'ps-tpanel';
    el.innerHTML = `<div class="ps-th">Send a test email</div>
      <div class="ps-tas"></div>
      <label class="ps-tlbl" for="${fid}">Email addresses <span>(up to ${TEST_MAX})</span></label>
      <div class="ps-tchips"><input id="${fid}" class="ps-tinput" type="email" autocomplete="off" placeholder="Type an address and press Enter"></div>
      <label class="ps-tauth"><input type="checkbox" class="ps-tok"> Authorized to send to the added email addresses</label>
      <div class="ps-tnote">IO sends the campaign's saved design, as a test message.</div>
      <div class="ps-tstatus" role="status" aria-live="polite"></div>
      <div class="ps-tfoot">${onCancel ? '<button type="button" class="ps-b sec ps-tcancel">Cancel</button>' : ''}<button type="button" class="ps-b ps-tsend">Send test email</button></div>`;
    const q = (sel) => el.querySelector(sel);
    const tInput = q('.ps-tinput');
    let recipients = (lastTestRecipients || ioRememberedRecipients()).slice();
    let sending = false;
    const tStatus = (msg, kind) => { const st = q('.ps-tstatus'); st.className = 'ps-tstatus' + (kind ? ' ' + kind : ''); st.innerHTML = msg || ''; };
    function paintAs() {
      const r = getResult();
      if (!r) return;
      q('.ps-tas').innerHTML = receiveAsFor(r)
        ? `Personalized as <b>${esc(r.user.label)}</b> (this proof's customer).`
        : `<b>${esc(r.user.label)}</b> has no IO profile, so IO sends it without personalization (Anonymous).`;
    }
    function paintSendState() {
      const bad = recipients.some((em) => !EMAIL_RE.test(em));
      q('.ps-tsend').disabled = sending || !recipients.length || bad || !q('.ps-tok').checked || !!testSendBlockedReason();
      const st = q('.ps-tstatus');
      if (!sending && bad) tStatus('Remove or fix the addresses marked in red.', 'err');
      else if (st.dataset.fix) tStatus('');
      st.dataset.fix = bad ? '1' : '';
    }
    function paintChips() {
      q('.ps-tchips').querySelectorAll('.ps-tchip').forEach((c) => c.remove());
      recipients.forEach((em, i) => {
        const c = document.createElement('span');
        c.className = 'ps-tchip' + (EMAIL_RE.test(em) ? '' : ' bad');
        c.innerHTML = `<span>${esc(em)}</span><button type="button" aria-label="Remove ${esc(em)}">&times;</button>`;
        c.querySelector('button').onclick = () => { recipients.splice(i, 1); paintChips(); tInput.focus(); };
        q('.ps-tchips').insertBefore(c, tInput);
      });
      tInput.disabled = recipients.length >= TEST_MAX || sending;
      tInput.placeholder = recipients.length >= TEST_MAX ? `Maximum ${TEST_MAX} addresses` : recipients.length ? '' : 'Type an address and press Enter';
      paintSendState();
    }
    function addFromInput() {
      const parts = tInput.value.split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);
      tInput.value = '';
      parts.forEach((x) => { const em = x.toLowerCase(); if (recipients.length < TEST_MAX && !recipients.includes(em)) recipients.push(em); });
      paintChips();
    }
    // Fresh state each time the form is shown: IO asks for the authorization tick on every send.
    function reset() {
      const blocked = testSendBlockedReason();
      tStatus(blocked ? esc(blocked) : '', blocked ? 'err' : '');
      q('.ps-tok').checked = false;
      paintAs();
      paintChips();
    }
    async function doSend(saveFirst) {
      const blocked = testSendBlockedReason();
      if (blocked) { tStatus(esc(blocked), 'err'); return; }
      if (tInput.value.trim()) addFromInput();
      if (!recipients.length || recipients.some((em) => !EMAIL_RE.test(em)) || !q('.ps-tok').checked) { paintSendState(); return; }
      if (!saveFirst && designHasUnsavedChanges()) {
        tStatus('This design has unsaved changes, and IO sends the <b>saved</b> design. Save it first, then send. '
          + '<button type="button" class="ps-link ps-tsave">Save in IO and send</button>', 'warn');
        q('.ps-tsave').onclick = () => doSend(true);
        return;
      }
      const r = getResult();
      sending = true; paintChips();
      q('.ps-tsend').textContent = 'Sending…';
      if (q('.ps-tcancel')) q('.ps-tcancel').disabled = true;
      tStatus(saveFirst ? 'Saving the design in IO…' : ''); // the button already says "Sending…"
      try {
        if (saveFirst) await saveDesignInIO();
        tStatus('');
        await sendTestEmail(campaignInfo().id, recipients, receiveAsFor(r));
        lastTestRecipients = recipients.slice();
        const shown = recipients.length > 3 ? `${recipients.slice(0, 3).join(', ')} and ${recipients.length - 3} more` : recipients.join(', ');
        sending = false;
        tStatus('');
        toast(`Test email sent successfully on ${shown}`, 'ok');
        if (onSent) onSent(shown);
      } catch (e) {
        tStatus(esc(e.message), 'err');
      } finally {
        sending = false;
        q('.ps-tsend').textContent = 'Send test email';
        if (q('.ps-tcancel')) q('.ps-tcancel').disabled = false;
        q('.ps-tok').checked = false; // one tick per send, like IO
        paintChips();
      }
    }
    if (onCancel) q('.ps-tcancel').onclick = () => { if (!sending) onCancel(); };
    q('.ps-tok').onchange = paintSendState;
    q('.ps-tsend').onclick = () => doSend(false);
    tInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ',' || e.key === ';' || (e.key === 'Tab' && tInput.value.trim())) { e.preventDefault(); addFromInput(); }
      else if (e.key === 'Backspace' && !tInput.value && recipients.length) { recipients.pop(); paintChips(); }
    });
    tInput.addEventListener('paste', () => setTimeout(addFromInput, 0));
    tInput.addEventListener('blur', () => { if (tInput.value.trim()) addFromInput(); });
    q('.ps-tchips').addEventListener('mousedown', (e) => { if (e.target === q('.ps-tchips')) { e.preventDefault(); tInput.focus(); } });
    return { el, reset, paintAs, focus: () => tInput.focus(), isSending: () => sending };
  }

  /* ---------------- proof page (opened in a new tab) ---------------- */
  // "Open in new tab" opens the campaign's own IO Design address with the proof in the part after '#':
  //   /email/51/design?variation=102#proofset=1&p=<Profile ID or "test">&l=<masked email>&v=<variation>
  // Nothing is stored anywhere: the new tab loads the campaign (IO's own login applies), and ProofSet
  // renders that customer's proof again from the SAVED design, which is exactly what a test email sends.
  // The '#' part is never sent to any server. Without ProofSet installed the link is the normal Design step.
  const PAGE_KEY = 'proofset:proof-page';
  function campaignName() {
    try { const g = store() && store().getters; return String((g && g['NEWSLETTER_STORE/getNewsletterName']) || '').replace(/\s+/g, ' ').trim(); } catch (e) { return ''; }
  }
  function proofPageUrl(r) {
    if (!r || !r.user) return '';
    const pid = r.user.dummy ? 'test' : receiveAsFor(r);
    if (!pid) return ''; // a listed address with no IO profile: fall back to the static view
    const u = new URL(location.href);
    const hp = new URLSearchParams();
    hp.set('proofset', '1');
    hp.set('p', pid);
    hp.set('l', r.user.label || '');
    const g = store() && store().getters;
    const v = g && g['EMAIL_LOCALIZATION_STORE/getActiveVariationId'];
    if (v) hp.set('v', String(v));
    u.hash = hp.toString();
    return u.toString();
  }
  function readPageRequest() {
    const h = new URLSearchParams(location.hash.replace(/^#/, ''));
    if (h.get('proofset') === '1' && h.get('p')) {
      // path: the campaign page the link was for; null when opened on another page first (e.g. IO's login).
      const req = { p: h.get('p'), l: h.get('l') || '', v: h.get('v') || '', path: campaignInfo() ? location.pathname : null, at: Date.now() };
      // Kept in this tab only, so the request survives IO's login redirect (which can drop the '#' part).
      try { sessionStorage.setItem(PAGE_KEY, JSON.stringify(req)); } catch (e) { /* ignore */ }
      return req;
    }
    try {
      const saved = JSON.parse(sessionStorage.getItem(PAGE_KEY) || 'null');
      if (saved && (saved.path === location.pathname || saved.path === null) && Date.now() - saved.at < 15 * 60 * 1000) return saved;
    } catch (e) { /* ignore */ }
    return null;
  }
  const pageState = { req: null, el: null, started: 0, rendering: false, done: false };
  function closeProofPage() {
    pageState.el?.remove();
    pageState.el = null;
    pageState.done = true;
    try { sessionStorage.removeItem(PAGE_KEY); } catch (e) { /* ignore */ }
    if (/proofset=/.test(location.hash)) history.replaceState(history.state, '', location.pathname + location.search);
    unlockPage();
  }
  function proofPageShell() {
    injectCss();
    const el = document.createElement('div');
    el.id = 'ps-page';
    el.innerHTML = `<header class="ps-ph">
        <div class="ps-pbrand"><h2 class="ps-logo">ProofSet</h2><span class="ps-by">by ${PROOFLY_LOGO}</span><span class="ps-pver">v${VERSION}${IS_PROD ? '' : ' \u00b7 pre-prod'}</span></div>
        <div class="ps-ptitle"></div>
        <div class="ps-pacts">
          <div class="ps-share">
            <button type="button" class="ps-b sec ps-sharebtn" aria-haspopup="dialog" aria-expanded="false" hidden>${ioIcon('line-test-link', 18)}<span>Share</span></button>
            <div class="ps-sharepop" role="dialog" aria-label="Share this proof" hidden>
              <div class="ps-sharehd"><div class="ps-sharet">Share this proof</div><button type="button" class="ps-shareclose" aria-label="Close">${ioIcon('line-close-netural', 18)}</button></div>
              <div class="ps-sharen">For IO users only: the link opens for people with IO access to this panel and ProofSet installed.</div>
              <div class="ps-sharerow"><input class="ps-shareurl" readonly aria-label="Proof link"><button type="button" class="ps-b ps-copy">${ioIcon('line-copy', 16)}<span>Copy</span></button></div>
            </div>
          </div>
          <a class="ps-b sec ps-pback" href="${esc(location.pathname + location.search)}" target="_blank" rel="noopener">${ioIcon('line-export', 18)}<span>Visit campaign</span></a>
        </div>
      </header>
      <div class="ps-pbody"><div class="ps-empty ps-busy"><div class="ps-spin"></div><div class="ps-stage">Loading the proof…</div><div class="ps-fun">Waiting for the campaign's saved design to load in IO.</div></div></div>`;
    // Visit campaign: opens the campaign's Design step in a new tab; this proof page stays as it is.
    document.body.appendChild(el);
    lockPage();
    return el;
  }
  function pageError(msg) {
    if (!pageState.el) return;
    pageState.el.querySelector('.ps-pbody').innerHTML = `<div class="ps-empty">${esc(msg)}</div>`;
    pageState.done = true;
  }
  // Called from the page watcher on the Design step; waits until the editor has the design.
  async function maybeShowProofPage() {
    if (pageState.done || pageState.rendering) return;
    if (!pageState.req) { pageState.req = readPageRequest(); if (!pageState.req) { pageState.done = true; return; } }
    if (!pageState.el) { pageState.el = proofPageShell(); pageState.started = Date.now(); }
    if (!hasTemplate()) {
      if (Date.now() - pageState.started > 45000) pageError("The campaign's design didn't load, so ProofSet can't show this proof. Reload the page to try again.");
      else setTimeout(schedule, 1500); // check again even if the page is quiet
      return;
    }
    pageState.rendering = true;
    try { await renderProofPage(pageState.req); } catch (e) { pageError(e.message); }
    pageState.rendering = false;
    pageState.done = true;
  }
  // Share: a small popover with the link (rebuilt from the request, so it works after a login redirect too).
  function setupShare(el, req) {
    const btn = el.querySelector('.ps-sharebtn');
    const pop = el.querySelector('.ps-sharepop');
    const url = new URL(location.origin + location.pathname + location.search);
    const hp = new URLSearchParams({ proofset: '1', p: req.p, l: req.l || '' });
    if (req.v) hp.set('v', req.v);
    url.hash = hp.toString();
    el.querySelector('.ps-shareurl').value = url.toString();
    btn.hidden = false;
    const show = (on) => { pop.hidden = !on; btn.setAttribute('aria-expanded', String(on)); if (on) el.querySelector('.ps-shareurl').select(); };
    btn.onclick = () => show(pop.hidden);
    el.querySelector('.ps-shareclose').onclick = () => { show(false); btn.focus(); };
    el.addEventListener('mousedown', (e) => { if (!pop.hidden && !e.target.closest('.ps-share')) show(false); });
    el.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !pop.hidden) { show(false); btn.focus(); } });
    window.addEventListener('blur', () => { if (!pop.hidden && document.activeElement && document.activeElement.tagName === 'IFRAME') show(false); }); // click into the email
    const copyBtn = el.querySelector('.ps-copy');
    copyBtn.onclick = async () => {
      const inp = el.querySelector('.ps-shareurl');
      let ok = false;
      try { await navigator.clipboard.writeText(inp.value); ok = true; } catch (e) {
        try { inp.select(); ok = document.execCommand('copy'); } catch (e2) { ok = false; }
      }
      // Visible click feedback: the button itself turns into "Copied" with a check, then back to "Copy".
      copyBtn.dataset.tip = ok ? 'Link copied' : 'Press Ctrl / Cmd + C to copy';
      copyBtn.classList.add('ps-tip', 'tip-r', 'show-tip');
      if (ok) { copyBtn.classList.add('done'); copyBtn.innerHTML = `${ioIcon('line-check-netural', 16)}<span>Copied</span>`; }
      clearTimeout(copyBtn._t);
      copyBtn._t = setTimeout(() => {
        copyBtn.classList.remove('show-tip', 'done');
        copyBtn.innerHTML = `${ioIcon('line-copy', 16)}<span>Copy</span>`;
      }, 1800);
    };
  }
  async function renderProofPage(req) {
    const el = pageState.el;
    const user = req.p === 'test' ? TEST_USER : { insiderId: req.p, label: req.l || 'Customer' };
    const tpl = currentTemplate();
    const r = await renderForUser(tpl, user);
    if (r.error) throw new Error(`IO couldn't render this proof: ${r.error}`);
    const g = store() && store().getters;
    const activeV = String((g && g['EMAIL_LOCALIZATION_STORE/getActiveVariationId']) || '');
    const flags = flagsFor(r);
    const pid = receiveAsFor(r);
    const cname = campaignName();
    const title = el.querySelector('.ps-ptitle');
    title.textContent = cname || `Campaign ${campaignInfo().id}`;
    title.title = title.textContent;
    document.title = `Proof for ${user.label} - ${cname || 'ProofSet'}`;
    setupShare(el, req);
    el.querySelector('.ps-pbody').innerHTML = `
      <section class="ps-pleft">
        <div class="ps-pmeta">
          <div class="ps-prow ps-ptop"><h3 class="ps-pfor">Proof for ${pid ? `<a href="${profileUrl(pid)}" target="_blank" rel="noopener" title="Open customer profile in IO">${esc(user.label)}</a>` : `<span class="ps-tip" data-tip="Test InsiderOne Profile">${esc(user.label)}</span>`}</h3>
            <span class="ps-igrp" role="group" aria-label="Preview width"><button type="button" class="ps-ibtn ps-tip on" data-w="desktop" data-tip="Desktop view" aria-label="Desktop view">${ioIcon('line-desktop')}</button><button type="button" class="ps-ibtn ps-tip tip-r" data-w="mobile" data-tip="Mobile view (390 x 844)" aria-label="Mobile view">${ioIcon('line-architect-app-push')}</button></span></div>
          <div class="ps-mchips ps-psize"><span>Estimated size: <span class="kb">${kb(r.bytes || 0)} KB</span></span>${flags.map((f) => `<span class="ps-flag ${f.level}">${esc(f.text)}</span>`).join('')}</div>
          <div class="ps-msub"><b>Subject:</b> ${esc(r.subject || '(empty)')}</div>${r.preHeader ? `<div class="ps-mpre">${esc(r.preHeader)}</div>` : ''}
        </div>
        ${req.v && activeV && req.v !== activeV ? `<div class="ps-warn">This link was made for variation ${esc(req.v)}, but IO opened variation ${esc(activeV)}. The proof below is for variation ${esc(activeV)}.</div>` : ''}
        <div class="ps-pframe"><div class="ps-mframe">${phoneWrap('<iframe sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" title="Email proof"></iframe>')}</div></div>
      </section>
      <aside class="ps-pside"></aside>`;
    // The email: same safe display as the popup (no scripts, trackers neutralized).
    const ifr = el.querySelector('iframe');
    let mode = 'desktop';
    const builtW = desktopWidth(r.html);
    const natural = { w: builtW, h: 400 };
    const layout = () => {
      if (mode === 'mobile') {
        const top = el.querySelector('.ps-pframe').getBoundingClientRect().top;
        fitPhone(el.querySelector('.ps-dev'), ifr, window.innerHeight - top - 32 - 24 - 24);
      } else {
        unfitPhone(el.querySelector('.ps-dev'));
        ifr.style.width = natural.w + 'px';
        ifr.style.height = natural.h + 'px';
      }
    };
    window.addEventListener('resize', () => { if (mode === 'mobile') layout(); });
    layout();
    watchSize(ifr, (sz) => { if (mode === 'desktop' && sz.w > natural.w) natural.w = Math.min(sz.w, 1400); natural.h = sz.h; layout(); });
    ifr.srcdoc = withHiddenScrollbars(prepareForDisplay(r.html).html);
    const wBtns = [...el.querySelectorAll('[data-w]')];
    wBtns.forEach((b) => { b.onclick = () => { mode = b.dataset.w; if (mode === 'desktop') natural.w = builtW; el.classList.toggle('is-mobile', mode === 'mobile'); wBtns.forEach((x) => x.classList.toggle('on', x === b)); layout(); }; });
    // Send test, in the side panel.
    const form = createTestForm({ getResult: () => r });
    el.querySelector('.ps-pside').appendChild(form.el);
    form.reset();
  }

  /* ---------------- update notice ---------------- */

  // Checks this build's own install URL on GitHub (never IO) at most once every 6 hours, and only
  // when the ProofSet button is added on a Design page. If a newer version exists, a badge on the
  // button offers the update; after installing it in Tampermonkey, the badge asks to refresh.
  const UPD_CHECK_KEY = `proofset:update-check:v1:${CHANNEL}`; // v1: fresh keys for the public 1.0.0 numbering
  const UPD_PENDING_KEY = `proofset:update-pending:v1:${CHANNEL}`;
  const UPD_EVERY_MS = 30 * 60 * 1000; // GitHub only, 1 KB per check
  const cmpVer = (a, b) => {
    const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
    for (let i = 0; i < 3; i++) { const d = (x.at(i) || 0) - (y.at(i) || 0); if (d) return d > 0 ? 1 : -1; }
    return 0;
  };
  async function latestVersion(force = false) {
    const cached = readLS(UPD_CHECK_KEY);
    // A saved result older than the installed version is stale (written before the last update): ignore it.
    const fresh = cached && cached.latest && cmpVer(cached.latest, VERSION) >= 0 && Date.now() - cached.at < UPD_EVERY_MS;
    if (!force && fresh) return cached.latest;
    try {
      const res = await fetch(UPDATE_URL, { cache: 'no-store', headers: { Range: 'bytes=0-1023' } });
      if (!res.ok) return cached ? cached.latest : null;
      const m = (await res.text()).match(/@version\s+([0-9]+(?:\.[0-9]+){0,2})/);
      const latest = m ? m[1] : null;
      localStorage.setItem(UPD_CHECK_KEY, JSON.stringify({ at: Date.now(), latest }));
      return latest;
    } catch (e) {
      return cached ? cached.latest : null; // offline or blocked: stay quiet
    }
  }
  // Re-check when the user comes back to the IO tab (still at most once per UPD_EVERY_MS, GitHub only).
  let updWatching = false;
  function watchForUpdates() {
    if (updWatching) return;
    updWatching = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      const wrap = document.getElementById(`ps-cta-${CHANNEL}`);
      if (!wrap || wrap.querySelector('.ps-upd')) return;
      latestVersion().then((latest) => {
        if (latest && cmpVer(latest, VERSION) > 0 && wrap.isConnected) showUpdateBadge(wrap, latest);
      });
    });
  }
  function initUpdateNotice(wrap) {
    watchForUpdates();
    const pending = readLS(UPD_PENDING_KEY);
    if (pending && cmpVer(VERSION, pending.version) >= 0) {
      // The refresh after an update: confirm briefly, then clear.
      localStorage.removeItem(UPD_PENDING_KEY);
      const done = document.createElement('span');
      done.className = 'ps-upd is-done';
      done.textContent = `Updated to v${VERSION}`;
      (wrap.querySelector('.ps-btn') || wrap).appendChild(done);
      setTimeout(() => done.remove(), 6000);
      return;
    }
    latestVersion().then((latest) => {
      if (!latest || cmpVer(latest, VERSION) <= 0 || !wrap.isConnected) return;
      showUpdateBadge(wrap, latest);
    });
  }
  function showUpdateBadge(wrap, latest) {
    wrap.querySelector('.ps-upd')?.remove();
    const badge = document.createElement('span');
    badge.className = 'ps-upd';
    badge.setAttribute('role', 'button');
    badge.tabIndex = 0;
    const isPending = () => { const p = readLS(UPD_PENDING_KEY); return p && p.version === latest; };
    const paint = () => {
      badge.classList.toggle('is-refresh', !!isPending());
      badge.textContent = isPending() ? 'Refresh to finish' : `Update v${latest}`;
      badge.title = isPending() ? `Refresh the page to start using ProofSet v${latest}` : `ProofSet v${latest} is available (you have v${VERSION})`;
    };
    paint();
    const closePop = () => wrap.querySelector('.ps-pop')?.remove();
    const openPop = () => {
      closePop();
      const pop = document.createElement('div');
      pop.className = 'ps-pop';
      pop.setAttribute('role', 'dialog');
      if (!isPending()) {
        pop.innerHTML = `<h4>Update available: v${esc(latest)}</h4>
          <p>You have v${esc(VERSION)}. Tampermonkey opens in a new tab; click <b>Update</b> there, then come back here.</p>
          <div class="row"><button type="button" class="ps-b sec" data-a="later">Later</button><button type="button" class="ps-b" data-a="update">Update</button></div>`;
      } else {
        pop.innerHTML = `<h4>Refresh to finish the update</h4>
          <p>Once v${esc(latest)} is installed in Tampermonkey, refresh this page to start using it. Save your design first: refreshing reloads the IO editor.</p>
          <div class="row"><button type="button" class="ps-b sec" data-a="later">Later</button><button type="button" class="ps-b" data-a="refresh">Refresh page</button></div>`;
      }
      pop.addEventListener('click', (e) => {
        e.stopPropagation();
        const a = e.target.closest('button') && e.target.closest('button').dataset.a;
        if (a === 'later') closePop();
        if (a === 'update') {
          localStorage.setItem(UPD_PENDING_KEY, JSON.stringify({ version: latest, at: Date.now() }));
          window.open(UPDATE_URL, '_blank', 'noopener');
          paint();
          openPop(); // switch straight to the refresh step
        }
        if (a === 'refresh') location.reload();
      });
      wrap.appendChild(pop);
      // Open above the button when there is room (IO's footer sits at the bottom), else below.
      if (pop.getBoundingClientRect().top < 8) pop.classList.add('below');
      const r = pop.getBoundingClientRect();
      if (r.left < 8) pop.style.right = `${r.left - 8}px`;
    };
    badge.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); wrap.querySelector('.ps-pop') ? closePop() : openPop(); });
    badge.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); badge.click(); } });
    document.addEventListener('click', (e) => { if (!wrap.contains(e.target)) closePop(); });
    // Back from the Tampermonkey tab: show the refresh step.
    let autoOpened = false;
    window.addEventListener('focus', () => {
      if (!isPending() || !wrap.isConnected) return;
      paint();
      if (!autoOpened && !wrap.querySelector('.ps-pop')) { autoOpened = true; openPop(); }
    });
    (wrap.querySelector('.ps-btn') || wrap).appendChild(badge);
  }

  function injectButton() {
    const ci = campaignInfo();
    const ctaId = `ps-cta-${CHANNEL}`;
    if (!ci || ci.step !== 'design') { document.getElementById(ctaId)?.remove(); return; }
    if (document.getElementById(ctaId)) { paintCtaState(); return; }
    const anchor = document.getElementById('preview-and-test-message-footer-button')
      || [...document.querySelectorAll('button')].find((b) => /Preview and Test Message/i.test(b.textContent || ''));
    if (!anchor) return;
    // The footer bar is a flex row of button wrappers. Insert our own wrapper as a sibling,
    // directly before the "Preview and Test Message" wrapper (so it sits after Proofly's CTA).
    // Climb to the wrapper that sits directly in the footer bar (the level where sibling
    // wrappers hold the other footer buttons, e.g. Proofly and "Save and Continue").
    let slot = anchor;
    const hasSiblingButtons = (el) => [...el.parentElement.children].some((c) => c !== el && !c.classList.contains('ps-cta') && c.querySelector('button'));
    while (slot.parentElement && slot.parentElement !== document.body && !hasSiblingButtons(slot)) slot = slot.parentElement;
    if (!slot.parentElement || slot.parentElement === document.body) return;
    injectCss();
    const wrap = document.createElement('div');
    wrap.id = ctaId;
    wrap.className = 'ps-cta';
    const btn = document.createElement('button');
    btn.id = `ps-btn-${CHANNEL}`;
    btn.className = IS_PROD ? 'ps-btn' : 'ps-btn is-pre';
    btn.type = 'button';
    btn.title = "Preview this email for customers in this campaign's audience" + (IS_PROD ? '' : ' (pre-prod build)');
    btn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"></rect><rect x="14" y="3" width="7" height="7" rx="1"></rect><rect x="3" y="14" width="7" height="7" rx="1"></rect><rect x="14" y="14" width="7" height="7" rx="1"></rect></svg><span>ProofSet</span>' + (IS_PROD ? '' : '<span class="ps-pre">PRE</span>');
    btn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (!btn.disabled) openDrawer(); });
    wrap.appendChild(btn);
    slot.parentElement.insertBefore(wrap, slot);
    initUpdateNotice(wrap);
    paintCtaState();
  }

  // While ProofSet is open the page behind it does not scroll; the original overflow is put back on close.
  function lockScroll(el) {
    if (!el || el.dataset.psLock) return;
    el.dataset.psLock = el.style.overflow || ' ';
    el.style.overflow = 'hidden';
  }
  function unlockScroll(el) {
    if (!el || !el.dataset.psLock) return;
    el.style.overflow = el.dataset.psLock.trim();
    delete el.dataset.psLock;
  }
  const lockPage = () => { lockScroll(document.documentElement); lockScroll(document.body); };
  const unlockPage = () => { unlockScroll(document.documentElement); unlockScroll(document.body); };

  function openDrawer() {
    const ci = campaignInfo();
    if (!ci) return;
    injectCss();
    document.getElementById('ps-overlay')?.remove();

    const ov = document.createElement('div');
    ov.id = 'ps-overlay';
    ov.innerHTML = `
      <div id="ps-drawer">
        <div class="ps-top">
          <div class="ps-brand">
            <h2 class="ps-logo">ProofSet<sup class="ps-vtag" title="Click to check for updates">v${VERSION}${IS_PROD ? '' : ' \u00b7 pre-prod'}</sup></h2>
            <div class="ps-brand-sub"><span class="ps-by">by ${PROOFLY_LOGO}</span></div>
          </div>
          <div class="ps-actions">
            <button class="ps-link" id="ps-aud-reset" hidden>Reset audience</button>
            <div class="ps-audpick">
              <button type="button" class="ps-audbtn" id="ps-aud-toggle" aria-haspopup="listbox" aria-expanded="false"><span class="lbl">Change audience</span><span class="car" aria-hidden="true"></span></button>
              <div class="ps-aud" id="ps-aud" hidden>
                <div class="ps-combo">
                  <input id="ps-aud-link" role="combobox" aria-expanded="false" aria-controls="ps-aud-list" aria-autocomplete="list" autocomplete="off"
                    placeholder="Search segments by name or ID" aria-label="Search segments">
                  <div class="ps-aud-list" id="ps-aud-list" role="listbox" hidden></div>
                </div>
                <div class="ps-aud-hint">You can also paste a segment link and press Enter.</div>
                <button type="button" id="ps-aud-set" hidden>Use segment</button>
              </div>
            </div>
            <button class="ps-b" id="ps-refresh">Refresh Proofs</button>
            <button class="ps-x" id="ps-close" title="Close">&times;</button>
          </div>
        </div>
        <div class="ps-bar">
          <div class="ps-meta" id="ps-meta"></div>
          <div class="ps-sort" id="ps-sort" hidden>
            <span class="ps-seg" role="group" aria-label="Proof view"><button type="button" data-m="all">All proofs</button><button type="button" data-m="group">Group by design</button></span>
          </div>
        </div>
        <div class="ps-dchips" id="ps-dchips" hidden></div>
        <div id="ps-body"></div>
      </div>`;
    document.body.appendChild(ov);
    lockPage();

    const $ = (id) => ov.querySelector('#' + id);

    // Click the version to check for an update right now (ignores the 6-hour wait).
    const vtag = ov.querySelector('.ps-vtag');
    const vtagText = vtag.textContent;
    vtag.onclick = async () => {
      vtag.textContent = 'checking…';
      const latest = await latestVersion(true);
      const newer = latest && cmpVer(latest, VERSION) > 0;
      vtag.textContent = !latest ? 'check failed' : newer ? `v${latest} available` : 'up to date';
      const cta = document.getElementById(`ps-cta-${CHANNEL}`);
      if (newer && cta) showUpdateBadge(cta, latest);
      setTimeout(() => { vtag.textContent = vtagText; }, 4000);
    };
    const close = () => { ov.remove(); unlockPage(); revokeProofUrls(); };
    $('ps-close').onclick = close;
    ov.addEventListener('click', (e) => { if (e.target === ov) close(); });

    const state = { aud: getAudience(ci.id) };

    // Segment picker: a small dropdown that opens under "Select / Change audience".
    const showAudEdit = (show) => {
      $('ps-aud').hidden = !show;
      $('ps-aud-toggle').setAttribute('aria-expanded', String(show));
      $('ps-aud-toggle').classList.toggle('open', show);
      if (!show) { closeList(); $('ps-aud-link').value = ''; }
      else setTimeout(() => $('ps-aud-link').focus(), 0);
    };
    const AUD_LABEL_MAX = 28; // characters shown for a chosen segment's name; the full name is in the tooltip
    const trunc = (t, n) => (String(t).length > n ? String(t).slice(0, n - 1).trimEnd() + '…' : String(t));
    const paintAudience = () => {
      // Shown whenever a segment was chosen by hand (and it isn't the campaign's own). Reset goes back
      // to the campaign's audience, or, when the campaign has none ProofSet can use, to the test proof.
      const camp = getCampaignAudience(ci.id);
      const manual = !!(state.aud && state.aud.source === 'manual' && !(camp && sameAud(camp, state.aud)));
      const t = $('ps-aud-toggle');
      t.querySelector('.lbl').textContent = manual ? trunc(state.aud.name, AUD_LABEL_MAX) : state.aud ? 'Change audience' : 'Select audience';
      t.title = manual
        ? `Audience: ${audDesc(state.aud)}. Click to change.`
        : state.aud
          ? `Campaign audience: ${audDesc(state.aud)}. Click to pick a different segment.`
          : 'Pick a segment to preview this email for its customers.';
      const r = $('ps-aud-reset');
      r.hidden = !manual;
      if (!r.hidden) {
        r.title = camp
          ? `Back to the campaign's audience: ${audDesc(camp)}`
          : "Remove the chosen segment. This campaign has no segment ProofSet can use, so a test proof is shown.";
      }
    };
    paintAudience();
    $('ps-aud-toggle').onclick = () => showAudEdit($('ps-aud').hidden);
    $('ps-aud-reset').onclick = () => run(async () => {
      clearOverrideAudience(ci.id);
      state.aud = getCampaignAudience(ci.id);
      paintAudience();
      showAudEdit(false);
      if (!state.aud) return renderTestProof(NO_AUD_MSG); // campaign has no usable audience
      const v = firstBatchView(ci.id, state.aud);
      if (v) await renderProofs(v);
      else await pickAndRender();
    });

    /* Loading state with rotating messages, so the user always knows work is happening. */
    const FUN = [
      'Rounding up some lucky subscribers…',
      'Asking IO very politely to render each proof…',
      'Resolving Liquid, one drop at a time…',
      'Checking which bouquet each person gets…',
      'Polishing pixels and counting kilobytes…',
      'Bribing the render queue with coffee…',
      'Almost there, the proofs are putting on their shoes…',
    ];
    let funTimer = null;
    const stopLoading = () => { clearInterval(funTimer); funTimer = null; };
    const setBusy = (busy) => {
      ['ps-refresh', 'ps-aud-set', 'ps-aud-reset', 'ps-aud-toggle'].forEach((id) => { $(id).disabled = busy; });
      $('ps-aud-link').disabled = busy;
    };
    function showLoading(stage) {
      stopLoading();
      let i = Math.floor(Math.random() * FUN.length);
      $('ps-body').innerHTML = `<div class="ps-empty ps-busy"><div class="ps-spin"></div>
        <div class="ps-stage">${esc(stage)}</div><div class="ps-fun">${esc(FUN[i])}</div></div>`;
      funTimer = setInterval(() => {
        const el = ov.querySelector('.ps-fun');
        if (!el) return stopLoading();
        i = (i + 1) % FUN.length;
        el.textContent = FUN[i];
      }, 2200);
    }
    const setStage = (stage) => { const el = ov.querySelector('.ps-stage'); if (el) el.textContent = stage; };

    /* One flow for both "Use segment" and "Refresh Proofs": pick users, then render. */
    async function pickAndRender() {
      showLoading(state.aud.type === 'emails' ? 'Reading the email addresses from the Recipients rule…' : `Gathering customers from "${state.aud.name}"…`);
      let picked;
      try { picked = await pickRandomUsers(ci.id, state.aud); } catch (e) {
        if (!e.code) throw e;
        return renderTestProof(esc(e.message) + (e.code === 'stale' ? '' : ' Please choose a valid segment with <b>Change audience</b> above.'));
      }
      await renderProofs(picked);
    }

    // One proof for the test profile, under a warning, instead of a blank drawer.
    async function renderTestProof(warnHtml) {
      await renderProofs({ users: [TEST_USER], more: false, total: 1, test: true, warn: warnHtml });
    }

    async function run(task) {
      setBusy(true);
      try { await task(); } catch (e) {
        stopLoading();
        $('ps-meta').textContent = '';
        $('ps-body').innerHTML = `<div class="ps-empty">${esc(e.message)}</div>`;
      } finally { setBusy(false); }
    }

    // Searchable segment picker. Both segment lists are loaded once, when the field is first used
    // (2 list requests, kept for 10 minutes), and searched locally while typing. A pasted
    // /static-segments/ID or /dynamic-segments/ID link still works.
    const pick = { all: null, at: 0, loading: null, shown: [], hi: -1, chosen: null };
    const isLink = (v) => /\/(dynamic|static)-segments\/\d+/.test(v);
    async function loadSegments() {
      if (pick.all && Date.now() - pick.at < 10 * 60 * 1000) return pick.all;
      if (!pick.loading) {
        pick.loading = Promise.all([staticSegmentList(), dynamicSegmentList()]).then(([st, dy]) => {
          pick.all = [...st.map((x) => ({ ...x, type: 'static' })), ...dy.map((x) => ({ ...x, type: 'dynamic' }))]
            .sort((a, b) => String(a.name).localeCompare(String(b.name)));
          pick.at = Date.now();
          return pick.all;
        }).finally(() => { pick.loading = null; });
      }
      return pick.loading;
    }
    const listEl = () => $('ps-aud-list');
    function closeList() { listEl().hidden = true; $('ps-aud-link').setAttribute('aria-expanded', 'false'); pick.hi = -1; }
    function paintList() {
      const el = listEl();
      if (!pick.shown.length) {
        el.innerHTML = `<div class="ps-opt-empty">${pick.all ? 'No segment matches.' : 'Loading segments…'}</div>`;
      } else {
        el.innerHTML = pick.shown.map((sg, i) => {
          const cur = state.aud && sameAud(sg, state.aud);
          return `<div class="ps-opt${i === pick.hi ? ' hi' : ''}" role="option" id="ps-opt-${i}" data-i="${i}" aria-selected="${i === pick.hi}">
            <span class="nm">${esc(sg.name)}</span><span class="ty">${sg.type === 'static' ? 'Static' : 'Dynamic'} #${esc(sg.id)}</span>${cur ? '<span class="cur">Current</span>' : ''}</div>`;
        }).join('');
        const hi = el.querySelector('.ps-opt.hi');
        if (hi) hi.scrollIntoView({ block: 'nearest' });
      }
      el.hidden = false;
      $('ps-aud-link').setAttribute('aria-expanded', 'true');
      $('ps-aud-link').setAttribute('aria-activedescendant', pick.hi >= 0 ? `ps-opt-${pick.hi}` : '');
    }
    async function filterList() {
      const q = $('ps-aud-link').value.trim().toLowerCase();
      pick.chosen = null;
      if (isLink(q)) { closeList(); return; } // a pasted link is used as is
      paintList();
      const all = await loadSegments().catch(() => []);
      if (q !== $('ps-aud-link').value.trim().toLowerCase()) return; // typed on meanwhile
      pick.shown = all.filter((sg) => !q || String(sg.name).toLowerCase().includes(q) || String(sg.id) === q).slice(0, 50);
      pick.hi = pick.shown.length ? 0 : -1;
      if (document.activeElement === $('ps-aud-link')) paintList();
    }
    function choose(i) {
      const sg = pick.shown[i];
      if (!sg) return;
      pick.chosen = sg;
      $('ps-aud-link').value = sg.name;
      closeList();
      $('ps-aud-set').click();
    }
    const inp = $('ps-aud-link');
    inp.addEventListener('focus', filterList);
    inp.addEventListener('input', filterList);
    inp.addEventListener('keydown', (e) => {
      const open = !listEl().hidden && pick.shown.length;
      if (e.key === 'ArrowDown' && open) { e.preventDefault(); pick.hi = Math.min(pick.shown.length - 1, pick.hi + 1); paintList(); }
      else if (e.key === 'ArrowUp' && open) { e.preventDefault(); pick.hi = Math.max(0, pick.hi - 1); paintList(); }
      else if (e.key === 'Enter') { e.preventDefault(); if (open && pick.hi >= 0 && !isLink(inp.value)) choose(pick.hi); else $('ps-aud-set').click(); }
      else if (e.key === 'Escape') { e.stopPropagation(); showAudEdit(false); $('ps-aud-toggle').focus(); }
    });
    listEl().addEventListener('mousedown', (e) => {
      const o = e.target.closest('.ps-opt');
      if (!o) return;
      e.preventDefault(); // keep focus in the field
      choose(Number(o.dataset.i));
    });
    ov.addEventListener('mousedown', (e) => { if (!$('ps-aud').hidden && !e.target.closest('.ps-audpick')) showAudEdit(false); });

    $('ps-aud-set').onclick = () => run(async () => {
      const link = $('ps-aud-link').value.trim();
      let chosen = pick.chosen ? { ...pick.chosen, source: 'manual' } : null;
      if (!chosen && !isLink(link)) {
        // Typed a name without picking: take it if exactly one segment matches.
        const all = await loadSegments().catch(() => []);
        const q = link.toLowerCase();
        const hits = q ? all.filter((sg) => String(sg.name).toLowerCase() === q || String(sg.id) === q) : [];
        if (hits.length === 1) chosen = { ...hits[0], source: 'manual' };
        else throw new Error(link ? `Pick a segment from the list (${hits.length ? 'more than one' : 'none'} matches "${link}").` : 'Search for a segment or paste a segment link first.');
      }
      showLoading('Looking up the segment…');
      if (!chosen && pick.all) { // link pasted after the lists were loaded: no need to ask IO again
        const m = link.match(/\/(dynamic|static)-segments\/(\d+)/);
        const hit = pick.all.find((sg) => sg.type === m[1] && Number(sg.id) === Number(m[2]));
        if (hit) chosen = { ...hit, source: 'manual' };
      }
      if (!chosen) chosen = await audienceFromLink(link);
      pick.chosen = null;
      closeList();
      const camp = getCampaignAudience(ci.id);
      if (sameAud(chosen, camp)) { clearOverrideAudience(ci.id); state.aud = camp; } // picked the campaign's own segment
      else { setOverrideAudience(ci.id, chosen); state.aud = getOverrideAudience(ci.id); }
      paintAudience();
      $('ps-aud-link').value = '';
      showAudEdit(false);
      await pickAndRender(); // submitting a segment always starts rendering, no extra click
    });

    $('ps-refresh').onclick = () => run(async () => {
      if (!state.aud) { state.aud = getAudience(ci.id); paintAudience(); } // may have been saved since the drawer opened
      if (!state.aud) return renderTestProof(NO_AUD_MSG);
      await pickAndRender();
    });

    const NO_AUD_MSG = "ProofSet couldn't find this campaign's audience yet. Use <b>Select audience</b> above to pick a segment, "
      + 'or open the <b>Recipients</b> step once and ProofSet picks up the campaign\'s segment by itself.';

    async function renderProofs(view, opts = {}) {
      const users = view.users;
      const drawer = $('ps-drawer');
      let tpl;
      try { tpl = currentTemplate(); } catch (e) { $('ps-body').innerHTML = `<div class="ps-empty">${esc(e.message)}</div>`; return; }

      stopLoading();
      $('ps-sort').hidden = true;
      if (!opts.append) $('ps-dchips').hidden = true;
      let done = 0;
      const progress = () => {
        $('ps-meta').innerHTML = `<span class="ps-spin sm"></span> Rendering proofs: <b>${done} of ${users.length}</b> ready. ${esc(FUN[done % FUN.length])}`;
      };
      progress();
      // Load more keeps the grid and the proofs already on screen (and the scroll position) and only
      // adds cards for the new customers below them.
      let grid = opts.append ? $('ps-body').querySelector('.ps-grid') : null;
      const existing = new Map();
      if (grid) {
        [...grid.children].forEach((c) => { if (c._psUser) existing.set(userKey(c._psUser), c); });
        $('ps-body').querySelectorAll('.ps-more').forEach((m) => m.remove());
      } else {
        grid = document.createElement('div');
        grid.className = 'ps-grid';
        $('ps-body').innerHTML = view.warn ? `<div class="ps-warn" role="alert">${view.warn}</div>` : '';
        $('ps-body').appendChild(grid);
      }

      const added = [];
      const cards = users.map((u) => {
        const had = existing.get(userKey(u));
        if (had) return had;
        const c = document.createElement('div');
        c.className = 'ps-card' + (opts.append ? ' ps-new' : '');
        c._psUser = u;
        const who = u.dummy
          ? `<span class="em dummy ps-tip" data-tip="Test InsiderOne Profile" aria-label="${esc(u.label)}, Test InsiderOne Profile">${esc(u.label)}</span>`
          : u.byEmail
            ? `<a class="em" target="_blank" rel="noopener">${esc(u.label)}</a>` // linked once IO returns the Profile ID
            : `<a class="em" href="${profileUrl(u.insiderId)}" target="_blank" rel="noopener" title="Open customer profile in IO">${esc(u.label)}</a>`;
        c.innerHTML = `<div class="ps-ch">${who}<span class="sz">…</span></div><span class="ps-ver"></span>
          <div class="ps-flags"></div><div class="ps-dnote"></div>
          <div class="ps-sub"><b>Subject:</b> <span class="sj">…</span></div>
          <div class="ps-frame"><div class="ps-load">Rendering…</div></div>`;
        grid.appendChild(c);
        added.push(c);
        return c;
      });
      done = cards.length - added.length;
      progress();
      if (added.length && opts.append) {
        // Bring the first new card into view gently; the proofs above stay where they are.
        const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const top = added[0].getBoundingClientRect().top - drawer.getBoundingClientRect().top + drawer.scrollTop - 24;
        if (top > drawer.scrollTop) drawer.scrollTo({ top, behavior: reduce ? 'auto' : 'smooth' });
      }

      const results = await pool(users, CFG.concurrency, async (u, i) => {
        if (!added.includes(cards[i]) && cards[i]._psResult) return cards[i]._psResult; // already on screen
        const r = await renderForUser(tpl, u);
        fillCard(cards[i], r);
        done++;
        progress();
        return r;
      });

      // Designs: customers who SEE the same email (ignoring tracking codes) share a letter.
      // Letters go by group size (A = most proofs) and stay put when more proofs are loaded:
      // designs seen before keep their letter, new ones get the next letters.
      const parts = results.map((r) => (r.html ? designParts(r.html) : null));
      const sigs = parts.map((p) => (p ? JSON.stringify([p.text, p.imgs]) : ''));
      const groupSize = {};
      const firstAt = {};
      const emailSets = {}; // the email addresses each proof shows, per design
      sigs.forEach((sg, i) => {
        if (!sg) return;
        groupSize[sg] = (groupSize[sg] || 0) + 1;
        if (!(sg in firstAt)) firstAt[sg] = i;
        (emailSets[sg] = emailSets[sg] || new Set()).add(JSON.stringify(parts[i].emails || []));
      });
      const letters = grid._psLetters || (grid._psLetters = new Map());
      Object.keys(groupSize)
        .filter((sg) => !letters.has(sg))
        .sort((a, b) => groupSize[b] - groupSize[a] || firstAt[a] - firstAt[b])
        .forEach((sg) => letters.set(sg, letters.size));
      const designs = Object.keys(groupSize)
        .map((sg) => ({ sg, idx: letters.get(sg), n: groupSize[sg], parts: parts[firstAt[sg]] }))
        .sort((a, b) => a.idx - b.idx);
      designs.forEach((d) => { d.letter = designLetter(d.idx); d.color = DESIGN_COLORS[d.idx % DESIGN_COLORS.length]; });
      const proofsWord = (n) => (n === 1 ? '1 proof' : `${n} proofs`);
      // Tooltip for a design: its count, then how it compares with Design A (the reference: the design
      // most proofs had when ProofSet first grouped them), and whether only the email address changes
      // between its own proofs. Images count as different only when they look different (checked below).
      const refD = designs.find((d) => d.idx === 0);
      const imgListDiffers = (a, b) => a.length !== b.length || a.some((u, k) => u !== b[k]);
      designs.forEach((d) => {
        d.emailOnly = d.n > 1 && emailSets[d.sg].size > 1;
        d.textDiff = !!refD && d !== refD && d.parts.text !== refD.parts.text;
        d.imgDiff = !!refD && d !== refD && imgListDiffers(d.parts.imgs, refD.parts.imgs);
      });
      const designTip = (d) => {
        const lines = [`Design ${d.letter} · ${d.n} of ${rendered} proofs`];
        if (refD && d !== refD) {
          lines.push(d.textDiff && d.imgDiff ? `Some text and images differ from Design ${refD.letter}.`
            : d.textDiff ? `Some text differs from Design ${refD.letter}.`
              : d.imgDiff ? `Some images differ from Design ${refD.letter}.`
                : `Looks the same as Design ${refD.letter}; only an image file name differs.`);
        }
        if (d.n > 1) lines.push(d.emailOnly ? `Same text and images across these ${d.n} proofs; only the email address changes.` : `Same text and images across these ${d.n} proofs.`);
        return lines.join('\n');
      };
      const paintTips = () => document.querySelectorAll('[data-dl]').forEach((el) => {
        const d = designs.find((x) => x.letter === el.dataset.dl);
        if (d) el.title = designTip(d);
      });
      // Image files that differ from Design A by name may still show the same picture: check, then reword.
      if (refD) {
        designs.filter((d) => d.imgDiff && d.parts.imgs.length === refD.parts.imgs.length).forEach((d) => {
          const pairs = d.parts.imgs.map((u, k) => [u, refD.parts.imgs[k]]).filter(([a, b]) => a !== b);
          Promise.all(pairs.map(([a, b]) => imagesLookSame(a, b))).then((same) => {
            if (same.every(Boolean)) { d.imgDiff = false; paintTips(); }
          });
        });
      }
      const bySig = new Map(designs.map((d) => [d.sg, d]));
      const rendered = sigs.filter(Boolean).length;
      const shared = designs.filter((d) => d.n > 1);
      const solo = designs.filter((d) => d.n === 1);
      // Filter value: a design letter, or SOLO for every design with a single proof.
      const SOLO = '~solo';
      const inFilter = (d, f) => !f || (!!d && (f === SOLO ? d.n === 1 : d.letter === f));
      results.forEach((r, i) => {
        paintFlags(cards[i], flagsFor(r));
        const d = bySig.get(sigs[i]);
        cards[i]._psDesign = d ? d.letter : '';
        const ver = cards[i].querySelector('.ps-ver');
        const note = cards[i].querySelector('.ps-dnote');
        if (d && !view.test) {
          cards[i].style.setProperty('--dc', d.color);
          ver.innerHTML = `<span class="ps-dz${d.n === 1 ? ' solo' : ''}" style="--dc:${d.color}" data-dl="${d.letter}" title="${esc(designTip(d))}" aria-label="Design ${d.letter}, ${proofsWord(d.n)}"><i aria-hidden="true">${d.letter}</i>${proofsWord(d.n)}</span>`;
          note.textContent = ''; // how the design differs lives only in the badge tooltip
        } else { ver.innerHTML = ''; note.textContent = ''; }
        if (!cards[i]._psHover) {
          cards[i]._psHover = true;
          cards[i].addEventListener('mouseenter', () => highlight(cards[i]._psDesign));
          cards[i].addEventListener('mouseleave', () => highlight(''));
        }
      });

      // Hovering a card or a chip lights up every proof with the same design and dims the rest.
      function highlight(letter) {
        [...grid.querySelectorAll('.ps-card')].forEach((c) => {
          const on = !!letter && c._psDesign === letter;
          c.classList.toggle('ps-hl', on);
          c.classList.toggle('ps-dim', !!letter && !on);
        });
      }

      // View: "All proofs" (default, every proof in its original order) or "Group by design"
      // (one section per design, most proofs first; extra proofs stack behind a "+N more" tile).
      // Design chips filter to one design. A segmented control: clicking the active option does nothing.
      const items = cards.map((card, i) => ({ card, i, d: bySig.get(sigs[i]) || null }));
      const open = grid._psOpen || (grid._psOpen = new Set());
      const applyView = () => {
        const mode = grid._psView || 'all';
        const filter = grid._psFilter || '';
        grid.querySelectorAll('.ps-ghead,.ps-gmore').forEach((n) => n.remove());
        items.forEach((it) => it.card.classList.toggle('ps-off', !inFilter(it.d, filter)));
        items.forEach((it) => it.card.classList.remove('ps-stk'));
        if (mode !== 'group') {
          items.slice().sort((a, b) => a.i - b.i).forEach((it) => grid.appendChild(it.card));
          return;
        }
        const order = designs.slice().sort((a, b) => b.n - a.n || a.idx - b.idx);
        order.forEach((d) => {
          const mine = items.filter((it) => it.d === d).sort((a, b) => a.i - b.i);
          const head = document.createElement('div');
          head.className = 'ps-ghead';
          head.hidden = !inFilter(d, filter);
          head.innerHTML = `<span class="ps-dz" style="--dc:${d.color}"><i>${d.letter}</i>Design ${d.letter} · ${proofsWord(d.n)}</span>`;
          head.dataset.dl = d.letter;
          head.title = designTip(d);
          grid.appendChild(head);
          const isOpen = open.has(d.letter);
          mine.forEach((it, k) => { grid.appendChild(it.card); if (k > 0 && !isOpen) it.card.classList.add('ps-stk'); });
          if (mine.length > 1) {
            const more = document.createElement('button');
            more.type = 'button';
            more.className = 'ps-gmore';
            more.hidden = head.hidden;
            more.innerHTML = isOpen ? '<b>Less</b><span>Collapse this design</span>' : `<b>+${mine.length - 1}</b><span>${mine.length - 1 === 1 ? '1 more proof' : `${mine.length - 1} more proofs`}</span>`;
            more.setAttribute('aria-expanded', String(isOpen));
            more.onclick = () => { if (open.has(d.letter)) open.delete(d.letter); else open.add(d.letter); applyView(); };
            grid.appendChild(more);
          }
        });
        items.filter((it) => !it.d).forEach((it) => grid.appendChild(it.card)); // failed proofs last
      };
      const sortBox = $('ps-sort');
      const segBtns = [...sortBox.querySelectorAll('button')];
      const paintSeg = () => segBtns.forEach((b) => { const on = b.dataset.m === (grid._psView || 'all'); b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
      segBtns.forEach((b) => {
        b.onclick = () => {
          if (b.dataset.m === (grid._psView || 'all')) return; // already showing: nothing to do
          grid._psView = b.dataset.m;
          applyView();
          paintSeg();
        };
      });
      const chips = $('ps-dchips');
      // Up to 8 designs: one chip each. More: chips for designs shared by 2+ proofs, and one chip
      // listing the single-proof designs' letters ("C D F +6 · 1 proof each").
      const soloLetters = (max) => solo.slice(0, max).map((d) => d.letter).join(', ') + (solo.length > max ? ` +${solo.length - max}` : '');
      const paintChips = () => {
        const f = grid._psFilter || '';
        const setFilter = (v) => { grid._psFilter = v; applyView(); paintChips(); };
        if (shared.length > 5) {
          // Many shared designs: one dropdown instead of a long row of chips.
          chips.innerHTML = '<label for="ps-dsel">Design</label><select id="ps-dsel" class="ps-dsel">'
            + `<option value="">All (${proofsWord(rendered)})</option>`
            + (designs.length <= 8 ? designs : shared).map((d) => `<option value="${d.letter}"${f === d.letter ? ' selected' : ''}>Design ${d.letter} (${proofsWord(d.n)})</option>`).join('')
            + (designs.length > 8 && solo.length ? `<option value="${SOLO}"${f === SOLO ? ' selected' : ''}>${esc(soloLetters(99))} · 1 proof each</option>` : '')
            + '</select>';
          chips.querySelector('select').onchange = (e) => setFilter(e.target.value);
          return;
        }
        chips.innerHTML = '<span>Designs</span>'
          + `<button type="button" class="all${f ? '' : ' on'}" aria-pressed="${!f}">All</button>`
          + (designs.length <= 8 ? designs : shared).map((d) => `<button type="button" data-d="${d.letter}" class="${f === d.letter ? 'on' : ''}" aria-pressed="${f === d.letter}" style="--dc:${d.color}" data-dl="${d.letter}" title="${esc(designTip(d))}" aria-label="Design ${d.letter}, ${proofsWord(d.n)}"><i aria-hidden="true">${d.letter}</i>x${d.n}</button>`).join('')
          + (designs.length > 8 && solo.length
            ? `<button type="button" data-d="${SOLO}" class="all${f === SOLO ? ' on' : ''}" aria-pressed="${f === SOLO}" title="${esc(`Designs ${soloLetters(99)}: each one is seen by only one customer in this sample`)}">`
              + solo.slice(0, 3).map((d) => `<i aria-hidden="true" style="--dc:${d.color}">${d.letter}</i>`).join('')
              + (solo.length > 3 ? `+${solo.length - 3} ` : '') + '· 1 proof each</button>'
            : '');
        chips.querySelectorAll('button').forEach((b) => {
          const v = b.dataset.d || '';
          b.onclick = () => setFilter(v && grid._psFilter !== v ? v : '');
          if (v && v !== SOLO) { b.onmouseenter = () => highlight(v); b.onmouseleave = () => highlight(''); }
        });
      };
      const fNow = grid._psFilter || '';
      if (fNow && !(fNow === SOLO ? designs.length > 8 && solo.length : designs.some((d) => d.letter === fNow))) grid._psFilter = '';
      applyView();
      paintSeg();
      paintChips();
      // Nothing to group when no design is shared: chips and the view switch stay hidden.
      sortBox.hidden = view.test || rendered < 2 || !shared.length;
      chips.hidden = view.test || rendered < 2 || !shared.length;

      const ok = results.filter((r) => !r.error && r.bytes);
      const avg = ok.length ? ok.reduce((a, r) => a + r.bytes, 0) / ok.length : 0;
      const failed = results.length - ok.length;
      let versionNote = '';
      if (ok.length > 1 && designs.length === 1) versionNote = ' · All customers in this sample see the same design: personalization is not changing anything for them.';
      else if (ok.length > 1 && !shared.length) versionNote = ` · ${proofsWord(rendered)} · every proof is different`;
      else if (ok.length > 1) versionNote = ` · ${proofsWord(rendered)} · ${designs.length} designs`;
      $('ps-meta').innerHTML = (view.test
        ? `<div class="l1">Showing a test proof for <b>${TEST_EMAIL}</b> (Test InsiderOne Profile), not a real customer.</div>`
        : state.aud.type === 'emails'
          ? `<div class="l1">Here's what the email addresses in the campaign's <span class="aud">Email Address</span> rule will receive.</div>`
          : `<div class="l1">Here's a sample of what your <span class="ps-audn"></span>customers in <span class="aud">${esc(state.aud.name)}</span> will receive.</div>`)
        + `<div class="l2">Estimated Template Size: <b>${kb(avg)} KB</b>${esc(versionNote)}`
        + (failed ? ` · ${failed} proof(s) failed.` : '') + '</div>';

      // "Load more proofs": the next batch from the same shuffled pool. Proofs already on screen come
      // from the render cache, so only the new customers are rendered through IO.
      if (!view.test) {
        const more = document.createElement('div');
        more.className = 'ps-more';
        more.innerHTML = `<span class="ps-count" aria-live="polite"></span>${view.more ? '<button type="button" class="ps-b sec">Load more proofs</button>' : ''}`;
        const mb = more.querySelector('button');
        if (mb) mb.onclick = () => {
          mb.disabled = true;
          mb.innerHTML = `<span class="ps-spin sm"></span>Loading ${CFG.sampleSize} more proofs…`;
          run(() => renderProofs(loadMoreUsers(ci.id, state.aud), { append: true }));
        };
        $('ps-body').appendChild(more);
        // Audience size from IO (static: segment count; dynamic: IO's estimated audience), shown in the
        // top line ("your ~1.2M customers in ...") and in the footer ("Showing 16 of ~1.2M").
        const cnt = more.querySelector('.ps-count');
        const shown = users.length;
        const audNow = state.aud;
        cnt.textContent = `Showing ${shown} proofs`;
        audienceSize(audNow).then((sz) => {
          if (!sz || !sz.n || state.aud !== audNow) return;
          const full = new Intl.NumberFormat('en').format(sz.n);
          const short = sz.exact && sz.n < 100000 ? full : new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(sz.n);
          const label = (sz.exact ? '' : '~') + short;
          const tip = sz.exact ? `${full} customers in this audience` : `IO's estimated audience: ${full}`;
          if (cnt.isConnected) { cnt.textContent = `Showing ${shown} of ${label}`; cnt.title = tip; }
          const top = $('ps-meta').querySelector('.ps-audn');
          if (top) { top.innerHTML = `<b>${esc(label)}</b> `; top.title = tip; }
        }).catch(() => {});
      }
    }

    function fillCard(card, r) {
      const link = card.querySelector('a.em');
      if (link && r.user && r.user.byEmail && !link.getAttribute('href')) {
        if (r.profileId) { link.href = profileUrl(r.profileId); link.title = 'Open customer profile in IO'; } else link.title = 'No IO profile found for this address';
      }
      card.querySelector('.sz').textContent = r.error ? 'error' : `${kb(r.bytes || 0)} KB`;
      card.querySelector('.sj').textContent = r.error ? '-' : (r.subject || '(empty)');
      const frame = card.querySelector('.ps-frame');
      frame.innerHTML = '';
      if (r.error) { frame.innerHTML = `<div class="ps-load">${esc(r.error)}</div>`; return; }
      if (!r.html && r.thumbnail) {
        const img = document.createElement('img');
        img.src = r.thumbnail;
        frame.appendChild(img);
        return;
      }
      const ifr = document.createElement('iframe');
      // No allow-scripts: email HTML cannot run JS. allow-same-origin lets us measure its size.
      ifr.setAttribute('sandbox', 'allow-same-origin');
      // Render at the template's real desktop width (so its desktop layout is used, not the mobile
      // breakpoint), then scale down uniformly to the card width (no distortion).
      const baseW = desktopWidth(r.html);
      let natural = { w: baseW, h: 1200 };
      const layout = () => {
        const scale = Math.min(1, (frame.clientWidth || 300) / natural.w);
        ifr.style.width = natural.w + 'px';
        ifr.style.height = natural.h + 'px';
        ifr.style.transform = `scale(${scale})`;
        frame.style.height = Math.min(natural.h * scale, CFG.cardMaxHeight) + 'px';
      };
      ifr.style.width = baseW + 'px';
      ifr.style.height = '1200px';
      frame.appendChild(ifr);
      watchSize(ifr, (s) => { natural = { w: Math.min(Math.max(baseW, s.w), 1400), h: s.h }; layout(); });
      try { new ResizeObserver(layout).observe(frame); } catch (e) { /* ignore */ }
      ifr.srcdoc = neutralizeTrackers(r.html);
      layout();
      card._psResult = r;
      card.onclick = (e) => { if (e.target.closest('a')) return; openProofs(card); };
    }

    function paintFlags(card, flags) {
      const box = card.querySelector('.ps-flags');
      box.innerHTML = flags.map((f) => `<span class="ps-flag ${f.level}">${esc(f.text)}</span>`).join('');
    }

    // Proof popup with a slider through every rendered proof, in the grid's current order.
    function openProofs(startCard) {
      const grid = startCard.parentElement;
      // Only the proofs that are on screen in the grid right now, in the grid's current order.
      const list = [...grid.children].filter((c) => c.isConnected && c.offsetParent !== null
        && c._psResult && !c._psResult.error && c._psResult.html);
      let idx = Math.max(0, list.indexOf(startCard));
      const MOBILE_W = PHONE_W;
      let mode = 'desktop';
      const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      const z = document.createElement('div');
      z.id = 'ps-zoom';
      z.innerHTML = `<div class="ps-modal" role="dialog" aria-modal="true">
          <div class="ps-mh">
            <div class="ps-mtitle">
              <div class="ps-mtitlewrap"><div class="ps-mcamp"></div><h3>Proof for <a class="who" target="_blank" rel="noopener" title="Open customer profile in IO"></a></h3></div>
              <button class="ps-mclose ps-tip tip-r" data-tip="Close (Esc)" aria-label="Close">&times;</button>
            </div>
            <div class="ps-mtools">
              <div class="ps-mchips"></div>
              <div class="ps-mright">
                <span class="ps-igrp" role="group" aria-label="Preview width">
                  <button type="button" class="ps-ibtn ps-tip on" data-w="desktop" data-tip="Desktop view" aria-label="Desktop view">${ioIcon('line-desktop')}</button><button type="button" class="ps-ibtn ps-tip" data-w="mobile" data-tip="Mobile view (390 x 844)" aria-label="Mobile view">${ioIcon('line-architect-app-push')}</button>
                </span>
                <span class="ps-tipwrap ps-tip tip-r ps-mtestwrap" data-tip="Send test message"><button type="button" class="ps-ibtn ps-mtest" aria-haspopup="dialog" aria-expanded="false" aria-label="Send test message">${ioIcon('line-architect-test-journey')}</button></span>
                <a class="ps-ibtn ps-mopen ps-tip tip-r" target="_blank" rel="noopener" data-tip="Open proof page in new tab" aria-label="Open proof page in new tab">${ioIcon('line-export')}</a>
              </div>
            </div>
          </div>
          <div class="ps-msubbar">
            <div class="ps-msubj"></div>
            <div class="ps-mnav">
              <button type="button" class="ps-tip" data-nav="-1" data-tip="Previous proof" aria-label="Previous proof">${ioIcon('line-chevron-left', 18)}</button>
              <span class="pos" aria-live="polite"></span>
              <button type="button" class="ps-tip tip-r" data-nav="1" data-tip="Next proof" aria-label="Next proof">${ioIcon('line-chevron-right', 18)}</button>
            </div>
          </div>
          <div class="ps-mb"><div class="ps-mslide"></div></div>
          <div class="ps-tback" hidden></div>
        </div>`;
      const q = (sel) => z.querySelector(sel);
      const slide = q('.ps-mslide');
      const subj = q('.ps-msubj');
      let ifr = null;
      let natural = { w: 600, h: 400 };
      let builtW = 600;
      const layout = () => {
        if (!ifr) return;
        if (mode === 'mobile') {
          // The phone fits the popup's email area; the email scrolls inside the phone's screen.
          fitPhone(slide.querySelector('.ps-dev'), ifr, q('.ps-mb').clientHeight - 40 - 24);
        } else {
          unfitPhone(slide.querySelector('.ps-dev'));
          ifr.style.width = natural.w + 'px';
          ifr.style.height = natural.h + 'px';
        }
      };

      // Fills the header and the email box for proof idx.
      const fill = () => {
        const card = list[idx];
        const r = card._psResult;
        const who = q('.who');
        who.textContent = r.user.label;
        if (r.user.dummy) {
          who.removeAttribute('href');
          who.classList.add('dummy', 'ps-tip');
          who.dataset.tip = 'Test InsiderOne Profile';
          who.removeAttribute('title');
        } else {
          const pid = r.user.insiderId || r.profileId;
          if (pid) who.href = profileUrl(pid); else who.removeAttribute('href');
          who.classList.remove('dummy', 'ps-tip');
          who.title = 'Open customer profile in IO';
        }
        who.closest('h3').classList.toggle('has-tip', !!r.user.dummy);
        q('.ps-modal').setAttribute('aria-label', `Proof for ${r.user.label}`);
        const cn = campaignName();
        q('.ps-mcamp').textContent = cn;
        q('.ps-mcamp').title = cn;
        q('.ps-mcamp').hidden = !cn;
        q('.pos').textContent = `${idx + 1} / ${list.length}`;
        q('[data-nav="-1"]').disabled = idx === 0;
        q('[data-nav="1"]').disabled = idx === list.length - 1;
        q('.ps-mchips').innerHTML = `<span class="kb">${kb(r.bytes || 0)} KB</span>${card.querySelector('.ps-ver').innerHTML}${card.querySelector('.ps-flags').innerHTML}`;
        q('.ps-mopen').href = proofPageUrl(r) || proofBlobUrl(r.html);
        paintTestAs();
        subj.innerHTML = `<div class="ps-msub"><b>Subject:</b> ${esc(r.subject || '(empty)')}</div>${r.preHeader ? `<div class="ps-mpre">${esc(r.preHeader)}</div>` : ''}`;
        slide.innerHTML = `<div class="ps-mframe">${phoneWrap('<iframe sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" title="Email proof"></iframe>')}</div>`;
        ifr = slide.querySelector('iframe');
        builtW = desktopWidth(r.html);
        natural = { w: builtW, h: 400 };
        layout();
        const mine = ifr;
        watchSize(ifr, (sz) => {
          if (mine !== ifr) return; // an older slide's iframe
          if (mode === 'desktop' && sz.w > natural.w) natural.w = Math.min(sz.w, 1400);
          natural.h = sz.h;
          layout();
        });
        ifr.srcdoc = withHiddenScrollbars(prepareForDisplay(r.html).html);
        q('.ps-mb').scrollTop = 0;
      };

      // Calm slide: the current proof eases out a little to one side, the next eases in from the other.
      let busy = false;
      const go = async (dir) => {
        const next = idx + dir;
        if (busy || next < 0 || next >= list.length) return;
        busy = true;
        const anim = !reduceMotion && slide.animate;
        const both = (frames, o) => Promise.all([slide, subj].map((el) => el.animate(frames, o).finished.catch(() => {})));
        if (anim) await both([{ transform: 'translateX(0)', opacity: 1 }, { transform: `translateX(${-24 * dir}px)`, opacity: 0 }], { duration: 160, easing: 'cubic-bezier(.4,0,1,1)', fill: 'forwards' });
        idx = next;
        fill();
        if (anim) await both([{ transform: `translateX(${24 * dir}px)`, opacity: 0 }, { transform: 'translateX(0)', opacity: 1 }], { duration: 260, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' });
        busy = false;
      };

      const drawerEl = document.getElementById('ps-drawer');
      const close = () => { z.remove(); unlockScroll(drawerEl); document.removeEventListener('keydown', onKey); };
      const onKey = (e) => {
        const typing = e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
        if (e.key === 'Escape') { if (!q('.ps-tback').hidden) { e.preventDefault(); if (!sending()) showTestPanel(false); } else close(); }
        else if (!q('.ps-tback').hidden) return; // the test dialog is on top: no sliding behind it
        else if (typing) return; // arrows move the caret while typing addresses
        else if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); go(1); }
      };
      document.addEventListener('keydown', onKey);
      q('.ps-mclose').onclick = close;
      z.addEventListener('click', (e) => { if (e.target === z) close(); });
      z.querySelectorAll('[data-nav]').forEach((b) => { b.onclick = () => go(Number(b.dataset.nav)); });
      const wBtns = [...z.querySelectorAll('[data-w]')];
      wBtns.forEach((b) => {
        b.onclick = () => {
          mode = b.dataset.w;
          z.classList.toggle('is-mobile', mode === 'mobile');
          if (mode === 'desktop') natural.w = builtW;
          wBtns.forEach((x) => x.classList.toggle('on', x === b));
          layout();
        };
      });

      /* Send test: a dialog over the proof; on success it closes and a toast confirms, the proof stays open. */
      const tp = q('.ps-tback');
      const testForm = createTestForm({
        getResult: () => list[idx]._psResult,
        onSent: () => showTestPanel(false),
        onCancel: () => showTestPanel(false),
      });
      testForm.el.setAttribute('role', 'dialog');
      testForm.el.setAttribute('aria-modal', 'true');
      testForm.el.setAttribute('aria-label', 'Send a test email of this proof');
      tp.appendChild(testForm.el);
      function paintTestAs() { if (typeof tp !== 'undefined' && tp && !tp.hidden) testForm.paintAs(); }
      function showTestPanel(show) {
        tp.hidden = !show;
        q('.ps-mtest').setAttribute('aria-expanded', String(show));
        q('.ps-mtest').classList.toggle('on', show);
        if (show) { testForm.reset(); setTimeout(testForm.focus, 0); }
      }
      const sending = () => testForm.isSending();
      q('.ps-mtest').onclick = () => showTestPanel(tp.hidden);
      tp.addEventListener('click', (e) => { if (e.target === tp && !sending()) showTestPanel(false); }); // backdrop: closes only this dialog

      document.body.appendChild(z);
      lockScroll(drawerEl); // the proof grid behind the popup stays put
      fill();
      q('.ps-mclose').focus();
    }

    function showStoredOrEmpty() {
      if (!state.aud) { run(() => renderTestProof(NO_AUD_MSG)); return; }
      const v = firstBatchView(ci.id, state.aud); // always the first 8; Load more adds the rest
      if (v) {
        run(() => renderProofs(v)); // same customers as earlier in this session
      } else {
        run(pickAndRender); // audience known: gather customers straight away, no extra click
      }
    }

    showStoredOrEmpty();
  }

  /* ---------------- boot ---------------- */

  // Page watcher. Local DOM work only: it adds the button on Design and reads the segment rule on
  // Recipients. It makes a network call only when the Recipients rule changes (one segment-list
  // lookup). Runs at most once per CFG.tickMs, and does nothing outside a campaign's Recipients/Design.
  let lastTick = 0;
  let pending = null;
  const tick = () => {
    pending = null;
    lastTick = Date.now();
    if (document.body.dataset.psLock && !document.getElementById('ps-overlay') && !document.getElementById('ps-page')) unlockPage(); // drawer removed by the page
    const ci = campaignInfo();
    if (!ci || ci.step === 'launch') { document.getElementById(`ps-cta-${CHANNEL}`)?.remove(); return; }
    if (ci.step === 'design' && !pageState.done) maybeShowProofPage().catch((e) => pageError(e.message));
    try { injectButton(); } catch (e) { /* ignore */ }
    if (ci.step === 'recipients') captureAudienceOnRecipients().catch(() => {});
  };
  const schedule = () => {
    if (pending) return;
    pending = setTimeout(tick, Math.max(0, CFG.tickMs - (Date.now() - lastTick)));
  };
  if (/proofset=1/.test(location.hash)) readPageRequest();
  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  tick();
})();
