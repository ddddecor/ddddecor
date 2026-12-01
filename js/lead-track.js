/*
 * lead-track.js: captures ad-click and visit data and LINE/phone taps, and stores them in this browser.
 *
 * With consent, each event is sent to ENDPOINT (Cloudflare Worker, private repo ddddecor-worker) with
 * navigator.sendBeacon. Unsent events are retried on the next page load. What is stored and sent, and why, is
 * documented in README.md (PDPA notes).
 *
 * Safety rules for this file:
 * - The site must never break because of it: every storage call and every entry point is wrapped in try/catch.
 * - Never block or delay navigation: the click listener is passive and never calls preventDefault().
 * - Old Safari: no optional chaining (?.) or nullish coalescing (??), so the file still parses on Safari 12-13.
 *
 * Opt-in: nothing is stored until the visitor taps Accept in the consent banner (built below; styles in
 * css/styles.css, "Consent banner"). Before that, data lives only in page memory and is never sent.
 *
 * Inspect in DevTools: window.__leadTrack.getState(). Debug overlay: add ?track_debug=1 to any URL
 * (?track_debug=0 turns it off again).
 */
(function () {
  'use strict';

  // ---------------------------------------------------------------------------------------------
  // Config
  // ---------------------------------------------------------------------------------------------

  const ENDPOINT = 'https://t.ddddecor.com/collect'; // Cloudflare Worker (repo ddddecor-worker). Empty = sending disabled.
  const RETENTION_DAYS = 90; // Drop ad touches and click IDs older than this (Google Ads upload window).
  const MAX_TOUCHES = 10; // Keep the latest N ad touches.
  const MAX_EVENTS = 50; // Keep the latest N interaction events in the local queue.
  const SESSION_TIMEOUT_MIN = 30; // A new session starts after this much inactivity.
  const REQUIRE_CONSENT = true; // true = store nothing until the visitor accepts (or grantConsent() is called).

  const STORAGE_KEY = 'ddd_lt'; // localStorage key for the full state.
  const COOKIE_NAME = 'ddd_lt'; // First-party cookie with a compact backup of the state.
  const CONSENT_KEY = 'ddd_lt_consent'; // localStorage key and cookie name for the consent choice.
  const DEBUG_KEY = 'ddd_lt_debug'; // sessionStorage key for the debug flag.

  const CLICK_ID_PARAMS = ['gclid', 'gbraid', 'wbraid']; // A page load with one of these creates an ad touch.
  const AD_PARAMS = ['gclid', 'gbraid', 'wbraid', 'gad_source', 'gad_campaignid', 'fbclid', 'msclkid'];
  const UTM_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];
  const LINE_HOSTS = ['line.me', 'lin.ee'];
  const SEARCH_ENGINES = ['google.', 'bing.', 'yahoo.', 'duckduckgo.', 'baidu.', 'yandex.', 'ecosia.'];

  const STATE_VERSION = 1;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const MAX_URL_LENGTH = 2000;

  // ---------------------------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------------------------

  const pageLoadedAt = Date.now();
  let debug = false;

  function log() {
    if (!debug) return;
    try {
      console.log.apply(console, ['[lead-track]'].concat(Array.prototype.slice.call(arguments)));
    } catch (e) { /* ignore */ }
  }

  function randomBytes(count) {
    const bytes = new Uint8Array(count);
    try {
      window.crypto.getRandomValues(bytes);
      return bytes;
    } catch (e) {
      for (let i = 0; i < count; i++) bytes[i] = Math.floor(Math.random() * 256);
      return bytes;
    }
  }

  // crypto.randomUUID needs Safari 15.4+, so build a v4 UUID by hand when it is missing.
  function uuid() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    } catch (e) { /* fall through */ }
    const b = randomBytes(16);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const hex = Array.prototype.map.call(b, (x) => (x < 16 ? '0' : '') + x.toString(16)).join('');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' +
      hex.slice(16, 20) + '-' + hex.slice(20);
  }

  // Short code a person can read and type, e.g. "DDD-7K3Q9M". No 0/O, 1/I/L. Not used in any link yet; it is
  // stored so that a future prefilled LINE message (line.me/R/oaMessage) or LIFF flow can carry it.
  function makeRefCode() {
    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    const b = randomBytes(6);
    let code = '';
    for (let i = 0; i < b.length; i++) code += alphabet[b[i] % alphabet.length];
    return 'DDD-' + code;
  }

  // Local time with UTC offset, e.g. "2026-11-29T14:03:00.123+07:00" (toISOString() is UTC only).
  function isoLocal(ms) {
    const d = new Date(ms);
    const pad = (n, len) => String(n).padStart(len || 2, '0');
    const offset = -d.getTimezoneOffset();
    const sign = offset >= 0 ? '+' : '-';
    const abs = Math.abs(offset);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      'T' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) +
      '.' + pad(d.getMilliseconds(), 3) + sign + pad(Math.floor(abs / 60)) + ':' + pad(abs % 60);
  }

  function clip(value, max) {
    if (typeof value !== 'string') return value;
    return value.length > max ? value.slice(0, max) : value;
  }

  // Copies the listed URL parameters that have a non-empty value. Returns null when none are present.
  function pickParams(params, names) {
    const out = {};
    let found = false;
    names.forEach((name) => {
      const value = params.get(name);
      if (value) {
        out[name] = clip(value, 500);
        found = true;
      }
    });
    return found ? out : null;
  }

  function hostOf(url) {
    try {
      const a = document.createElement('a');
      a.href = url;
      return a.hostname.toLowerCase();
    } catch (e) {
      return '';
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Safe storage: localStorage first, compact first-party cookie as backup, memory as last resort
  // ---------------------------------------------------------------------------------------------

  function lsGet(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }

  function lsSet(key, value) {
    try { window.localStorage.setItem(key, value); return true; } catch (e) { return false; }
  }

  function lsRemove(key) {
    try { window.localStorage.removeItem(key); } catch (e) { /* ignore */ }
  }

  function cookieGet(name) {
    try {
      const parts = document.cookie ? document.cookie.split('; ') : [];
      for (let i = 0; i < parts.length; i++) {
        const eq = parts[i].indexOf('=');
        if (parts[i].slice(0, eq) === name) return decodeURIComponent(parts[i].slice(eq + 1));
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function cookieSet(name, value, maxAgeSeconds) {
    try {
      const secure = location.protocol === 'https:' ? '; Secure' : '';
      document.cookie = name + '=' + encodeURIComponent(value) + '; path=/; max-age=' + maxAgeSeconds +
        '; SameSite=Lax' + secure;
    } catch (e) { /* ignore */ }
  }

  function cookieRemove(name) {
    cookieSet(name, '', 0);
  }

  function getConsent() {
    if (!REQUIRE_CONSENT) return 'not_required';
    return lsGet(CONSENT_KEY) || cookieGet(CONSENT_KEY) || 'pending';
  }

  function canPersist() {
    const consent = getConsent();
    return consent === 'not_required' || consent === 'granted';
  }

  function newState() {
    const now = Date.now();
    return {
      v: STATE_VERSION,
      visitor_id: uuid(),
      ref_code: makeRefCode(),
      first_seen: now,
      session: null, // { id, start, last, page_count, qr_seen }
      click_ids: null, // IDs of the latest ad touch, plus its ts. Never cleared by visits without parameters.
      touches: [], // Ad touches (page loads with gclid/gbraid/wbraid), newest last.
      first_touch: null, // First entry to the site, any source.
      last_touch: null, // Latest entry to the site, any source (internal page views don't count).
      events: [], // Interaction queue, newest last.
    };
  }

  function isValidState(s) {
    return !!s && s.v === STATE_VERSION && typeof s.visitor_id === 'string' && Array.isArray(s.touches) &&
      Array.isArray(s.events);
  }

  // The cookie holds about 4 KB, so it keeps only what matters most for matching.
  function toCompact(s) {
    return JSON.stringify({
      v: s.v,
      vid: s.visitor_id,
      ref: s.ref_code,
      fs: s.first_seen,
      s: s.session ? { id: s.session.id, st: s.session.start, l: s.session.last, pc: s.session.page_count } : null,
      ci: s.click_ids,
    });
  }

  function fromCompact(json) {
    try {
      const c = JSON.parse(json);
      if (!c || c.v !== STATE_VERSION || typeof c.vid !== 'string') return null;
      const s = newState();
      s.visitor_id = c.vid;
      s.ref_code = c.ref || s.ref_code;
      s.first_seen = c.fs || s.first_seen;
      s.session = c.s ? { id: c.s.id, start: c.s.st, last: c.s.l, page_count: c.s.pc || 0, qr_seen: false } : null;
      s.click_ids = c.ci || null;
      return s;
    } catch (e) {
      return null;
    }
  }

  // Returns the stored state, or null if there is none (or storage is not allowed or not working).
  function load() {
    if (!canPersist()) return null;
    try {
      const raw = lsGet(STORAGE_KEY);
      if (raw) {
        const s = JSON.parse(raw);
        if (isValidState(s)) return s;
      }
    } catch (e) { /* fall through to the cookie */ }
    const cookie = cookieGet(COOKIE_NAME);
    return cookie ? fromCompact(cookie) : null;
  }

  function save(s) {
    if (!canPersist()) return;
    try {
      lsSet(STORAGE_KEY, JSON.stringify(s));
    } catch (e) { /* ignore */ }
    cookieSet(COOKIE_NAME, toCompact(s), RETENTION_DAYS * 24 * 60 * 60);
  }

  // In-memory copy. Always usable, even when storage is not.
  let state = null;

  // Read-modify-write, re-reading storage first so two open tabs don't overwrite each other's events.
  function update(mutator) {
    try {
      state = load() || state || newState();
      mutator(state);
      save(state);
    } catch (e) {
      log('update failed', e);
    }
    renderOverlay();
    return state;
  }

  // ---------------------------------------------------------------------------------------------
  // Session and retention
  // ---------------------------------------------------------------------------------------------

  // Renews the session after SESSION_TIMEOUT_MIN of inactivity, then marks it active now.
  function touchSession(s, now) {
    const expired = !s.session || now - s.session.last > SESSION_TIMEOUT_MIN * 60 * 1000;
    if (expired) {
      s.session = { id: uuid(), start: now, last: now, page_count: 0, qr_seen: false };
      log('new session', s.session.id);
    }
    s.session.last = now;
    return expired;
  }

  function prune(s, now) {
    const cutoff = now - RETENTION_DAYS * DAY_MS;
    s.touches = s.touches.filter((t) => t && t.ts >= cutoff).slice(-MAX_TOUCHES);
    if (s.click_ids && !(s.click_ids.ts >= cutoff)) s.click_ids = null;
    if (s.events.length > MAX_EVENTS) s.events = s.events.slice(-MAX_EVENTS);
  }

  // ---------------------------------------------------------------------------------------------
  // Page-load capture
  // ---------------------------------------------------------------------------------------------

  // Rough source/medium for first_touch and last_touch context. UTM wins, then click IDs, then the referrer.
  function classifySource(ids, utm, referrerHost, isInternal) {
    if (utm && utm.utm_source) {
      return { source: utm.utm_source, medium: utm.utm_medium || '(not set)' };
    }
    if (ids && (ids.gclid || ids.gbraid || ids.wbraid)) return { source: 'google', medium: 'cpc' };
    if (ids && ids.msclkid) return { source: 'bing', medium: 'cpc' };
    if (ids && ids.fbclid) return { source: 'facebook', medium: 'social' }; // fbclid is also on organic shares.
    if (referrerHost && !isInternal) {
      const isSearch = SEARCH_ENGINES.some((engine) => referrerHost.indexOf(engine) !== -1);
      return { source: referrerHost, medium: isSearch ? 'organic' : 'referral' };
    }
    return { source: '(direct)', medium: '(none)' };
  }

  function capturePageLoad() {
    const now = Date.now();
    let params;
    try {
      params = new URLSearchParams(location.search);
    } catch (e) {
      params = { get: () => null };
    }

    const ids = pickParams(params, AD_PARAMS);
    const utm = pickParams(params, UTM_PARAMS);
    const hasClickId = !!ids && CLICK_ID_PARAMS.some((name) => ids[name]);
    const referrer = clip(document.referrer || '', MAX_URL_LENGTH);
    const referrerHost = referrer ? hostOf(referrer) : '';
    const isInternal = !!referrerHost && referrerHost === location.hostname.toLowerCase();

    const visit = {
      landing_url: clip(location.href, MAX_URL_LENGTH),
      path: location.pathname,
      referrer,
      ts: now,
      ts_iso: isoLocal(now),
    };

    let newAdClick = false;
    update((s) => {
      touchSession(s, now);
      s.session.page_count += 1;

      // Ad touch: only page loads with a Google click ID. A reload of the same ad URL is not a new click.
      if (hasClickId) {
        const last = s.touches[s.touches.length - 1];
        const sameClick = last && CLICK_ID_PARAMS.every((name) => (last.ids[name] || '') === (ids[name] || ''));
        if (!sameClick) {
          s.touches.push(Object.assign({ ids, utm }, visit));
          // The newest click replaces the whole set, so IDs from two different clicks are never mixed.
          // Visits without click IDs never reach this line, so they can't erase stored IDs.
          s.click_ids = Object.assign({}, ids, { ts: now });
          newAdClick = true;
          log('ad touch stored', ids);
        }
      }

      // first_touch / last_touch: any source. An internal page view without parameters is not a new entry.
      const isEntry = !!ids || !!utm || !isInternal;
      if (isEntry || !s.first_touch) {
        const touch = Object.assign(classifySource(ids, utm, referrerHost, isInternal), { ids, utm }, visit);
        if (!s.first_touch) s.first_touch = touch;
        if (isEntry) s.last_touch = touch;
      }

      prune(s, now);
    });

    log('page load captured', state);

    // A new ad click is also an event, so ad visits reach the server even when nobody taps anything.
    // Without consent it waits in page memory and is sent if the visitor accepts on this page.
    if (newAdClick) recordEvent('ad_landing', {});
  }

  // ---------------------------------------------------------------------------------------------
  // Device / context info (collected at event time)
  // ---------------------------------------------------------------------------------------------

  function getDeviceInfo() {
    const nav = window.navigator || {};
    const ua = nav.userAgent || '';
    const uad = nav.userAgentData || null; // Chromium only; low-entropy fields only (no async calls).
    const isIPad = /iPad/.test(ua) || (/Macintosh/.test(ua) && nav.maxTouchPoints > 1); // iPadOS reports "Mac".
    const isIOS = /iPhone|iPod/.test(ua) || isIPad;
    const viewportWidth = window.innerWidth || 0;

    let os = 'other';
    if (isIOS) os = 'iOS';
    else if (uad && uad.platform) os = uad.platform; // "Android", "Windows", "macOS", "Chrome OS", "Linux"
    else if (/Android/.test(ua)) os = 'Android';
    else if (/Windows/.test(ua)) os = 'Windows';
    else if (/Macintosh|Mac OS X/.test(ua)) os = 'macOS';
    else if (/CrOS/.test(ua)) os = 'Chrome OS';
    else if (/Linux/.test(ua)) os = 'Linux';

    let inApp = null;
    if (/\bLine\//i.test(ua)) inApp = 'line';
    else if (/FBAN|FBAV|FB_IAB|FBIOS/.test(ua)) inApp = 'facebook';
    else if (/Instagram/.test(ua)) inApp = 'instagram';
    else if (/musical_ly|TikTok|BytedanceWebview/i.test(ua)) inApp = 'tiktok';
    else if (/\bGSA\//.test(ua)) inApp = 'google_app'; // Google app on iOS (common for Search ads).
    else if (/Android/.test(ua) && /; wv\)/.test(ua)) inApp = 'webview';
    else if (isIOS && !/Safari\//.test(ua)) inApp = 'webview'; // iOS in-app browsers drop the Safari token.

    let browser = 'other';
    if (/EdgA?\/|EdgiOS\//.test(ua)) browser = 'Edge';
    else if (/SamsungBrowser\//.test(ua)) browser = 'Samsung Internet';
    else if (/OPR\/|Opera/.test(ua)) browser = 'Opera';
    else if (/FxiOS\/|Firefox\//.test(ua)) browser = 'Firefox';
    else if (/CriOS\/|Chrome\//.test(ua)) browser = 'Chrome';
    else if (/Safari\//.test(ua) && /Version\//.test(ua)) browser = 'Safari';
    else if (inApp) browser = 'webview';

    let deviceType;
    if (isIPad) deviceType = 'tablet';
    else if (/Android/.test(ua) && !/Mobile/.test(ua)) deviceType = 'tablet';
    else if (uad && uad.mobile === true) deviceType = 'mobile';
    else if (/Mobi|iPhone|iPod|Android/.test(ua)) deviceType = 'mobile';
    else if (/Tablet/.test(ua)) deviceType = 'tablet';
    else if (uad && uad.mobile === false) deviceType = 'desktop';
    else {
      // Last resort: touch-first screen width.
      let coarse = false;
      try { coarse = window.matchMedia('(pointer: coarse)').matches; } catch (e) { /* ignore */ }
      deviceType = coarse && viewportWidth < 768 ? 'mobile' : coarse && viewportWidth < 1200 ? 'tablet' : 'desktop';
    }

    let timezone = null;
    try { timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch (e) { /* ignore */ }

    const scr = window.screen || {};
    return {
      device_type: deviceType,
      os,
      browser,
      in_app: inApp, // "line", "facebook", "instagram", "tiktok", "google_app", "webview" or null
      is_in_app: !!inApp,
      screen: (scr.width || 0) + 'x' + (scr.height || 0),
      viewport: viewportWidth + 'x' + (window.innerHeight || 0),
      dpr: window.devicePixelRatio || 1,
      language: nav.language || null,
      timezone,
      user_agent: ua,
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Interaction events
  // ---------------------------------------------------------------------------------------------

  // Same value as GA4 click_location (nearest data-gtm-location), so both sources can be compared.
  function getLocation(element) {
    const tagged = element.closest('[data-gtm-location]');
    return tagged ? tagged.getAttribute('data-gtm-location') : null;
  }

  function getLabel(element) {
    const text = (element.getAttribute('aria-label') || element.textContent || '').replace(/\s+/g, ' ').trim();
    return clip(text, 60) || null;
  }

  function buildEventRecord(type, extra) {
    const now = Date.now();
    const s = state;
    return Object.assign({
      id: uuid(), // Lets the future Worker drop duplicates if an event is sent twice.
      type,
      ts: now,
      ts_iso: isoLocal(now),
      path: location.pathname,
      page_url: clip(location.href, MAX_URL_LENGTH),
      visitor_id: s.visitor_id,
      session_id: s.session ? s.session.id : null,
      click_ids: s.click_ids,
      timing: {
        // For the fake-conversion investigation (notes/conversion-timing-plan.md): very fast taps are suspect.
        ms_since_page_load: now - pageLoadedAt,
        ms_since_session_start: s.session ? now - s.session.start : null,
        session_page_count: s.session ? s.session.page_count : null,
      },
      device: getDeviceInfo(),
      sent: false, // The future send queue flips this after a successful send.
    }, extra || {});
  }

  function recordEvent(type, extra, mutator) {
    let record = null;
    update((s) => {
      touchSession(s, Date.now());
      if (mutator) mutator(s);
      record = buildEventRecord(type, extra);
      s.events.push(record);
      prune(s, Date.now());
    });
    log('event', record);
    send(record);
    return record;
  }

  function linkType(anchor) {
    const protocol = (anchor.protocol || '').toLowerCase();
    if (protocol === 'tel:') return 'phone_tap';
    if (protocol !== 'http:' && protocol !== 'https:') return null;
    const host = (anchor.hostname || '').toLowerCase();
    const isLine = LINE_HOSTS.some((h) => host === h || host.slice(-(h.length + 1)) === '.' + h);
    return isLine ? 'line_tap' : null;
  }

  // One delegated listener for every LINE and tel: link, present and future. Capture phase, so other
  // handlers that stop propagation can't hide the tap. Passive: navigation is never blocked or delayed.
  function onClick(event) {
    try {
      const target = event.target;
      const anchor = target && target.closest ? target.closest('a[href]') : null;
      if (!anchor) return;
      const type = linkType(anchor);
      if (!type) return;
      recordEvent(type, {
        location: getLocation(anchor),
        label: getLabel(anchor),
        link_url: clip(anchor.href, 500),
      });
    } catch (e) {
      log('click handler failed', e);
    }
  }

  // "line_qr_view": once per session, when an element marked data-track="line-qr" is at least half visible.
  // A QR hidden with display:none (e.g. on mobile) never intersects, so it never fires there.
  function observeLineQr() {
    const elements = document.querySelectorAll('[data-track="line-qr"]');
    if (!elements.length || typeof window.IntersectionObserver !== 'function') return;

    const observer = new IntersectionObserver((entries) => {
      try {
        const visible = entries.some((entry) => entry.isIntersecting);
        if (!visible) return;
        const current = load() || state;
        if (current && current.session && current.session.qr_seen) {
          observer.disconnect();
          return;
        }
        const element = entries.filter((entry) => entry.isIntersecting)[0].target;
        recordEvent('line_qr_view', { location: getLocation(element), label: getLabel(element) }, (s) => {
          s.session.qr_seen = true;
        });
        observer.disconnect();
      } catch (e) {
        log('QR observer failed', e);
      }
    }, { threshold: 0.5 });

    Array.prototype.forEach.call(elements, (el) => observer.observe(el));
  }

  // ---------------------------------------------------------------------------------------------
  // Future sending (prepared only)
  // ---------------------------------------------------------------------------------------------

  // The full JSON the Worker receives for one event.
  function buildPayload(event) {
    const s = state || newState();
    return {
      v: STATE_VERSION,
      visitor_id: s.visitor_id,
      ref_code: s.ref_code,
      first_seen: s.first_seen,
      session: s.session ? { id: s.session.id, start: s.session.start, page_count: s.session.page_count } : null,
      click_ids: s.click_ids,
      touches: s.touches,
      first_touch: s.first_touch,
      last_touch: s.last_touch,
      event: event || null,
      consent: getConsent(),
      debug: debug || undefined, // Marks test traffic (?track_debug=1), so it can be filtered out on the server.
    };
  }

  function markSent(id) {
    update((s) => {
      s.events.forEach((e) => { if (e.id === id) e.sent = true; });
    });
  }

  // Sends one event with sendBeacon: text/plain avoids a CORS preflight, and the browser delivers it even while
  // the page unloads (e.g. a tap on a LINE link). "Sent" means the browser accepted it for delivery; an ad blocker
  // can still drop it. Fallback for browsers without sendBeacon: fetch with keepalive.
  function send(event) {
    if (!canPersist()) {
      log('send skipped: no consent', event);
      return false;
    }
    if (!event || event.sent) return false;
    const payload = buildPayload(event);
    if (!ENDPOINT) {
      log('send (disabled, ENDPOINT is empty)', payload);
      return false;
    }
    const body = JSON.stringify(payload);
    try {
      if (navigator.sendBeacon && navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'text/plain' }))) {
        markSent(event.id);
        log('sent', event.type, payload);
        return true;
      }
    } catch (e) { /* fall through to fetch */ }
    try {
      fetch(ENDPOINT, { method: 'POST', body, keepalive: true, mode: 'no-cors', headers: { 'Content-Type': 'text/plain' } })
        .then(() => { markSent(event.id); log('sent (fetch)', event.type); })
        .catch((e) => log('send failed', e));
    } catch (e) {
      log('send failed', e);
    }
    return false;
  }

  // Retries events that were not sent yet (e.g. the browser refused the beacon, or the visitor left too fast).
  function flushQueue() {
    if (!canPersist() || !ENDPOINT || !state) return;
    state.events.filter((e) => !e.sent).forEach(send);
  }

  // ---------------------------------------------------------------------------------------------
  // Consent and reset
  // ---------------------------------------------------------------------------------------------

  function removeStoredData() {
    lsRemove(STORAGE_KEY);
    cookieRemove(COOKIE_NAME);
  }

  // Debug "Clear": start over as a brand-new visitor, including the consent choice (the banner shows again).
  function clear() {
    removeStoredData();
    lsRemove(CONSENT_KEY);
    cookieRemove(CONSENT_KEY);
    state = newState();
    save(state); // Store the fresh visitor at once (only if consent is not required).
    try { window.sessionStorage.removeItem(BANNER_SEEN_KEY); } catch (e) { /* ignore */ }
    log('cleared');
    if (REQUIRE_CONSENT) {
      hideBanner();
      scheduleBanner(); // Same as a first visit: after a small scroll or a few seconds.
    }
    renderOverlay();
  }

  function grantConsent() {
    lsSet(CONSENT_KEY, 'granted');
    cookieSet(CONSENT_KEY, 'granted', 365 * 24 * 60 * 60);
    save(state);
    flushQueue(); // Sends what this page captured before the choice, e.g. the ad_landing of the landing page.
    renderOverlay();
  }

  function revokeConsent() {
    lsSet(CONSENT_KEY, 'denied');
    cookieSet(CONSENT_KEY, 'denied', 365 * 24 * 60 * 60);
    removeStoredData();
    state = newState();
    renderOverlay();
  }

  // ---------------------------------------------------------------------------------------------
  // Consent banner (opt-in). Full-width bar at the bottom; styles in css/styles.css ("Consent banner").
  // ---------------------------------------------------------------------------------------------

  // PLACEHOLDER copy: replace with the final Thai text. HTML is allowed (static, trusted strings only).
  const BANNER_TITLE = 'คุกกี้'; // Shown on desktop only (the card); the mobile bar stays compact.
  const BANNER_TEXT_HTML = 'เราขอใช้คุกกี้และข้อมูลการใช้งานเว็บไซต์ของเราเองเพื่อการวิเคราะห์และการตลาด เช่น วัดผลโฆษณาและการติดต่อผ่าน <span lang="en">LINE</span> หรือโทรศัพท์';
  const BANNER_LINK_TEXT = 'นโยบายความเป็นส่วนตัว';
  const BANNER_LINK_URL = '/privacy-policy.html';
  const BANNER_ACCEPT = 'ยอมรับ';
  const BANNER_REJECT = 'ปฏิเสธ';
  const BANNER_LABEL = 'การตั้งค่าคุกกี้';

  // First page of a visit: wait until the visitor scrolls a little or a few seconds pass, so the hero is seen
  // first. Later pages in the same tab session show the banner at once.
  const BANNER_SCROLL_FRACTION = 0.25; // of the viewport height
  const BANNER_DELAY_MS = 5000;
  const BANNER_SEEN_KEY = 'ddd_lt_banner_seen'; // sessionStorage: UI state only, no tracking data

  let banner = null;

  // Records the choice in GA4 too (forwarded by the existing "ddd" GTM trigger), to measure the accept rate.
  function pushConsentEvent(name) {
    try {
      if (typeof window.pushGtmEvent === 'function') {
        window.pushGtmEvent(name, { click_location: 'consent_banner' }); // From js/main.js: resets our other parameters.
      } else {
        window.dataLayer = window.dataLayer || [];
        window.dataLayer.push({ event: name, click_location: 'consent_banner' });
      }
    } catch (e) { /* ignore */ }
  }

  function createBanner() {
    banner = document.createElement('div');
    banner.className = 'consent-banner';
    banner.setAttribute('role', 'region');
    banner.setAttribute('aria-label', BANNER_LABEL);
    banner.hidden = true;

    const inner = document.createElement('div');
    inner.className = 'container consent-banner__inner';

    const title = document.createElement('p');
    title.className = 'consent-banner__title';
    title.textContent = BANNER_TITLE;

    const text = document.createElement('p');
    text.className = 'consent-banner__text';
    text.innerHTML = BANNER_TEXT_HTML + ' ';
    const link = document.createElement('a');
    link.href = BANNER_LINK_URL;
    link.textContent = BANNER_LINK_TEXT;
    text.appendChild(link);

    const actions = document.createElement('div');
    actions.className = 'consent-banner__actions';
    const reject = document.createElement('button');
    reject.type = 'button';
    reject.className = 'consent-banner__button consent-banner__button--reject';
    reject.textContent = BANNER_REJECT;
    reject.addEventListener('click', () => {
      revokeConsent();
      pushConsentEvent('ddd_consent_reject');
      hideBanner();
    });
    const accept = document.createElement('button');
    accept.type = 'button';
    accept.className = 'consent-banner__button consent-banner__button--accept';
    accept.textContent = BANNER_ACCEPT;
    accept.addEventListener('click', () => {
      grantConsent(); // Saves what this page already captured, e.g. the gclid of an ad landing page.
      pushConsentEvent('ddd_consent_accept');
      hideBanner();
    });
    actions.appendChild(reject);
    actions.appendChild(accept);

    const content = document.createElement('div'); // Title + text: left column of the desktop card.
    content.className = 'consent-banner__content';
    content.appendChild(title);
    content.appendChild(text);

    inner.appendChild(content);
    inner.appendChild(actions);
    banner.appendChild(inner);
    document.body.appendChild(banner);

    window.addEventListener('resize', updateBannerHeight, { passive: true });
    if (typeof window.ResizeObserver === 'function') new ResizeObserver(updateBannerHeight).observe(banner);
  }

  // Space the banner takes up from the bottom of the window (its height plus its bottom offset; the desktop
  // card floats above the edge). Not getBoundingClientRect(): the entrance animation moves the box.
  function bannerSpace() {
    if (!banner || banner.hidden) return 0;
    let offset = 0;
    try { offset = parseFloat(window.getComputedStyle(banner).bottom) || 0; } catch (e) { /* ignore */ }
    return banner.offsetHeight + offset;
  }

  // The CSS pads the page (and lifts the contact FAB on mobile) by this height while the banner is shown.
  function updateBannerHeight() {
    if (!banner || banner.hidden) return;
    document.documentElement.style.setProperty('--consent-banner-height', bannerSpace() + 'px');
    positionOverlay();
  }

  function showBanner() {
    try {
      if (!document.body) return;
      if (!banner) createBanner();
      banner.hidden = false;
      document.documentElement.classList.add('has-consent-banner');
      updateBannerHeight();
    } catch (e) {
      log('banner failed', e);
    }
  }

  // Shows the banner after a small scroll or BANNER_DELAY_MS, whichever comes first; at once if it was already
  // shown earlier in this tab session.
  function scheduleBanner() {
    let seen = false;
    try { seen = window.sessionStorage.getItem(BANNER_SEEN_KEY) === '1'; } catch (e) { /* ignore */ }

    let timer = null;
    const show = () => {
      window.removeEventListener('scroll', onScroll);
      clearTimeout(timer);
      if (getConsent() !== 'pending') return; // Chosen meanwhile (e.g. in another tab).
      try { window.sessionStorage.setItem(BANNER_SEEN_KEY, '1'); } catch (e) { /* ignore */ }
      showBanner();
    };
    function onScroll() {
      if (window.scrollY >= window.innerHeight * BANNER_SCROLL_FRACTION) show();
    }

    if (seen) {
      show();
      return;
    }
    window.addEventListener('scroll', onScroll, { passive: true });
    timer = setTimeout(show, BANNER_DELAY_MS);
    onScroll(); // The page may open already scrolled (reload, back button).
  }

  function hideBanner() {
    if (!banner) return;
    banner.hidden = true;
    document.documentElement.classList.remove('has-consent-banner');
    document.documentElement.style.removeProperty('--consent-banner-height');
    positionOverlay();
  }

  // Any element with data-consent-open (e.g. on the privacy policy page) reopens the banner to change the choice.
  function onConsentOpenClick(event) {
    const target = event.target;
    if (target && target.closest && target.closest('[data-consent-open]')) showBanner();
  }

  // ---------------------------------------------------------------------------------------------
  // Debug overlay (?track_debug=1)
  // ---------------------------------------------------------------------------------------------

  function initDebugFlag() {
    try {
      const value = new URLSearchParams(location.search).get('track_debug');
      if (value === '1') window.sessionStorage.setItem(DEBUG_KEY, '1');
      if (value === '0') window.sessionStorage.removeItem(DEBUG_KEY);
      debug = window.sessionStorage.getItem(DEBUG_KEY) === '1';
    } catch (e) {
      debug = false;
    }
  }

  let overlay = null;
  let overlayBody = null;

  function createOverlay() {
    overlay = document.createElement('div');
    overlay.setAttribute('lang', 'en');
    overlay.setAttribute('role', 'region');
    overlay.setAttribute('aria-label', 'Lead tracking debug');
    // z-index 99: above the contact FAB (50), below the sticky site header (100), so the open mobile menu
    // covers the panel. Top or bottom placement is set in positionOverlay().
    overlay.style.cssText = 'position:fixed;left:8px;z-index:99;width:min(380px,calc(100vw - 16px));' +
      'max-height:50vh;display:flex;flex-direction:column;background:rgba(36,20,56,.95);color:#fff;' +
      'font:11px/1.4 ui-monospace,Menlo,Consolas,monospace;border:1px solid #b89b5e;border-radius:6px;' +
      'box-shadow:0 4px 16px rgba(0,0,0,.3);';

    const bar = document.createElement('div');
    bar.style.cssText = 'display:flex;gap:6px;align-items:center;padding:6px 8px;border-bottom:1px solid #b89b5e;';
    const title = document.createElement('strong');
    title.textContent = 'lead-track debug';
    title.style.flex = '1';
    bar.appendChild(title);

    const buttonCss = 'font:inherit;padding:2px 8px;background:#b89b5e;color:#241438;border:0;border-radius:4px;cursor:pointer;';
    const clearButton = document.createElement('button');
    clearButton.type = 'button';
    clearButton.textContent = 'Clear';
    clearButton.style.cssText = buttonCss;
    clearButton.addEventListener('click', clear);
    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.textContent = 'Close';
    closeButton.style.cssText = buttonCss;
    closeButton.addEventListener('click', () => { overlay.style.display = 'none'; });
    bar.appendChild(clearButton);
    bar.appendChild(closeButton);

    overlayBody = document.createElement('pre');
    overlayBody.style.cssText = 'margin:0;padding:8px;overflow:auto;white-space:pre-wrap;word-break:break-all;';

    overlay.appendChild(bar);
    overlay.appendChild(overlayBody);
    document.body.appendChild(overlay);
    positionOverlay();
    window.addEventListener('resize', positionOverlay, { passive: true });
  }

  // Desktop: bottom-left. Mobile-menu widths (same breakpoint as the site CSS, 63.99rem), or while the consent
  // banner is shown: just under the sticky header, so the menu, the contact FAB and the banner stay usable.
  function positionOverlay() {
    if (!overlay) return;
    let narrow = false;
    try { narrow = window.matchMedia('(max-width: 63.99rem)').matches; } catch (e) { /* ignore */ }
    const bannerShown = !!banner && !banner.hidden;
    if (narrow || bannerShown) { // Desktop too while the consent card sits in the bottom-left corner.
      const header = document.querySelector('.site-header');
      overlay.style.top = ((header ? header.offsetHeight : 0) + 8) + 'px';
      overlay.style.bottom = 'auto';
      overlay.style.maxHeight = '45vh';
    } else {
      overlay.style.top = 'auto';
      overlay.style.bottom = '8px';
      overlay.style.maxHeight = '50vh';
    }
  }

  function renderOverlay() {
    if (!debug || !document.body) return;
    try {
      if (!overlay) createOverlay();
      const s = state || newState();
      const events = s.events.map((e) => ({
        type: e.type, sent: !!e.sent, ts_iso: e.ts_iso, path: e.path, location: e.location, label: e.label,
        ms_since_page_load: e.timing ? e.timing.ms_since_page_load : null,
        device: e.device ? e.device.device_type + ' / ' + e.device.os + ' / ' + e.device.browser +
          (e.device.in_app ? ' / in-app: ' + e.device.in_app : '') : null,
      }));
      overlayBody.textContent = JSON.stringify({
        consent: getConsent(),
        storage: lsGet(STORAGE_KEY) ? 'localStorage' : cookieGet(COOKIE_NAME) ? 'cookie' : 'memory only',
        visitor_id: s.visitor_id,
        ref_code: s.ref_code,
        // Times shown as readable local time; the stored values stay epoch ms.
        session: s.session ? Object.assign({}, s.session, {
          start: isoLocal(s.session.start),
          last: isoLocal(s.session.last),
        }) : null,
        click_ids: s.click_ids ? Object.assign({}, s.click_ids, { ts: isoLocal(s.click_ids.ts) }) : null,
        touches: s.touches.map((t) => ({ ids: t.ids, utm: t.utm, path: t.path, ts_iso: t.ts_iso })),
        first_touch: s.first_touch ? { source: s.first_touch.source, medium: s.first_touch.medium, path: s.first_touch.path, ts_iso: s.first_touch.ts_iso } : null,
        last_touch: s.last_touch ? { source: s.last_touch.source, medium: s.last_touch.medium, path: s.last_touch.path, ts_iso: s.last_touch.ts_iso } : null,
        events: events,
      }, null, 2);
    } catch (e) {
      log('overlay failed', e);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------------------------------

  try {
    initDebugFlag();
    state = load() || newState();
    capturePageLoad();

    document.addEventListener('click', onClick, { capture: true, passive: true });

    // Keep the session alive while the visitor reads a long page, so a later tap stays in the same session.
    // Throttled: at most one storage write per minute.
    let lastActivity = Date.now();
    const onActivity = () => {
      const now = Date.now();
      if (now - lastActivity < 60 * 1000) return;
      lastActivity = now;
      update((s) => { touchSession(s, now); });
    };
    ['pointerdown', 'scroll', 'keydown'].forEach((type) => {
      window.addEventListener(type, onActivity, { passive: true });
    });

    observeLineQr();
    flushQueue();

    document.addEventListener('click', onConsentOpenClick);
    if (REQUIRE_CONSENT && getConsent() === 'pending') {
      removeStoredData(); // Data saved before opt-in existed (first version) must not linger without consent.
      scheduleBanner();
    }
  } catch (e) {
    log('init failed', e);
  }

  window.__leadTrack = {
    getState: () => state,
    buildPayload,
    send,
    clear,
    grantConsent,
    revokeConsent,
    openConsent: showBanner,
    getDeviceInfo,
    config: {
      ENDPOINT, RETENTION_DAYS, MAX_TOUCHES, MAX_EVENTS, SESSION_TIMEOUT_MIN, REQUIRE_CONSENT,
      STORAGE_KEY, COOKIE_NAME,
    },
  };
})();
