/* MetaScope client — shared utilities + page modules */
(function () {
  'use strict';

  const MetaScope = window.MetaScope = window.MetaScope || {};

  // ---------- Cross-page filter state ----------
  // tournamentIds is a Set<number>; empty means "all tournaments".
  //
  // Two-tier persistence:
  //   1. sessionStorage — in-session working copy (cleared when the tab/
  //      browser closes). All picker changes write here so navigation within
  //      a session stays consistent without touching the long-term preference.
  //   2. localStorage — long-term preference (survives browser restarts).
  //      Written once when the tab/window is about to close (beforeunload),
  //      capturing the final selection from the session.
  //
  // Load order on page start:
  //   • sessionStorage present (mid-session, same tab) → use it.
  //   • sessionStorage absent (new session / fresh browser) → fall back to
  //     localStorage, which holds the selection from the previous session.
  //
  // This lets users make per-session overrides (temporary, not persisted to
  // localStorage until the tab closes) while still picking up where they
  // left off in their next browser session.
  //
  // Stale IDs (tournaments removed from the DB) are pruned in
  // initTournamentMulti() and then re-saved to sessionStorage only, so both
  // stores stay clean once the tab closes.
  const _STORAGE_KEY = 'mdTournamentIds';
  function _loadTournamentIds() {
    try {
      const raw = sessionStorage.getItem(_STORAGE_KEY) ||
                  localStorage.getItem(_STORAGE_KEY);
      if (!raw) return new Set();
      return new Set(JSON.parse(raw).map(Number));
    } catch (e) { return new Set(); }
  }
  function _saveTournamentIds() {
    try {
      sessionStorage.setItem(_STORAGE_KEY,
        JSON.stringify(Array.from(MetaScope.state.tournamentIds)));
    } catch (e) {/* ignore */}
  }

  // Read ?t=<id> from the URL. Returns the numeric ID, null for explicit "all", or
  // undefined when the param is absent (caller should not override stored state).
  function _getTournamentFromUrl() {
    try {
      const raw = new URL(window.location.href).searchParams.get('t');
      if (raw === null) return undefined;
      if (raw === 'all' || raw === '') return null;
      const n = parseInt(raw, 10);
      return (!isNaN(n) && n > 0) ? n : undefined;
    } catch (e) { return undefined; }
  }

  // Write (or clear) the ?t= query param without reloading the page.
  function _setTournamentUrl(id) {
    try {
      const url = new URL(window.location.href);
      if (id === null || id === undefined) url.searchParams.delete('t');
      else url.searchParams.set('t', String(id));
      window.history.replaceState({}, '', url);
    } catch (e) { /* ignore */ }
  }
  // Flush the session's final selection to localStorage when the tab closes
  // so that the next browser session can restore it.
  window.addEventListener('beforeunload', function () {
    try {
      localStorage.setItem(_STORAGE_KEY,
        JSON.stringify(Array.from(MetaScope.state.tournamentIds)));
    } catch (e) {/* ignore */}
  });
  MetaScope.state = MetaScope.state || {};
  MetaScope.state.tournamentIds = _loadTournamentIds();

  // ---------- API helper ----------
  // Tiny sleep helper used by the retry loop.
  function _sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  // ---------- Client-side response cache -----------------------------------
  // Stores successful GET responses keyed by their fully-resolved URL
  // (including auto-injected tournament_ids and day params).  Each entry is
  // { data, ts }.  Entries expire after _API_CACHE_TTL ms.  Mutations and
  // non-analytics paths are never cached.  opts.noCache = true bypasses it.
  const _apiCache    = new Map();
  const _API_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

  function _apiCacheGet(key) {
    const entry = _apiCache.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.ts > _API_CACHE_TTL) { _apiCache.delete(key); return undefined; }
    return entry.data;
  }
  function _apiCacheSet(key, data) {
    // Evict entries beyond 200 to bound memory usage.
    if (_apiCache.size >= 200) {
      const oldest = _apiCache.keys().next().value;
      _apiCache.delete(oldest);
    }
    _apiCache.set(key, { data, ts: Date.now() });
  }
  // Called whenever the user changes their tournament selection so stale
  // results from the old scope are not served for the new scope.
  function clearApiCache() { _apiCache.clear(); }

  async function api(path, opts) {
    opts = opts || {};
    const headers = Object.assign({ 'Accept': 'application/json' }, opts.headers || {});
    // Auto-attach the settings edit password (cached in sessionStorage) on
    // mutating settings/scrape calls so the user only types it once per tab.
    const isMutate = opts.method && opts.method.toUpperCase() !== 'GET';
    const isSettingsPath = /^\/api\/(settings|scrape|card-image-cache)\b/.test(path);
    if (isMutate && isSettingsPath) {
      const pwd = sessionStorage.getItem('mdSettingsPwd');
      if (pwd) headers['X-Settings-Password'] = pwd;
    }
    // Auto-attach the tournament-multi filter to every analytics endpoint.
    // We skip settings/scrape routes (they describe sources, not analytics).
    const tids = MetaScope.state.tournamentIds;
    const skipFilter = isSettingsPath || /^\/api\/(health|healthz)\b/.test(path);
    if (tids && tids.size && !skipFilter) {
      const csv = Array.from(tids).join(',');
      const sep = path.includes('?') ? '&' : '?';
      path = path + sep + 'tournament_ids=' + encodeURIComponent(csv);
    }
    // Auto-attach the day filter to analytics endpoints.
    if (!skipFilter) {
      const day = (MetaScope.getDay ? MetaScope.getDay() : null) || 'all';
      if (day !== 'all') {
        const sep = path.includes('?') ? '&' : '?';
        path = path + sep + 'day=' + encodeURIComponent(day);
      }
    }

    // Client-side cache: serve GET analytics responses from memory when fresh.
    // Mutations, settings paths, healthz, and explicit opts.noCache bypass it.
    const isCacheable = !isMutate && !skipFilter && !opts.noCache;
    if (isCacheable) {
      const cached = _apiCacheGet(path);
      if (cached !== undefined) return cached;
    }

    // Retry config: 2 attempts (1 automatic retry) on network errors or 5xx.
    // Client errors (4xx) and caller-aborted requests are not retried.
    // opts.retry = false skips the retry; opts.timeoutMs overrides the default.
    const maxAttempts = (opts.retry === false) ? 1 : 2;
    const timeoutMs   = (opts.timeoutMs != null) ? opts.timeoutMs : 14000;
    const callerSignal = opts.signal || null;
    let lastErr;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      // If the caller also supplies a signal, honour it by forwarding aborts.
      let callerListener;
      if (callerSignal) {
        callerListener = () => controller.abort();
        callerSignal.addEventListener('abort', callerListener, { once: true });
      }

      const fetchOpts = Object.assign({}, opts, { headers, signal: controller.signal });
      try {
        const res = await fetch(path, fetchOpts);
        clearTimeout(timer);
        let body = null;
        try { body = await res.json(); } catch (e) { body = null; }
        if (!res.ok) {
          const msg = (body && body.error) || ('HTTP ' + res.status);
          const err = new Error(msg);
          err.httpStatus = res.status;
          // Do not retry 4xx (client errors) — only network failures and 5xx.
          if (res.status >= 400 && res.status < 500) throw err;
          lastErr = err;
          if (attempt < maxAttempts) await _sleep(900 * attempt);
          continue;
        }
        const data = body && body.data;
        // Populate the client cache on success.
        if (isCacheable && data !== undefined) _apiCacheSet(path, data);
        return data;
      } catch (e) {
        clearTimeout(timer);
        if (callerSignal && callerListener) callerSignal.removeEventListener('abort', callerListener);
        // Caller-initiated abort: propagate immediately without retry.
        if (callerSignal && callerSignal.aborted) throw e;
        // 4xx errors raised inside the try-block: don't retry, propagate.
        if (e && e.httpStatus && e.httpStatus >= 400 && e.httpStatus < 500) throw e;
        if (e.name === 'AbortError') {
          lastErr = new Error('Request timed out — server may be busy. Retrying…');
          lastErr.isTimeout = true;
        } else {
          lastErr = e;
          // Mark as a network-class failure (no httpStatus) for the reconnect classifier.
          if (lastErr && lastErr.httpStatus == null) lastErr.isNetwork = true;
        }
        if (attempt < maxAttempts) await _sleep(900 * attempt);
      }
    }
    // Change the final timeout message to be friendlier.
    if (lastErr && lastErr.message && lastErr.message.includes('Retrying')) {
      lastErr.message = 'Request timed out — server may be busy, please try again.';
    }
    // Trigger the module-level reconnect banner when the failure looks like
    // the server is unreachable. Classify by structured fields (httpStatus,
    // isTimeout, isNetwork) instead of message regex so we don't miss real
    // 5xx errors that return human-readable bodies. 4xx are valid responses;
    // the healthz endpoint is excluded to avoid recursion.
    if (lastErr && !/^\/api\/(health|healthz)\b/.test(path)) {
      const status = lastErr.httpStatus;
      const isServerErr = typeof status === 'number' && status >= 500;
      const isClientErr = typeof status === 'number' && status >= 400 && status < 500;
      const looksDown = !isClientErr && (isServerErr || lastErr.isTimeout || lastErr.isNetwork);
      if (looksDown && MetaScope.reconnect && !MetaScope.reconnect.isActive()) {
        MetaScope.reconnect.start(_reloadCurrentPage);
      }
    }
    throw lastErr;
  }

  // ── Auto-reconnect service (module-level) ───────────────────────────────
  // Used by api() and the dashboard watchdog. When the server stops
  // responding we poll /api/healthz with exponential backoff (3 s → 15 s
  // cap) and re-run the supplied retry callback the moment it recovers.
  // A persistent banner keeps the user informed across pages.
  const reconnect = {
    _timer: null,
    _active: false,
    _retryFn: null,
    _bannerMsg: null,
    isActive() { return !!this._active; },
    start(retryFn, message) {
      // Always update the retry callback and message so the most recent caller wins.
      if (typeof retryFn === 'function') this._retryFn = retryFn;
      if (message) this._bannerMsg = message;
      if (this._active) return;
      this._active = true;
      this._showBanner();
      // Start with a 1 s delay before the first healthz poll so the banner
      // appears immediately and the user gets a fast retry when the server
      // is merely slow (not fully down).
      let delay = 3000;
      const maxDelay = 15000;
      const self = this;
      const poll = () => {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 5000);
        fetch('/api/healthz', { signal: ctrl.signal })
          .then(r => {
            clearTimeout(t);
            if (!self._active) return;
            if (r.ok) {
              const fn = self._retryFn;
              self.stop();
              try { (typeof fn === 'function' ? fn : _reloadCurrentPage)(); } catch (_) {}
            } else {
              delay = Math.min(Math.round(delay * 1.5), maxDelay);
              self._timer = setTimeout(poll, delay);
            }
          })
          .catch(() => {
            clearTimeout(t);
            if (!self._active) return;
            delay = Math.min(Math.round(delay * 1.5), maxDelay);
            self._timer = setTimeout(poll, delay);
          });
      };
      // First poll after 1 s — fast enough to auto-retry a slow server
      // without hammering it immediately.
      this._timer = setTimeout(poll, 1000);
    },
    stop() {
      this._active = false;
      clearTimeout(this._timer);
      this._timer = null;
      this._retryFn = null;
      this._bannerMsg = null;
      this._hideBanner();
    },
    _showBanner() {
      if (document.getElementById('md-reconnect-banner')) return;
      if (!document.getElementById('md-reconnect-style')) {
        const s = document.createElement('style');
        s.id = 'md-reconnect-style';
        s.textContent = '@keyframes md-spin{to{transform:rotate(360deg)}}';
        document.head.appendChild(s);
      }
      const el = document.createElement('div');
      el.id = 'md-reconnect-banner';
      el.style.cssText = [
        'position:fixed', 'bottom:0', 'left:0', 'right:0', 'z-index:9999',
        'background:linear-gradient(90deg,#1a1a2e,#16213e)',
        'color:#e2e8f0', 'padding:12px 20px',
        'display:flex', 'align-items:center', 'gap:12px',
        'box-shadow:0 -4px 20px rgba(0,0,0,0.4)',
        'font-size:14px', 'border-top:2px solid #e53e3e'
      ].join(';');
      const spinner = document.createElement('span');
      spinner.style.cssText = 'display:inline-block;width:16px;height:16px;border:2px solid rgba(255,255,255,0.25);border-top-color:#fff;border-radius:50%;animation:md-spin 0.8s linear infinite;flex-shrink:0';
      const msg = document.createElement('span');
      msg.textContent = this._bannerMsg || 'Server not responding — reconnecting automatically…';
      const btn = document.createElement('button');
      btn.textContent = 'Retry now';
      btn.style.cssText = 'margin-left:auto;padding:5px 14px;background:#3182ce;border:none;border-radius:6px;color:#fff;cursor:pointer;font-size:13px;font-weight:600;white-space:nowrap';
      const self = this;
      btn.addEventListener('click', () => {
        const fn = self._retryFn;
        self.stop();
        try { (typeof fn === 'function' ? fn : _reloadCurrentPage)(); } catch (_) {}
      });
      el.appendChild(spinner); el.appendChild(msg); el.appendChild(btn);
      document.body.appendChild(el);
      try { toast('Server not responding — reconnecting automatically…', 'warn'); } catch (_) {}
    },
    _hideBanner() {
      const el = document.getElementById('md-reconnect-banner');
      if (el) {
        el.style.transition = 'opacity 0.3s,transform 0.3s';
        el.style.opacity = '0';
        el.style.transform = 'translateY(100%)';
        setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 350);
      }
    }
  };
  MetaScope.reconnect = reconnect;

  // Global safety net: log unhandled promise rejections that slip through
  // catch blocks, and suppress spurious AbortError console noise.
  window.addEventListener('unhandledrejection', function (e) {
    if (e.reason && e.reason.name === 'AbortError') { e.preventDefault(); return; }
    console.warn('[MetaDetective] Unhandled rejection:', e.reason);
  });

  // ---------- Toast ----------
  function toast(message, type) {
    const host = document.getElementById('toast-host');
    if (!host) return;
    const el = document.createElement('div');
    el.className = 'toast ' + (type || '');
    el.textContent = message;
    host.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity 200ms'; }, 3500);
    setTimeout(() => { el.remove(); }, 4000);
  }

  // Show a persistent toast with Confirm / Cancel buttons.
  // onConfirm is called when the user clicks "Yes, refresh"; onCancel when they dismiss.
  function confirmToast(message, onConfirm, onCancel) {
    const host = document.getElementById('toast-host');
    if (!host) { onConfirm(); return; }
    const el = document.createElement('div');
    el.className = 'toast warn';
    el.innerHTML =
      '<div class="toast-msg">' + message + '</div>' +
      '<div class="toast-confirm-btns">' +
        '<button class="toast-btn toast-btn-confirm">Yes, refresh</button>' +
        '<button class="toast-btn toast-btn-cancel">Cancel</button>' +
      '</div>';
    host.appendChild(el);
    el.querySelector('.toast-btn-confirm').addEventListener('click', () => { el.remove(); onConfirm(); });
    el.querySelector('.toast-btn-cancel').addEventListener('click', () => { el.remove(); if (onCancel) onCancel(); });
  }

  // Show a persistent progress toast that can be updated or dismissed.
  function progressToast(message) {
    const host = document.getElementById('toast-host');
    if (!host) return { update() {}, dismiss() {} };
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = message;
    host.appendChild(el);
    return {
      update(msg) { el.textContent = msg; },
      dismiss() { el.style.opacity = '0'; el.style.transition = 'opacity 200ms'; setTimeout(() => { el.remove(); }, 300); }
    };
  }

  // ---------- Day state ----------
  // Valid day values: 'all', '1', '2'.  Persisted in sessionStorage only
  // (day preference is ephemeral; users re-choose each session).
  const _VALID_DAYS = new Set(['all', '1', '2']);
  const _DAY_KEY = 'mdDay';

  function _loadDay() {
    try {
      const raw = sessionStorage.getItem(_DAY_KEY);
      if (raw && _VALID_DAYS.has(raw)) return raw;
    } catch (e) { /* ignore */ }
    return 'all';
  }
  function _saveDay(d) {
    try { sessionStorage.setItem(_DAY_KEY, d); } catch (e) { /* ignore */ }
  }
  function getDay() { return _loadDay(); }
  function setDay(d) {
    if (!_VALID_DAYS.has(d)) d = 'all';
    _saveDay(d);
  }

  // ---------- Shared persistent card image cache ----------
  // Stored in sessionStorage so images don't need re-fetching on back-navigation
  // within the same session. Both dashboard and deckDetail use these helpers.
  const _IMG_SS_KEY = 'mdCardImageCache';
  let _persistImgCache = null;

  function _getPersistedImg(key) {
    if (!_persistImgCache) {
      try { _persistImgCache = JSON.parse(sessionStorage.getItem(_IMG_SS_KEY)) || {}; } catch { _persistImgCache = {}; }
    }
    return Object.prototype.hasOwnProperty.call(_persistImgCache, key) ? _persistImgCache[key] : undefined;
  }

  function _setPersistedImg(key, url) {
    if (!_persistImgCache) _persistImgCache = {};
    _persistImgCache[key] = url;
    try { sessionStorage.setItem(_IMG_SS_KEY, JSON.stringify(_persistImgCache)); } catch { /* storage full, ignore */ }
  }

  function initDaySelect(onChange) {
    const tabs = document.querySelectorAll('#day-tabs [data-day]');
    if (!tabs.length) return;
    // Activate the day tabs on pages that actually use the day filter.
    const dayTabsEl = document.getElementById('day-tabs');
    if (dayTabsEl) dayTabsEl.classList.remove('day-tabs--inactive');
    const current = getDay();

    // Mobile day filter dropdown: sync and wire up alongside the desktop pills.
    const daySelectEl = document.getElementById('day-select');
    if (daySelectEl) {
      daySelectEl.removeAttribute('disabled');
      daySelectEl.value = current;
      if (!daySelectEl.dataset.bound) {
        daySelectEl.dataset.bound = '1';
        daySelectEl.addEventListener('change', () => {
          const d = daySelectEl.value;
          setDay(d);
          tabs.forEach(b => b.classList.toggle('active', b.dataset.day === d));
          if (onChange) onChange(d);
        });
      }
    }

    tabs.forEach(btn => {
      btn.classList.toggle('active', btn.dataset.day === current);
      if (!btn.dataset.bound) {
        btn.dataset.bound = '1';
        btn.addEventListener('click', () => {
          const d = btn.dataset.day;
          setDay(d);
          tabs.forEach(b => b.classList.toggle('active', b.dataset.day === d));
          if (daySelectEl) daySelectEl.value = d;
          if (onChange) onChange(d);
        });
      }
    });
  }

  MetaScope.getDay   = getDay;
  MetaScope.setDay   = setDay;
  MetaScope.initDaySelect = initDaySelect;

  // ---------- Division state ----------
  // Valid division values — anything else falls back to 'all'.
  const _VALID_DIVISIONS = new Set(['all', 'masters', 'seniors', 'juniors']);
  const _DIVISION_KEY = 'mdDivision';

  function _loadDivision() {
    try {
      const raw = sessionStorage.getItem(_DIVISION_KEY) ||
                  localStorage.getItem(_DIVISION_KEY);
      if (raw && _VALID_DIVISIONS.has(raw)) return raw;
    } catch (e) { /* ignore */ }
    return 'all';
  }
  function _saveDivisionSession(d) {
    try { sessionStorage.setItem(_DIVISION_KEY, d); } catch (e) { /* ignore */ }
  }

  // Flush the final division to localStorage when the tab closes so the next
  // browser session can restore it.
  window.addEventListener('beforeunload', function () {
    try {
      const d = sessionStorage.getItem(_DIVISION_KEY);
      if (d && _VALID_DIVISIONS.has(d)) localStorage.setItem(_DIVISION_KEY, d);
    } catch (e) { /* ignore */ }
  });

  function getDivision() {
    const url = new URL(window.location.href);
    const param = (url.searchParams.get('division') || '').toLowerCase();
    if (param && _VALID_DIVISIONS.has(param)) return param;
    // No URL param — restore from persisted preference.
    return _loadDivision();
  }
  function setDivision(d) {
    // Guard: invalid or undefined values silently fall back to 'all' so a
    // mis-wired event handler can never write "division=undefined" into the URL.
    if (!_VALID_DIVISIONS.has(d)) d = 'all';
    const url = new URL(window.location.href);
    if (d === 'all') url.searchParams.delete('division');
    else url.searchParams.set('division', d);
    window.history.replaceState({}, '', url);
    _saveDivisionSession(d);
  }

  async function initDivisionTabs(onChange) {
    const current = getDivision();
    // Seed sessionStorage with the resolved division (covers the case where
    // only localStorage had the value and the user never clicks a tab before
    // the tab closes — beforeunload will still flush the right value).
    _saveDivisionSession(current);
    // Select only by [data-division] attribute — day pills have [data-day]
    // and are never returned by this selector, regardless of shared CSS classes.
    document.querySelectorAll('[data-division]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.division === current);
      // Guard against duplicate listeners when init() is called more than once
      // (e.g. navigating away and back without a full page reload).
      if (btn.dataset.divBound) return;
      btn.dataset.divBound = '1';
      btn.addEventListener('click', () => {
        document.querySelectorAll('[data-division]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        setDivision(btn.dataset.division);
        const ds = document.getElementById('div-select');
        if (ds) ds.value = btn.dataset.division;
        if (onChange) onChange(btn.dataset.division);
      });
    });
    // Mobile division dropdown — mirrors the tab buttons.
    const divSelect = document.getElementById('div-select');
    if (divSelect) {
      divSelect.value = current;
      if (!divSelect.dataset.divBound) {
        divSelect.dataset.divBound = '1';
        divSelect.addEventListener('change', () => {
          const d = divSelect.value;
          document.querySelectorAll('[data-division]').forEach(b => b.classList.toggle('active', b.dataset.division === d));
          setDivision(d);
          if (onChange) onChange(d);
        });
      }
    }
    // Await tournament multi-select so URL ?t= param is applied to state
    // BEFORE callers invoke their first this.load() call.  Without this await,
    // the first data fetch on a shared link (e.g. /?t=2) would still use the
    // stale stored selection instead of the URL-specified tournament.
    await initTournamentMulti(() => { if (onChange) onChange(getDivision()); });
    // populateDivisionCounts runs here — after tournament state is final.
    populateDivisionCounts();

  }

  async function populateDivisionCounts() {
    const els = document.querySelectorAll('[data-div-count]');
    if (!els.length) return;
    try {
      // Use api() so the tournament-multi filter is applied to division counts.
      const counts = await api('/api/division-counts');
      els.forEach(el => {
        const k = el.dataset.divCount;
        const n = counts[k];
        if (typeof n === 'number') el.textContent = '(' + n.toLocaleString() + ')';
      });
    } catch (e) { /* silent — pills still work without counts */ }
  }

  // ---------- Tournament single-select ----------
  // Always visible once at least one tournament has been scraped.
  // "All Tournaments" is the default (empty selection = combine all).
  // Selecting one tournament filters every analytics API to that event only.
  // State is stored as a Set<number> with 0 or 1 elements for compatibility
  // with the existing api() helper that appends ?tournament_ids=.
  async function initTournamentMulti(onChange) {
    const wrap = document.getElementById('tournament-multi');
    if (!wrap) return;
    let list = [];
    try { list = await api('/api/settings/tournaments-list'); }
    catch (e) { wrap.hidden = true; return; }
    list = list || [];

    // Hide only when no scraped tournaments exist yet.
    if (!list.length) {
      wrap.hidden = true;
      MetaScope.state.tournamentIds.clear();
      _saveTournamentIds();
      return;
    }

    // Single-select: prune stale IDs and cap to at most one selection.
    const validIds = new Set(list.map(t => t.id));
    Array.from(MetaScope.state.tournamentIds).forEach(id => {
      if (!validIds.has(id)) MetaScope.state.tournamentIds.delete(id);
    });
    if (MetaScope.state.tournamentIds.size > 1) {
      const first = Array.from(MetaScope.state.tournamentIds)[0];
      MetaScope.state.tournamentIds.clear();
      MetaScope.state.tournamentIds.add(first);
    }
    _saveTournamentIds();

    // URL param ?t= takes precedence over stored state (enables shareable links).
    const urlTid = _getTournamentFromUrl();
    if (urlTid !== undefined) {
      MetaScope.state.tournamentIds.clear();
      if (urlTid !== null && validIds.has(urlTid)) {
        MetaScope.state.tournamentIds.add(urlTid);
      }
      _saveTournamentIds();
    }
    // Sync current state → URL so that navigating within the app keeps the param.
    _setTournamentUrl(
      MetaScope.state.tournamentIds.size === 1
        ? Array.from(MetaScope.state.tournamentIds)[0]
        : null
    );

    wrap.hidden = false;
    const trigger = document.getElementById('tm-trigger');
    const popover = document.getElementById('tm-popover');
    const labelEl = document.getElementById('tm-label');
    const optsHost = document.getElementById('tm-options');

    function getSelectedId() {
      return MetaScope.state.tournamentIds.size === 1
        ? Array.from(MetaScope.state.tournamentIds)[0]
        : null;
    }

    function renderLabel() {
      const id = getSelectedId();
      const mobileTitle = document.getElementById('mobile-topbar-title');
      if (id === null) {
        const countTag = list.length > 1 ? ' (' + list.length + ')' : '';
        labelEl.textContent = 'All Tournaments' + countTag;
        if (mobileTitle) mobileTitle.textContent = 'All Tournaments' + countTag;
        trigger.classList.remove('tm-trigger--active');
      } else {
        const t = list.find(x => x.id === id);
        // Show city name (first part of location) when available, else use full name.
        let label = t ? t.name : 'Tournament';
        if (t && t.location) {
          const city = t.location.split(',')[0].trim();
          if (city) label = city;
        }
        labelEl.textContent = label;
        if (mobileTitle) mobileTitle.textContent = t ? t.name : 'MetaDetective';
        trigger.classList.add('tm-trigger--active');
      }
    }

    function renderOptions() {
      const sel = getSelectedId();
      const isAll = sel === null;
      const rows = [
        '<div class="tm-opt tm-opt-all' + (isAll ? ' selected' : '') + '" data-tid="all">' +
          '<span class="tm-opt-info">' +
            '<span class="tm-opt-name-row">' +
              '<span class="tm-opt-name">All Tournaments</span>' +
              '<span class="tm-opt-date tm-opt-all-count">' + list.length + ' tournament' + (list.length !== 1 ? 's' : '') + ' combined</span>' +
            '</span>' +
          '</span>' +
        '</div>',
        '<div class="tm-opts-divider"></div>',
      ];
      list.forEach(t => {
        const isSel = t.id === sel;
        rows.push(
          '<div class="tm-opt' + (isSel ? ' selected' : '') + '" data-tid="' + t.id + '">' +
            '<span class="tm-opt-info">' +
              '<span class="tm-opt-name-row">' +
                '<span class="tm-opt-name">' + escapeHtml(t.name) + '</span>' +
              '</span>' +
              (t.date ? '<span class="tm-opt-date">' + escapeHtml(t.date) + '</span>' : '') +
            '</span>' +
          '</div>'
        );
      });
      optsHost.innerHTML = rows.join('');
    }

    renderOptions();
    renderLabel();

    if (!trigger.dataset.bound) {
      trigger.dataset.bound = '1';
      trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = popover.hidden;
        popover.hidden = !willOpen;
        trigger.setAttribute('aria-expanded', String(willOpen));
      });
      document.addEventListener('click', (e) => {
        if (!wrap.contains(e.target)) {
          popover.hidden = true;
          trigger.setAttribute('aria-expanded', 'false');
        }
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !popover.hidden) {
          popover.hidden = true;
          trigger.setAttribute('aria-expanded', 'false');
        }
      });
    }

    // Reload whichever page is currently active after a successful scrape.
    // Shows a "Data updated" toast and calls the page module's .load() method.
    function _reloadCurrentPage() {
      // New data on the server — flush the client cache so every section
      // re-fetches fresh results instead of serving stale pre-scrape values.
      clearApiCache();
      if (document.getElementById('matchup-matrix') &&
          MetaScope.dashboard && MetaScope.dashboard.load) {
        toast('Data updated', 'success');
        MetaScope.dashboard.load();
      } else if (document.getElementById('players-table') &&
          MetaScope.players && MetaScope.players.load) {
        toast('Data updated', 'success');
        MetaScope.players.load();
      } else if (document.getElementById('matches-table') &&
          MetaScope.matches && MetaScope.matches.load) {
        toast('Data updated', 'success');
        MetaScope.matches.load();
      } else if (document.getElementById('decks-table') &&
          MetaScope.decksList && MetaScope.decksList.load) {
        toast('Data updated', 'success');
        MetaScope.decksList.load();
      } else if (document.getElementById('archetype-data') &&
          MetaScope.deckDetail && MetaScope.deckDetail.load) {
        toast('Data updated', 'success');
        MetaScope.deckDetail.load();
      } else if (document.getElementById('player-id-data') &&
          MetaScope.playerDetail && MetaScope.playerDetail.load) {
        toast('Data updated', 'success');
        MetaScope.playerDetail.load();
      }
      if (MetaScope.settings && MetaScope.settings.loadSetCodeGaps) {
        MetaScope.settings.loadSetCodeGaps();
      }
    }

    optsHost.onclick = (e) => {
      const row = e.target.closest('[data-tid]');
      if (!row) return;
      const raw = row.dataset.tid;
      MetaScope.state.tournamentIds.clear();
      if (raw !== 'all') MetaScope.state.tournamentIds.add(parseInt(raw, 10));
      _saveTournamentIds();
      // Keep ?t= in sync so the address bar always produces a shareable link.
      _setTournamentUrl(
        MetaScope.state.tournamentIds.size === 1
          ? Array.from(MetaScope.state.tournamentIds)[0]
          : null
      );
      // New tournament scope — flush the client cache so stale results from
      // the previous scope are never served for the new one.
      clearApiCache();
      renderOptions();
      renderLabel();
      populateDivisionCounts();
      popover.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      if (onChange) onChange();
    };
  }
  MetaScope.initTournamentMulti = initTournamentMulti;

  // ---------- Sticky/compact division bar + auto-hide global nav ----------
  // The tournament nav (filters-bar) is always sticky at the top of the
  // viewport. The global nav (topbar) hides on scroll-down and reappears
  // on scroll-up — signalling the user's intent to navigate away.
  function initStickyDivisionBar() {
    const topbar = document.querySelector('.topbar');
    const bar = document.getElementById('division-bar');
    if (!bar) return;

    let topbarH = topbar ? Math.round(topbar.getBoundingClientRect().height) : 64;

    function setTopbarH(px) {
      document.documentElement.style.setProperty('--topbar-h', px + 'px');
    }
    setTopbarH(topbarH);

    window.addEventListener('resize', () => {
      topbarH = topbar ? Math.round(topbar.getBoundingClientRect().height) : 64;
      // If topbar is currently visible, keep --topbar-h in sync.
      if (!topbar || !topbar.classList.contains('topbar-hidden')) {
        setTopbarH(topbarH);
      }
    });

    // Compact thresholds for the division bar (hysteresis prevents flicker).
    const COMPACT_AT = 120;
    const EXPAND_AT  = 60;
    // Only hide the topbar after the user has scrolled past this offset so
    // it doesn't vanish immediately on tiny movements.
    const HIDE_AT = 80;

    let lastY   = window.scrollY || 0;
    let ticking = false;

    function update() {
      ticking = false;
      const y  = window.scrollY || window.pageYOffset || 0;
      const dy = y - lastY;
      lastY = y;

      // Auto-hide / restore the topbar based on scroll direction.
      // On mobile the logo bar hides; the two-tier filter bar (tournament +
      // division) remains sticky so users always have those controls.
      if (topbar) {
        const isHidden = topbar.classList.contains('topbar-hidden');
        if (!isHidden && dy > 0 && y > HIDE_AT) {
          // Scrolling down past the threshold — slide topbar off-screen.
          topbar.classList.add('topbar-hidden');
          setTopbarH(0);
        } else if (isHidden && (dy < 0 || y <= 10)) {
          // Scrolling up, or back at the very top — restore topbar.
          topbar.classList.remove('topbar-hidden');
          setTopbarH(topbarH);
        }
      }
    }

    window.addEventListener('scroll', () => {
      if (!ticking) {
        window.requestAnimationFrame(update);
        ticking = true;
      }
    }, { passive: true });
    update();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initStickyDivisionBar);
  } else {
    initStickyDivisionBar();
  }

  // ---------- Sortable tables ----------
  function makeSortable(table, render) {
    if (!table) return;
    const ths = table.querySelectorAll('thead th[data-sort]');
    ths.forEach(th => {
      th.classList.add('sortable-th');
      if (th.dataset.numeric !== undefined) th.classList.add('numeric');
      th.addEventListener('click', () => {
        const key = th.dataset.sort;
        const isNum = th.dataset.numeric !== undefined;
        let dir = 'asc';
        if (th.classList.contains('sort-asc')) dir = 'desc';
        ths.forEach(o => o.classList.remove('sort-asc', 'sort-desc'));
        th.classList.add(dir === 'asc' ? 'sort-asc' : 'sort-desc');
        render(key, dir, isNum);
      });
    });
  }

  function sortRows(rows, key, dir, numeric) {
    const sign = dir === 'asc' ? 1 : -1;
    return rows.slice().sort((a, b) => {
      let va = a[key], vb = b[key];
      if (va == null) va = numeric ? -Infinity : '';
      if (vb == null) vb = numeric ? -Infinity : '';
      if (numeric) return (va - vb) * sign;
      return String(va).localeCompare(String(vb)) * sign;
    });
  }

  // ---------- Last-updated timestamp (Settings page) ----------
  function _formatLastUpdated(iso) {
    if (!iso) return 'Last updated: never';
    try {
      const d = new Date(iso.endsWith('Z') || /[+-]\d\d:?\d\d$/.test(iso) ? iso : iso + 'Z');
      if (isNaN(d.getTime())) return 'Last updated: never';
      return 'Last updated: ' + d.toLocaleString(undefined, {
        month: 'short', day: 'numeric', year: 'numeric',
        hour: 'numeric', minute: '2-digit'
      });
    } catch (e) { return 'Last updated: never'; }
  }
  async function _loadLastUpdated() {
    const el = document.getElementById('refresh-last-updated');
    if (!el) return;
    try {
      const h = await api('/api/health');
      el.textContent = _formatLastUpdated(h && h.last_scraped_at);
    } catch (e) { /* silent */ }
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fadeInImages(container) {
    container.querySelectorAll('img.arch-thumb').forEach(img => {
      if (img.complete && img.naturalWidth) {
        img.classList.add('loaded');
      } else if (img.complete) {
        img.classList.add('loaded', 'arch-thumb-ph');
      } else {
        img.onload  = () => img.classList.add('loaded');
        img.onerror = () => img.classList.add('loaded', 'arch-thumb-ph');
      }
    });
    container.querySelectorAll('.callout-art').forEach(el => {
      const m = el.style.backgroundImage && el.style.backgroundImage.match(/url\(['"]?([^'")\s]+)['"]?\)/);
      if (!m) { el.classList.add('loaded'); return; }
      const probe = new Image();
      probe.onload  = () => el.classList.add('loaded');
      probe.onerror = () => el.classList.add('loaded');
      probe.src = m[1];
    });
  }

  function formatRecord(p) {
    return (p.record_wins || 0) + '-' + (p.record_losses || 0) +
      ((p.record_ties || 0) > 0 ? '-' + p.record_ties : '');
  }

  function archetypeLink(name) {
    if (!name) return '<span class="muted">Unknown</span>';
    const n = encodeURIComponent(name);
    return '<a class="archetype-link" href="/decks/' + n + '">' + escapeHtml(name) + '</a>';
  }

  function divisionLabel(d) {
    if (!d) return '<span class="muted">—</span>';
    return '<span class="badge muted">' + escapeHtml(d) + '</span>';
  }

  function consistencyColor(score) {
    if (score >= 70) return 'success';
    if (score >= 40) return '';
    return 'warn';
  }

  function countryFlag(code) {
    if (!code || typeof code !== 'string') return '';
    const c = code.toUpperCase();
    if (c.length !== 2 || !/^[A-Z]{2}$/.test(c)) return '';
    const A = 0x41;
    const base = 0x1F1E6;
    return String.fromCodePoint(base + (c.charCodeAt(0) - A), base + (c.charCodeAt(1) - A));
  }

  // ---------- Generic full-screen modal helper ----------
  function openModal(modalEl) {
    if (!modalEl) return;
    modalEl.classList.remove('hidden');
    document.body.classList.add('modal-open');
    const onKey = (e) => { if (e.key === 'Escape') closeModal(modalEl, onKey); };
    modalEl._escHandler = onKey;
    document.addEventListener('keydown', onKey);
    modalEl.querySelectorAll('[data-close]').forEach(el => {
      el.onclick = () => closeModal(modalEl, onKey);
    });
  }
  function closeModal(modalEl, onKey) {
    modalEl.classList.add('hidden');
    document.body.classList.remove('modal-open');
    if (onKey) document.removeEventListener('keydown', onKey);
    else if (modalEl._escHandler) {
      document.removeEventListener('keydown', modalEl._escHandler);
      modalEl._escHandler = null;
    }
  }

  // Render the long-tail (cumulative > 80% by usage_share) inside a <details>.
  function splitByUsageThreshold(rows, threshold) {
    if (!rows || !rows.length) return { head: [], tail: [], tailShare: 0 };
    const sorted = rows.slice().sort((a, b) => b.usage_share - a.usage_share);
    const head = [];
    const tail = [];
    let cum = 0;
    sorted.forEach(r => {
      if (cum < threshold) { head.push(r); cum += r.usage_share || 0; }
      else { tail.push(r); }
    });
    const tailShare = tail.reduce((s, r) => s + (r.usage_share || 0), 0);
    return { head, tail, tailShare };
  }

  function renderArchetypeRow(r) {
    const variantBadge = (r.variant_count && r.variant_count > 1)
      ? '<span class="family-pill" title="Merged from ' + r.variant_count + ' variants">⊕ ' + r.variant_count + ' variants</span>'
      : '';
    const thumbHtml = r.card_image_url
      ? '<img class="arch-thumb" src="' + escapeHtml(r.card_image_url) + '" alt="" loading="lazy">'
      : '<div class="arch-thumb arch-thumb-ph"></div>';
    return '<tr data-archetype="' + escapeHtml(r.archetype) + '">' +
      '<td><div class="arch-name-cell">' + thumbHtml + '<span title="' + escapeHtml(r.archetype) + '">' + archetypeLink(r.archetype) + ' ' + variantBadge + categoryBadgeHtml(r.card_category || null) + '</span></div></td>' +
      '<td class="numeric">' + r.player_count + '</td>' +
      '<td class="numeric">' + r.usage_share.toFixed(1) + '%</td>' +
      '<td class="numeric">' + r.win_rate.toFixed(1) + '%</td>' +
      '<td class="numeric">' + (r.avg_placing != null ? r.avg_placing.toFixed(1) : '—') + '</td>' +
      '<td class="numeric">' + r.day2_conversion.toFixed(0) + '%</td>' +
      '<td class="numeric"><span class="badge ' + consistencyColor(r.consistency_score) + '">' +
        r.consistency_score.toFixed(0) + '</span></td>' +
      '</tr>';
  }

  // Wire up the Families/Variants segmented toggle inside any container.
  function initSegToggle(rootSelector, mode, onChange) {
    const root = (typeof rootSelector === 'string') ? document.querySelector(rootSelector) : rootSelector;
    if (!root) return;
    const btns = root.querySelectorAll('.seg-btn');
    btns.forEach(b => b.classList.toggle('is-active', b.dataset.mode === mode));
    btns.forEach(b => {
      b.onclick = () => {
        if (b.classList.contains('is-active')) return;
        btns.forEach(x => x.classList.remove('is-active'));
        b.classList.add('is-active');
        onChange(b.dataset.mode);
      };
    });
  }

  // Pick one "most interesting" archetype to feature on the dashboard preview.
  function pickHeadlineInsight(stats) {
    if (!stats || !stats.length) return null;
    // Priority 1: an overrepresented underperformer with reasonable sample.
    const underperf = stats.filter(s => s.underperforming && s.games >= 30)
      .sort((a, b) => (b.usage_share - a.usage_share));
    if (underperf.length) {
      const s = underperf[0];
      return {
        kind: 'underperformer',
        title: s.archetype + ' — overplayed but underperforming',
        body: 'Used by ' + s.usage_share.toFixed(1) + '% of the field but winning only ' +
              s.win_rate.toFixed(1) + '% of games (' + s.games + ' games sampled).',
        archetype: s.archetype,
        tone: 'warn',
      };
    }
    // Priority 2: hidden gem — low usage (< median), high WR, decent sample.
    const sorted = stats.slice().sort((a, b) => a.usage_share - b.usage_share);
    const medianUsage = sorted[Math.floor(sorted.length / 2)].usage_share;
    const gems = stats.filter(s => s.usage_share < medianUsage && s.games >= 50 && s.win_rate >= 55)
      .sort((a, b) => b.win_rate - a.win_rate);
    if (gems.length) {
      const s = gems[0];
      return {
        kind: 'gem',
        title: s.archetype + ' — hidden gem',
        body: 'Only ' + s.usage_share.toFixed(1) + '% of the field plays it, yet it wins ' +
              s.win_rate.toFixed(1) + '% of games (' + s.games + ' games sampled).',
        archetype: s.archetype,
        tone: 'success',
      };
    }
    // Fallback: top dog — highest player count.
    const top = stats.slice().sort((a, b) => b.player_count - a.player_count)[0];
    return {
      kind: 'topdog',
      title: top.archetype + ' — leading the meta',
      body: 'The most-played archetype at ' + top.usage_share.toFixed(1) +
            '% usage and a ' + top.win_rate.toFixed(1) + '% win rate.',
      archetype: top.archetype,
      tone: 'primary',
    };
  }

  // Helper: generate a small inline category pill for table rows and headers.
  // Returns an empty string when category is null/undefined.
  // The CSS class suffix is built from a fixed whitelist so unknown future
  // values cannot inject unexpected class names.
  function categoryBadgeHtml(category) {
    if (!category) return '';
    const KNOWN = { trainer: 'trainer', energy: 'energy', item: 'item' };
    const slug = KNOWN[category.toLowerCase()] || 'other';
    return '<span class="arch-cat-badge badge-cat-' + slug + '">' + escapeHtml(category) + '</span>';
  }

  // Helper: generate a card-art-missing placeholder HTML string.
  // Shows a Pokeball silhouette + initials only when the name has >= 2 words.
  // When `category` is provided (e.g. "Trainer", "Energy") a coloured badge is
  // shown instead of initials so the user knows why there is no card art.
  function artPlaceholderHtml(name, category) {
    const words = (name || '').split(/[\s\/\-]+/).filter(Boolean);
    const initials = (!category && words.length >= 2)
      ? words.slice(0, 2).map(function(w) { return w[0].toUpperCase(); }).join('')
      : '';
    const tooltip = escapeHtml(name ? 'No card art for \u201c' + name + '\u201d' : 'No card art');
    const badgeHtml = category
      ? '<span class="art-placeholder-badge badge-cat-' + category.toLowerCase() + '">' + escapeHtml(category) + '</span>'
      : '';
    return '<div class="art-placeholder" title="' + tooltip + '">' +
      '<svg class="art-placeholder-ball" viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
        '<circle cx="16" cy="16" r="13.5" stroke="currentColor" stroke-width="1.5" fill="none"/>' +
        '<path d="M2.5 16 A13.5 13.5 0 0 1 29.5 16Z" fill="currentColor" fill-opacity="0.2"/>' +
        '<rect x="2.5" y="14.75" width="27" height="2.5" rx="1.25" fill="currentColor" fill-opacity="0.4"/>' +
        '<circle cx="16" cy="16" r="4.5" stroke="currentColor" stroke-width="1.5" fill="currentColor" fill-opacity="0.1"/>' +
        '<circle cx="16" cy="16" r="2" fill="currentColor"/>' +
      '</svg>' +
      badgeHtml +
      (initials ? '<span class="art-placeholder-initials">' + initials + '</span>' : '') +
      '</div>';
  }

  MetaScope.dashboard = {
    state: {
      stats: [], sortKey: 'player_count', sortDir: 'desc', sortNumeric: true,
      mode: 'family',                  // dashboard-wide default
      modalMode: 'family',             // archetype modal mode
      modalSortKey: 'player_count', modalSortDir: 'desc', modalSortNumeric: true,
      modalSearch: '',
      chartMode: 'family',             // chart modal mode
      chartHighlight: '',
      convModalMode: 'family',         // conversion modal mode (may differ from main mode)
      convModalData: null,             // loaded conversion rows for the modal's current mode
    },
    async init() {
      await initDivisionTabs(() => this.load());
      initDaySelect(() => this.load());
      await this.load();
      const table = document.getElementById('archetype-table');
      makeSortable(table, (key, dir, numeric) => {
        this.state.sortKey = key; this.state.sortDir = dir; this.state.sortNumeric = numeric;
        this.renderTable();
      });
      document.querySelectorAll('#archetype-table thead th').forEach(th => {
        if (th.dataset.sort === 'player_count') th.classList.add('sort-desc');
      });
      // Wire modal openers.
      const openChart = document.getElementById('open-meta-chart-btn');
      if (openChart) openChart.addEventListener('click', () => this.openChartModal());
      const openArch = document.getElementById('open-archetype-modal-btn');
      if (openArch) openArch.addEventListener('click', () => this.openArchetypeModal());
      const openConv = document.getElementById('open-conversion-modal-btn');
      if (openConv) openConv.addEventListener('click', () => this.openConversionModal());
      // Wire up the conversion modal search.
      const convSearch = document.getElementById('conversion-modal-search');
      if (convSearch) {
        convSearch.addEventListener('input', () => {
          this._filterConversionModalTable(convSearch.value);
        });
      }
    },
    // Generation counter: incremented on every load() call so callbacks from
    // a previous (stale) request don't overwrite a newer load's results.
    _loadGen: 0,
    // AbortController for the current in-flight batch of requests.
    // Aborted on every new load() so stale requests are cancelled immediately
    // rather than queuing in Gunicorn's thread pool.
    _loadCtrl: null,
    _loadDebounce: null,

    // ── Page-level progress bar helpers ─────────────────────────────────
    _bar: null,
    _barPct: 0,
    _barTimer: null,
    _barRemoveTimer: null,   // tracked so _barStart() can cancel a pending removal
    _barStart() {
      // Cancel any in-flight removal from a previous _barDone() call so the
      // bar isn't deleted moments after we've just reset it for a new load.
      clearTimeout(this._barRemoveTimer);
      this._barRemoveTimer = null;

      let wrap = document.getElementById('md-load-bar-wrap');
      if (!wrap) {
        wrap = document.createElement('div');
        wrap.id = 'md-load-bar-wrap';
        const bar = document.createElement('div');
        bar.id = 'md-load-bar';
        wrap.appendChild(bar);
        document.body.appendChild(wrap);
      }
      const bar = document.getElementById('md-load-bar');
      bar.classList.remove('md-bar-done');
      bar.style.opacity = '1';
      wrap.style.opacity = '1';
      this._barPct = 5;
      bar.style.width = this._barPct + '%';
      // Fake-advance to 30% over 2 s so there's always visible motion.
      clearTimeout(this._barTimer);
      const self = this;
      this._barTimer = setTimeout(() => self._barAdv(30, 2000), 100);
    },
    _barAdv(target, ms) {
      const bar = document.getElementById('md-load-bar');
      if (!bar) return;
      this._barPct = Math.max(this._barPct, target);
      bar.style.width = this._barPct + '%';
      bar.style.transition = 'width ' + ms + 'ms cubic-bezier(0.4,0,0.2,1), opacity 300ms ease';
    },
    _barDone() {
      clearTimeout(this._barTimer);
      const bar = document.getElementById('md-load-bar');
      if (!bar) return;
      bar.classList.add('md-bar-done');
      // Track the removal timer so _barStart() can cancel it if load() is
      // called again before the 700 ms fade finishes (rapid filter toggling).
      const self = this;
      self._barRemoveTimer = setTimeout(() => {
        self._barRemoveTimer = null;
        const wrap = document.getElementById('md-load-bar-wrap');
        if (wrap) {
          wrap.style.opacity = '0';
          setTimeout(() => { if (wrap.parentNode) wrap.parentNode.removeChild(wrap); }, 400);
        }
      }, 700);
    },

    async load() {
      // Cancel any requests still in flight from the previous load() call.
      if (this._loadCtrl) this._loadCtrl.abort();
      this._loadCtrl = new AbortController();
      const signal = this._loadCtrl.signal;

      const gen = ++this._loadGen;
      const self = this;
      const div = getDivision();
      const merge = this.state.mode;

      // Show progress bar immediately so the user sees instant feedback.
      this._barStart();

      // Reset every section to a loading skeleton immediately.
      const tbody = document.querySelector('#archetype-table tbody');
      if (tbody) tbody.innerHTML = '<tr><td colspan="8" class="muted">Loading…</td></tr>';
      const carousel = document.getElementById('insights-carousel');
      // Use skeleton slides (not plain text) so the carousel container keeps its
      // height during the fetch — prevents the jarring layout jump.
      if (carousel) {
        carousel.innerHTML =
          '<div class="insight-slide insight-slide--skeleton"></div>' +
          '<div class="insight-slide insight-slide--skeleton"></div>' +
          '<div class="insight-slide insight-slide--skeleton"></div>';
        carousel.style.transform = '';
      }
      const callouts = document.getElementById('callout-stack');
      if (callouts) callouts.innerHTML = '<div class="muted" style="padding:14px">Loading callouts…</div>';
      const matrixEl = document.getElementById('matchup-matrix');
      if (matrixEl) matrixEl.innerHTML = '<div class="muted" style="padding:14px">Loading matrix…</div>';
      // Reset the AMM stats section to its skeleton while loading.
      const ammStats = document.getElementById('amm-stats');
      if (ammStats) ammStats.innerHTML =
        '<div class="amm-loading">' +
          '<div class="amm-skel amm-skel--w80"></div>' +
          '<div class="amm-skel amm-skel--w60"></div>' +
          '<div class="amm-skel amm-skel--w70"></div>' +
        '</div>';

      // Remove any leftover retry button from a previous stalled load.
      this._clearRetryBtn();

      // Debounce: wait 300 ms before sending requests.
      // Rapid filter clicks no longer flood the server with concurrent batches.
      // IMPORTANT: also resolve on abort so the awaiting promise never hangs
      // forever if a newer load() call fires and cancels this one mid-wait.
      clearTimeout(this._loadDebounce);
      await new Promise(resolve => {
        this._loadDebounce = setTimeout(resolve, 300);
        signal.addEventListener('abort', resolve, { once: true });
      });
      if (signal.aborted) { this._barDone(); return; }

      // Track which sections have resolved so the watchdog knows what's done.
      const resolved = { stats: false, insights: false, matrix: false, conv: false, amm: false };
      const TOTAL_SECTIONS = 5;
      let doneCount = 0;
      const onSection = () => {
        doneCount++;
        // Advance bar: 30% baseline + up to 65% distributed across sections.
        const pct = 30 + Math.round((doneCount / TOTAL_SECTIONS) * 65);
        self._barAdv(pct, 350);
      };

      // ── Progressive rendering: fire all sections in parallel but render each
      //    section the moment ITS promise settles, rather than waiting for all.
      const statsP = api('/api/meta?division=' + div + '&merge=' + merge, { timeoutMs: 45000, signal })
        .then(stats => {
          if (gen !== self._loadGen) return;
          resolved.stats = true; onSection();
          if (stats != null) self.state.stats = stats;
          self.renderTable();
          self.renderScatterAndCallouts();
        })
        .catch(e => {
          if (gen !== self._loadGen) return;
          resolved.stats = true; onSection();
          if (tbody) tbody.innerHTML = '<tr><td colspan="8" class="muted">Could not load stats — ' + escapeHtml(e.message || '') + '</td></tr>';
          if (!signal.aborted) toast('Could not load archetype stats: ' + (e.message || 'unknown error'), 'error');
        });

      const insightsP = api('/api/insights?division=' + div + '&merge=' + merge, { timeoutMs: 45000, signal })
        .then(insights => {
          if (gen !== self._loadGen) return;
          resolved.insights = true; onSection();
          self.renderInsightsCarousel(insights || []);
        })
        .catch(e => {
          if (gen !== self._loadGen) return;
          resolved.insights = true; onSection();
          if (carousel) carousel.innerHTML = '<div class="muted" style="padding:14px">Could not load insights.</div>';
          if (!signal.aborted) toast('Could not load insights: ' + (e.message || 'unknown error'), 'error');
        });

      const matrixP = api('/api/matchup-matrix?division=' + div + '&merge=' + merge, { timeoutMs: 45000, signal })
        .then(matrix => {
          if (gen !== self._loadGen) return;
          resolved.matrix = true; onSection();
          if (matrix != null) self.state.matrix = matrix;
          self.renderMobileMatchupList();
          if (window.MetaScopeCharts) MetaScopeCharts.matrix('matchup-matrix', self.state.matrix);
        })
        .catch(e => {
          if (gen !== self._loadGen) return;
          resolved.matrix = true; onSection();
          if (!signal.aborted) toast('Could not load matchup matrix: ' + (e.message || 'unknown error'), 'error');
        });

      const conversionP = api('/api/conversion?division=' + div + '&merge=' + merge, { timeoutMs: 30000, signal })
        .then(convRows => {
          if (gen !== self._loadGen) return;
          resolved.conv = true; onSection();
          self.state.conversion = convRows || [];
          self.renderConversionGrid();
        })
        .catch(() => {
          if (gen !== self._loadGen) return;
          resolved.conv = true; onSection();
          const grid = document.getElementById('conversion-grid');
          if (grid) grid.innerHTML = '<div class="muted" style="padding:14px">No conversion data yet — requires Day 2 tournament data.</div>';
        });

      const antiMetaP = api('/api/anti-meta?division=' + div, { timeoutMs: 30000, signal })
        .then(data => {
          if (gen !== self._loadGen) return;
          resolved.amm = true; onSection();
          self.renderAntiMeta(data);
        })
        .catch(() => {
          if (gen !== self._loadGen) return;
          resolved.amm = true; onSection();
          const el = document.getElementById('amm-stats');
          if (el) el.innerHTML = '<div class="amm-no-data">Could not load data.</div>';
        });

      // Tier-1 watchdog (8 s): update still-pending skeletons so the user
      // knows the server is computing, not dead.  Fires well before the
      // reconnect banner so there is always visible feedback on slow cold starts.
      const slowTimer = setTimeout(() => {
        if (gen !== self._loadGen) return;
        if (!resolved.stats && tbody)
          tbody.innerHTML = '<tr><td colspan="8" class="muted" style="padding:20px;text-align:center">⏳ Still computing — server is working on it…</td></tr>';
        if (!resolved.insights && carousel)
          carousel.innerHTML = '<div class="muted" style="padding:20px;text-align:center">⏳ Computing insights — almost there…</div>';
        if (!resolved.matrix && matrixEl)
          matrixEl.innerHTML = '<div class="muted" style="padding:20px;text-align:center">⏳ Computing matchup matrix…</div>';
      }, 8000);

      // Tier-2 watchdog (18 s): start the auto-reconnect loop which polls
      // /api/healthz and re-runs load() as soon as the server responds.
      // Message distinguishes "slow compute" from "server down" so users aren't
      // confused.
      const watchdog = setTimeout(() => {
        if (gen !== self._loadGen) return;
        if (!resolved.stats || !resolved.insights || !resolved.matrix) {
          self._startReconnect(() => self.load(), 'Server is busy computing — retrying automatically…');
        }
      }, 18000);

      await Promise.allSettled([statsP, insightsP, matrixP, conversionP, antiMetaP]);
      clearTimeout(slowTimer);
      clearTimeout(watchdog);
      if (gen === self._loadGen) {
        this._stopReconnect();
        this._barDone();
      }
    },

    // ── Auto-reconnect: thin delegates to the module-level MetaScope.reconnect
    // service so all pages share one banner and one health-poll loop.
    _startReconnect(retryFn, message) { MetaScope.reconnect.start(retryFn, message); },
    _stopReconnect() { MetaScope.reconnect.stop(); },
    _showRetryBtn(onClick) { MetaScope.reconnect.start(onClick); },
    _clearRetryBtn() {
      const btn = document.getElementById('md-retry-btn');
      if (btn) btn.remove();
    },

    renderAntiMeta(data) {
      const el = document.getElementById('amm-stats');
      if (!el) return;
      if (!data || data.total_players === 0) {
        el.innerHTML = '<div class="amm-no-data">No player data available for the current filter.</div>';
        return;
      }

      const targets   = data.targets || [];
      const hasDay2   = data.has_topcut_data;
      const hasBracket = data.has_bracket_data;
      const threshold = data.topcut_threshold || 0;

      // Column headers — spacer on left pushes stat headers to the right edge
      const headerHtml =
        '<div class="amm-col-headers">' +
          '<div class="amm-hdr-spacer"></div>' +
          '<div class="amm-hdr-stats">' +
            '<div class="amm-col-hdr">Day 1</div>' +
            (hasDay2    ? '<div class="amm-col-hdr">Day 2</div>' : '') +
            (hasBracket ? '<div class="amm-col-hdr">Top ' + threshold + '</div>' : '') +
          '</div>' +
        '</div>';

      // Target deck rows — flex: name auto-sizes left, stats pushed right
      const targetRows = targets.map((t, i) => {
        const thumbHtml = t.card_image_url
          ? '<img class="amm-target-thumb" src="' + escapeHtml(t.card_image_url) + '" alt="" loading="lazy" onload="this.classList.add(\'loaded\')" onerror="this.classList.add(\'err\')">'
          : '<div class="amm-target-thumb amm-thumb-ph"></div>';

        const d1Cell =
          '<div class="amm-col-cell">' +
            '<span class="amm-pct-main">' + t.pct.toFixed(1) + '%</span>' +
            '<span class="amm-pct-sub">' + t.player_count + '<span class="amm-pct-label"> players</span></span>' +
          '</div>';

        const d2Cell = hasDay2
          ? '<div class="amm-col-cell">' +
              '<span class="amm-pct-main">' + t.day2_pct.toFixed(1) + '%</span>' +
              '<span class="amm-pct-sub">' + t.day2_count + '<span class="amm-pct-label"> players</span></span>' +
            '</div>'
          : '';

        const tcCell = hasBracket
          ? '<div class="amm-col-cell">' +
              '<span class="amm-pct-main">' + t.topcut_pct.toFixed(1) + '%</span>' +
              '<span class="amm-pct-sub">' + t.topcut_count + '<span class="amm-pct-label"> players</span></span>' +
            '</div>'
          : '';

        return (
          '<div class="amm-target-row' + (i % 2 === 0 ? ' amm-row-even' : '') + '">' +
            '<div class="amm-row-id">' +
              thumbHtml +
              '<div class="amm-target-name">' + escapeHtml(t.family) + '</div>' +
            '</div>' +
            '<div class="amm-row-stats">' + d1Cell + d2Cell + tcCell + '</div>' +
          '</div>'
        );
      }).join('');

      // Combined totals row
      const d2CombCell = hasDay2
        ? '<div class="amm-col-cell amm-combined-cell"><span class="amm-pct-main">' + (data.combined_day2_pct || 0).toFixed(1) + '%</span></div>'
        : '';
      const tcCombCell = hasBracket
        ? '<div class="amm-col-cell amm-combined-cell"><span class="amm-pct-main">' + data.combined_topcut_pct.toFixed(1) + '%</span></div>'
        : '';

      const combinedRow =
        '<div class="amm-combined-row">' +
          '<div class="amm-combined-label-cell">All targets</div>' +
          '<div class="amm-row-stats">' +
            '<div class="amm-col-cell amm-combined-cell"><span class="amm-pct-main">' + data.combined_pct.toFixed(1) + '%</span></div>' +
            d2CombCell + tcCombCell +
          '</div>' +
        '</div>';

      // Prize-out probability (Pokemon TCG: 60-card deck, 6 prizes set aside)
      // P(1 copy prized)      = 6/60          = 10.0%
      // P(both 2 copies prized) = (6×5)/(60×59) ≈ 0.85%
      const prize1Pct = (6 / 60 * 100).toFixed(1);
      const prize2Pct = (6 * 5 / (60 * 59) * 100).toFixed(2);

      const prizeSection =
        '<div class="amm-prize">' +
          '<div class="amm-prize-label">Chance to prize your <em class="amm-prize-em">pink ice cream swirl</em></div>' +
          '<div class="amm-prize-cols">' +
            '<div class="amm-prize-col">' +
              '<div class="amm-prize-copies">1 copy</div>' +
              '<div class="amm-prize-pct amm-prize-pct--warn">' + prize1Pct + '%</div>' +
              '<div class="amm-prize-note">locked out 1 in 10 games</div>' +
            '</div>' +
            '<div class="amm-prize-sep"></div>' +
            '<div class="amm-prize-col">' +
              '<div class="amm-prize-copies">2 copies</div>' +
              '<div class="amm-prize-pct amm-prize-pct--safe">' + prize2Pct + '%</div>' +
              '<div class="amm-prize-note">both prized &lt;1 in 100 games</div>' +
            '</div>' +
          '</div>' +
        '</div>';

      const recClass = {
        'skip':   'amm-rec--skip',
        '1-copy': 'amm-rec--1copy',
        '2-copy': 'amm-rec--2copy',
      }[data.recommendation] || 'amm-rec--skip';

      const recLabel = {
        'skip':   'Skip it',
        '1-copy': 'Run 1 copy',
        '2-copy': 'Run 2 copies',
      }[data.recommendation] || 'Skip it';

      el.innerHTML =
        headerHtml +
        '<div class="amm-targets">' + targetRows + '</div>' +
        '<hr class="amm-divider">' +
        combinedRow +
        prizeSection +
        '<div class="amm-rec ' + recClass + '">' +
          '<span class="amm-rec-badge">' + escapeHtml(recLabel) + '</span>' +
          '<span class="amm-rec-reason">' + escapeHtml(data.recommendation_reason) + '</span>' +
        '</div>';
    },

    renderScatterAndCallouts() {
      const stats = this.state.stats || [];
      // Scatter on the left.
      if (window.MetaScopeCharts && MetaScopeCharts.scatter) {
        MetaScopeCharts.scatter('meta-scatter', stats, { fullscreen: false, labelTopN: 6 });
      }
      // Callouts on the right — sleeper / overplayed / sweet-spot.
      const host = document.getElementById('callout-stack');
      if (!host) return;
      if (!stats.length) {
        host.innerHTML = '<div class="muted" style="padding:14px">No archetype data yet.</div>';
        return;
      }
      const eligible = stats.filter(s => (s.games || 0) >= 20);
      if (!eligible.length) {
        host.innerHTML = '<div class="muted" style="padding:14px">Not enough match data yet for callouts.</div>';
        return;
      }
      const sortedUsage = eligible.slice().sort((a, b) => a.usage_share - b.usage_share);
      const medianUsage = sortedUsage[Math.floor(sortedUsage.length / 2)].usage_share;
      const totalGames = eligible.reduce((s, x) => s + (x.games || 0), 0);
      const meanWR = totalGames
        ? eligible.reduce((s, x) => s + (x.win_rate * (x.games || 0)), 0) / totalGames
        : 50;

      const lowUsage = eligible.filter(s => s.usage_share < medianUsage);
      const highUsage = eligible.filter(s => s.usage_share >= medianUsage);

      const sleeper = lowUsage
        .filter(s => s.win_rate >= meanWR)
        .sort((a, b) => b.win_rate - a.win_rate)[0]
        || lowUsage.slice().sort((a, b) => b.win_rate - a.win_rate)[0];

      const overplayed = highUsage
        .filter(s => s.win_rate < meanWR)
        .sort((a, b) => (b.usage_share * (meanWR - b.win_rate)) - (a.usage_share * (meanWR - a.win_rate)))[0]
        || highUsage.slice().sort((a, b) => a.win_rate - b.win_rate)[0];

      const sweetSpot = highUsage
        .filter(s => s.win_rate >= meanWR)
        .sort((a, b) => (b.win_rate * b.usage_share) - (a.win_rate * a.usage_share))[0]
        || highUsage.slice().sort((a, b) => b.win_rate - a.win_rate)[0];

      const cards = [
        { tag: 'Sleeper',     emoji: '🌱', tone: 'success', archetype: sleeper,
          tagline: 'Low usage, strong results — under-the-radar pick.' },
        { tag: 'Overplayed',  emoji: '⚠',  tone: 'warn',    archetype: overplayed,
          tagline: 'Popular but underdelivering — easy to over-prepare for it.' },
        { tag: 'Sweet Spot',  emoji: '🏆', tone: 'primary', archetype: sweetSpot,
          tagline: 'Heavy usage AND winning — the meta benchmark.' },
      ];
      host.innerHTML = cards.map(c => {
        if (!c.archetype) {
          return '<div class="callout-card tone-' + c.tone + ' empty">' +
            '<div class="callout-tag">' + escapeHtml(c.emoji) + ' ' + escapeHtml(c.tag) + '</div>' +
            '<div class="callout-empty muted">Not enough data yet.</div>' +
            '</div>';
        }
        const a = c.archetype;
        const artHtml = a.card_image_url
          ? '<div class="callout-art" style="background-image:url(' + escapeHtml(a.card_image_url) + ')"></div>'
          : '';
        return '<a class="callout-card tone-' + c.tone + (a.card_image_url ? ' has-art' : '') +
          '" href="/decks/' + encodeURIComponent(a.archetype) + '">' +
          artHtml +
          '<div class="callout-tag">' + escapeHtml(c.emoji) + ' ' + escapeHtml(c.tag) + '</div>' +
          '<div class="callout-name">' + escapeHtml(a.archetype) + '</div>' +
          '<div class="callout-stats">' +
            '<span class="cs-num">' + a.usage_share.toFixed(1) + '%</span>' +
            '<span class="cs-lbl">usage</span>' +
            '<span class="cs-sep">·</span>' +
            '<span class="cs-num">' + a.win_rate.toFixed(1) + '%</span>' +
            '<span class="cs-lbl">WR</span>' +
          '</div>' +
          '<div class="callout-tagline">' + escapeHtml(c.tagline) + '</div>' +
          '</a>';
      }).join('');
      fadeInImages(host);
    },
    renderMobileMatchupList() {
      // Static desktop-only notice is rendered in the HTML template.
      // Nothing to do here — do not overwrite it.
    },
    renderTable() {
      // Dashboard preview: top 10 only.
      const all = this.state.stats || [];
      const top = sortRows(all, this.state.sortKey, this.state.sortDir, this.state.sortNumeric).slice(0, 10);
      const tbody = document.querySelector('#archetype-table tbody');
      if (!top.length) {
        tbody.innerHTML = '<tr><td colspan="8" class="muted">No archetype data yet.</td></tr>';
        return;
      }
      tbody.innerHTML = top.map(renderArchetypeRow).join('');
      fadeInImages(tbody);
      tbody.querySelectorAll('tr').forEach(tr => {
        tr.addEventListener('click', (e) => {
          if (e.target.tagName === 'A') return;
          window.location.href = '/decks/' + encodeURIComponent(tr.dataset.archetype);
        });
      });
    },
    // -------- Chart modal --------
    openChartModal() {
      const modal = document.getElementById('meta-chart-modal');
      if (!modal) return;
      this.state.chartMode = this.state.mode;  // sync with current preview mode
      this.state.chartHighlight = '';
      const search = document.getElementById('meta-chart-search');
      if (search) {
        search.value = '';
        search.oninput = () => {
          this.state.chartHighlight = search.value.trim();
          this.renderChartModal();
        };
      }
      initSegToggle(modal.querySelector('.seg-toggle'), this.state.chartMode, async (newMode) => {
        this.state.chartMode = newMode;
        await this.refreshChartStats();
        this.renderChartModal();
      });
      openModal(modal);
      this.renderChartModal();
    },
    async refreshChartStats() {
      try {
        const div = getDivision();
        this.state.chartStats = await api('/api/meta?division=' + div + '&merge=' + this.state.chartMode);
      } catch (e) {
        this.state.chartStats = [];
        toast('Could not load chart data: ' + e.message, 'error');
      }
    },
    renderChartModal() {
      const stats = (this.state.chartMode === this.state.mode)
        ? (this.state.chartStats || this.state.stats)
        : (this.state.chartStats || []);
      if (window.MetaScopeCharts && MetaScopeCharts.scatter) {
        MetaScopeCharts.scatter('meta-chart-fullscreen', stats, {
          fullscreen: true,
          highlight: this.state.chartHighlight,
          labelTopN: 12,
        });
      }
    },
    // -------- Conversion module --------
    renderConversionGrid() {
      const rows = this.state.conversion || [];
      const grid = document.getElementById('conversion-grid');
      if (!grid) return;
      const card = document.getElementById('conversion-card');
      if (!rows.length) {
        grid.innerHTML = '<div class="muted" style="padding:14px">No conversion data yet — requires Day 2 tournament data.</div>';
        if (card) card.hidden = false;
        return;
      }
      if (card) card.hidden = false;

      // Show top 15 (3 rows × 5 columns) by conversion % — sort descending first.
      const top = [...rows].sort((a, b) => (b.conv_pct || 0) - (a.conv_pct || 0)).slice(0, 15);

      // Tier colours based on conversion rate: top 5 green, middle 5 amber, bottom 5 red.
      const tierClass = (idx) => idx < 5 ? 'tier-high' : idx < 10 ? 'tier-mid' : 'tier-low';

      grid.innerHTML = top.map((r, idx) => {
        const conv  = r.conv_pct   != null ? r.conv_pct.toFixed(1)  + '%' : '—';
        const d1wr  = r.d1_wr      != null ? r.d1_wr.toFixed(1)     + '%' : '—';
        const d2wr  = r.d2_wr      != null ? r.d2_wr.toFixed(1)     + '%' : '—';
        const field = r.usage_share != null ? r.usage_share.toFixed(1) + '% of field' : '';
        const tier  = tierClass(idx);
        return (
          '<div class="conv-card" data-archetype="' + escapeHtml(r.archetype) + '">' +
          '<div class="conv-flip-wrap">' +
          // FRONT: card art background + archetype name + big conversion %
          '<div class="conv-face conv-face-front">' +
          '<div class="conv-front-bg" data-conv-idx="' + idx + '"></div>' +
          '<div class="conv-front-overlay"></div>' +
          '<div class="conv-front-content">' +
          '<div class="conv-front-arch">' + escapeHtml(r.archetype) + '</div>' +
          '<div class="conv-front-pct ' + tier + '">' + conv + '</div>' +
          '<div class="conv-front-sublabel">Day 2 Conversion</div>' +
          '</div>' +
          '</div>' +
          // BACK: clear win-rate labels, field share, view deck link
          '<div class="conv-face conv-face-back">' +
          '<div class="conv-back-body">' +
          '<div class="conv-back-arch">' + escapeHtml(r.archetype) + '</div>' +
          '<div class="conv-back-players">' + (r.players_d1 || 0) + ' players</div>' +
          (field ? '<div class="conv-back-field">' + escapeHtml(field) + '</div>' : '') +
          '<div class="conv-wr-block">' +
          '<div class="conv-wr-item">' +
          '<div class="conv-wr-item-label">Day 1 Win Rate</div>' +
          '<div class="conv-wr-item-val">' + d1wr + '</div>' +
          '</div>' +
          '<div class="conv-wr-item">' +
          '<div class="conv-wr-item-label">Day 2 Win Rate</div>' +
          '<div class="conv-wr-item-val conv-wr-d2">' + d2wr + '</div>' +
          '</div>' +
          '</div>' +
          '<button class="btn btn-primary conv-view-btn">View deck →</button>' +
          '<div class="conv-flip-back">↩ flip back</div>' +
          '</div>' +
          '</div>' +
          '</div>' +
          '</div>'
        );
      }).join('');

      // Flip interactions
      grid.querySelectorAll('.conv-card').forEach(el => {
        const front = el.querySelector('.conv-face-front');
        const back  = el.querySelector('.conv-face-back');
        if (front) {
          front.addEventListener('click', () => el.classList.add('is-flipped'));
        }
        if (back) {
          const viewBtn     = back.querySelector('.conv-view-btn');
          const flipBackBtn = back.querySelector('.conv-flip-back');
          if (viewBtn) {
            viewBtn.addEventListener('click', e => {
              e.stopPropagation();
              window.location.href = '/decks/' + encodeURIComponent(el.dataset.archetype);
            });
          }
          if (flipBackBtn) {
            flipBackBtn.addEventListener('click', e => {
              e.stopPropagation();
              el.classList.remove('is-flipped');
            });
          }
          back.addEventListener('click', e => {
            if (!e.target.closest('.conv-view-btn') && !e.target.closest('.conv-flip-back')) {
              el.classList.remove('is-flipped');
            }
          });
        }
      });

      // Fetch card art for each front face asynchronously.
      // Use server-provided card_hint (set + number) for a pinned, accurate lookup —
      // the same system as the insights carousel, which is why that one shows the
      // correct Crustle DRI 12 while the old conversion code (null hint) did not.
      top.forEach((r, idx) => {
        const bgEl = grid.querySelector('.conv-front-bg[data-conv-idx="' + idx + '"]');
        if (!bgEl) return;
        this._fetchCardImage(r.archetype, 'day2', r.card_hint || null).then(url => {
          if (url) {
            bgEl.style.backgroundImage = 'url(' + url + ')';
            const img = new Image();
            img.onload = () => bgEl.classList.add('loaded');
            img.onerror = () => bgEl.classList.add('fallback');
            img.src = url;
          } else {
            bgEl.classList.add('fallback');
          }
        });
      });
    },
    openConversionModal() {
      const modal = document.getElementById('conversion-modal');
      if (!modal) return;
      // Sync modal mode with the current dashboard mode and seed data.
      this.state.convModalMode = this.state.mode;
      this.state.convModalData = this.state.conversion || [];
      // Wire the Families / Variants seg-toggle.
      initSegToggle(document.getElementById('conv-modal-seg'), this.state.convModalMode, async (newMode) => {
        this.state.convModalMode = newMode;
        await this._loadConversionForModal(newMode);
        const q = (document.getElementById('conversion-modal-search') || {}).value || '';
        this._filterConversionModalTable(q);
      });
      this._renderConversionModalTable(this.state.convModalData);
      const table = document.getElementById('conversion-modal-table');
      if (table && !table.dataset.sortableBound) {
        makeSortable(table, () => {});
        table.dataset.sortableBound = '1';
      }
      openModal(modal);
    },
    async _loadConversionForModal(mode) {
      try {
        const div = getDivision();
        const mergeParam = (mode === 'family') ? 'family' : 'variant';
        this.state.convModalData = await api('/api/conversion?division=' + div + '&merge=' + mergeParam);
      } catch (e) {
        this.state.convModalData = [];
        toast('Could not load: ' + e.message, 'error');
      }
    },
    _renderConversionModalTable(rows) {
      const tbody = document.querySelector('#conversion-modal-table tbody');
      if (!tbody) return;
      if (!rows.length) {
        tbody.innerHTML = '<tr><td colspan="7" class="muted">No conversion data yet.</td></tr>';
        return;
      }
      tbody.innerHTML = rows.map(r => {
        const conv = r.conv_pct != null ? r.conv_pct.toFixed(1) : '—';
        const d1wr = r.d1_wr != null ? r.d1_wr.toFixed(1) : '—';
        const d2wr = r.d2_wr != null ? r.d2_wr.toFixed(1) : '—';
        let deltaCell = '—';
        if (r.delta_wr != null) {
          const sign = r.delta_wr >= 0 ? '+' : '';
          const cls = r.delta_wr > 0 ? 'success' : r.delta_wr < 0 ? 'warn' : '';
          deltaCell = '<span class="badge ' + cls + '">' + sign + r.delta_wr.toFixed(1) + '</span>';
        }
        const famBadge = (r.variant_count && r.variant_count > 1)
          ? ' <span class="family-pill sm" title="Merged from ' + r.variant_count + ' variants">⊕ ' + r.variant_count + '</span>'
          : '';
        return '<tr data-archetype="' + escapeHtml(r.archetype) + '" style="cursor:pointer">' +
          '<td>' + escapeHtml(r.archetype) + famBadge + '</td>' +
          '<td class="numeric">' + (r.players_d1 || 0) + '</td>' +
          '<td class="numeric">' + (r.day2s || 0) + '</td>' +
          '<td class="numeric">' + conv + '</td>' +
          '<td class="numeric">' + d1wr + '</td>' +
          '<td class="numeric">' + d2wr + '</td>' +
          '<td class="numeric">' + deltaCell + '</td>' +
          '</tr>';
      }).join('');
      tbody.querySelectorAll('tr').forEach(tr => {
        tr.addEventListener('click', () => {
          const arch = tr.dataset.archetype;
          if (arch) window.location.href = '/decks/' + encodeURIComponent(arch);
        });
      });
    },
    _filterConversionModalTable(q) {
      const rows = this.state.convModalData || this.state.conversion || [];
      const lq = (q || '').toLowerCase();
      const filtered = lq ? rows.filter(r => (r.archetype || '').toLowerCase().includes(lq)) : rows;
      this._renderConversionModalTable(filtered);
    },
    // -------- Archetype-summary modal --------
    openArchetypeModal() {
      const modal = document.getElementById('archetype-modal');
      if (!modal) return;
      this.state.modalMode = this.state.mode;
      this.state.modalSearch = '';
      const search = document.getElementById('archetype-modal-search');
      if (search) {
        search.value = '';
        search.oninput = () => {
          this.state.modalSearch = search.value.trim().toLowerCase();
          this.renderArchetypeModal();
        };
      }
      initSegToggle(modal.querySelector('.seg-toggle'), this.state.modalMode, async (newMode) => {
        this.state.modalMode = newMode;
        await this.refreshModalStats();
        this.renderArchetypeModal();
      });
      const table = document.getElementById('archetype-modal-table');
      if (table && !table.dataset.sortableBound) {
        makeSortable(table, (key, dir, numeric) => {
          this.state.modalSortKey = key;
          this.state.modalSortDir = dir;
          this.state.modalSortNumeric = numeric;
          this.renderArchetypeModal();
        });
        table.dataset.sortableBound = '1';
      }
      openModal(modal);
      this.refreshModalStats().then(() => this.renderArchetypeModal());
    },
    async refreshModalStats() {
      try {
        const div = getDivision();
        this.state.modalStats = await api('/api/meta?division=' + div + '&merge=' + this.state.modalMode);
      } catch (e) {
        this.state.modalStats = [];
        toast('Could not load: ' + e.message, 'error');
      }
    },
    renderArchetypeModal() {
      const all = this.state.modalStats || [];
      const q = this.state.modalSearch || '';
      const filtered = q ? all.filter(r => (r.archetype || '').toLowerCase().includes(q)) : all;
      const sorted = sortRows(filtered, this.state.modalSortKey, this.state.modalSortDir, this.state.modalSortNumeric);
      // Apply 80/20 split when no search and the natural order is by usage.
      let head = sorted, tail = [], tailShare = 0;
      if (!q) {
        const split = splitByUsageThreshold(filtered, 80);
        head = sortRows(split.head, this.state.modalSortKey, this.state.modalSortDir, this.state.modalSortNumeric);
        tail = sortRows(split.tail, this.state.modalSortKey, this.state.modalSortDir, this.state.modalSortNumeric);
        tailShare = split.tailShare;
      }
      const tbody = document.querySelector('#archetype-modal-table tbody');
      if (!head.length) {
        tbody.innerHTML = '<tr><td colspan="8" class="muted">No archetypes match.</td></tr>';
      } else {
        tbody.innerHTML = head.map(renderArchetypeRow).join('');
        fadeInImages(tbody);
        tbody.querySelectorAll('tr').forEach(tr => {
          tr.addEventListener('click', (e) => {
            if (e.target.tagName === 'A') return;
            window.location.href = '/decks/' + encodeURIComponent(tr.dataset.archetype);
          });
        });
      }
      const tailHost = document.getElementById('archetype-modal-longtail');
      const tailTbody = document.getElementById('archetype-modal-tail-tbody');
      if (tailHost && tailTbody && tail.length) {
        tailHost.hidden = false;
        tailTbody.hidden = true;
        const label = '(' + tail.length + ' archetypes — ' + tailShare.toFixed(1) + '% of meta)';
        const btn = document.getElementById('archetype-modal-longtail-btn');
        btn.textContent = 'Show long tail ' + label;
        btn.onclick = () => {
          const nowOpen = tailTbody.hidden;
          tailTbody.hidden = !nowOpen;
          btn.textContent = (nowOpen ? 'Hide' : 'Show') + ' long tail ' + label;
        };
        tailTbody.innerHTML = tail.map(renderArchetypeRow).join('');
        fadeInImages(tailTbody);
        tailTbody.querySelectorAll('tr').forEach(tr => {
          tr.addEventListener('click', (e) => {
            if (e.target.tagName === 'A') return;
            window.location.href = '/decks/' + encodeURIComponent(tr.dataset.archetype);
          });
        });
      } else {
        tailHost.hidden = true;
      }
    },
    renderInsightsCarousel(insights) {
      const host = document.getElementById('insights-carousel');
      if (!host) return;
      // Up to 9 insights in the dashboard carousel; 3 visible at a time.
      const items = (insights || []).slice(0, 9);
      if (!items.length) {
        host.innerHTML = '<div class="muted" style="padding:14px">No insights yet — once data loads, the analyst kicks in.</div>';
        const dotsEl = document.getElementById('insights-dots');
        if (dotsEl) dotsEl.innerHTML = '';
        return;
      }

      const TYPE_LABELS = {
        most_played:      '🃏 Most Played',
        overrepresented:  '⚠️ Overplayed',
        highest_winrate:  '🏆 Best Win Rate',
        sleeper:          '⚡ Sleeper Pick',
        day2:             '📊 Day 2 Rate',
        d2_climber:       '📈 Day 2 Climber',
        diversity:        '🎯 Field Diversity',
        overperformer:    '💪 Strong Pick',
        consistent:       '🛡️ Most Consistent',
      };

      host.innerHTML = items.map((i, idx) => {
        const badge    = TYPE_LABELS[i.type] || i.icon;
        const archName = i.archetype || '';
        const tag      = archName ? ' data-archetype="' + escapeHtml(archName) + '"' : '';
        const archHtml = archName
          ? '<div class="ic-arch">' + escapeHtml(archName) + '</div>'
          : '';
        const viewBtn  = archName
          ? '<button class="btn btn-primary ic-view-btn">View deck →</button>'
          : '';
        return (
          '<div class="insight-slide t-' + i.type + '" data-slide-idx="' + idx + '"' + tag + '>' +
          '<div class="insight-slide-inner">' +
          // FRONT face — art + badge + stat + arch name
          '<div class="insight-face insight-face-front">' +
          '<div class="insight-slide-bg" data-bg-idx="' + idx + '"></div>' +
          '<div class="insight-slide-overlay"></div>' +
          '<div class="insight-slide-content">' +
          '<div class="ic-badge">' + badge + '</div>' +
          '<div class="ic-stat">' + escapeHtml(i.stat) + '</div>' +
          archHtml +
          '<div class="ic-flip-hint">tap for details ›</div>' +
          '</div>' +
          '</div>' +
          // BACK face — stats grid, day split, top counters, view-deck CTA
          '<div class="insight-face insight-face-back">' +
          '<div class="insight-back-content">' +
          '<div class="ic-badge ic-badge-back">' + badge + '</div>' +
          (archName ? '<div class="ic-arch-back">' + escapeHtml(archName) + '</div>' : '') +
          (function() {
            // Stats grid — only include cells that have data.
            const cells = [];
            if (i.win_rate   != null) cells.push(['Win Rate', i.win_rate.toFixed(1) + '%']);
            if (i.player_count != null) cells.push(['Players', String(i.player_count)]);
            if (i.usage_share != null) cells.push(['Field', i.usage_share.toFixed(1) + '%']);
            if (i.day2_conversion) cells.push(['D2 Rate', i.day2_conversion.toFixed(0) + '%']);
            if (!cells.length) return '';
            return '<div class="ic-stats-grid">' +
              cells.map(function(c) {
                return '<div class="ic-stat-cell">' +
                  '<span class="ic-stat-val">' + escapeHtml(c[1]) + '</span>' +
                  '<span class="ic-stat-lbl">' + escapeHtml(c[0]) + '</span>' +
                  '</div>';
              }).join('') +
              '</div>';
          })() +
          (function() {
            // Day 1 → Day 2 win-rate progression.
            if (i.d1_win_rate == null || i.d2_win_rate == null) return '';
            const delta = i.d2_win_rate - i.d1_win_rate;
            const sign  = delta >= 0 ? '+' : '';
            const cls   = delta >= 0 ? 'ic-day-delta-pos' : 'ic-day-delta-neg';
            return '<div class="ic-day-split">' +
              '<span class="ic-day-item"><span class="ic-day-lbl">D1</span>' +
              '<span class="ic-day-val">' + i.d1_win_rate.toFixed(1) + '%</span></span>' +
              '<span class="ic-day-arrow">→</span>' +
              '<span class="ic-day-item"><span class="ic-day-lbl">D2</span>' +
              '<span class="ic-day-val">' + i.d2_win_rate.toFixed(1) + '%</span></span>' +
              '<span class="' + cls + '">' + escapeHtml(sign + delta.toFixed(1) + '%') + '</span>' +
              '</div>';
          })() +
          (function() {
            // Top counters section.
            if (!i.top_counters || !i.top_counters.length) return '';
            return '<div class="ic-counters">' +
              '<div class="ic-counters-hdr">⚔ Top counters</div>' +
              i.top_counters.map(function(c) {
                return '<div class="ic-counter-row">' +
                  '<span class="ic-counter-name">' + escapeHtml(c.name) + '</span>' +
                  '<span class="ic-counter-wr">' + c.win_rate.toFixed(0) + '%</span>' +
                  '</div>';
              }).join('') +
              '</div>';
          })() +
          viewBtn +
          '<div class="ic-back-hint">↩ tap to flip back</div>' +
          '</div>' +
          '</div>' +
          '</div>' +  // .insight-slide-inner
          '</div>'    // .insight-slide
        );
      }).join('');

      // Flip interactions: front → flip to back; back → flip to front or navigate
      host.querySelectorAll('.insight-slide').forEach(slide => {
        const front = slide.querySelector('.insight-face-front');
        const back  = slide.querySelector('.insight-face-back');
        if (front) {
          front.addEventListener('click', () => slide.classList.add('is-flipped'));
        }
        if (back) {
          const viewBtn = back.querySelector('.ic-view-btn');
          if (viewBtn) {
            viewBtn.addEventListener('click', e => {
              e.stopPropagation();
              const arch = slide.dataset.archetype;
              if (arch) window.location.href = '/decks/' + encodeURIComponent(arch);
            });
          }
          back.addEventListener('click', e => {
            if (!e.target.closest('.ic-view-btn')) {
              slide.classList.remove('is-flipped');
            }
          });
        }
      });

      this._wireCarouselControls(host, items.length);

      // Fetch card art for each slide's front face asynchronously.
      items.forEach((item, idx) => {
        const bgEl = host.querySelector('.insight-slide-bg[data-bg-idx="' + idx + '"]');
        if (!bgEl) return;
        if (!item.archetype) {
          bgEl.classList.add('fallback-' + item.type);
          bgEl.innerHTML = artPlaceholderHtml(null);
          return;
        }
        // Show a subtle shimmer while the image is on its way.
        bgEl.classList.add('img-loading');
        // Use the server-pre-resolved URL when available; fall back to client-side fetch.
        const resolveUrl = item.card_image_url
          ? Promise.resolve(item.card_image_url)
          : this._fetchCardImage(item.archetype, item.type, item.card_hint || null);
        resolveUrl.then(url => {
          bgEl.classList.remove('img-loading');
          if (url) {
            bgEl.style.backgroundImage = 'url(' + url + ')';
            const img = new Image();
            img.onload = () => bgEl.classList.add('loaded');
            img.onerror = () => {
              bgEl.classList.add('fallback-' + item.type);
              bgEl.innerHTML = artPlaceholderHtml(item.archetype, item.card_category || null);
            };
            img.src = url;
          } else {
            bgEl.classList.add('fallback-' + item.type);
            bgEl.innerHTML = artPlaceholderHtml(item.archetype, item.card_category || null);
          }
        });
      });
    },

    // Pokémon TCG API image cache — avoids re-fetching on division/tournament switches.
    _cardImageCache: {},

    async _fetchCardImage(archetype, type, cardHint) {
      // Build a cache key: precise hint → card+set+num; name-only hint → card_name
      // (not archetype) so a hint like "Hydrapple ex" doesn't collide with a stale
      // "Hydrapple" entry; no hint → archetype name.
      const cacheKey = (cardHint && cardHint.card_set && cardHint.card_number)
        ? (cardHint.card_name + '|' + cardHint.card_set + '|' + cardHint.card_number)
        : (cardHint && cardHint.card_name ? cardHint.card_name : archetype);
      // Check in-memory cache first, then the session-persisted shared cache.
      if (cacheKey in this._cardImageCache) return this._cardImageCache[cacheKey];
      const persisted = _getPersistedImg(cacheKey);
      if (persisted !== undefined) { this._cardImageCache[cacheKey] = persisted; return persisted; }

      const select = 'id,name,images,supertype';
      const baseApi = 'https://api.pokemontcg.io/v2/cards';

      // Name validation: the card name must contain the expected name AND must not
      // introduce a form suffix (ex / V / VMAX / VSTAR / GX) that the expected
      // name doesn't already carry. This prevents "Slowking" matching "Slowking ex".
      const FORM_RE = /\s+(ex|v|vmax|vstar|gx)$/i;
      const nameOk = (card, expectedName) => {
        const cn = card.name.toLowerCase();
        const en = expectedName.toLowerCase();
        if (!cn.includes(en)) return false;
        if (!FORM_RE.test(expectedName) && FORM_RE.test(card.name)) return false;
        return true;
      };

      // Pick the first card from a list that passes the name guard.
      // On the fuzzy path, try the ex/V/VMAX/VSTAR variant first for visual impact.
      // For the ex search we only require containment (not the strict form guard)
      // so that "Hydrapple" correctly returns "Hydrapple ex" rather than the base card.
      const pickValidCard = (cards, expectedName, fuzzy) => {
        if (!cards.length) return null;
        if (fuzzy) {
          const en = expectedName.toLowerCase();
          const exCard = cards.find(c =>
            /\s(ex|EX|V|VMAX|VSTAR|GX)\b/.test(c.name) &&
            c.name.toLowerCase().includes(en)
          );
          if (exCard) return exCard;
        }
        return cards.find(c => nameOk(c, expectedName)) || null;
      };

      let imgUrl = null;

      try {
        if (cardHint && cardHint.card_set && cardHint.card_number) {
          const setId = await MetaScope.normaliseSetCode(cardHint.card_set);
          const pinnedQ = encodeURIComponent(
            'name:"' + cardHint.card_name + '" number:' + cardHint.card_number +
            ' set.id:' + setId
          );
          const pinnedUrl = baseApi + '?q=' + pinnedQ + '&pageSize=5&select=' + select;

          const res = await fetch(pinnedUrl, { signal: AbortSignal.timeout(10000) });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const json = await res.json();
          const cards = (json.data || []).filter(c =>
            (c.supertype || '').toLowerCase().startsWith('pok'));

          if (cards.length) {
            // Set-pinned path: iterate candidates, validate name on each.
            const chosen = pickValidCard(cards, cardHint.card_name, false);
            if (chosen) imgUrl = chosen.images.large || chosen.images.small || null;
            // If no candidate passes, imgUrl stays null → CSS fallback colour.
            this._cardImageCache[cacheKey] = imgUrl;
            _setPersistedImg(cacheKey, imgUrl);
            return imgUrl;
          }
          // Zero results from set-pinned query (set code format mismatch etc.) —
          // fall through to the fuzzy name search below.
        }

        // Fuzzy fallback: name-only search, prefer newer sets.
        const primaryName = cardHint ? cardHint.card_name : archetype.split('/')[0].trim();
        const fuzzyQ = encodeURIComponent('name:"' + primaryName + '"');
        const fuzzyUrl = baseApi + '?q=' + fuzzyQ +
          '&orderBy=-set.releaseDate&pageSize=20&select=' + select;

        const fRes = await fetch(fuzzyUrl, { signal: AbortSignal.timeout(10000) });
        if (!fRes.ok) throw new Error('HTTP ' + fRes.status);
        const fJson = await fRes.json();
        const fCards = (fJson.data || []).filter(c =>
          (c.supertype || '').toLowerCase().startsWith('pok'));

        // Iterate candidates, validate name to avoid showing a wrong Pokémon.
        const expectedName = cardHint ? cardHint.card_name : archetype.split('/')[0].trim();
        const fChosen = pickValidCard(fCards, expectedName, true);
        if (fChosen) imgUrl = fChosen.images.large || fChosen.images.small || null;
      } catch (_) {
        imgUrl = null;
      }

      this._cardImageCache[cacheKey] = imgUrl;
      _setPersistedImg(cacheKey, imgUrl);
      return imgUrl;
    },
    _wireCarouselControls(host, total) {
      // Three-visible looping carousel. The leftmost-visible slide index is
      // clamped to [0, max(0, total-3)] and wraps both ways.
      const prev = document.getElementById('insights-prev');
      const next = document.getElementById('insights-next');
      const dotsEl = document.getElementById('insights-dots');
      const visible = Math.min(3, total);
      const lastIdx = Math.max(0, total - visible);
      const isMobCarousel = () => window.matchMedia('(max-width: 640px)').matches;
      const slideTo = (idx) => {
        // Wrap both directions: from 0 ← lastIdx; from lastIdx → 0.
        if (idx < 0) idx = lastIdx;
        if (idx > lastIdx) idx = 0;
        const slide = host.children[idx];
        if (isMobCarousel()) {
          // Mobile: native scroll-snap handles layout; clear any desktop transform.
          host.style.transform = '';
          if (slide) host.scrollTo({ left: slide.offsetLeft, behavior: 'smooth' });
        } else {
          // Desktop: JS transform-based carousel.
          if (slide) host.style.transform = 'translateX(' + (-slide.offsetLeft) + 'px)';
        }
        if (dotsEl) {
          dotsEl.querySelectorAll('.dot').forEach((d, i) => d.classList.toggle('active', i === idx));
        }
        this.state.carouselIdx = idx;
      };
      // Render dots — one per "left-edge position" reachable.
      if (dotsEl) {
        const dotCount = lastIdx + 1;
        dotsEl.innerHTML = Array.from({ length: dotCount }, (_, i) =>
          '<button class="dot' + (i === 0 ? ' active' : '') + '" data-idx="' + i +
          '" type="button" aria-label="Window ' + (i + 1) + '"></button>'
        ).join('');
        dotsEl.onclick = (e) => {
          const dot = e.target.closest('.dot');
          if (!dot) return;
          slideTo(parseInt(dot.dataset.idx, 10) || 0);
        };
      }
      this.state.carouselIdx = 0;
      // Reset position on re-render so we land at index 0.
      if (window.matchMedia('(max-width: 640px)').matches) {
        host.style.transform = '';
        host.scrollLeft = 0;
      } else {
        host.style.transform = 'translateX(0)';
      }
      if (prev) prev.onclick = () => slideTo((this.state.carouselIdx || 0) - 1);
      if (next) next.onclick = () => slideTo((this.state.carouselIdx || 0) + 1);
      // Stash the latest slideTo so the (single, module-level) resize handler
      // can call into the most recent render's geometry. Re-rendering the
      // carousel just rebinds this closure — it does NOT add a new listener.
      this._carouselSlideTo = slideTo;
      if (!this._carouselResizeBound) {
        this._carouselResizeBound = true;
        window.addEventListener('resize', () => {
          if (typeof this._carouselSlideTo === 'function') {
            this._carouselSlideTo(this.state.carouselIdx || 0);
          }
        }, { passive: true });
      }
    },
    openMatchupModal(a1, a2) {
      const modal = document.getElementById('matchup-modal');
      const title = document.getElementById('mm-title');
      const body = document.getElementById('modal-body');
      const archetypes = (this.state.matrix && this.state.matrix.archetypes) || [];
      const urlMap = {};
      archetypes.forEach(a => {
        const name = (a && typeof a === 'object') ? a.name : a;
        const url  = (a && typeof a === 'object') ? (a.card_image_url || null) : null;
        if (name) urlMap[name] = url;
      });
      function thumbHtml(name) {
        const url = urlMap[name];
        if (url) return '<img class="arch-thumb" src="' + escapeHtml(url) + '" alt="" onload="this.classList.add(\'loaded\')" onerror="this.classList.add(\'loaded\',\'arch-thumb-ph\')" style="vertical-align:middle;margin-right:6px">';
        return '<div class="arch-thumb arch-thumb-ph" style="display:inline-block;vertical-align:middle;margin-right:6px"></div>';
      }
      title.innerHTML =
        thumbHtml(a1) + '<span class="mm-arch-name" title="' + escapeHtml(a1) + '">' + escapeHtml(a1) + '</span>' +
        '<span class="mm-vs-sep">vs</span>' +
        thumbHtml(a2) + '<span class="mm-arch-name" title="' + escapeHtml(a2) + '">' + escapeHtml(a2) + '</span>';
      body.innerHTML = '<div class="muted">Loading matches…</div>';
      modal.classList.remove('hidden');
      modal.querySelectorAll('[data-close]').forEach(el => {
        el.onclick = () => modal.classList.add('hidden');
      });
      const _mergeMode = (this.state && this.state.mode) || 'family';
      api('/api/matches?division=' + getDivision() + '&merge=' + encodeURIComponent(_mergeMode) + '&archetype=' + encodeURIComponent(a1))
        .then(matches => {
          const filt = (matches || []).filter(m => m.deck1 === a1 && m.deck2 === a2 || m.deck1 === a2 && m.deck2 === a1);
          if (!filt.length) {
            body.innerHTML = '<div class="muted">No recorded matches between these decks yet.</div>';
            return;
          }
          body.innerHTML = '<table class="data-table"><thead><tr>' +
            '<th>Tournament</th><th>Round</th><th>P1</th><th>P2</th><th>Result</th></tr></thead><tbody>' +
            filt.map(m => {
              const fromP1View = m.deck1 === a1;
              const result = fromP1View ? m.result : (m.result === 'win' ? 'loss' : m.result === 'loss' ? 'win' : m.result);
              const p1Deck = fromP1View ? a1 : a2;
              const p2Deck = fromP1View ? a2 : a1;
              const p1Winner = m.result === 'win';
              const p2Winner = m.result === 'loss';
              return '<tr><td>' + escapeHtml(m.tournament_name || '—') + '</td>' +
                '<td>R' + (m.round_number || '?') + '</td>' +
                '<td class="' + (p1Winner ? 'match-player-winner' : '') + '"><div class="match-player-cell">' + thumbHtml(p1Deck) +
                  '<span class="match-player-info"><span class="match-player-name" title="' + escapeHtml(m.player1_name || '—') + '">' + escapeHtml(m.player1_name || '—') + '</span>' +
                  '<span class="match-deck-label" title="' + escapeHtml(p1Deck) + '">' + escapeHtml(p1Deck) + '</span></span></div></td>' +
                '<td class="' + (p2Winner ? 'match-player-winner' : '') + '"><div class="match-player-cell">' + thumbHtml(p2Deck) +
                  '<span class="match-player-info"><span class="match-player-name" title="' + escapeHtml(m.player2_name || '—') + '">' + escapeHtml(m.player2_name || '—') + '</span>' +
                  '<span class="match-deck-label" title="' + escapeHtml(p2Deck) + '">' + escapeHtml(p2Deck) + '</span></span></div></td>' +
                '<td><span class="result-pill ' + (result || 'tie') + '">' + (result || 'tie') + '</span></td></tr>';
            }).join('') + '</tbody></table>';
        })
        .catch(e => { body.innerHTML = '<div class="muted">Could not load matches: ' + escapeHtml(e.message) + '</div>'; });
    }
  };

  // ---------- Decks list page ----------
  MetaScope.decksList = {
    state: {
      stats: [], sortKey: 'player_count', sortDir: 'desc', sortNumeric: true,
      mode: 'family', search: '',
    },
    async init() {
      await initDivisionTabs(() => this.load());
      const search = document.getElementById('decks-search');
      if (search) search.addEventListener('input', () => {
        this.state.search = search.value.trim().toLowerCase();
        this.renderTable();
      });
      const seg = document.querySelector('#decks-table')
        ? document.querySelector('.seg-toggle')
        : null;
      if (seg) initSegToggle(seg, this.state.mode, async (newMode) => {
        this.state.mode = newMode; await this.load();
      });
      await this.load();
      const table = document.getElementById('decks-table');
      makeSortable(table, (key, dir, numeric) => {
        this.state.sortKey = key; this.state.sortDir = dir; this.state.sortNumeric = numeric;
        this.renderTable();
      });
    },
    async load() {
      try {
        this.state.stats = await api('/api/decks?division=' + getDivision() + '&merge=' + this.state.mode);
        this.renderTable();
      } catch (e) {
        document.querySelector('#decks-table tbody').innerHTML = '<tr><td colspan="7" class="muted">No data yet.</td></tr>';
      }
    },
    renderTable() {
      const all = this.state.stats || [];
      const q = this.state.search;
      const filtered = q ? all.filter(r => (r.archetype || '').toLowerCase().includes(q)) : all;
      const sorted = sortRows(filtered, this.state.sortKey, this.state.sortDir, this.state.sortNumeric);
      let head = sorted, tail = [], tailShare = 0;
      if (!q) {
        const split = splitByUsageThreshold(filtered, 80);
        head = sortRows(split.head, this.state.sortKey, this.state.sortDir, this.state.sortNumeric);
        tail = sortRows(split.tail, this.state.sortKey, this.state.sortDir, this.state.sortNumeric);
        tailShare = split.tailShare;
      }
      const tbody = document.querySelector('#decks-table tbody');
      if (!head.length) {
        tbody.innerHTML = '<tr><td colspan="7" class="muted">No archetypes match.</td></tr>';
      } else {
        tbody.innerHTML = head.map(r => {
          const variantBadge = (r.variant_count && r.variant_count > 1)
            ? ' <span class="family-pill" title="Merged from ' + r.variant_count + ' variants">⊕ ' + r.variant_count + ' variants</span>'
            : '';
          const thumbHtml = r.card_image_url
            ? '<img class="arch-thumb" src="' + escapeHtml(r.card_image_url) + '" alt="" loading="lazy">'
            : '<div class="arch-thumb arch-thumb-ph"></div>';
          return '<tr data-archetype="' + escapeHtml(r.archetype) + '">' +
          '<td><div class="arch-name-cell">' + thumbHtml + '<span title="' + escapeHtml(r.archetype) + '">' + archetypeLink(r.archetype) + variantBadge + categoryBadgeHtml(r.card_category || null) + '</span></div></td>' +
          '<td class="numeric">' + r.player_count + '</td>' +
          '<td class="numeric">' + r.usage_share.toFixed(1) + '%</td>' +
          '<td class="numeric">' + r.win_rate.toFixed(1) + '%</td>' +
          '<td class="numeric">' + (r.avg_placing != null ? r.avg_placing.toFixed(1) : '—') + '</td>' +
          '<td class="numeric">' + r.day2_conversion.toFixed(0) + '%</td>' +
          '<td class="numeric"><span class="badge ' + consistencyColor(r.consistency_score) + '">' +
            r.consistency_score.toFixed(0) + '</span></td>' +
          '</tr>';
        }).join('');
        fadeInImages(tbody);
        tbody.querySelectorAll('tr').forEach(tr => {
          tr.addEventListener('click', (e) => {
            if (e.target.tagName === 'A') return;
            window.location.href = '/decks/' + encodeURIComponent(tr.dataset.archetype);
          });
        });
      }
      const tailHost = document.getElementById('decks-longtail');
      const tailTbody = document.getElementById('decks-tail-tbody');
      if (tailHost && tailTbody && tail.length) {
        tailHost.hidden = false;
        tailTbody.hidden = true;
        const label = '(' + tail.length + ' archetypes — ' + tailShare.toFixed(1) + '% of meta)';
        const btn = document.getElementById('decks-longtail-btn');
        btn.textContent = 'Show long tail ' + label;
        btn.onclick = () => {
          const nowOpen = tailTbody.hidden;
          tailTbody.hidden = !nowOpen;
          btn.textContent = (nowOpen ? 'Hide' : 'Show') + ' long tail ' + label;
        };
        tailTbody.innerHTML = tail.map(r => {
          const thumbHtml = r.card_image_url
            ? '<img class="arch-thumb" src="' + escapeHtml(r.card_image_url) + '" alt="" loading="lazy">'
            : '<div class="arch-thumb arch-thumb-ph"></div>';
          return '<tr data-archetype="' + escapeHtml(r.archetype) + '">' +
          '<td><div class="arch-name-cell">' + thumbHtml + '<span title="' + escapeHtml(r.archetype) + '">' + archetypeLink(r.archetype) + categoryBadgeHtml(r.card_category || null) + '</span></div></td>' +
          '<td class="numeric">' + r.player_count + '</td>' +
          '<td class="numeric">' + r.usage_share.toFixed(1) + '%</td>' +
          '<td class="numeric">' + r.win_rate.toFixed(1) + '%</td>' +
          '<td class="numeric">' + (r.avg_placing != null ? r.avg_placing.toFixed(1) : '—') + '</td>' +
          '<td class="numeric">' + r.day2_conversion.toFixed(0) + '%</td>' +
          '<td class="numeric"><span class="badge ' + consistencyColor(r.consistency_score) + '">' +
            r.consistency_score.toFixed(0) + '</span></td>' +
          '</tr>';
        }).join('');
        fadeInImages(tailTbody);
        tailTbody.querySelectorAll('tr').forEach(tr => {
          tr.addEventListener('click', (e) => {
            if (e.target.tagName === 'A') return;
            window.location.href = '/decks/' + encodeURIComponent(tr.dataset.archetype);
          });
        });
      } else if (tailHost) {
        tailHost.hidden = true;
        if (tailTbody) tailTbody.hidden = true;
      }
    }
  };

  // ---------- Deck detail page ----------
  MetaScope.deckDetail = {
    state: { archetype: '', detail: null, sortKey: 'games', sortDir: 'desc',
             matchupView: 'table', neighbors: null },
    _consensusView: 'list',
    _individualView: 'list',
    _individualCards: [],
    _individualPlayerName: '',
    async init() {
      this.state.archetype = decodeURIComponent(document.getElementById('archetype-data').value);
      await initDivisionTabs(() => this.load());
      await this.load();
      makeSortable(document.getElementById('matchup-table'), (k, d, n) => {
        this.state.sortKey = k; this.state.sortDir = d; this.state.sortNumeric = n;
        this.renderMatchups();
      });
      // Wire prev/next deck navigation.
      const prevBtn = document.getElementById('deck-prev-btn');
      const nextBtn = document.getElementById('deck-next-btn');
      if (prevBtn) prevBtn.addEventListener('click', () => this._goNeighbor('prev'));
      if (nextBtn) nextBtn.addEventListener('click', () => this._goNeighbor('next'));
      // Wire matchup view toggle using the existing seg-toggle helper.
      initSegToggle('#matchup-view-toggle', this.state.matchupView, (newMode) => {
        this.state.matchupView = newMode;
        // Reflect aria-selected for accessibility on each button.
        document.querySelectorAll('#matchup-view-toggle .seg-btn').forEach(b => {
          b.setAttribute('aria-selected', b.dataset.mode === newMode ? 'true' : 'false');
        });
        this._showMatchupView();
      });
      // Wire standings (bar/table) view toggle on the new viz section.
      this.state.standingsView = 'bar';
      initSegToggle('#standings-view-toggle', this.state.standingsView, (newMode) => {
        this.state.standingsView = newMode;
        document.querySelectorAll('#standings-view-toggle .seg-btn').forEach(b => {
          b.setAttribute('aria-selected', b.dataset.mode === newMode ? 'true' : 'false');
        });
        this._showStandingsView();
      });

      // --- Consensus view controls ---
      const consensusDownBtn = document.getElementById('download-consensus-btn');
      const consensusCopyBtn = document.getElementById('copy-consensus-btn');
      initSegToggle('#consensus-view-toggle', 'list', mode => {
        this._consensusView = mode;
        const host = document.getElementById('consensus-list');
        const list = (this.state.detail && this.state.detail.consensus) || [];
        if (mode === 'list') {
          this.renderConsensus();
          if (consensusDownBtn) consensusDownBtn.hidden = true;
        } else {
          const mapped = list.map(c => Object.assign({}, c, { quantity: Math.max(1, Math.round(c.avg_copies || 0)) }));
          this._renderDeckGallery(host, mapped);
          if (consensusDownBtn) consensusDownBtn.hidden = false;
        }
      });
      if (consensusCopyBtn) {
        consensusCopyBtn.addEventListener('click', async () => {
          const list = (this.state.detail && this.state.detail.consensus) || [];
          if (!list.length) return;
          const mapped = list.map(c => Object.assign({}, c, { quantity: Math.max(1, Math.round(c.avg_copies || 0)) }));
          const text = this._toPtcgLiveText(mapped);
          try {
            await navigator.clipboard.writeText(text);
            const orig = consensusCopyBtn.textContent;
            consensusCopyBtn.textContent = '✓ Copied!';
            setTimeout(() => { consensusCopyBtn.textContent = orig; }, 2000);
          } catch (_) { toast('Could not copy — try selecting text manually.', 'error'); }
        });
      }
      if (consensusDownBtn) {
        consensusDownBtn.addEventListener('click', () => {
          const list = (this.state.detail && this.state.detail.consensus) || [];
          const mapped = list.map(c => Object.assign({}, c, { quantity: Math.max(1, Math.round(c.avg_copies || 0)) }));
          this._downloadDeckGallery(mapped, this.state.archetype, 'consensus', consensusDownBtn);
        });
      }

      // --- Individual view controls ---
      const indivDownBtn = document.getElementById('download-individual-btn');
      const indivCopyBtn = document.getElementById('copy-individual-btn');
      initSegToggle('#individual-view-toggle', 'list', mode => {
        this._individualView = mode;
        const host = document.getElementById('individual-list');
        if (!this._individualCards.length) return;
        if (mode === 'list') {
          this._renderIndividualList(host, this._individualCards);
          if (indivDownBtn) indivDownBtn.hidden = true;
        } else {
          this._renderDeckGallery(host, this._individualCards);
          if (indivDownBtn) indivDownBtn.hidden = false;
        }
      });
      if (indivCopyBtn) {
        indivCopyBtn.addEventListener('click', async () => {
          if (!this._individualCards.length) return;
          const text = this._toPtcgLiveText(this._individualCards);
          try {
            await navigator.clipboard.writeText(text);
            const orig = indivCopyBtn.textContent;
            indivCopyBtn.textContent = '✓ Copied!';
            setTimeout(() => { indivCopyBtn.textContent = orig; }, 2000);
          } catch (_) { toast('Could not copy — try selecting text manually.', 'error'); }
        });
      }
      if (indivDownBtn) {
        indivDownBtn.addEventListener('click', () => {
          this._downloadDeckGallery(this._individualCards, this.state.archetype, this._individualPlayerName, indivDownBtn);
        });
      }
    },
    _goNeighbor(dir) {
      const n = this.state.neighbors;
      if (!n) return;
      const target = dir === 'prev' ? n.prev : n.next;
      if (target) window.location.href = '/decks/' + encodeURIComponent(target);
    },
    _showMatchupView() {
      const tableView = document.getElementById('matchup-table-view');
      const chartView = document.getElementById('matchup-chart-view');
      if (!tableView || !chartView) return;
      const isChart = this.state.matchupView === 'chart';
      tableView.hidden = isChart;
      chartView.hidden = !isChart;
      if (isChart) this.renderMatchupChart();
    },
    renderMatchupChart() {
      const list = (this.state.detail && this.state.detail.matchups) || [];
      if (!list.length) {
        const el = document.getElementById('matchup-chart');
        if (el) el.innerHTML = '<div class="muted" style="padding:16px">No matchup data to chart.</div>';
        return;
      }
      // Plotly loads async — retry up to ~3 s if it isn't ready yet.
      if (!window.Plotly) {
        setTimeout(() => this.renderMatchupChart(), 250);
        return;
      }
      // Sort by win rate desc so the most favorable matchups are at top.
      const sorted = list.slice().sort((a, b) => (b.win_rate || 0) - (a.win_rate || 0));
      const opps = sorted.map(m => m.opponent);
      const wrs = sorted.map(m => m.win_rate);
      const colors = wrs.map(w => w >= 50 ? '#22C55E' : '#EF4444');
      const text = sorted.map(m =>
        m.wins + 'W–' + m.losses + 'L' + (m.ties ? '–' + m.ties + 'T' : '') + ' (' + m.games + ' games)'
      );
      const trace = {
        type: 'bar', orientation: 'h',
        x: wrs, y: opps,
        marker: { color: colors, line: { width: 0 } },
        text: text, textposition: 'auto',
        hovertemplate: '<b>%{y}</b><br>Win rate: %{x:.1f}%<br>%{text}<extra></extra>',
      };
      const layout = {
        margin: { l: 160, r: 30, t: 20, b: 40 },
        height: Math.max(360, 28 * opps.length + 80),
        xaxis: {
          title: 'Win rate (%)', range: [0, 100],
          gridcolor: '#E5E7EB', zeroline: false,
        },
        yaxis: { autorange: 'reversed', automargin: true },
        shapes: [{
          type: 'line', x0: 50, x1: 50, yref: 'paper', y0: 0, y1: 1,
          line: { color: '#9CA3AF', width: 2, dash: 'dash' },
        }],
        plot_bgcolor: 'white', paper_bgcolor: 'white',
        font: { family: 'Inter, sans-serif', size: 12 },
      };
      Plotly.newPlot('matchup-chart', [trace], layout, { displayModeBar: false, responsive: true });
    },
    async load() {
      try {
        const arch = encodeURIComponent(this.state.archetype);
        const div = getDivision();
        const [detail, neighbors, viz] = await Promise.all([
          api('/api/decks/' + arch + '?division=' + div),
          api('/api/decks/' + arch + '/neighbors?division=' + div).catch(() => null),
          api('/api/decks/' + arch + '/viz?division=' + div).catch(() => null),
        ]);
        this.state.detail = detail;
        this.state.neighbors = neighbors;
        this.state.viz = viz;
        this.renderHeader();
        this._initCounterTabs();
        this.renderCounters(this._counterDay);
        this.renderMatchups();
        this.renderConsensus();
        this.renderPlayerSelect();
        this.renderNeighbors();
        this.renderViz();
        // If the user is currently viewing the chart, refresh it with the
        // newly-loaded matchups (e.g. after a division change).
        if (this.state.matchupView === 'chart') this.renderMatchupChart();
      } catch (e) {
        toast('Could not load deck: ' + e.message, 'error');
      }
    },
    renderViz() {
      const v = this.state.viz || {};
      const isMobile = window.matchMedia('(max-width: 640px)').matches;

      // -- Standings distribution (skipped on mobile — tile is hidden) --
      if (!isMobile) {
      const buckets = (v.standings_distribution || []).filter(b => b);
      const tableHost = document.getElementById('viz-standings-table');
      const barHost = document.getElementById('viz-standings-bar');
      if (!buckets.length) {
        if (barHost) barHost.innerHTML = '<div class="muted" style="padding:16px">No standings data yet.</div>';
        if (tableHost) tableHost.innerHTML = '';
      } else {
        if (tableHost) {
          const totalPilots = buckets.reduce((s, b) => s + (b.count || 0), 0) || 1;
          tableHost.innerHTML =
            '<table class="data-table viz-data-table"><thead><tr>' +
            '<th>Bucket</th><th class="numeric">Pilots</th><th class="numeric">Share</th>' +
            '</tr></thead><tbody>' +
            buckets.map(b => {
              const pct = ((b.count || 0) * 100 / totalPilots).toFixed(1);
              return '<tr><td>' + escapeHtml(b.label || b.bucket || '—') + '</td>' +
                '<td class="numeric">' + (b.count || 0) + '</td>' +
                '<td class="numeric">' + pct + '%</td></tr>';
            }).join('') +
            '</tbody></table>';
        }
      }
      this._showStandingsView();

      // -- Card-type breakdown --
      const types = (v.card_type_breakdown || [])
        .map(t => ({ label: t.type, value: t.quantity }))
        .filter(t => t.value > 0);
      if (window.MetaScopeCharts && MetaScopeCharts.donut) {
        MetaScopeCharts.donut('viz-cardtype-donut', types);
      }
      } // end !isMobile guard

      // -- Flex-slot variance table (always rendered, even on mobile) --
      const flex = v.flex_slot_variance || [];
      const fhost = document.getElementById('viz-flex-table');
      const nLabel = document.getElementById('viz-flex-n');
      if (!fhost) return;
      if (!flex.length) {
        fhost.innerHTML = '<div class="muted" style="padding:16px">Not enough decklists to detect flex slots yet.</div>';
        if (nLabel) nLabel.textContent = '—';
      } else {
        if (nLabel) nLabel.textContent = String(flex[0].total_lists || flex.length);
        fhost.innerHTML =
          '<table class="data-table viz-data-table"><thead><tr>' +
          '<th>Card</th><th>Type</th>' +
          '<th class="numeric">Mean</th><th class="numeric">σ</th>' +
          '<th class="numeric">Range</th><th class="numeric">Lists</th>' +
          '</tr></thead><tbody>' +
          flex.map(c =>
            '<tr><td>' + escapeHtml(c.card_name) + '</td>' +
            '<td><span class="badge subtle">' + escapeHtml(c.card_type || '—') + '</span></td>' +
            '<td class="numeric">' + (c.mean != null ? c.mean.toFixed(2) : '—') + '</td>' +
            '<td class="numeric strong">' + (c.std != null ? c.std.toFixed(2) : '—') + '</td>' +
            '<td class="numeric muted">' + c.min + '–' + c.max + '</td>' +
            '<td class="numeric muted">' + c.lists_present + '/' + c.total_lists + '</td>' +
            '</tr>'
          ).join('') +
          '</tbody></table>';
      }
    },
    _showStandingsView() {
      const tableHost = document.getElementById('viz-standings-table');
      const barHost = document.getElementById('viz-standings-bar');
      if (!tableHost || !barHost) return;
      const isBar = (this.state.standingsView || 'bar') === 'bar';
      barHost.hidden = !isBar;
      tableHost.hidden = isBar;
      if (isBar && window.MetaScopeCharts && MetaScopeCharts.standingsBar) {
        const buckets = (this.state.viz && this.state.viz.standings_distribution) || [];
        MetaScopeCharts.standingsBar('viz-standings-bar', buckets);
      }
    },
    renderNeighbors() {
      const n = this.state.neighbors;
      const prevBtn = document.getElementById('deck-prev-btn');
      const nextBtn = document.getElementById('deck-next-btn');
      const prevLabel = document.getElementById('deck-prev-label');
      const nextLabel = document.getElementById('deck-next-label');
      const prevThumb = document.getElementById('deck-prev-thumb');
      const nextThumb = document.getElementById('deck-next-thumb');

      if (!n) {
        if (prevBtn) prevBtn.disabled = true;
        if (nextBtn) nextBtn.disabled = true;
        return;
      }

      // Wire prev button
      if (prevBtn) {
        prevBtn.disabled = !n.prev;
        if (prevLabel) { prevLabel.textContent = n.prev || ''; prevLabel.title = n.prev || ''; }
        if (n.prev && prevThumb) {
          this._fetchCardImage(n.prev, 'nav', null).then(url => {
            if (url) {
              prevThumb.src = url;
              prevThumb.onload = () => prevThumb.classList.add('loaded');
            }
          });
        }
      }

      // Wire next button
      if (nextBtn) {
        nextBtn.disabled = !n.next;
        if (nextLabel) { nextLabel.textContent = n.next || ''; nextLabel.title = n.next || ''; }
        if (n.next && nextThumb) {
          this._fetchCardImage(n.next, 'nav', null).then(url => {
            if (url) {
              nextThumb.src = url;
              nextThumb.onload = () => nextThumb.classList.add('loaded');
            }
          });
        }
      }

      // Append position info to summary line
      if (n.position && n.total) {
        const sub = document.getElementById('deck-summary');
        if (sub && sub.textContent) {
          sub.textContent += ' · #' + n.position + ' of ' + n.total;
        }
      }
    },
    _counterDay: '1',
    renderCounters(day) {
      if (day !== undefined) this._counterDay = day;
      const d = this._counterDay;
      // Pick list: '1' → counters_d1, '2' → counters_d2
      let list;
      if (d === '2') {
        list = (this.state.detail && this.state.detail.counters_d2) || [];
      } else {
        list = (this.state.detail && this.state.detail.counters_d1) || [];
      }
      const host = document.getElementById('counters-list');
      const card = document.getElementById('counters-card');
      if (!list.length) {
        card.hidden = false;
        const noMsg = d === '2'
          ? 'No Day 2 counter data yet — needs recorded Day 2 matches.'
          : 'No counter data yet — needs at least 3 recorded matches against another deck.';
        host.innerHTML = '<div class="muted" style="padding:8px 4px">' + noMsg + '</div>';
        return;
      }
      card.hidden = false;
      host.innerHTML = list.map((c, i) => {
        const edge = c.win_rate > 50;
        const rank = i + 1;
        const rankBadge = ('#' + rank);
        const cls = edge ? 'success' : 'warn';
        return '<div class="counter-row" data-archetype="' + escapeHtml(c.archetype) + '">' +
          '<span class="counter-rank">' + rankBadge + '</span>' +
          '<span class="counter-name">' + escapeHtml(c.archetype) + '</span>' +
          '<span class="counter-wr badge ' + cls + '">' + c.win_rate.toFixed(1) + '%</span>' +
          '<span class="counter-rec muted">' + c.wins + 'W–' + c.losses + 'L' +
            (c.ties ? '–' + c.ties + 'T' : '') + ' · ' + c.games + 'g</span>' +
          '</div>';
      }).join('');
      host.querySelectorAll('.counter-row').forEach(el => {
        el.addEventListener('click', () => {
          window.location.href = '/decks/' + encodeURIComponent(el.dataset.archetype);
        });
      });
    },
    _initCounterTabs() {
      const toggle = document.getElementById('counter-day-toggle');
      if (!toggle || toggle.dataset.bound) return;
      toggle.dataset.bound = '1';
      toggle.querySelectorAll('.seg-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          toggle.querySelectorAll('.seg-btn').forEach(b => {
            b.classList.remove('is-active');
            b.setAttribute('aria-selected', 'false');
          });
          btn.classList.add('is-active');
          btn.setAttribute('aria-selected', 'true');
          this.renderCounters(btn.dataset.day);
        });
      });
    },
    renderHeader() {
      const d = this.state.detail || {};
      const s = d.summary || {};
      const sub = document.getElementById('deck-summary');
      if (sub) sub.textContent = s.player_count
        ? (s.player_count + ' players · ' + s.usage_share.toFixed(1) + '% of field')
        : 'No data for this division';

      // Inject / update the category badge inside the deck title h1.
      const titleEl = document.getElementById('deck-title');
      if (titleEl) {
        titleEl.querySelectorAll('.arch-cat-badge').forEach(el => el.remove());
        if (d.card_category) {
          const CAT_KNOWN = { trainer: 'trainer', energy: 'energy', item: 'item' };
          const catSlug = CAT_KNOWN[d.card_category.toLowerCase()] || 'other';
          titleEl.insertAdjacentHTML('beforeend',
            ' <span class="arch-cat-badge arch-cat-badge--title badge-cat-' +
            catSlug + '">' + escapeHtml(d.card_category) + '</span>');
        }
      }

      const grid = document.getElementById('deck-stat-grid');
      if (!s.player_count) { if (grid) grid.innerHTML = ''; return; }

      if (grid) {
        grid.innerHTML = [
          [s.win_rate.toFixed(1) + '%',                        'Win Rate'],
          [s.usage_share.toFixed(1) + '%',                     'Field Share'],
          [s.day2_conversion.toFixed(0) + '%',                 'Day 2 Conv.'],
          [s.avg_placing != null ? '#' + s.avg_placing.toFixed(0) : '—', 'Avg Placing'],
          [String(s.player_count),                             'Players'],
          [(s.wins||0) + 'W–' + (s.losses||0) + 'L',         'Record'],
        ].map(([v, l]) =>
          '<div class="dvh-stat">' +
            '<div class="dvh-stat-val">' + v + '</div>' +
            '<div class="dvh-stat-label">' + l + '</div>' +
          '</div>'
        ).join('');
      }

      // Fetch card image and populate the hero background + foreground card art.
      // Reset hero state first so re-renders on division change don't accumulate stale nodes.
      const hint = d.card_hint || null;
      const bgReset = document.getElementById('dvh-bg');
      const imgReset = document.getElementById('dvh-card-img');
      const leftReset = document.querySelector('.dvh-left');
      if (bgReset) { bgReset.classList.remove('fallback-hero', 'loaded'); bgReset.style.backgroundImage = ''; }
      if (imgReset) { imgReset.style.display = ''; imgReset.classList.remove('loaded'); imgReset.src = ''; }
      if (leftReset) leftReset.querySelectorAll('.art-placeholder').forEach(el => el.remove());

      // Use the server-pre-resolved URL when available; fall back to client-side fetch.
      const resolveUrl = d.card_image_url
        ? Promise.resolve(d.card_image_url)
        : this._fetchCardImage(this.state.archetype, 'hero', hint);
      resolveUrl.then(url => {
        const bg = document.getElementById('dvh-bg');
        const img = document.getElementById('dvh-card-img');
        const left = document.querySelector('.dvh-left');
        if (url) {
          if (bg) bg.style.backgroundImage = 'url(' + url + ')';
          if (img) {
            img.src = url;
            img.onload = () => { img.classList.add('loaded'); if (bg) bg.classList.add('loaded'); };
            img.onerror = () => {
              img.style.display = 'none';
              if (bg) bg.classList.add('fallback-hero');
              if (left) {
                left.querySelectorAll('.art-placeholder').forEach(el => el.remove());
                const cat = (this.state.detail && this.state.detail.card_category) || null;
                left.insertAdjacentHTML('beforeend', artPlaceholderHtml(this.state.archetype, cat));
              }
            };
          }
        } else {
          if (bg) bg.classList.add('fallback-hero');
          if (img) img.style.display = 'none';
          if (left) {
            left.querySelectorAll('.art-placeholder').forEach(el => el.remove());
            const cat = (this.state.detail && this.state.detail.card_category) || null;
            left.insertAdjacentHTML('beforeend', artPlaceholderHtml(this.state.archetype, cat));
          }
        }
      });
    },

    // Card image cache + fetcher — same logic as dashboard, local to deckDetail.
    // Uses the shared persistent cache so images fetched on one page are
    // immediately available on another without a second network round-trip.
    _cardImageCache: {},

    async _fetchCardImage(archetype, type, cardHint) {
      // Same cache-key logic as dashboard: precise hint → card+set+num;
      // name-only hint → card_name; no hint → archetype name.
      const cacheKey = (cardHint && cardHint.card_set && cardHint.card_number)
        ? (cardHint.card_name + '|' + cardHint.card_set + '|' + cardHint.card_number)
        : (cardHint && cardHint.card_name ? cardHint.card_name : archetype);
      if (cacheKey in this._cardImageCache) return this._cardImageCache[cacheKey];
      const persisted = _getPersistedImg(cacheKey);
      if (persisted !== undefined) { this._cardImageCache[cacheKey] = persisted; return persisted; }

      const select = 'id,name,images,supertype';
      const baseApi = 'https://api.pokemontcg.io/v2/cards';

      // Name validation: the card name must contain the expected name AND must not
      // introduce a form suffix (ex / V / VMAX / VSTAR / GX) that the expected
      // name doesn't already carry. This prevents "Slowking" matching "Slowking ex".
      const FORM_RE = /\s+(ex|v|vmax|vstar|gx)$/i;
      const nameOk = (card, expectedName) => {
        const cn = card.name.toLowerCase();
        const en = expectedName.toLowerCase();
        if (!cn.includes(en)) return false;
        if (!FORM_RE.test(expectedName) && FORM_RE.test(card.name)) return false;
        return true;
      };

      // Pick the first card from a list that passes the name guard.
      // On the fuzzy path, try the ex/V/VMAX/VSTAR variant first for visual impact.
      // For the ex search we only require containment (not the strict form guard)
      // so that "Hydrapple" correctly returns "Hydrapple ex" rather than the base card.
      const pickValidCard = (cards, expectedName, fuzzy) => {
        if (!cards.length) return null;
        if (fuzzy) {
          const en = expectedName.toLowerCase();
          const exCard = cards.find(c =>
            /\s(ex|EX|V|VMAX|VSTAR|GX)\b/.test(c.name) &&
            c.name.toLowerCase().includes(en)
          );
          if (exCard) return exCard;
        }
        return cards.find(c => nameOk(c, expectedName)) || null;
      };

      let imgUrl = null;

      try {
        if (cardHint && cardHint.card_set && cardHint.card_number) {
          const setId = await MetaScope.normaliseSetCode(cardHint.card_set);
          const pinnedQ = encodeURIComponent(
            'name:"' + cardHint.card_name + '" number:' + cardHint.card_number +
            ' set.id:' + setId
          );
          const pinnedUrl = baseApi + '?q=' + pinnedQ + '&pageSize=5&select=' + select;

          const res = await fetch(pinnedUrl, { signal: AbortSignal.timeout(10000) });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const json = await res.json();
          const cards = (json.data || []).filter(c =>
            (c.supertype || '').toLowerCase().startsWith('pok'));

          if (cards.length) {
            // Set-pinned path: iterate candidates, validate name on each.
            const chosen = pickValidCard(cards, cardHint.card_name, false);
            if (chosen) imgUrl = chosen.images.large || chosen.images.small || null;
            // If no candidate passes, imgUrl stays null → CSS fallback colour.
            this._cardImageCache[cacheKey] = imgUrl;
            _setPersistedImg(cacheKey, imgUrl);
            return imgUrl;
          }
          // Zero results — fall through to fuzzy fallback.
        }

        // Fuzzy fallback: name-only search, prefer newer sets.
        const primaryName = cardHint ? cardHint.card_name : archetype.split('/')[0].trim();
        const fuzzyQ = encodeURIComponent('name:"' + primaryName + '"');
        const fuzzyUrl = baseApi + '?q=' + fuzzyQ +
          '&orderBy=-set.releaseDate&pageSize=20&select=' + select;

        const fRes = await fetch(fuzzyUrl, { signal: AbortSignal.timeout(10000) });
        if (!fRes.ok) throw new Error('HTTP ' + fRes.status);
        const fJson = await fRes.json();
        const fCards = (fJson.data || []).filter(c =>
          (c.supertype || '').toLowerCase().startsWith('pok'));

        // Iterate candidates, validate name to avoid showing a wrong Pokémon.
        const expectedName = cardHint ? cardHint.card_name : archetype.split('/')[0].trim();
        const fChosen = pickValidCard(fCards, expectedName, true);
        if (fChosen) imgUrl = fChosen.images.large || fChosen.images.small || null;
      } catch (_) {
        imgUrl = null;
      }

      this._cardImageCache[cacheKey] = imgUrl;
      _setPersistedImg(cacheKey, imgUrl);
      return imgUrl;
    },

    // ---- Card hover preview popup ----
    _cardHover: {
      _popup: null,
      _cache: {},
      _timer: null,
      _current: null,

      _ensurePopup() {
        if (this._popup) return;
        const el = document.createElement('div');
        el.className = 'card-preview-popup';
        el.innerHTML = '<img class="cpp-img" src="" alt="" />';
        document.body.appendChild(el);
        this._popup = el;
      },

      attach(host) {
        this._ensurePopup();
        host.querySelectorAll('.card-hoverable[data-card-name]').forEach(row => {
          row.addEventListener('mouseenter', () => this._scheduleShow(row));
          row.addEventListener('mouseleave', () => this._hide());
        });
      },

      _scheduleShow(row) {
        clearTimeout(this._timer);
        this._timer = setTimeout(() => this._show(row), 80);
      },

      async _show(row) {
        const name   = row.dataset.cardName;
        const number = row.dataset.cardNumber || '';
        const set    = row.dataset.cardSet    || '';
        if (!name) return;

        const cacheKey = name + '|' + number;
        this._current = cacheKey;

        // Position immediately (before image loads) so the popup doesn't jump.
        this._position(row);
        const popup = this._popup;
        popup.classList.add('visible');

        if (cacheKey in this._cache) {
          this._applyImage(this._cache[cacheKey]);
          return;
        }

        // Fetch from TCG API — prefer exact number lookup.
        let apiUrl;
        if (number) {
          const q = encodeURIComponent('name:"' + name + '" number:' + number);
          apiUrl = 'https://api.pokemontcg.io/v2/cards?q=' + q +
                   '&orderBy=-set.releaseDate&pageSize=5&select=id,name,images,supertype';
        } else {
          const q = encodeURIComponent('name:"' + name + '"');
          apiUrl = 'https://api.pokemontcg.io/v2/cards?q=' + q +
                   '&orderBy=-set.releaseDate&pageSize=20&select=id,name,images,supertype';
        }
        try {
          const res  = await fetch(apiUrl, { signal: AbortSignal.timeout(7000) });
          const json = await res.json();
          const cards = json.data || [];
          const chosen = cards[0];
          const url = chosen ? (chosen.images.large || chosen.images.small || null) : null;
          this._cache[cacheKey] = url;
          if (this._current === cacheKey) this._applyImage(url);
        } catch (_) {
          this._cache[cacheKey] = null;
        }
      },

      _applyImage(url) {
        const img = this._popup.querySelector('.cpp-img');
        if (!img) return;
        img.classList.remove('loaded');
        if (url) {
          img.style.display = '';
          img.onload = () => img.classList.add('loaded');
          img.onerror = () => img.classList.add('loaded');
          if (img.src === url && img.complete && img.naturalWidth) {
            // Already loaded — skip re-assign and trigger the class directly.
            img.classList.add('loaded');
          } else {
            img.src = url;
          }
        } else {
          img.style.display = 'none';
        }
      },

      _hide() {
        clearTimeout(this._timer);
        this._current = null;
        if (this._popup) this._popup.classList.remove('visible');
      },

      _position(anchor) {
        const rect   = anchor.getBoundingClientRect();
        const popW   = 300;
        const popH   = 420; // approx for 300px wide card
        const margin = 16;
        const vw     = window.innerWidth;
        const vh     = window.innerHeight;

        // Horizontal: float in the centre of the viewport so the popup
        // appears in the neutral whitespace between/beside the deck panels
        // rather than snapping onto the name column at the row edge.
        let left = Math.round((vw - popW) / 2);
        left = Math.max(margin, Math.min(left, vw - popW - margin));

        // Vertical: centre popup on the hovered row, clamp to viewport.
        let top = rect.top + (rect.height / 2) - (popH / 2);
        if (top + popH > vh - margin) top = vh - popH - margin;
        top = Math.max(margin, top);

        this._popup.style.left = left + 'px';
        this._popup.style.top  = top  + 'px';
      },
    },

    // Build PTCG Live import text from a normalized cards array (each entry must have .quantity).
    _toPtcgLiveText(cards) {
      const ORDER = [['Pokémon','Pokemon'],['Trainer','Trainer'],['Energy','Energy']];
      const groups = { 'Pokemon': [], 'Trainer': [], 'Energy': [], 'Other': [] };
      (cards || []).forEach(c => { (groups[c.card_type] || groups['Other']).push(c); });
      const section = (label, items) => {
        items = items.slice().sort((a, b) => (b.quantity - a.quantity) || (a.card_name || '').localeCompare(b.card_name || ''));
        const total = items.reduce((s, c) => s + (c.quantity || 0), 0);
        const lines = [label + ': ' + total];
        items.forEach(c => {
          const qty = c.quantity || 0; const name = (c.card_name || '').trim();
          if (!qty || !name) return;
          const sc = (c.set_code || '').trim(); const cn = (c.card_number || '').trim();
          lines.push(qty + ' ' + name + (sc ? ' ' + sc : '') + (cn ? ' ' + cn : ''));
        });
        return lines.join('\n');
      };
      const parts = [];
      ORDER.forEach(([label, key]) => { if (groups[key] && groups[key].length) parts.push(section(label, groups[key])); });
      if (groups['Other'] && groups['Other'].length) parts.push(section('Other', groups['Other']));
      return parts.join('\n\n');
    },

    // Render image gallery for a normalized cards array (each entry must have .quantity).
    _renderDeckGallery(host, cards) {
      const groups = { 'Pokemon': [], 'Trainer': [], 'Energy': [], 'Other': [] };
      (cards || []).forEach(c => { (groups[c.card_type] || groups['Other']).push(c); });
      host.innerHTML =
        [['Pokémon','Pokemon'],['Trainer','Trainer'],['Energy','Energy'],['Other','Other']].map(([label, key]) => {
          const grp = groups[key];
          if (!grp || !grp.length) return '';
          const total = grp.reduce((s, c) => s + (c.quantity || 0), 0);
          return '<div class="gallery-section">' +
            '<h3>' + label + ' <span class="count">(' + total + ')</span></h3>' +
            '<div class="gallery-grid">' +
            grp.map(c => {
              const ha = c.card_name
                ? ' data-card-name="'   + escapeHtml(c.card_name)   + '"' +
                  (c.card_number ? ' data-card-number="' + escapeHtml(c.card_number) + '"' : '') +
                  (c.set_code    ? ' data-card-set="'    + escapeHtml(c.set_code)    + '"' : '')
                : '';
              return '<div class="gallery-thumb card-hoverable"' + ha + '>' +
                '<img class="gallery-thumb-img" src="" alt="' + escapeHtml(c.card_name || '') + '" />' +
                '<span class="qty-badge">\xd7' + (c.quantity || 0) + '</span>' +
                '</div>';
            }).join('') + '</div></div>';
        }).join('');
      this._cardHover.attach(host);
      host.querySelectorAll('.gallery-thumb[data-card-name]').forEach(async thumb => {
        const img = thumb.querySelector('.gallery-thumb-img');
        if (!img) return;
        const url = await this._fetchThumbUrl(thumb.dataset.cardName, thumb.dataset.cardNumber || '');
        if (url) {
          img.crossOrigin = 'anonymous';
          img.onload = () => img.classList.add('loaded');
          img.src = url;
        }
      });
    },

    // Fetch a card image URL, reusing the _cardHover cache to avoid duplicate requests.
    async _fetchThumbUrl(name, number) {
      if (!name) return null;
      const cacheKey = name + '|' + (number || '');
      if (cacheKey in this._cardHover._cache) return this._cardHover._cache[cacheKey];
      const q = number
        ? 'name:"' + name + '" number:' + number
        : 'name:"' + name + '"';
      const ps = number ? '5' : '20';
      const apiUrl = 'https://api.pokemontcg.io/v2/cards?q=' + encodeURIComponent(q) +
                     '&orderBy=-set.releaseDate&pageSize=' + ps + '&select=id,name,images,supertype';
      try {
        const res  = await fetch(apiUrl, { signal: AbortSignal.timeout(7000) });
        const json = await res.json();
        const cards = (json.data || []).filter(c => c.supertype === 'Pokémon' || !c.supertype);
        const chosen = cards[0] || (json.data || [])[0];
        const url = chosen ? (chosen.images.large || chosen.images.small || null) : null;
        this._cardHover._cache[cacheKey] = url;
        return url;
      } catch (_) {
        this._cardHover._cache[cacheKey] = null;
        return null;
      }
    },

    // Download the current cards as a gallery JPEG via Canvas API.
    async _downloadDeckGallery(cards, archetype, playerName, triggerBtn) {
      if (triggerBtn) triggerBtn.classList.add('btn-spinning');
      const SCALE = 2; const COLS = 10;
      const TW = 80 * SCALE; const TH = Math.round(TW * 88.5 / 63.5);
      const GAP = 6 * SCALE; const PAD = 14 * SCALE;
      const HDR_H = 24 * SCALE; const HDR_GAP = 8 * SCALE;
      const BFONT = 'bold ' + (10 * SCALE) + 'px sans-serif';
      const BADGE_FS = 20 * SCALE;

      const groups = { 'Pokemon': [], 'Trainer': [], 'Energy': [], 'Other': [] };
      (cards || []).forEach(c => { (groups[c.card_type] || groups['Other']).push(c); });
      const sections = [['Pokémon','Pokemon'],['Trainer','Trainer'],['Energy','Energy'],['Other','Other']]
        .filter(([,k]) => groups[k] && groups[k].length)
        .map(([label, key]) => ({ label, cards: groups[key] }));

      const imageMap = {};
      const cbToken = '?_cb=' + Date.now();
      const loadImg = url => new Promise(res => {
        const img = new Image(); img.crossOrigin = 'anonymous';
        img.onload = () => res(img); img.onerror = () => res(null);
        setTimeout(() => res(null), 14000);
        img.src = url + cbToken;
      });

      await Promise.all(sections.flatMap(sec => sec.cards.map(async c => {
        const key = (c.card_name || '') + '|' + (c.card_number || '');
        if (key in imageMap) return;
        imageMap[key] = null;
        const url = await this._fetchThumbUrl(c.card_name || '', c.card_number || '');
        if (url) imageMap[key] = await loadImg(url);
      })));

      let totalH = PAD;
      for (const sec of sections) {
        totalH += HDR_H + HDR_GAP;
        const rows = Math.ceil(sec.cards.length / COLS);
        totalH += rows * TH + Math.max(rows - 1, 0) * GAP + GAP;
      }
      totalH += PAD;
      const totalW = PAD * 2 + COLS * TW + (COLS - 1) * GAP;

      const canvas = document.createElement('canvas');
      canvas.width = totalW; canvas.height = totalH;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#F8F9FB';
      ctx.fillRect(0, 0, totalW, totalH);

      let y = PAD;
      for (const sec of sections) {
        const secTotal = sec.cards.reduce((s, c) => s + (c.quantity || 0), 0);
        ctx.fillStyle = '#111827'; ctx.font = BFONT;
        ctx.fillText(sec.label + ' (' + secTotal + ')', PAD, y + HDR_H - 5 * SCALE);
        ctx.fillStyle = '#E5E7EB';
        ctx.fillRect(PAD, y + HDR_H, totalW - PAD * 2, SCALE);
        y += HDR_H + HDR_GAP;
        sec.cards.forEach((c, i) => {
          const col = i % COLS; const row = Math.floor(i / COLS);
          const x = PAD + col * (TW + GAP); const cy = y + row * (TH + GAP);
          const key = (c.card_name || '') + '|' + (c.card_number || '');
          const img = imageMap[key];
          if (img) {
            ctx.save(); ctx.beginPath();
            ctx.roundRect(x, cy, TW, TH, 4 * SCALE); ctx.clip();
            ctx.drawImage(img, x, cy, TW, TH); ctx.restore();
          } else {
            ctx.fillStyle = '#D1D5DB'; ctx.beginPath();
            ctx.roundRect(x, cy, TW, TH, 4 * SCALE); ctx.fill();
            ctx.fillStyle = '#6B7280'; ctx.font = (7 * SCALE) + 'px sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText((c.card_name || '?').substring(0, 16), x + TW / 2, cy + TH / 2 + 4 * SCALE);
            ctx.textAlign = 'left';
          }
          const badge = '\xd7' + (c.quantity || 0);
          ctx.font = 'bold ' + BADGE_FS + 'px monospace';
          const bw = ctx.measureText(badge).width + 10 * SCALE; const bh = BADGE_FS + 8 * SCALE;
          const bx = x + TW - bw - 4 * SCALE; const by = cy + TH - bh - 4 * SCALE;
          ctx.fillStyle = 'rgba(0,0,0,0.74)'; ctx.beginPath();
          ctx.roundRect(bx, by, bw, bh, 4 * SCALE); ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.fillText(badge, bx + 5 * SCALE, by + bh - 6 * SCALE);
        });
        const rows = Math.ceil(sec.cards.length / COLS);
        y += rows * (TH + GAP);
      }

      const dk = (archetype || 'decklist').replace(/[/\\?%*:|"<>]/g, '-');
      const pl = (playerName || '').replace(/[/\\?%*:|"<>]/g, '-');
      const filename = (dk + ' decklist' + (pl ? ' by ' + pl : '') + '.jpg').trim();
      let dataUrl;
      try { dataUrl = canvas.toDataURL('image/jpeg', 0.93); }
      catch (_) {
        if (triggerBtn) triggerBtn.classList.remove('btn-spinning');
        toast('Could not export image — a card image blocked cross-origin access. Try again.', 'error');
        return;
      }
      const link = document.createElement('a');
      link.href = dataUrl; link.download = filename; link.click();
      if (triggerBtn) triggerBtn.classList.remove('btn-spinning');
    },

    // Render individual player list (extracted so it can be called from both list-mode and on toggle).
    _renderIndividualList(host, cards) {
      const groups = { 'Pokemon': [], 'Trainer': [], 'Energy': [], 'Other': [] };
      (cards || []).forEach(c => { (groups[c.card_type] || groups['Other']).push(c); });
      host.innerHTML = ['Pokemon', 'Trainer', 'Energy', 'Other'].map(type => {
        if (!groups[type] || !groups[type].length) return '';
        const label = type === 'Pokemon' ? 'Pokémon' : type;
        const total = groups[type].reduce((s, c) => s + (c.quantity || 0), 0);
        return '<div class="deck-section"><h3>' + label + ' <span class="count">(' + total + ')</span></h3>' +
          groups[type].map(c => {
            const setTag = (c.set_code && c.card_number)
              ? '<span class="card-set-badge">' + escapeHtml(c.set_code) + ' ' + escapeHtml(c.card_number) + '</span>'
              : (c.set_code ? '<span class="card-set-badge">' + escapeHtml(c.set_code) + '</span>' : '');
            const ha = c.card_name
              ? ' data-card-name="'   + escapeHtml(c.card_name)   + '"' +
                (c.card_number ? ' data-card-number="' + escapeHtml(c.card_number) + '"' : '') +
                (c.set_code    ? ' data-card-set="'    + escapeHtml(c.set_code)    + '"' : '')
              : '';
            return '<div class="card-row card-hoverable"' + ha + '>' +
              '<span class="qty">' + c.quantity + '</span>' +
              '<span class="name">' + escapeHtml(c.card_name) + setTag + '</span>' +
              '<span></span><span></span></div>';
          }).join('') + '</div>';
      }).join('');
      this._cardHover.attach(host);
    },

    renderMatchups() {
      const tbody = document.querySelector('#matchup-table tbody');
      const list = (this.state.detail && this.state.detail.matchups) || [];
      if (!list.length) { tbody.innerHTML = '<tr><td colspan="4" class="muted">No matchups recorded yet.</td></tr>'; return; }
      const sorted = sortRows(list, this.state.sortKey, this.state.sortDir, this.state.sortKey !== 'opponent');

      // Split: meaningful (≥3 games) vs small sample (≤2) — small sample rows collapse behind a toggle.
      const meaningful = sorted.filter(m => m.games >= 3);
      const small      = sorted.filter(m => m.games < 3);

      const rowHtml = (m, extraClass) => {
        const cls = extraClass ? ' class="' + extraClass + '"' : '';
        return '<tr' + cls + '>' +
          '<td>' + archetypeLink(m.opponent) + '</td>' +
          '<td class="numeric">' + m.win_rate.toFixed(1) + '%</td>' +
          '<td class="numeric">' + m.games + '</td>' +
          '<td>' + m.wins + 'W\u2013' + m.losses + 'L' + (m.ties ? '\u2013' + m.ties + 'T' : '') + '</td></tr>';
      };

      let html = (meaningful.length ? meaningful : sorted).map(m => rowHtml(m, '')).join('');

      if (small.length && meaningful.length) {
        html += '<tr class="matchup-showmore-row" data-expanded="false">' +
          '<td colspan="4">' +
          '<button class="matchup-showmore-btn" type="button">' +
          '▶ Show ' + small.length + ' more matchup' + (small.length > 1 ? 's' : '') +
          ' (sample ≤ 2)</button></td></tr>';
        html += small.map(m => rowHtml(m, 'matchup-small matchup-small-hidden')).join('');
      }

      tbody.innerHTML = html;

      // Wire toggle for low-sample rows.
      if (small.length && meaningful.length) {
        const toggleRow = tbody.querySelector('.matchup-showmore-row');
        if (toggleRow) {
          toggleRow.addEventListener('click', () => {
            const expanded = toggleRow.dataset.expanded === 'true';
            tbody.querySelectorAll('.matchup-small').forEach(r =>
              r.classList.toggle('matchup-small-hidden', expanded)
            );
            toggleRow.dataset.expanded = expanded ? 'false' : 'true';
            const btn = toggleRow.querySelector('.matchup-showmore-btn');
            if (btn) btn.textContent = expanded
              ? '▶ Show ' + small.length + ' more matchup' + (small.length > 1 ? 's' : '') + ' (sample ≤ 2)'
              : '▼ Hide small samples';
          });
        }
      }
    },
    renderConsensus() {
      const list = (this.state.detail && this.state.detail.consensus) || [];
      const host = document.getElementById('consensus-list');
      if (!list.length) {
        host.innerHTML = '<div class="muted">No decklist data submitted yet for this archetype.</div>';
        return;
      }
      // If gallery mode is active, delegate to gallery renderer.
      if (this._consensusView === 'gallery') {
        const mapped = list.map(c => Object.assign({}, c, { quantity: Math.max(1, Math.round(c.avg_copies || 0)) }));
        this._renderDeckGallery(host, mapped);
        return;
      }
      const groups = { 'Pokemon': [], 'Trainer': [], 'Energy': [], 'Other': [] };
      list.forEach(c => { (groups[c.card_type] || groups['Other']).push(c); });
      host.innerHTML = ['Pokemon', 'Trainer', 'Energy'].map(type => {
        if (!groups[type] || !groups[type].length) return '';
        return '<div class="deck-section"><h3>' + type +
          ' <span class="count">(' + groups[type].length + ' cards)</span></h3>' +
          groups[type].map(c => {
            const setTag = (c.set_code && c.card_number)
              ? '<span class="card-set-badge">' + escapeHtml(c.set_code) + ' ' + escapeHtml(c.card_number) + '</span>'
              : (c.set_code ? '<span class="card-set-badge">' + escapeHtml(c.set_code) + '</span>' : '');
            const hoverAttrs = c.card_name
              ? ' data-card-name="' + escapeHtml(c.card_name) + '"' +
                (c.card_number ? ' data-card-number="' + escapeHtml(c.card_number) + '"' : '') +
                (c.set_code    ? ' data-card-set="'    + escapeHtml(c.set_code)    + '"' : '')
              : '';
            return '<div class="card-row card-hoverable"' + hoverAttrs + '>' +
              '<span class="qty">' + c.avg_copies.toFixed(1) + '</span>' +
              '<span class="name">' + escapeHtml(c.card_name) + setTag + '</span>' +
              '<span class="freq">' + c.frequency.toFixed(0) + '%</span>' +
              '<span class="core-badge">' + (c.frequency >= 80
                ? '<span class="badge core">core</span>' : '') + '</span>' +
            '</div>';
          }).join('') + '</div>';
      }).join('');
      this._cardHover.attach(host);
    },
    renderPlayerSelect() {
      const players = (this.state.detail && this.state.detail.players) || [];
      const sel = document.getElementById('player-select');
      if (!players.length) {
        sel.innerHTML = '<option>No players yet</option>';
        document.getElementById('individual-list').innerHTML = '';
        return;
      }
      sel.innerHTML = '<option value="">— choose player —</option>' +
        players.map(p =>
          '<option value="' + p.id + '">' + escapeHtml(p.name) +
          (p.final_standing ? (' · #' + p.final_standing) : '') +
          ' · ' + escapeHtml(p.tournament_name || '') + '</option>'
        ).join('');
      const actionsEl  = document.getElementById('individual-list-actions');
      const indivDownBtn = document.getElementById('download-individual-btn');
      sel.onchange = async () => {
        const id = sel.value;
        const host = document.getElementById('individual-list');
        if (!id) {
          host.innerHTML = '';
          this._individualCards = [];
          this._individualPlayerName = '';
          if (actionsEl) actionsEl.hidden = true;
          return;
        }
        host.innerHTML = '<div class="muted">Loading…</div>';
        try {
          const detail = await api('/api/players/' + id);
          const cards = detail.decklist || [];
          if (!cards.length) {
            host.innerHTML = '<div class="muted">No decklist for this player.</div>';
            this._individualCards = [];
            if (actionsEl) actionsEl.hidden = true;
            return;
          }
          // Store for copy/download/toggle use.
          this._individualCards = cards;
          this._individualPlayerName = (detail.player && detail.player.name) || '';
          if (actionsEl) actionsEl.hidden = false;
          // Sync download button visibility to current view mode.
          if (indivDownBtn) indivDownBtn.hidden = (this._individualView !== 'gallery');
          // Render in whichever view mode is currently active.
          if (this._individualView === 'gallery') {
            this._renderDeckGallery(host, cards);
          } else {
            this._renderIndividualList(host, cards);
          }
        } catch (e) {
          host.innerHTML = '<div class="muted">Could not load: ' + escapeHtml(e.message) + '</div>';
        }
      };
    }
  };

  // ---------- Players page ----------
  MetaScope.players = {
    state: { rows: [], sortKey: 'final_standing', sortDir: 'asc' },
    // [FEATURE: deck-images-players] archetype→imageUrl lookup, populated at init.
    // ROLLBACK: remove this line + the two fetch/render blocks tagged below.
    _archImages: {},
    async init() {
      // [FEATURE: deck-images-players] ─────────────────────────────────────────
      // Fetch archetype images in parallel with player data and filters.
      // • Added to Promise.all so the first render always has images ready.
      // • .then() also re-renders if images arrive after rows (race safety).
      // • .catch(() => {}) ensures a failed fetch never breaks the table.
      // ROLLBACK: remove this block + the _archImages property + the cell block.
      const _imgPromise = api('/api/archetype-images')
        .then(r => {
          this._archImages = r || {};
          if (this.state.rows.length) this.renderTable(); // re-render if rows beat images
        })
        .catch(() => {});
      // [/FEATURE: deck-images-players] ────────────────────────────────────────
      await initDivisionTabs(() => { this.populateFilters(); this.load(); });
      await Promise.all([this.populateFilters(), this.load(), _imgPromise]);
      ['filter-name', 'filter-archetype', 'filter-country', 'filter-tournament'].forEach(id => {
        const el = document.getElementById(id);
        el.addEventListener(id === 'filter-name' ? 'input' : 'change', () => this.load());
      });
      makeSortable(document.getElementById('players-table'), (k, d, n) => {
        this.state.sortKey = k; this.state.sortDir = d; this.state.sortNumeric = n;
        this.renderTable();
      });
    },
    async populateFilters() {
      // Fetch all three filter data-sets in parallel; each populates independently
      // so a failure in one (e.g. countries) does not prevent the others from loading.
      const [decksR, toursR, countriesR] = await Promise.allSettled([
        api('/api/decks?division=all'),
        api('/api/settings/tournaments'),
        api('/api/players/countries?division=' + encodeURIComponent(getDivision())),
      ]);

      if (decksR.status === 'fulfilled') {
        const decks = decksR.value || [];
        const dsel = document.getElementById('filter-archetype');
        if (dsel) {
          const prevArch = dsel.value;
          dsel.innerHTML = '<option value="">All archetypes</option>' +
            decks.map(d => '<option value="' + escapeHtml(d.archetype) + '">' + escapeHtml(d.archetype) + ' (' + d.player_count + ')</option>').join('');
          if (prevArch) dsel.value = prevArch;
        }
      }

      if (toursR.status === 'fulfilled') {
        const tournaments = toursR.value || [];
        const tsel = document.getElementById('filter-tournament');
        if (tsel) {
          const prevTour = tsel.value;
          tsel.innerHTML = '<option value="">All tournaments</option>' +
            tournaments.filter(t => t.scrape_status === 'ok').map(t =>
              '<option value="' + t.id + '">' + escapeHtml(t.name || t.url) + '</option>'
            ).join('');
          if (prevTour) tsel.value = prevTour;
        }
      }

      if (countriesR.status === 'fulfilled') {
        const countries = countriesR.value || [];
        const csel = document.getElementById('filter-country');
        if (csel) {
          const prevCountry = csel.value;
          csel.innerHTML = '<option value="">All countries</option>' +
            countries.map(c => {
              const code = (c.country || '').toUpperCase();
              return '<option value="' + escapeHtml(code) + '">' +
                countryFlag(code) + ' ' + escapeHtml(code) + ' (' + c.player_count + ')</option>';
            }).join('');
          if (prevCountry) csel.value = prevCountry;
        }
      }
    },
    async load() {
      const params = new URLSearchParams();
      params.set('division', getDivision());
      const name = document.getElementById('filter-name').value.trim();
      const arch = document.getElementById('filter-archetype').value;
      const country = document.getElementById('filter-country').value;
      const tour = document.getElementById('filter-tournament').value;
      if (name) params.set('name', name);
      if (arch) params.set('archetype', arch);
      if (country) params.set('country', country);
      if (tour) params.set('tournament', tour);
      try {
        this.state.rows = await api('/api/players?' + params.toString());
        this.renderTable();
      } catch (e) {
        document.querySelector('#players-table tbody').innerHTML = '<tr><td colspan="7" class="muted">No data yet.</td></tr>';
      }
    },
    _placeCell(p) {
      // Trophies for top 3, plain number otherwise, em-dash for unranked.
      const fs = p.final_standing;
      if (fs == null) return '<span class="place-cell place-none muted">—</span>';
      if (fs === 1) return '<span class="place-cell place-trophy place-1" title="1st">🥇 <span class="place-num">1</span></span>';
      if (fs === 2) return '<span class="place-cell place-trophy place-2" title="2nd">🥈 <span class="place-num">2</span></span>';
      if (fs === 3) return '<span class="place-cell place-trophy place-3" title="3rd">🥉 <span class="place-num">3</span></span>';
      return '<span class="place-cell place-num">' + fs + '</span>';
    },
    _sortPlayers(rows, key, dir) {
      // Special-case final_standing: NULLs always at end regardless of dir.
      if (key === 'final_standing') {
        const sign = dir === 'asc' ? 1 : -1;
        return rows.slice().sort((a, b) => {
          const av = a.final_standing, bv = b.final_standing;
          if (av == null && bv == null) return 0;
          if (av == null) return 1;
          if (bv == null) return -1;
          return (av - bv) * sign;
        });
      }
      return sortRows(rows, key, dir, this.state.sortNumeric);
    },
    renderTable() {
      const tbody = document.querySelector('#players-table tbody');
      const sorted = this._sortPlayers(this.state.rows, this.state.sortKey, this.state.sortDir);
      if (!sorted.length) { tbody.innerHTML = '<tr><td colspan="7" class="muted">No players match.</td></tr>'; return; }
      tbody.innerHTML = sorted.map(p => {
        const code = (p.country || '').toUpperCase();
        const countryCell = code
          ? '<span title="' + escapeHtml(code) + '">' + countryFlag(code) + ' ' + escapeHtml(code) + '</span>'
          : '<span class="muted">—</span>';
        return '<tr data-id="' + p.id + '">' +
        '<td class="numeric">' + this._placeCell(p) + '</td>' +
        '<td class="record-cell">' + formatRecord(p) + '</td>' +
        '<td>' + divisionLabel(p.division) + '</td>' +
        '<td>' + escapeHtml(p.name) + '</td>' +
        '<td>' + countryCell + '</td>' +
        // [FEATURE: deck-images-players] ─────────────────────────────────────
        // Render deck thumbnail beside the archetype link, same pattern used
        // by the Decks List table (arch-name-cell / arch-thumb CSS classes).
        // ROLLBACK: replace the next 6 lines with the original one-liner:
        //   '<td>' + archetypeLink(p.deck_archetype) + '</td>' +
        (function(imgUrl) {
          var thumbHtml = imgUrl
            ? '<img class="arch-thumb" src="' + escapeHtml(imgUrl) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'">'
            : '<div class="arch-thumb arch-thumb-ph"></div>';
          return '<td><div class="arch-name-cell">' + thumbHtml + archetypeLink(p.deck_archetype) + '</div></td>';
        })(this._archImages[p.deck_archetype]) +
        // [/FEATURE: deck-images-players] ────────────────────────────────────
        '<td class="muted">' + escapeHtml(p.tournament_name || '—') + '</td>' +
        '</tr>';
      }).join('');
      // [FEATURE: deck-images-players] wire load→opacity transition for thumbnails
      fadeInImages(tbody);
      // [/FEATURE: deck-images-players]
      tbody.querySelectorAll('tr').forEach(tr => {
        tr.addEventListener('click', (e) => {
          if (e.target.tagName === 'A') return;
          window.location.href = '/players/' + tr.dataset.id;
        });
      });
      // Mark Place column header as default sort indicator on first paint.
      const placeTh = document.querySelector('#players-table thead th[data-sort="final_standing"]');
      if (placeTh && !placeTh.classList.contains('sort-asc') && !placeTh.classList.contains('sort-desc')) {
        if (this.state.sortKey === 'final_standing' && this.state.sortDir === 'asc') {
          placeTh.classList.add('sort-asc');
        }
      }
    }
  };

  // ---------- Player detail ----------
  MetaScope.playerDetail = {
    _cards: [],
    _view: 'list',
    _playerName: '',
    _deckName: '',

    // Build PTCG Live import text from a cards array.
    // Format: "Pokémon: N\nQty Name Set Num\n\nTrainer: N\n..."
    _toPtcgLiveText(cards) {
      const ORDER = [
        ['Pokémon', 'Pokemon'],
        ['Trainer', 'Trainer'],
        ['Energy',  'Energy'],
      ];
      const groups = { 'Pokemon': [], 'Trainer': [], 'Energy': [], 'Other': [] };
      (cards || []).forEach(c => { (groups[c.card_type] || groups['Other']).push(c); });

      const section = (label, items) => {
        items = items.slice().sort((a, b) => (b.quantity - a.quantity) || (a.card_name || '').localeCompare(b.card_name || ''));
        const total = items.reduce((s, c) => s + (c.quantity || 0), 0);
        const lines = [label + ': ' + total];
        items.forEach(c => {
          const qty  = c.quantity || 0;
          const name = (c.card_name || '').trim();
          if (!qty || !name) return;
          const sc = (c.set_code    || '').trim();
          const cn = (c.card_number || '').trim();
          lines.push(qty + ' ' + name + (sc ? ' ' + sc : '') + (cn ? ' ' + cn : ''));
        });
        return lines.join('\n');
      };

      const parts = [];
      ORDER.forEach(([label, key]) => {
        if (groups[key] && groups[key].length) parts.push(section(label, groups[key]));
      });
      if (groups['Other'] && groups['Other'].length) parts.push(section('Other', groups['Other']));
      return parts.join('\n\n');
    },

    // Render text list view (default).
    _renderList(host) {
      const groups = { 'Pokemon': [], 'Trainer': [], 'Energy': [], 'Other': [] };
      (this._cards || []).forEach(c => { (groups[c.card_type] || groups['Other']).push(c); });
      host.innerHTML =
        ['Pokemon', 'Trainer', 'Energy', 'Other'].map(type => {
          if (!groups[type] || !groups[type].length) return '';
          const label = type === 'Pokemon' ? 'Pokémon' : type;
          const total = groups[type].reduce((s, c) => s + (c.quantity || 0), 0);
          return '<div class="deck-section"><h3>' + label +
            ' <span class="count">(' + total + ')</span></h3>' +
            groups[type].map(c => {
              const setTag = (c.set_code && c.card_number)
                ? '<span class="card-set-badge">' + escapeHtml(c.set_code) + ' ' + escapeHtml(c.card_number) + '</span>'
                : (c.set_code ? '<span class="card-set-badge">' + escapeHtml(c.set_code) + '</span>' : '');
              const hoverAttrs = c.card_name
                ? ' data-card-name="' + escapeHtml(c.card_name) + '"' +
                  (c.card_number ? ' data-card-number="' + escapeHtml(c.card_number) + '"' : '') +
                  (c.set_code    ? ' data-card-set="'    + escapeHtml(c.set_code)    + '"' : '')
                : '';
              return '<div class="card-row card-hoverable"' + hoverAttrs + '>' +
                '<span class="qty">' + c.quantity + '</span>' +
                '<span class="name">' + escapeHtml(c.card_name) + setTag + '</span>' +
                '<span></span><span></span></div>';
            }).join('') + '</div>';
        }).join('');
      if (MetaScope.deckDetail && MetaScope.deckDetail._cardHover) {
        MetaScope.deckDetail._cardHover.attach(host);
      }
    },

    // Render image gallery view.
    _renderGallery(host) {
      const groups = { 'Pokemon': [], 'Trainer': [], 'Energy': [], 'Other': [] };
      (this._cards || []).forEach(c => { (groups[c.card_type] || groups['Other']).push(c); });

      host.innerHTML =
        [['Pokémon','Pokemon'], ['Trainer','Trainer'], ['Energy','Energy'], ['Other','Other']].map(([label, key]) => {
          const cards = groups[key];
          if (!cards || !cards.length) return '';
          const total = cards.reduce((s, c) => s + (c.quantity || 0), 0);
          return '<div class="gallery-section">' +
            '<h3>' + label + ' <span class="count">(' + total + ')</span></h3>' +
            '<div class="gallery-grid">' +
            cards.map(c => {
              const hoverAttrs = c.card_name
                ? ' data-card-name="'  + escapeHtml(c.card_name)   + '"' +
                  (c.card_number ? ' data-card-number="' + escapeHtml(c.card_number) + '"' : '') +
                  (c.set_code    ? ' data-card-set="'    + escapeHtml(c.set_code)    + '"' : '')
                : '';
              return '<div class="gallery-thumb card-hoverable"' + hoverAttrs + '>' +
                '<img class="gallery-thumb-img" src="" alt="' + escapeHtml(c.card_name || '') + '" />' +
                '<span class="qty-badge">\xd7' + c.quantity + '</span>' +
                '</div>';
            }).join('') +
            '</div></div>';
        }).join('');

      if (MetaScope.deckDetail && MetaScope.deckDetail._cardHover) {
        MetaScope.deckDetail._cardHover.attach(host);
      }

      // Populate thumbnail images asynchronously.
      // IMPORTANT: crossOrigin must be set BEFORE src — this ensures the response
      // is cached with CORS context so the canvas download can reuse it without
      // tainting the canvas (which would make toDataURL() produce a blank image).
      host.querySelectorAll('.gallery-thumb[data-card-name]').forEach(async thumb => {
        const img = thumb.querySelector('.gallery-thumb-img');
        if (!img) return;
        const url = await this._fetchThumbUrl(thumb.dataset.cardName, thumb.dataset.cardNumber || '');
        if (url) {
          img.crossOrigin = 'anonymous';
          img.onload = () => img.classList.add('loaded');
          img.onerror = () => {};
          img.src = url;
        }
      });
    },

    // Fetch a card image URL, sharing the _cardHover cache to avoid duplicate requests.
    async _fetchThumbUrl(name, number) {
      if (!name) return null;
      const hover = MetaScope.deckDetail && MetaScope.deckDetail._cardHover;
      const cacheKey = name + '|' + number;
      if (hover && cacheKey in hover._cache) return hover._cache[cacheKey];

      let apiUrl;
      if (number) {
        const q = encodeURIComponent('name:"' + name + '" number:' + number);
        apiUrl = 'https://api.pokemontcg.io/v2/cards?q=' + q +
                 '&orderBy=-set.releaseDate&pageSize=5&select=id,name,images,supertype';
      } else {
        const q = encodeURIComponent('name:"' + name + '"');
        apiUrl = 'https://api.pokemontcg.io/v2/cards?q=' + q +
                 '&orderBy=-set.releaseDate&pageSize=20&select=id,name,images,supertype';
      }
      try {
        const res  = await fetch(apiUrl, { signal: AbortSignal.timeout(7000) });
        const json = await res.json();
        const cards = (json.data || []).filter(c => c.supertype === 'Pokémon' || !c.supertype);
        const chosen = cards[0] || (json.data || [])[0];
        const url = chosen ? (chosen.images.large || chosen.images.small || null) : null;
        if (hover) hover._cache[cacheKey] = url;
        return url;
      } catch (_) {
        if (hover) hover._cache[cacheKey] = null;
        return null;
      }
    },

    // Download the gallery as a JPEG using the Canvas API at 2× resolution.
    async _downloadGallery() {
      const btn = document.getElementById('download-gallery-btn');
      if (btn) btn.classList.add('btn-spinning');

      const SCALE  = 2;
      const COLS   = 10;
      const TW     = 80  * SCALE;                          // thumb width
      const TH     = Math.round(TW * 88.5 / 63.5);        // thumb height (card ratio)
      const GAP    = 6   * SCALE;
      const PAD    = 14  * SCALE;
      const HDR_H  = 24  * SCALE;
      const HDR_GAP= 8   * SCALE;
      const BFONT  = 'bold ' + (10 * SCALE) + 'px sans-serif';
      // Badge font — same 2× as the CSS qty-badge (20px on screen = 40px at 2×)
      const BADGE_FONT_SIZE = 20 * SCALE;

      const groups = { 'Pokemon': [], 'Trainer': [], 'Energy': [], 'Other': [] };
      (this._cards || []).forEach(c => { (groups[c.card_type] || groups['Other']).push(c); });
      const sections = [['Pokémon','Pokemon'],['Trainer','Trainer'],['Energy','Energy'],['Other','Other']]
        .filter(([,k]) => groups[k] && groups[k].length)
        .map(([label, key]) => ({ label, cards: groups[key] }));

      // Force-fetch ALL card images (do not rely on hover cache alone).
      // Use a single cache-bust token per download session.  This guarantees
      // a fresh network request in the correct CORS context — if the same URL
      // was previously loaded WITHOUT crossOrigin (e.g. while browsing the
      // gallery), the browser's cached copy is non-CORS and would taint the
      // canvas, making toDataURL() produce a blank/empty image.
      const imageMap = {};
      const _cbToken = '?_cb=' + Date.now();
      const loadImg = url => new Promise(res => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload  = () => res(img);
        img.onerror = () => res(null);
        setTimeout(() => res(null), 14000);
        img.src = url + _cbToken;
      });

      await Promise.all(sections.flatMap(sec => sec.cards.map(async c => {
        const key = (c.card_name || '') + '|' + (c.card_number || '');
        if (key in imageMap) return;
        imageMap[key] = null;
        const url = await this._fetchThumbUrl(c.card_name || '', c.card_number || '');
        if (url) imageMap[key] = await loadImg(url);
      })));

      // Calculate canvas dimensions.
      let totalH = PAD;
      for (const sec of sections) {
        totalH += HDR_H + HDR_GAP;
        const rows = Math.ceil(sec.cards.length / COLS);
        totalH += rows * TH + Math.max(rows - 1, 0) * GAP + GAP;
      }
      totalH += PAD;
      const totalW = PAD * 2 + COLS * TW + (COLS - 1) * GAP;

      const canvas = document.createElement('canvas');
      canvas.width  = totalW;
      canvas.height = totalH;
      const ctx = canvas.getContext('2d');

      ctx.fillStyle = '#F8F9FB';
      ctx.fillRect(0, 0, totalW, totalH);

      let y = PAD;
      for (const sec of sections) {
        const secTotal = sec.cards.reduce((s, c) => s + (c.quantity || 0), 0);
        ctx.fillStyle = '#111827';
        ctx.font = BFONT;
        ctx.fillText(sec.label + ' (' + secTotal + ')', PAD, y + HDR_H - 5 * SCALE);
        ctx.fillStyle = '#E5E7EB';
        ctx.fillRect(PAD, y + HDR_H, totalW - PAD * 2, SCALE);
        y += HDR_H + HDR_GAP;

        sec.cards.forEach((c, i) => {
          const col = i % COLS;
          const row = Math.floor(i / COLS);
          const x  = PAD + col * (TW + GAP);
          const cy = y + row * (TH + GAP);
          const key = (c.card_name || '') + '|' + (c.card_number || '');
          const img = imageMap[key];

          if (img) {
            ctx.save();
            ctx.beginPath();
            ctx.roundRect(x, cy, TW, TH, 4 * SCALE);
            ctx.clip();
            ctx.drawImage(img, x, cy, TW, TH);
            ctx.restore();
          } else {
            ctx.fillStyle = '#D1D5DB';
            ctx.beginPath();
            ctx.roundRect(x, cy, TW, TH, 4 * SCALE);
            ctx.fill();
            ctx.fillStyle = '#6B7280';
            ctx.font = (7 * SCALE) + 'px sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText((c.card_name || '?').substring(0, 16), x + TW / 2, cy + TH / 2 + 4 * SCALE);
            ctx.textAlign = 'left';
          }

          // Quantity badge — bottom-right, 2× font
          const badge = '\xd7' + c.quantity;
          ctx.font = 'bold ' + BADGE_FONT_SIZE + 'px monospace';
          const bw = ctx.measureText(badge).width + 10 * SCALE;
          const bh = BADGE_FONT_SIZE + 8 * SCALE;
          const bx = x + TW - bw - 4 * SCALE;       // right-aligned
          const by = cy + TH - bh - 4 * SCALE;
          ctx.fillStyle = 'rgba(0,0,0,0.74)';
          ctx.beginPath();
          ctx.roundRect(bx, by, bw, bh, 4 * SCALE);
          ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.fillText(badge, bx + 5 * SCALE, by + bh - 6 * SCALE);
        });

        const rows = Math.ceil(sec.cards.length / COLS);
        y += rows * (TH + GAP);
      }

      // Filename: "DeckName decklist by Player Name.jpg"
      const deck   = (this._deckName   || 'decklist').replace(/[/\\?%*:|"<>]/g, '-');
      const player = (this._playerName || '').replace(/[/\\?%*:|"<>]/g, '-');
      const filename = (deck + ' decklist' + (player ? ' by ' + player : '') + '.jpg').trim();

      let dataUrl;
      try {
        dataUrl = canvas.toDataURL('image/jpeg', 0.93);
      } catch (secErr) {
        if (btn) btn.classList.remove('btn-spinning');
        toast('Could not export image — a card image blocked cross-origin access. Try again.', 'error');
        return;
      }

      const link = document.createElement('a');
      link.href     = dataUrl;
      link.download = filename;
      link.click();

      if (btn) btn.classList.remove('btn-spinning');
    },

    async init() {
      await initDivisionTabs();
      await this.load();

      const copyBtn = document.getElementById('copy-decklist-btn');
      if (copyBtn) {
        copyBtn.addEventListener('click', async () => {
          if (!this._cards.length) return;
          const text = this._toPtcgLiveText(this._cards);
          try {
            await navigator.clipboard.writeText(text);
            const orig = copyBtn.textContent;
            copyBtn.textContent = '✓ Copied!';
            setTimeout(() => { copyBtn.textContent = orig; }, 2000);
          } catch (_) {
            toast('Could not copy — try selecting text manually.', 'error');
          }
        });
      }

      const downloadBtn = document.getElementById('download-gallery-btn');
      if (downloadBtn) {
        downloadBtn.addEventListener('click', () => this._downloadGallery());
      }

      const toggle = document.getElementById('decklist-view-toggle');
      if (toggle) {
        initSegToggle(toggle, 'list', mode => {
          this._view = mode;
          const host = document.getElementById('player-decklist');
          if (mode === 'list') {
            this._renderList(host);
            if (downloadBtn) downloadBtn.hidden = true;
          } else {
            this._renderGallery(host);
            if (downloadBtn) downloadBtn.hidden = false;
          }
        });
      }
    },

    async load() {
      const id = document.getElementById('player-id-data').value;
      try {
        const data = await api('/api/players/' + id);
        const p = data.player;
        document.getElementById('player-name').textContent = p.name;
        document.getElementById('player-meta').innerHTML =
          escapeHtml(p.tournament_name || '') + ' · ' +
          divisionLabel(p.division) + ' · ' + archetypeLink(p.deck_archetype);
        const grid = document.getElementById('player-stat-grid');
        grid.innerHTML = [
          ['Final Standing', p.final_standing != null ? '#' + p.final_standing : '—'],
          ['Record', formatRecord(p)],
          ['Day 2', p.day2_flag ? 'Yes' : 'No'],
        ].map(([l, v]) =>
          '<div class="stat-card"><div class="stat-label">' + l + '</div><div class="stat-value">' + v + '</div></div>'
        ).join('');

        const rounds = data.rounds || [];
        const rbody = document.querySelector('#rounds-table tbody');
        if (!rounds.length) { rbody.innerHTML = '<tr><td colspan="5" class="muted">No round data.</td></tr>'; }
        else {
          rbody.innerHTML = rounds.map(r =>
            '<tr>' +
            '<td>R' + r.round_number + '</td>' +
            '<td>' + (r.table_number != null ? r.table_number : '—') + '</td>' +
            '<td>' + (r.opponent_id ?
              '<a href="/players/' + r.opponent_id + '">' + escapeHtml(r.opponent_name || '—') + '</a>'
              : escapeHtml(r.opponent_name || '—')) + '</td>' +
            '<td>' + archetypeLink(r.opponent_deck) + '</td>' +
            '<td><span class="result-pill ' + (r.result || 'tie') + '">' + (r.result || 'tie') + '</span></td>' +
            '</tr>'
          ).join('');
        }

        this._playerName = p.name || '';
        this._deckName   = p.deck_archetype || '';
        this._cards = data.decklist || [];
        if (this._cards.length) {
          document.getElementById('decklist-card').hidden = false;
          const host = document.getElementById('player-decklist');
          this._renderList(host);
        }
      } catch (e) {
        toast('Could not load player: ' + e.message, 'error');
      }
    }
  };

  // ---------- Matches ----------
  MetaScope.matches = {
    async init() {
      await initDivisionTabs(() => this.load());
      await Promise.all([this.populateFilters(), this.load()]);
      ['filter-archetype', 'filter-round', 'filter-result'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.addEventListener('change', () => this.load());
      });
      const kw = document.getElementById('filter-keyword');
      if (kw) kw.addEventListener('input', () => this.applyKeywordFilter());
    },
    async populateFilters() {
      try {
        const decks = await api('/api/decks?division=all');
        document.getElementById('filter-archetype').innerHTML =
          '<option value="">All archetypes</option>' +
          (decks || []).map(d => '<option value="' + escapeHtml(d.archetype) + '">' + escapeHtml(d.archetype) + '</option>').join('');
        const rsel = document.getElementById('filter-round');
        rsel.innerHTML = '<option value="">All rounds</option>' +
          [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15].map(n => '<option value="'+n+'">Round '+n+'</option>').join('');
      } catch (e) {/* */}
    },
    async load() {
      const params = new URLSearchParams();
      params.set('division', getDivision());
      const arch = document.getElementById('filter-archetype').value;
      const rnd = document.getElementById('filter-round').value;
      const res = document.getElementById('filter-result').value;
      if (arch) params.set('archetype', arch);
      if (rnd) params.set('round', rnd);
      if (res) params.set('result', res);
      try {
        this._rows = await api('/api/matches?' + params.toString());
        this.applyKeywordFilter();
      } catch (e) {
        document.querySelector('#matches-table tbody').innerHTML = '<tr><td colspan="9" class="muted">Could not load.</td></tr>';
      }
    },
    applyKeywordFilter() {
      const rows = this._rows || [];
      const tbody = document.querySelector('#matches-table tbody');
      const kwEl = document.getElementById('filter-keyword');
      const kw = kwEl ? kwEl.value.trim().toLowerCase() : '';
      const filtered = kw
        ? rows.filter(m => {
            const hay = ((m.player1_name || '') + ' ' + (m.player2_name || '') + ' ' +
                        (m.deck1 || '') + ' ' + (m.deck2 || '')).toLowerCase();
            return hay.includes(kw);
          })
        : rows;
      if (!filtered.length) {
        tbody.innerHTML = '<tr><td colspan="9" class="muted">No matches ' + (kw ? 'match.' : 'found.') + '</td></tr>';
        return;
      }
      tbody.innerHTML = filtered.map(m =>
        '<tr class="no-hover">' +
        '<td class="muted">' + escapeHtml(m.tournament_name || '—') + '</td>' +
        '<td>R' + (m.round_number || '?') + '</td>' +
        '<td>' + (m.player1_id ?
          '<a href="/players/' + m.player1_id + '">' + escapeHtml(m.player1_name) + '</a>'
          : escapeHtml(m.player1_name || '')) + '</td>' +
        '<td>' + archetypeLink(m.deck1) + '</td>' +
        '<td class="muted">vs</td>' +
        '<td>' + (m.player2_id ?
          '<a href="/players/' + m.player2_id + '">' + escapeHtml(m.player2_name) + '</a>'
          : escapeHtml(m.player2_name || '')) + '</td>' +
        '<td>' + archetypeLink(m.deck2) + '</td>' +
        '<td><span class="result-pill ' + (m.result || 'tie') + '">' + (m.result || '—') + '</span></td>' +
        '<td>' + divisionLabel(m.division) + '</td>' +
        '</tr>'
      ).join('');
    }
  };

  // ---------- Compare divisions ----------
  MetaScope.compare = {
    state: { rows: [], fieldSize: {}, sortKey: 'overall', sortDir: 1, topN: 25, hiddenDivs: new Set() },
    _SS_KEY: 'compare_hidden_divs',
    async init() {
      await initDivisionTabs();
      // Restore hidden divisions from sessionStorage
      try {
        const saved = JSON.parse(sessionStorage.getItem(this._SS_KEY) || '[]');
        this.state.hiddenDivs = new Set(Array.isArray(saved) ? saved : []);
      } catch (_) { this.state.hiddenDivs = new Set(); }

      // Wire up division toggle pills
      document.querySelectorAll('.div-toggle-pill').forEach(btn => {
        btn.addEventListener('click', () => {
          const div = btn.dataset.div;
          if (this.state.hiddenDivs.has(div)) {
            this.state.hiddenDivs.delete(div);
          } else {
            this.state.hiddenDivs.add(div);
          }
          try { sessionStorage.setItem(this._SS_KEY, JSON.stringify([...this.state.hiddenDivs])); } catch (_) {}
          this.applyDivVisibility();
        });
      });

      this.applyDivVisibility();

      const topSel = document.getElementById('compare-top-n');
      topSel.addEventListener('change', () => {
        this.state.topN = parseInt(topSel.value, 10) || 25;
        this.load();
      });
      document.querySelectorAll('#compare-table th[data-sort]').forEach(th => {
        th.addEventListener('click', () => {
          const key = th.dataset.sort;
          if (this.state.sortKey === key) {
            this.state.sortDir *= -1;
          } else {
            this.state.sortKey = key;
            this.state.sortDir = -1;
          }
          try {
            sessionStorage.setItem('compare_sort', JSON.stringify({
              sortKey: this.state.sortKey,
              sortDir: this.state.sortDir
            }));
          } catch (e) {/* */}
          this.render();
        });
      });
      try {
        const VALID_SORT_KEYS = new Set([
          'archetype', 'spread', 'overall', 'overall_wr',
          'masters', 'masters_wr', 'masters_lift',
          'seniors', 'seniors_wr', 'seniors_lift',
          'juniors', 'juniors_wr', 'juniors_lift'
        ]);
        const saved = JSON.parse(sessionStorage.getItem('compare_sort') || 'null');
        if (saved && VALID_SORT_KEYS.has(saved.sortKey)) {
          this.state.sortKey = saved.sortKey;
          this.state.sortDir = saved.sortDir === 1 ? 1 : -1;
        }
      } catch (e) {/* */}
      await this.load();
    },
    applyDivVisibility() {
      const table = document.getElementById('compare-table');
      if (!table) return;
      ['masters', 'seniors', 'juniors'].forEach(div => {
        table.classList.toggle('hide-' + div, this.state.hiddenDivs.has(div));
        const pill = document.querySelector('.div-toggle-pill[data-div="' + div + '"]');
        if (pill) pill.classList.toggle('active', !this.state.hiddenDivs.has(div));
      });
    },
    visibleColspan() {
      // Always-visible: archetype(1) + overall(2) + spread(1) = 4; each visible division adds 3
      const divCount = ['masters', 'seniors', 'juniors'].filter(d => !this.state.hiddenDivs.has(d)).length;
      return 4 + divCount * 3;
    },
    async load() {
      const tbody = document.getElementById('compare-tbody');
      tbody.innerHTML = '<tr><td colspan="' + this.visibleColspan() + '" class="empty">Loading…</td></tr>';
      try {
        const data = await api('/api/compare-divisions?top_n=' + this.state.topN);
        this.state.rows = (data && data.rows) || [];
        this.state.fieldSize = (data && data.field_size) || {};
        this.render();
      } catch (e) {
        tbody.innerHTML = '<tr><td colspan="' + this.visibleColspan() + '" class="empty">Could not load comparison data.</td></tr>';
      }
    },
    _sortValue(row, key) {
      const overall = row.overall || {};
      const divs = row.divisions || {};
      if (key === 'overall')       return overall.usage_share || 0;
      if (key === 'overall_wr')    return overall.win_rate != null ? overall.win_rate : -Infinity;
      if (key === 'spread')        return row.spread || 0;
      if (key === 'archetype')     return (row.archetype || '').toLowerCase();
      const [div, field] = key.split('_');
      const dv = divs[div] || {};
      if (!field)       return dv.usage_share || 0;
      if (field === 'wr')   return dv.win_rate != null ? dv.win_rate : -Infinity;
      if (field === 'lift') return dv.lift != null ? dv.lift : -Infinity;
      return 0;
    },
    updateSortIndicators() {
      document.querySelectorAll('#compare-table th[data-sort]').forEach(th => {
        th.classList.remove('sort-asc', 'sort-desc');
        if (th.dataset.sort === this.state.sortKey) {
          th.classList.add(this.state.sortDir === 1 ? 'sort-desc' : 'sort-asc');
        }
      });
    },
    render() {
      const fs = this.state.fieldSize;
      document.getElementById('compare-field-summary').textContent =
        'Field: ' + (fs.masters || 0) + ' Masters · ' +
        (fs.seniors || 0) + ' Seniors · ' +
        (fs.juniors || 0) + ' Juniors players.';

      const rows = this.state.rows.slice();
      const dir = this.state.sortDir;
      const key = this.state.sortKey;
      const isAlpha = key === 'archetype';
      rows.sort((a, b) => {
        const av = this._sortValue(a, key);
        const bv = this._sortValue(b, key);
        if (isAlpha) return dir * bv.localeCompare(av);
        return dir * ((bv === -Infinity ? -1e9 : (bv || 0)) - (av === -Infinity ? -1e9 : (av || 0)));
      });
      this.updateSortIndicators();

      const tbody = document.getElementById('compare-tbody');
      if (!rows.length) {
        tbody.innerHTML = '<tr><td colspan="' + this.visibleColspan() + '" class="empty">No data yet — wait for the scrape to populate.</td></tr>';
        return;
      }
      tbody.innerHTML = rows.map(r => this.renderRow(r)).join('');
      fadeInImages(tbody);
    },
    renderRow(r) {
      const overall = r.overall || {};
      const divs = r.divisions || {};
      const cells = ['masters', 'seniors', 'juniors'].map(d => {
        const dv = divs[d] || {};
        const usage = (dv.usage_share != null) ? dv.usage_share.toFixed(2) + '%' : '—';
        const wr = (dv.win_rate != null) ? dv.win_rate.toFixed(1) + '%' : '—';
        const d2 = (dv.day2_conversion != null) ? dv.day2_conversion.toFixed(0) + '%' : '—';
        const lift = dv.lift;
        const liftCell = (lift == null) ? '<span class="muted">—</span>' : this.liftPill(lift);
        const heatStyle = this.heatStyle(dv.usage_share || 0, r);
        return (
          '<td class="num cell-use" data-div="' + d + '" style="' + heatStyle + '">' + usage +
            '<span class="cell-sub muted"> · ' + (dv.player_count || 0) + 'p</span></td>' +
          '<td class="num" data-div="' + d + '">' + this.colorWinRate(dv.win_rate) + wr + '</span>' +
            '<span class="cell-sub muted" title="Day-2 conversion"> · d2 ' + d2 + '</span></td>' +
          '<td class="num" data-div="' + d + '">' + liftCell + '</td>'
        );
      }).join('');

      const overallD2 = (overall.day2_conversion != null)
        ? overall.day2_conversion.toFixed(0) + '%' : '—';
      const thumbHtml = r.card_image_url
        ? '<img class="arch-thumb" src="' + escapeHtml(r.card_image_url) + '" alt="" loading="lazy">'
        : '<div class="arch-thumb arch-thumb-ph"></div>';
      return '<tr>' +
        '<td class="archetype-col"><div class="arch-name-cell">' + thumbHtml + '<span title="' + escapeHtml(r.archetype) + '">' + archetypeLink(r.archetype) + '</span></div></td>' +
        '<td class="num strong">' + (overall.usage_share != null ? overall.usage_share.toFixed(2) + '%' : '—') + '</td>' +
        '<td class="num">' + this.colorWinRate(overall.win_rate) +
          (overall.win_rate != null ? overall.win_rate.toFixed(1) + '%' : '—') + '</span>' +
          '<span class="cell-sub muted" title="Day-2 conversion"> · d2 ' + overallD2 + '</span></td>' +
        cells +
        '<td class="num spread-cell">' + (r.spread != null ? r.spread.toFixed(2) + '%' : '—') + '</td>' +
        '</tr>';
    },
    liftPill(lift) {
      const cls = lift > 0.25 ? 'lift-pos' : (lift < -0.25 ? 'lift-neg' : 'lift-flat');
      const sign = lift > 0 ? '+' : '';
      return '<span class="lift-pill ' + cls + '">' + sign + lift.toFixed(2) + '</span>';
    },
    colorWinRate(wr) {
      if (wr == null) return '<span>';
      if (wr >= 55) return '<span class="wr-good">';
      if (wr <= 45) return '<span class="wr-bad">';
      return '<span>';
    },
    heatStyle(usage, row) {
      // shade each division's usage cell relative to the row's max usage across divisions
      const divs = row.divisions || {};
      const max = Math.max(
        divs.masters && divs.masters.usage_share || 0,
        divs.seniors && divs.seniors.usage_share || 0,
        divs.juniors && divs.juniors.usage_share || 0,
        0.01
      );
      const intensity = Math.min(1, usage / max);
      const alpha = (intensity * 0.30).toFixed(2);
      return 'background: rgba(99, 179, 237, ' + alpha + ');';
    }
  };

  // ---------- Settings ----------
  MetaScope.settings = {
    async init() {
      await initDivisionTabs();
      await Promise.all([this.loadSummary(), this.loadTournaments(), this.loadLog(), this.loadSetCodeGaps(), this.loadCacheStats(), this.loadBackupStatus(), _loadLastUpdated()]);
      document.getElementById('add-tournament').addEventListener('click', () => this.addTournament());
      document.getElementById('refresh-all').addEventListener('click', () => this.refreshAll());
      document.getElementById('refresh-log').addEventListener('click', () => this.loadLog());
      document.getElementById('new-url').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') this.addTournament();
      });
      const unlockBtn = document.getElementById('settings-unlock-btn');
      if (unlockBtn) unlockBtn.addEventListener('click', () => this.toggleLock());
      const recheckBtn = document.getElementById('refresh-set-codes');
      if (recheckBtn) recheckBtn.addEventListener('click', () => this.loadSetCodeGaps());
      const clearCacheBtn = document.getElementById('clear-image-cache-btn');
      if (clearCacheBtn) clearCacheBtn.addEventListener('click', () => this.clearImageCache());
      const backupNowBtn = document.getElementById('backup-now-btn');
      if (backupNowBtn) backupNowBtn.addEventListener('click', () => this.backupNow());
      const exportCardImagesBtn = document.getElementById('export-card-images-btn');
      if (exportCardImagesBtn) exportCardImagesBtn.addEventListener('click', () => this.downloadExport('card-images'));
      const exportCorpusBtn = document.getElementById('export-corpus-btn');
      if (exportCorpusBtn) exportCorpusBtn.addEventListener('click', () => this.downloadExport('corpus-lite'));
      // Reflect any cached unlock state from this tab.
      this.applyLockState();
    },
    isUnlocked() {
      return !!sessionStorage.getItem('mdSettingsPwd');
    },
    async toggleLock() {
      if (this.isUnlocked()) {
        sessionStorage.removeItem('mdSettingsPwd');
        toast('Settings locked', 'success');
        this.applyLockState();
        this.loadTournaments();
        return;
      }
      const pwd = prompt('Enter admin password to enable editing:');
      if (!pwd) return;
      try {
        const res = await fetch('/api/settings/check-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: pwd }),
        }).then(r => r.json());
        if (res && res.data && res.data.ok) {
          sessionStorage.setItem('mdSettingsPwd', pwd);
          toast('Edit mode unlocked', 'success');
          this.applyLockState();
          this.loadTournaments();
        } else {
          toast('Wrong password', 'error');
        }
      } catch (e) { toast('Could not verify: ' + e.message, 'error'); }
    },
    applyLockState() {
      const unlocked = this.isUnlocked();
      const banner = document.getElementById('settings-locked-banner');
      if (banner) banner.style.display = unlocked ? 'none' : '';
      const url = document.getElementById('new-url');
      const addBtn = document.getElementById('add-tournament');
      if (url) url.disabled = !unlocked;
      if (addBtn) addBtn.disabled = !unlocked;
      const ub = document.getElementById('settings-unlock-btn');
      if (ub) ub.textContent = unlocked ? '🔓 Lock Edit' : '🔒 Unlock Edit';
      // Re-render tournament rows to enable/disable Remove buttons.
      document.querySelectorAll('#tournaments-table button[data-remove]').forEach(b => {
        b.disabled = !unlocked;
      });
      // Enable/disable the cache clear button based on lock state.
      const clearBtn = document.getElementById('clear-image-cache-btn');
      if (clearBtn) clearBtn.disabled = !unlocked;
      // Enable/disable backup and export buttons based on lock state.
      const backupBtn = document.getElementById('backup-now-btn');
      if (backupBtn) backupBtn.disabled = !unlocked;
      const exportCardBtn = document.getElementById('export-card-images-btn');
      if (exportCardBtn) exportCardBtn.disabled = !unlocked;
      const exportCorpBtn = document.getElementById('export-corpus-btn');
      if (exportCorpBtn) exportCorpBtn.disabled = !unlocked;
    },
    async loadSummary() {
      try {
        const s = await api('/api/summary');
        document.getElementById('data-summary').innerHTML = [
          ['Tournaments', s.tournaments],
          ['Players', s.players],
          ['Matches', s.matches],
          ['Decklists', s.decklists],
        ].map(([l, v]) =>
          '<div class="stat-card"><div class="stat-label">' + l + '</div><div class="stat-value">' + v + '</div></div>'
        ).join('');
      } catch (e) {/* */}
    },
    // ── Scrape progress polling ──────────────────────────────────────────────
    _scrapePoller: null,

    _updateProgressBanner(st) {
      const banner = document.getElementById('scrape-progress-banner');
      if (!banner) return;
      if (!st || !st.running) {
        banner.style.display = 'none';
        return;
      }
      const label   = document.getElementById('scrape-progress-label');
      const count   = document.getElementById('scrape-progress-count');
      const fill    = document.getElementById('scrape-progress-fill');
      const fetched = st.decklists_fetched || 0;
      const total   = st.decklists_total   || 0;
      const name    = st.tournament_name ? escapeHtml(st.tournament_name) : 'tournament';

      if (st.phase === 'decklists' && total > 0) {
        const pct = Math.round((fetched / total) * 100);
        if (label) label.innerHTML = 'Fetching decklists for <strong>' + name + '</strong>';
        if (count) count.textContent = fetched + ' / ' + total + ' (' + pct + '%)';
        if (fill)  { fill.style.width = pct + '%'; fill.classList.remove('scrape-progress-fill--pulse'); }
      } else if (st.phase === 'pairings') {
        const pd = st.pairings_done || 0;
        const pt = st.pairings_total || 0;
        if (pt > 0) {
          const pct = Math.min(Math.round((pd / pt) * 100), 99); // cap at 99 — done when decklists start
          if (label) label.innerHTML = 'Fetching match results for <strong>' + name + '</strong>';
          if (count) count.textContent = 'round ' + pd + ' / ' + pt + ' (' + pct + '%)';
          if (fill)  { fill.style.width = pct + '%'; fill.classList.remove('scrape-progress-fill--pulse'); }
        } else {
          if (label) label.innerHTML = 'Fetching match results for <strong>' + name + '</strong>';
          if (count) count.textContent = '';
          if (fill)  { fill.style.width = '30%'; fill.classList.add('scrape-progress-fill--pulse'); }
        }
      } else if (st.phase === 'standings') {
        if (label) label.innerHTML = 'Reading standings for <strong>' + name + '</strong>';
        if (count) count.textContent = '';
        if (fill)  { fill.style.width = '5%'; fill.classList.add('scrape-progress-fill--pulse'); }
      } else {
        if (label) label.innerHTML = 'Scraping <strong>' + name + '</strong>…';
        if (count) count.textContent = '';
        if (fill)  { fill.style.width = '5%'; fill.classList.add('scrape-progress-fill--pulse'); }
      }
      banner.style.display = '';
    },

    _startScrapePoller() {
      if (this._scrapePoller) return; // already polling
      const _self = this;
      this._scrapePoller = setInterval(async () => {
        try {
          const st = await api('/api/scrape/status');
          _self._updateProgressBanner(st);
          if (!st.running) {
            clearInterval(_self._scrapePoller);
            _self._scrapePoller = null;
            // Reload the table so newly-completed tournaments show "ok"
            _self.loadTournaments();
            _self.loadSummary();
          }
        } catch (e) { /* network blip — keep polling */ }
      }, 3000);
    },

    async loadTournaments() {
      try {
        const [list, scrapeStatus] = await Promise.all([
          api('/api/settings/tournaments'),
          api('/api/scrape/status').catch(() => null),
        ]);
        const tbody = document.querySelector('#tournaments-table tbody');
        if (!list.length) {
          tbody.innerHTML = '<tr><td colspan="6" class="muted">No tournaments registered yet. Add one above.</td></tr>';
          return;
        }

        // Show/update the progress banner and start polling if scrape is running
        this._updateProgressBanner(scrapeStatus);
        if (scrapeStatus && scrapeStatus.running) {
          this._startScrapePoller();
        }

        tbody.innerHTML = list.map(t => {
          const statusBadge = (() => {
            switch (t.scrape_status) {
              case 'ok': return '<span class="badge success">ok</span>';
              case 'failed': return '<span class="badge danger">failed</span>';
              case 'in_progress': return '<span class="badge">scraping…</span>';
              case 'rejected_pre_rotation': return '<span class="badge warn">pre-rotation</span>';
              default: return '<span class="badge muted">' + escapeHtml(t.scrape_status || 'pending') + '</span>';
            }
          })();
          return '<tr class="no-hover">' +
            '<td><a href="' + escapeHtml(t.url) + '" target="_blank" rel="noopener">' + escapeHtml(t.url) + '</a></td>' +
            '<td>' + escapeHtml(t.name || '—') + '</td>' +
            '<td>' + escapeHtml(t.date || '—') + '</td>' +
            '<td class="muted">' + escapeHtml(t.last_scraped_at || 'never') + '</td>' +
            '<td>' + statusBadge + '</td>' +
            '<td><button class="btn btn-danger" data-remove="' + t.id + '"' +
              (this.isUnlocked() ? '' : ' disabled') + '>Remove</button></td>' +
            '</tr>';
        }).join('');
        tbody.querySelectorAll('button[data-remove]').forEach(b => {
          b.addEventListener('click', async () => {
            if (!this.isUnlocked()) {
              toast('Unlock edit mode to remove tournaments', 'warn');
              return;
            }
            if (!confirm('Remove this tournament and all its data?')) return;
            try {
              await api('/api/settings/tournaments/' + b.dataset.remove, { method: 'DELETE' });
              toast('Tournament removed', 'success');
              this.loadTournaments(); this.loadSummary();
            } catch (e) { toast('Remove failed: ' + e.message, 'error'); }
          });
        });
      } catch (e) {/* */}
    },
    async loadLog() {
      try {
        const data = await api('/api/scrape/log');
        const lines = (data && data.lines) || [];
        const v = document.getElementById('log-viewer');
        v.textContent = lines.length ? lines.join('\n') : '(log is empty)';
        v.scrollTop = v.scrollHeight;
      } catch (e) {/* */}
    },
    async loadSetCodeGaps() {
      const card = document.getElementById('set-code-gap-card');
      const body = document.getElementById('set-code-gap-body');
      if (!card || !body) return;
      try {
        const data = await api('/api/settings/unmapped-set-codes');
        const gaps = (data && data.unmapped) || [];
        if (!gaps.length) {
          card.style.display = 'none';
          return;
        }
        card.style.display = '';
        body.innerHTML =
          '<p style="margin:0 0 0.75rem">Found <strong>' + gaps.length + '</strong> unmapped code' +
          (gaps.length !== 1 ? 's' : '') + ':</p>' +
          '<div class="row gap" style="flex-wrap:wrap">' +
          gaps.map(c => '<code class="badge warn" style="font-size:1em;padding:0.25em 0.6em">' +
            escapeHtml(c) + '</code>').join('') +
          '</div>' +
          '<p class="muted" style="margin:0.75rem 0 0;font-size:0.85em">Add each code to ' +
          '<code>app/set_codes.py</code> in the <code>SET_CODE_MAP</code> dict. ' +
          'Look up the TCG API set.id at ' +
          '<a href="https://api.pokemontcg.io/v2/sets" target="_blank" rel="noopener">api.pokemontcg.io/v2/sets</a> ' +
          'using <code>?q=ptcgoCode:XXX&amp;select=id,name,ptcgoCode</code>.</p>';
      } catch (e) {
        if (card) card.style.display = 'none';
      }
    },
    async addTournament() {
      const input = document.getElementById('new-url');
      const url = input.value.trim();
      if (!url) { toast('Please paste a tournament URL', 'warn'); return; }
      const btn = document.getElementById('add-tournament');
      btn.disabled = true;
      try {
        await api('/api/settings/tournaments', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url })
        });
        toast('Added — scrape started in background', 'success');
        input.value = '';
        this.loadTournaments();
      } catch (e) { toast('Could not add: ' + e.message, 'error'); }
      finally { btn.disabled = false; }
    },
    async loadCacheStats() {
      try {
        const data = await api('/api/card-image-cache');
        const count = (data && data.count != null) ? data.count : '—';
        const fmt = (ts) => ts ? ts.replace('T', ' ').replace(/\.\d+Z$/, ' UTC') : '—';
        const elCount = document.getElementById('cache-stat-count');
        const elOldest = document.getElementById('cache-stat-oldest');
        const elNewest = document.getElementById('cache-stat-newest');
        if (elCount) elCount.textContent = count;
        if (elOldest) elOldest.textContent = fmt(data && data.oldest_cached_at);
        if (elNewest) elNewest.textContent = fmt(data && data.newest_cached_at);
      } catch (e) {/* */}
    },
    async clearImageCache() {
      if (!this.isUnlocked()) {
        toast('Unlock edit mode to clear the cache', 'warn');
        return;
      }
      if (!confirm('Clear all ' + (document.getElementById('cache-stat-count').textContent || '') + ' cached card image entries? They will be re-fetched on next load.')) return;
      const btn = document.getElementById('clear-image-cache-btn');
      btn.disabled = true;
      try {
        await api('/api/card-image-cache', { method: 'DELETE' });
        toast('Card image cache cleared', 'success');
        this.loadCacheStats();
      } catch (e) { toast('Clear failed: ' + e.message, 'error'); }
      finally { btn.disabled = false; }
    },
    async loadBackupStatus() {
      const line = document.getElementById('backup-status-line');
      if (!line) return;
      if (!this.isUnlocked()) {
        line.textContent = '🔒 Unlock edit mode to view backup status.';
        return;
      }
      try {
        const data = await api('/api/admin/backup-status');
        if (!data || data.count === 0 || !data.backed_up_at) {
          line.textContent = 'No backups found yet — click "Backup Now" to create the first one.';
          return;
        }
        const date = data.backed_up_at ? data.backed_up_at.replace('T', ' ').replace(/\+.*$/, ' UTC') : '—';
        const mb = data.size_bytes ? (data.size_bytes / 1024 / 1024).toFixed(1) + ' MB' : '—';
        const count = data.count || 0;
        line.innerHTML =
          '✅ Last backup: <strong>' + escapeHtml(date) + '</strong> &nbsp;·&nbsp; ' +
          'Size: <strong>' + mb + '</strong> &nbsp;·&nbsp; ' +
          'Restore-verified &nbsp;·&nbsp; ' +
          count + ' of 14 retained';
      } catch (e) {
        line.textContent = 'Could not load backup status: ' + e.message;
      }
    },
    async backupNow() {
      if (!this.isUnlocked()) { toast('Unlock edit mode first', 'warn'); return; }
      const btn = document.getElementById('backup-now-btn');
      if (btn) { btn.disabled = true; btn.textContent = 'Backing up…'; }
      try {
        const data = await api('/api/admin/backup-now', { method: 'POST' });
        const mb = data.backup && data.backup.size_bytes
          ? (data.backup.size_bytes / 1024 / 1024).toFixed(1) + ' MB'
          : '?';
        const verified = data.verify && data.verify.verified;
        toast(
          'Backup complete: ' + mb +
          (verified ? ' · restore-verified ✓' : ' · verify warning — check log'),
          verified ? 'success' : 'warn'
        );
        this.loadBackupStatus();
      } catch (e) {
        toast('Backup failed: ' + e.message, 'error');
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Backup Now'; }
      }
    },
    downloadExport(type) {
      if (!this.isUnlocked()) { toast('Unlock edit mode first', 'warn'); return; }
      const endpointMap = {
        'card-images': '/api/admin/export/card-images',
        'corpus-lite': '/api/admin/export/corpus-lite',
      };
      const endpoint = endpointMap[type];
      if (!endpoint) return;
      const pwd = sessionStorage.getItem('mdSettingsPwd') || '';
      // Trigger as a link so the browser handles the streamed download natively.
      const a = document.createElement('a');
      a.href = endpoint;
      a.setAttribute('download', '');
      // Pass auth header via a fetch + blob approach so the password is sent.
      const btn = document.getElementById(type === 'card-images' ? 'export-card-images-btn' : 'export-corpus-btn');
      if (btn) { btn.disabled = true; btn.textContent = 'Preparing…'; }
      fetch(endpoint, { headers: { 'X-Settings-Password': pwd } })
        .then(res => {
          if (!res.ok) return res.json().then(j => { throw new Error((j && j.error) || res.statusText); });
          const cd = res.headers.get('Content-Disposition') || '';
          const match = cd.match(/filename="([^"]+)"/);
          const filename = match ? match[1] : (type + '.json');
          return res.blob().then(blob => ({ blob, filename }));
        })
        .then(({ blob, filename }) => {
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = filename;
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
          URL.revokeObjectURL(url);
          toast('Downloaded ' + filename, 'success');
        })
        .catch(e => toast('Export failed: ' + e.message, 'error'))
        .finally(() => {
          if (btn) { btn.disabled = false; btn.textContent = 'Download'; }
        });
    },
    async refreshAll() {
      const btn = document.getElementById('refresh-all');
      let pendingCount = 0;
      let list = [];
      try {
        list = await api('/api/settings/tournaments');
        if (Array.isArray(list)) {
          const PENDING = new Set(['pending', 'failed']);
          pendingCount = list.filter(t => PENDING.has(t.scrape_status) || !t.last_scraped_at).length;
        }
      } catch (e) { /* fall back to showing confirmation without count */ }
      if (pendingCount === 0) {
        toast('All tournaments are already scraped. Use the per-tournament Scrape button if you need to force a re-scrape.', 'warn');
        return;
      }
      const label = 'Scrape ' + pendingCount + ' pending/failed tournament' +
        (pendingCount !== 1 ? 's' : '') + '? This may take several minutes.';
      const { confirmToast: ct } = window.MetaScope.utils;
      ct(label, async () => {
        btn.disabled = true;
        btn.classList.add('loading');
        const _self = this;
        try {
          await api('/api/scrape/now', { method: 'POST' });
          toast('Scrape started — check the log below for progress.', 'success');
          // Poll /api/scrape/status until the scrape completes, then re-enable the button.
          const TERMINAL = new Set(['ok', 'success', 'error', 'failed', 'rejected_pre_rotation']);
          let attempts = 0;
          const maxAttempts = 120; // 120 × 5 s = 10 min max poll window
          const poll = setInterval(async () => {
            attempts++;
            try {
              const st = await api('/api/scrape/status');
              const done = !st.running || attempts >= maxAttempts;
              if (done) {
                clearInterval(poll);
                btn.disabled = false;
                btn.classList.remove('loading');
                _loadLastUpdated();
                _self.loadTournaments();
                _self.loadSummary();
                _self.loadSetCodeGaps();
                if (attempts >= maxAttempts && st.running) {
                  toast('Scrape still in progress — check the log for status.', 'warn');
                }
              }
            } catch (e) {
              if (attempts >= maxAttempts) { clearInterval(poll); btn.disabled = false; btn.classList.remove('loading'); }
            }
          }, 5000);
        } catch (e) {
          // 409 = already running — not an error, just inform.
          const msg = (e && e.message) || '';
          if (msg.toLowerCase().includes('already running')) {
            toast('A scrape is already in progress — check the log below.', 'warn');
          } else {
            toast('Failed to start scrape: ' + msg, 'error');
          }
          btn.disabled = false;
          btn.classList.remove('loading');
        }
      });
    }
  };

  MetaScope.utils = { api, toast, confirmToast, progressToast, escapeHtml, getDivision, archetypeLink, initDivisionTabs };

  // ---------- Shared set-code map ----------
  // Single source of truth lives in app/set_codes.py and is served by
  // /api/settings/set-code-map.  All JS modules use this shared loader so
  // there is no duplicate hardcoded map in the client code.
  MetaScope._setCodeMap = null;
  MetaScope._setCodeMapPromise = null;
  MetaScope.loadSetCodeMap = async function () {
    if (MetaScope._setCodeMap) return MetaScope._setCodeMap;
    if (!MetaScope._setCodeMapPromise) {
      MetaScope._setCodeMapPromise = (async () => {
        try {
          const data = await fetch('/api/settings/set-code-map')
            .then(r => r.json())
            .then(b => b && b.data);
          MetaScope._setCodeMap = (data && data.map) || {};
        } catch (e) {
          // If the fetch fails, fall back to an empty map (codes lower-case).
          MetaScope._setCodeMap = {};
        }
        return MetaScope._setCodeMap;
      })();
    }
    return MetaScope._setCodeMapPromise;
  };
  MetaScope.normaliseSetCode = async function (code) {
    const map = await MetaScope.loadSetCodeMap();
    const key = String(code).trim().toUpperCase();
    return map[key] || key.toLowerCase();
  };
})();

// ============================================================
// Deck Quiz module
// ============================================================
(function () {
  const { api, toast, confirmToast, escapeHtml, initDivisionTabs } = window.MetaScope.utils;
  const MS = window.MetaScope;

  // ---------- Quiz (question flow) ----------
  MS.quiz = {
    state: { questions: [], answers: [], index: 0 },
    async init() {
      await initDivisionTabs();
      const startBtn = document.getElementById('quiz-start-btn');
      if (!startBtn) return; // not on quiz page
      try {
        const data = await api('/api/quiz/questions');
        this.state.questions = data.questions || [];
        document.getElementById('quiz-step-total').textContent = data.num_questions;
      } catch (e) {
        toast('Could not load quiz: ' + e.message, 'error');
        return;
      }
      startBtn.addEventListener('click', () => this.start());
      document.getElementById('quiz-back-btn').addEventListener('click', () => this.back());
      // Keyboard shortcut: digits 1-4 pick options
      document.addEventListener('keydown', (e) => {
        if (document.getElementById('quiz-question').hidden) return;
        const n = parseInt(e.key, 10);
        if (n >= 1 && n <= 4) {
          const opts = document.querySelectorAll('.quiz-option');
          if (opts[n - 1]) opts[n - 1].click();
        }
      });
    },
    start() {
      this.state.answers = new Array(this.state.questions.length).fill(null);
      this.state.index = 0;
      this.show('quiz-question');
      this.renderCurrent();
    },
    show(id) {
      ['quiz-intro', 'quiz-question', 'quiz-loading'].forEach(eid => {
        const el = document.getElementById(eid);
        if (!el) return;
        const visible = (eid === id);
        el.hidden = !visible;
        el.classList.toggle('hidden', !visible);
      });
    },
    renderCurrent() {
      const q = this.state.questions[this.state.index];
      if (!q) return;
      const card = document.getElementById('quiz-question');
      // Slide-in animation: re-trigger by removing and re-adding the class.
      card.classList.remove('quiz-anim-in');
      void card.offsetWidth; // force reflow so the animation re-runs
      card.classList.add('quiz-anim-in');

      document.getElementById('quiz-prompt').textContent = q.prompt;
      document.getElementById('quiz-sub').textContent = q.subtitle || '';
      document.getElementById('quiz-step-num').textContent = (this.state.index + 1);

      const fill = document.getElementById('quiz-progress-fill');
      const pct = Math.round((this.state.index / this.state.questions.length) * 100);
      fill.style.width = pct + '%';

      const optsBox = document.getElementById('quiz-options');
      const current = this.state.answers[this.state.index];
      optsBox.innerHTML = q.options.map((o, i) => (
        '<button type="button" class="quiz-option' +
          (current === i ? ' selected' : '') +
        '" data-index="' + i + '" style="--opt-delay:' + (i * 60) + 'ms">' +
          '<span class="qo-emoji">' + escapeHtml(o.emoji || '') + '</span>' +
          '<span class="qo-text">' + escapeHtml(o.text) + '</span>' +
          '<span class="qo-pick">Pick</span>' +
        '</button>'
      )).join('');
      optsBox.querySelectorAll('.quiz-option').forEach(btn => {
        btn.addEventListener('click', () => {
          const i = parseInt(btn.dataset.index, 10);
          this.choose(i);
        });
      });

      const backBtn = document.getElementById('quiz-back-btn');
      backBtn.disabled = (this.state.index === 0);
      backBtn.style.visibility = (this.state.index === 0) ? 'hidden' : 'visible';
      const hint = document.getElementById('quiz-nav-hint');
      const last = (this.state.index === this.state.questions.length - 1);
      hint.textContent = last ? 'Last one!' : 'Pick an answer to continue';
    },
    choose(optionIndex) {
      this.state.answers[this.state.index] = optionIndex;
      // Visual confirm
      const opts = document.querySelectorAll('.quiz-option');
      opts.forEach(o => o.classList.remove('selected'));
      const picked = opts[optionIndex];
      if (picked) picked.classList.add('selected', 'pulse');
      // Advance after a short beat so the user sees their pick.
      setTimeout(() => {
        if (this.state.index < this.state.questions.length - 1) {
          this.state.index += 1;
          this.renderCurrent();
        } else {
          this.submit();
        }
      }, 280);
    },
    back() {
      if (this.state.index === 0) return;
      this.state.index -= 1;
      this.renderCurrent();
    },
    async submit() {
      this.show('quiz-loading');
      try {
        const data = await api('/api/quiz/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ answers: this.state.answers }),
        });
        // Navigate to the shareable URL.
        window.location.href = '/quiz/result?a=' + encodeURIComponent(data.token);
      } catch (e) {
        toast('Could not compute result: ' + e.message, 'error');
        this.show('quiz-question');
      }
    },
  };

  // ---------- Quiz result page ----------
  function divisionDot(div) {
    return '<span class="qr-div-dot qr-div-' + div + '" aria-hidden="true"></span>';
  }
  function divisionLabel(d) {
    return d.charAt(0).toUpperCase() + d.slice(1);
  }
  function fmtPct(n, dp) {
    if (n == null || isNaN(n)) return '—';
    return Number(n).toFixed(dp == null ? 1 : dp) + '%';
  }
  function colorWinRate(wr) {
    if (wr == null) return 'wr-unknown';
    if (wr >= 55) return 'wr-good';
    if (wr <= 45) return 'wr-bad';
    return 'wr-mid';
  }

  MS.quizResult = {
    state: { result: null },
    async init() {
      initDivisionTabs();
      const stage = document.getElementById('quiz-result-stage');
      if (!stage) return;
      const token = stage.dataset.token || '';
      if (!token) {
        this.showError();
        return;
      }
      try {
        const data = await api('/api/quiz/result/' + encodeURIComponent(token));
        this.state.result = data;
        this.render(data);
      } catch (e) {
        console.error(e);
        this.showError();
      }
      // Wire shared buttons once
      document.getElementById('qr-share-btn').addEventListener('click', () => this.copyShareLink());
      document.getElementById('qr-modal-close').addEventListener('click', () => this.closeModal());
      document.getElementById('qr-modal-backdrop').addEventListener('click', () => this.closeModal());
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') this.closeModal();
      });
    },
    showError() {
      document.getElementById('quiz-result-loading').hidden = true;
      const err = document.getElementById('quiz-result-error');
      err.hidden = false;
      err.classList.remove('hidden');
    },
    render(data) {
      document.getElementById('quiz-result-loading').hidden = true;
      const root = document.getElementById('quiz-result-content');
      root.hidden = false;
      root.classList.remove('hidden');

      this.renderPersonality(data.personality, data.vector);
      this.renderHero(data.primary);
      this.renderDivisions(data.primary);
      this.renderAlternatives(data.alternatives || []);
      this.renderAnswers(data.answers || []);
    },
    renderPersonality(p, vec) {
      if (!p) return;
      const el = document.getElementById('qr-personality');
      const axes = [
        { k: 'a', neg: 'Control', pos: 'Aggro', val: vec.a, range: 6 },
        { k: 'c', neg: 'Linear',  pos: 'Combo', val: vec.c, range: 6 },
        { k: 'r', neg: 'Steady',  pos: 'Risky', val: vec.r, range: 6 },
      ];
      const meterRows = axes.map(a => {
        const pct = Math.round(((a.val + a.range) / (a.range * 2)) * 100);
        return (
          '<div class="qr-meter">' +
            '<span class="qr-meter-label">' + a.neg + '</span>' +
            '<div class="qr-meter-track">' +
              '<div class="qr-meter-fill" style="width:' + pct + '%; background:' + p.color + '"></div>' +
              '<div class="qr-meter-mid" aria-hidden="true"></div>' +
            '</div>' +
            '<span class="qr-meter-label">' + a.pos + '</span>' +
          '</div>'
        );
      }).join('');
      el.innerHTML = (
        '<div class="qr-personality-card" style="--p-color:' + p.color + '">' +
          '<div class="qr-personality-emoji" aria-hidden="true">' + escapeHtml(p.emoji) + '</div>' +
          '<div class="qr-personality-text">' +
            '<div class="qr-personality-eyebrow">You are…</div>' +
            '<h1 class="qr-personality-name" style="color:' + p.color + '">' + escapeHtml(p.name) + '</h1>' +
            '<p class="qr-personality-tagline">' + escapeHtml(p.tagline) + '</p>' +
            '<p class="qr-personality-blurb">' + escapeHtml(p.blurb) + '</p>' +
          '</div>' +
          '<div class="qr-personality-meters">' + meterRows + '</div>' +
        '</div>'
      );
    },
    renderHero(rec) {
      const el = document.getElementById('qr-hero');
      if (!rec) {
        el.innerHTML = '<div class="muted">No deck recommendation available.</div>';
        return;
      }
      el.innerHTML = (
        '<div class="qr-hero-card" data-archetype="' + escapeHtml(rec.archetype) + '">' +
          '<div class="qr-hero-eyebrow">Your recommended deck</div>' +
          '<div class="qr-hero-headline">' +
            '<h2 class="qr-hero-name">' + escapeHtml(rec.archetype) + '</h2>' +
            '<div class="qr-hero-fit">' +
              '<span class="qr-hero-fit-num">' + Math.round(rec.fit) + '</span>' +
              '<span class="qr-hero-fit-label">fit score</span>' +
            '</div>' +
          '</div>' +
          '<p class="qr-hero-blurb">' + escapeHtml(rec.blurb || '') + '</p>' +
          '<div class="qr-hero-stats">' +
            '<div class="qr-hero-stat"><span class="qhs-num">' + fmtPct(rec.usage_share, 2) + '</span><span class="qhs-label">meta share</span></div>' +
            '<div class="qr-hero-stat"><span class="qhs-num ' + colorWinRate(rec.win_rate) + '">' + fmtPct(rec.win_rate, 1) + '</span><span class="qhs-label">win rate</span></div>' +
            '<div class="qr-hero-stat"><span class="qhs-num">' + (rec.player_count || 0) + '</span><span class="qhs-label">players</span></div>' +
          '</div>' +
          '<div class="qr-hero-actions">' +
            '<button class="quiz-cta" type="button" data-action="view-decklist">' +
              '<span>View full decklist</span><span class="quiz-cta-arrow">→</span>' +
            '</button>' +
            '<a class="quiz-cta quiz-cta-secondary" href="/decks/' + encodeURIComponent(rec.archetype) + '">' +
              '<span>Open deck page</span>' +
            '</a>' +
          '</div>' +
        '</div>'
      );
      el.querySelector('[data-action="view-decklist"]').addEventListener('click', () => {
        this.openDecklist(rec.archetype);
      });
    },
    renderDivisions(rec) {
      const el = document.getElementById('qr-divisions');
      if (!rec || !rec.divisions) {
        el.innerHTML = '';
        return;
      }
      const divs = ['masters', 'seniors', 'juniors'];
      // Find max usage for chart scaling.
      const maxUse = Math.max(0.001, ...divs.map(d => rec.divisions[d].usage_share || 0));
      const cells = divs.map(d => {
        const dv = rec.divisions[d];
        const usePct = (dv.usage_share || 0);
        const barPct = Math.round((usePct / maxUse) * 100);
        return (
          '<div class="qr-div-row">' +
            '<div class="qr-div-name">' + divisionDot(d) + divisionLabel(d) + '</div>' +
            '<div class="qr-div-bar"><div class="qr-div-bar-fill qr-div-' + d + '" style="width:' + barPct + '%"></div></div>' +
            '<div class="qr-div-stats">' +
              '<span><strong>' + fmtPct(usePct, 2) + '</strong> meta</span>' +
              '<span class="' + colorWinRate(dv.win_rate) + '"><strong>' + fmtPct(dv.win_rate, 1) + '</strong> win</span>' +
              '<span><strong>' + (dv.day2_conversion != null ? Math.round(dv.day2_conversion) + '%' : '—') + '</strong> day-2</span>' +
              '<span class="muted">' + (dv.player_count || 0) + ' players</span>' +
            '</div>' +
          '</div>'
        );
      }).join('');
      el.innerHTML = (
        '<div class="card-head"><h2>How this deck performs across divisions</h2></div>' +
        '<div class="qr-divisions-body">' + cells + '</div>'
      );
    },
    renderAlternatives(alts) {
      const grid = document.getElementById('qr-alts-grid');
      if (!alts.length) {
        grid.innerHTML = '<div class="muted">No close alternatives.</div>';
        return;
      }
      grid.innerHTML = alts.map((rec, i) => (
        '<div class="qr-alt-card" data-archetype="' + escapeHtml(rec.archetype) + '" style="--alt-delay:' + (i * 80) + 'ms">' +
          '<div class="qr-alt-rank">#' + (i + 2) + '</div>' +
          '<h3 class="qr-alt-name">' + escapeHtml(rec.archetype) + '</h3>' +
          '<p class="qr-alt-blurb">' + escapeHtml(rec.blurb || '') + '</p>' +
          '<div class="qr-alt-stats">' +
            '<span><strong>' + Math.round(rec.fit) + '</strong> fit</span>' +
            '<span><strong>' + fmtPct(rec.usage_share, 1) + '</strong> meta</span>' +
            '<span class="' + colorWinRate(rec.win_rate) + '"><strong>' + fmtPct(rec.win_rate, 1) + '</strong> win</span>' +
          '</div>' +
          '<div class="qr-alt-actions">' +
            '<button class="qr-alt-link" type="button" data-action="view-decklist">View decklist</button>' +
            '<a class="qr-alt-link" href="/decks/' + encodeURIComponent(rec.archetype) + '">Deck page →</a>' +
          '</div>' +
        '</div>'
      )).join('');
      grid.querySelectorAll('[data-action="view-decklist"]').forEach(btn => {
        btn.addEventListener('click', () => {
          const card = btn.closest('.qr-alt-card');
          this.openDecklist(card.dataset.archetype);
        });
      });
    },
    renderAnswers(answers) {
      const grid = document.getElementById('qr-answers-grid');
      grid.innerHTML = answers.map((a, i) => (
        '<div class="qr-answer-chip">' +
          '<div class="qr-answer-q">Q' + (i + 1) + ' · ' + escapeHtml(a.prompt) + '</div>' +
          '<div class="qr-answer-a">' +
            '<span class="qr-answer-emoji" aria-hidden="true">' + escapeHtml(a.answer_emoji || '') + '</span>' +
            '<span>' + escapeHtml(a.answer_text) + '</span>' +
          '</div>' +
        '</div>'
      )).join('');
    },
    async copyShareLink() {
      const url = window.location.href;
      try {
        await navigator.clipboard.writeText(url);
        toast('Share link copied!', 'success');
      } catch (e) {
        // Fallback: select-and-prompt
        window.prompt('Copy this link:', url);
      }
    },
    async openDecklist(archetype) {
      const modal = document.getElementById('qr-modal');
      const body = document.getElementById('qr-modal-body');
      const title = document.getElementById('qr-modal-title');
      title.textContent = archetype + ' — decklist';
      body.innerHTML = '<div class="muted">Loading…</div>';
      modal.hidden = false;
      modal.classList.remove('hidden');
      try {
        const data = await api('/api/decks/' + encodeURIComponent(archetype) + '/export');
        this._currentDecklist = data;
        const sourceText = data.source_player && data.source_player.name
          ? 'Source: ' + escapeHtml(data.source_player.name) +
            (data.source_player.final_standing ? ' · placed #' + data.source_player.final_standing : '') +
            (data.source_player.tournament_name ? ' · ' + escapeHtml(data.source_player.tournament_name) : '')
          : '';
        body.innerHTML = (
          (sourceText ? '<div class="qr-modal-source muted">' + sourceText + '</div>' : '') +
          '<pre class="qr-modal-pre">' + escapeHtml(data.text) + '</pre>' +
          '<p class="muted qr-modal-note">Paste into PTCG Live → Decks → Import. Set codes are not included; the importer will prompt you to choose a printing for each card.</p>'
        );
        document.getElementById('qr-modal-copy').onclick = () => this.copyDecklist();
        document.getElementById('qr-modal-download').onclick = () => this.downloadDecklist();
      } catch (e) {
        body.innerHTML = '<div class="muted">Could not load decklist: ' + escapeHtml(e.message || '') + '</div>';
      }
    },
    closeModal() {
      const modal = document.getElementById('qr-modal');
      if (!modal) return;
      modal.hidden = true;
      modal.classList.add('hidden');
    },
    async copyDecklist() {
      if (!this._currentDecklist) return;
      try {
        await navigator.clipboard.writeText(this._currentDecklist.text);
        toast('Decklist copied!', 'success');
      } catch (e) {
        window.prompt('Copy this decklist:', this._currentDecklist.text);
      }
    },
    downloadDecklist() {
      if (!this._currentDecklist) return;
      const data = this._currentDecklist;
      const slug = data.archetype.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
      const blob = new Blob([data.text], { type: 'text/plain' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = slug + '-ptcg-live.txt';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  };
})();
