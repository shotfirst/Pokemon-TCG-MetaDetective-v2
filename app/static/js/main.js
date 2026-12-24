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
      if (raw === 'last6w') return 'last6w';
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
      window.history.replaceState(window.history.state, '', url);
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

  // "Last 6 weeks" preset (Release 2). The flag is a working copy in
  // sessionStorage; the ids are resolved from the tournament list once it loads
  // and are sent as tournament_ids together with scope=last6w.
  const _SCOPE_KEY = 'mdScope';
  MetaScope.state.last6w = (function () {
    try { return sessionStorage.getItem(_SCOPE_KEY) === 'last6w'; } catch (e) { return false; }
  })();
  MetaScope.state.last6wIds = [];
  function _saveScopeFlag() {
    try {
      if (MetaScope.state.last6w) sessionStorage.setItem(_SCOPE_KEY, 'last6w');
      else sessionStorage.removeItem(_SCOPE_KEY);
    } catch (e) {/* ignore */}
  }
  // Newest current-meta tournament date minus 42 days, as the server computes it.
  function _resolveLast6wIds(list) {
    const cur = (list || []).filter(t => t.is_meta_current && t.date);
    if (!cur.length) return [];
    const newest = cur.map(t => String(t.date).slice(0, 10)).sort().pop();
    const cutoff = new Date(newest + 'T00:00:00Z');
    cutoff.setUTCDate(cutoff.getUTCDate() - 42);
    const cut = cutoff.toISOString().slice(0, 10);
    return cur.filter(t => String(t.date).slice(0, 10) >= cut).map(t => t.id).sort((a, b) => a - b);
  }
  MetaScope._resolveLast6wIds = _resolveLast6wIds;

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
    // protected settings/scrape calls and backup admin calls.
    const isMutate = opts.method && opts.method.toUpperCase() !== 'GET';
    const isSettingsPath = /^\/api\/(settings|scrape|card-image-cache)\b/.test(path);
    const isBackupPath = /^\/api\/admin\/(backup-now|backup-status)\b/.test(path);
    if ((isMutate && isSettingsPath) || isBackupPath) {
      const pwd = sessionStorage.getItem('mdSettingsPwd');
      if (pwd) headers['X-Settings-Password'] = pwd;
    }
    // Auto-attach the tournament-multi filter to every analytics endpoint.
    // We skip settings/scrape routes (they describe sources, not analytics).
    const tids = MetaScope.state.tournamentIds;
    const skipFilter = isSettingsPath || isBackupPath || /^\/api\/(health|healthz)\b/.test(path);
    if (tids && tids.size && !skipFilter) {
      const csv = Array.from(tids).join(',');
      const sep = path.includes('?') ? '&' : '?';
      path = path + sep + 'tournament_ids=' + encodeURIComponent(csv);
    } else if (!skipFilter && MetaScope.state.last6w && MetaScope.state.last6wIds.length) {
      const sep = path.includes('?') ? '&' : '?';
      path = path + sep + 'tournament_ids=' +
        encodeURIComponent(MetaScope.state.last6wIds.join(',')) + '&scope=last6w';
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
    if (lastErr && !opts.quiet && !/^\/api\/(health|healthz)\b/.test(path)) {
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

  // ---------- Shared card-image loader -------------------------------------
  // Every surface uses the same server contract. The browser verifies the
  // actual image bytes, then asks the server to validate Route B if Route A
  // fails. This keeps set identity and provider policy on the server.
  const _cardImageMemory = new Map();
  const _cardImageInflight = new Map();
  const _emptyThumbSrc = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';

  function cardImageKey(hint) {
    if (!hint || !hint.card_name) return '';
    return [
      hint.card_name || '',
      hint.card_set || '',
      hint.card_number || '',
    ].join('|');
  }

  function _cardImageContractPath(hint, fallback) {
    const params = new URLSearchParams({
      name: hint.card_name || '',
    });
    if (hint.card_set) params.set('set', hint.card_set);
    if (hint.card_number) params.set('number', hint.card_number);
    if (fallback) params.set('fallback', '1');
    return '/api/card-image?' + params.toString();
  }

  function _probeCardImage(url, options) {
    if (!url) return Promise.resolve(false);
    options = options || {};
    return new Promise(resolve => {
      const img = new Image();
      if (options.crossOrigin) img.crossOrigin = options.crossOrigin;
      let settled = false;
      const finish = ok => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        img.onload = null;
        img.onerror = null;
        resolve(ok ? img : false);
      };
      const timer = setTimeout(() => finish(false), options.timeoutMs || 9000);
      img.onload = () => finish(!!img.naturalWidth);
      img.onerror = () => finish(false);
      img.src = url;
    });
  }

  async function _resolveCardImage(hint, initialUrl, options) {
    options = options || {};
    const key = cardImageKey(hint);
    if (!key) return { state: 'unrecoverable', url: null, source: null };
    const cached = _cardImageMemory.get(key);
    if (cached && cached.url && !initialUrl) return cached;

    let contract = null;
    let primaryUrl = initialUrl || null;
    if (!primaryUrl) {
      contract = await api(_cardImageContractPath(hint, false), {
        retry: false, noCache: true, timeoutMs: options.requestTimeoutMs || 12000,
      });
      primaryUrl = contract && contract.url;
    }
    if (primaryUrl) {
      const primary = await _probeCardImage(primaryUrl, options);
      if (primary) {
        const result = {
          state: contract && contract.state === 'fallback-resolved'
            ? 'fallback-resolved' : 'resolved',
          url: primaryUrl,
          source: (contract && contract.source) || 'route_a',
        };
        _cardImageMemory.set(key, result);
        return result;
      }
    }

    // Route B is server-validated and set-pinned. It is only attempted after
    // an actual Route A failure, not merely because a cache miss is pending.
    if (hint.card_set && hint.card_number) {
      contract = await api(_cardImageContractPath(hint, true), {
        retry: false, noCache: true, timeoutMs: options.requestTimeoutMs || 12000,
      });
      const fallbackUrl = contract && contract.url;
      if (fallbackUrl) {
        const fallback = await _probeCardImage(fallbackUrl, options);
        if (fallback) {
          const result = {
            state: 'fallback-resolved', url: fallbackUrl, source: 'route_b',
          };
          _cardImageMemory.set(key, result);
          return result;
        }
      }
    }
    const failed = {
      state: 'unrecoverable',
      url: null,
      source: null,
      error: (contract && contract.error) || 'image_load_failed',
    };
    _cardImageMemory.delete(key);
    return failed;
  }

  function loadCardImage(hint, initialUrl, options) {
    const key = cardImageKey(hint);
    if (!key) return Promise.resolve({ state: 'unrecoverable', url: null, source: null });
    // A name-only request may be in flight before a cached URL arrives from
    // another endpoint. Keep those attempts distinct so the supplied URL can
    // still be probed instead of inheriting the name-only failure.
    const inflightKey = key + '|' + (initialUrl || '');
    if (!_cardImageInflight.has(inflightKey)) {
      const pending = _resolveCardImage(hint, initialUrl, options)
        .catch(error => ({
          state: 'unrecoverable', url: null, source: null,
          error: error && error.message ? error.message : 'image_request_failed',
        }))
        .finally(() => _cardImageInflight.delete(inflightKey));
      _cardImageInflight.set(inflightKey, pending);
    }
    return _cardImageInflight.get(inflightKey);
  }

  MetaScope.cardImageKey = cardImageKey;
  MetaScope.loadCardImage = loadCardImage;

  // Shared by the tournament picker and the API reconnect service.
  function _reloadCurrentPage() {
    // New server data needs fresh client-side results on every page.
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
              // One automatic reload per page view. After that the page keeps
              // its own "Try again" button, so a slow deck never loops.
              if (self._autoReloads >= 1) return;
              self._autoReloads = (self._autoReloads || 0) + 1;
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

  let _dayNow = null; // set from the link once, then only by setDay
  function _loadDay() {
    if (_dayNow) return _dayNow;
    try {
      // The day filter belongs to pages that show it; a link may carry it.
      const q = new URL(window.location.href).searchParams.get('day');
      if (q && _VALID_DAYS.has(q) && document.getElementById('day-tabs')) return (_dayNow = q);
      const raw = sessionStorage.getItem(_DAY_KEY);
      if (raw && _VALID_DAYS.has(raw)) return raw;
    } catch (e) { /* ignore */ }
    return 'all';
  }
  function _saveDay(d) {
    _dayNow = d;
    try { sessionStorage.setItem(_DAY_KEY, d); } catch (e) { /* ignore */ }
  }
  function getDay() { return _loadDay(); }
  function setDay(d) {
    if (!_VALID_DAYS.has(d)) d = 'all';
    _saveDay(d);
    try {
      const url = new URL(window.location.href);
      if (d === 'all') url.searchParams.delete('day'); else url.searchParams.set('day', d);
      window.history.replaceState(window.history.state, '', url);
    } catch (e) { /* ignore */ }
    document.dispatchEvent(new CustomEvent('md:scope'));
    refreshMeasuredLines();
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
    const current = getDay();
    tabs.forEach(btn => {
      btn.classList.toggle('active', btn.dataset.day === current);
      btn.setAttribute('aria-pressed', String(btn.dataset.day === current));
      if (!btn.dataset.bound) {
        btn.dataset.bound = '1';
        btn.addEventListener('click', () => {
          const d = btn.dataset.day;
          setDay(d);
          tabs.forEach(b => { b.classList.toggle('active', b.dataset.day === d); b.setAttribute('aria-pressed', String(b.dataset.day === d)); });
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
    // No saved choice: Masters is the default on every page.
    return 'masters';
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
    url.searchParams.set('division', d);
    window.history.replaceState(window.history.state, '', url);
    _saveDivisionSession(d);
    _announceScope();
  }
  // Every control that shows the scope repaints from the state, whoever changed
  // it: desktop tabs, phone chip, division strip on the deck page.
  function _announceScope() {
    const d = _loadDivision();
    document.querySelectorAll('#division-bar [data-division]').forEach(b => {
      b.classList.toggle('active', b.dataset.division === d);
      b.setAttribute('aria-pressed', String(b.dataset.division === d));
    });
    document.dispatchEvent(new CustomEvent('md:scope'));
  }
  // Put the current scope back into the address bar (after a popup closes, or
  // on load), so a copied link always opens the same view.
  MetaScope.syncScopeUrl = function () {
    try {
      const url = new URL(window.location.href);
      const d = _loadDivision();
      if (document.getElementById('division-bar')) url.searchParams.set('division', d);
      if (document.getElementById('day-tabs')) {
        const day = getDay();
        if (day === 'all') url.searchParams.delete('day'); else url.searchParams.set('day', day);
      }
      const st = MetaScope.state;
      const t = st.last6w ? 'last6w' : (st.tournamentIds.size === 1 ? Array.from(st.tournamentIds)[0] : null);
      if (t == null) { if (url.searchParams.get('t') !== 'all') url.searchParams.delete('t'); } else url.searchParams.set('t', String(t));
      if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url);
    } catch (e) { /* ignore */ }
  };

  // One-line "what was measured" statement under each page title. Elements
  // opt in with [data-measured]; data-measured-division="all" pins a division.
  let _measuredGen = 0;
  // Events the current scope holds, with or without lists: what the picker counts.
  function _scopeEventCount() {
    const st = MetaScope.state;
    if (st.last6w) return (st.last6wIds || []).length;
    return st.tournamentIds.size || st.currentMetaCount || 0;
  }
  async function refreshMeasuredLines() {
    const els = document.querySelectorAll('[data-measured]');
    const hasChip = !!document.getElementById('tm-label');
    if (!els.length && !hasChip) return;
    const gen = ++_measuredGen;
    if (hasChip && !MetaScope.state.last6w && !MetaScope.state.tournamentIds.size) {
      // Current Meta: the chip and sheet say how many events have lists, like the line.
      const st = MetaScope.state;
      const total = _scopeEventCount();
      api('/api/field-summary?division=' + getDivision() + '&merge=family').then(d => {
        if (gen !== _measuredGen || !d) return;
        st.listed = { total, events: d.events };
        document.dispatchEvent(new CustomEvent('md:listed'));
      }).catch(() => {});
    }
    await Promise.all(Array.from(els).map(async el => {
      const div = el.dataset.measuredDivision || getDivision();
      try {
        const d = await api('/api/field-summary?division=' + div + '&merge=family');
        if (gen !== _measuredGen || !d) return;
        const n = v => Number(v || 0).toLocaleString('en-US');
        MetaScope.state.unpublished = (d.coverage && d.coverage.missing_events) || [];
        MetaScope.state.coverage = d.coverage || null;
        const all = Math.max(_scopeEventCount(), d.events);
        // The chosen day counts only where the page offers the day filter.
        const dayOn = d.day && document.getElementById('day-tabs');
        let t = 'Measured from ' + n(d.events) + (all > d.events ? ' of ' + n(all) : '') + (all === 1 ? ' event' : ' events') +
          ' \u00b7 ' + (dayOn ? n(d.day_players) + ' Day ' + d.day : n(d.total_players)) + ' players \u00b7 ' + d.cut_rule + ' cut';
        if (d.thin) t += ' \u00b7 thin sample';
        // A day picked elsewhere does not apply here: say so.
        if (!document.getElementById('day-tabs') && getDay() !== 'all') t += ' \u00b7 all days';
        const none = !Number(d.total_players);
        if (none) t = 'No lists yet';
        const missing = MetaScope.state.unpublished.map(e => e.city || e.name);
        el.title = missing.length ? 'Left out until lists are published: ' + missing.join(', ') : '';
        document.dispatchEvent(new CustomEvent('md:coverage'));
        el.textContent = t;
        el.classList.toggle('is-thin', !!d.thin && !none);
      } catch (e) { el.textContent = ''; }
    }));
  }
  MetaScope.refreshMeasuredLines = refreshMeasuredLines;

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
        refreshMeasuredLines();
        if (onChange) onChange(btn.dataset.division);
      });
    });
    // Await tournament multi-select so URL ?t= param is applied to state
    // BEFORE callers invoke their first this.load() call.  Without this await,
    // the first data fetch on a shared link (e.g. /?t=2) would still use the
    // stale stored selection instead of the URL-specified tournament.
    await initTournamentMulti(() => { if (onChange) onChange(getDivision()); });
    // populateDivisionCounts runs here — after tournament state is final.
    populateDivisionCounts();
    refreshMeasuredLines();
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
    const currentMeta = list.filter(t => t.is_meta_current);
    MetaScope.state.currentMetaCount = currentMeta.length;
    MetaScope.state.last6wIds = _resolveLast6wIds(list);
    Array.from(MetaScope.state.tournamentIds).forEach(id => {
      if (!validIds.has(id)) MetaScope.state.tournamentIds.delete(id);
    });
    if (MetaScope.state.tournamentIds.size > 1) {
      const first = Array.from(MetaScope.state.tournamentIds)[0];
      MetaScope.state.tournamentIds.clear();
      MetaScope.state.tournamentIds.add(first);
    }
    _saveTournamentIds();
    // An explicit tournament wins over a remembered preset.
    if (MetaScope.state.tournamentIds.size || !MetaScope.state.last6wIds.length) {
      MetaScope.state.last6w = false;
    }

    // URL param ?t= takes precedence over stored state (enables shareable links).
    const urlTid = _getTournamentFromUrl();
    if (urlTid !== undefined) {
      MetaScope.state.tournamentIds.clear();
      MetaScope.state.last6w = false;
      if (urlTid === 'last6w') {
        MetaScope.state.last6w = MetaScope.state.last6wIds.length > 0;
      } else if (urlTid !== null && validIds.has(urlTid)) {
        MetaScope.state.tournamentIds.add(urlTid);
      }
      _saveTournamentIds();
    }
    _saveScopeFlag();
    function scopeUrlValue() {
      if (MetaScope.state.last6w) return 'last6w';
      return MetaScope.state.tournamentIds.size === 1
        ? Array.from(MetaScope.state.tournamentIds)[0]
        : null;
    }
    // Sync current state → URL so that navigating within the app keeps the param.
    _setTournamentUrl(scopeUrlValue());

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
      if (MetaScope.state.last6w) {
        labelEl.textContent = 'Last 6 weeks';
        if (mobileTitle) mobileTitle.textContent = 'Last 6 weeks';
        trigger.classList.add('tm-trigger--active');
      } else if (id === null) {
        const listed = currentListed();
        const countTag = currentMeta.length > 1
          ? ' (' + (listed < currentMeta.length ? listed + ' of ' : '') + currentMeta.length + ')' : '';
        labelEl.textContent = 'Current Meta' + countTag;
        if (mobileTitle) mobileTitle.textContent = 'Current Meta' + countTag;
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

    // How many Current Meta events have lists; all of them until we know better.
    function currentListed() {
      const l = MetaScope.state.listed;
      return l && l.total === currentMeta.length ? l.events : currentMeta.length;
    }
    const shortDate = v => {
      const d = new Date(String(v).slice(0, 10) + 'T00:00:00Z');
      return isNaN(d) ? String(v) : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
    };

    function renderOptions() {
      const sel = getSelectedId();
      const l6 = MetaScope.state.last6w;
      const l6n = MetaScope.state.last6wIds.length;
      const isAll = sel === null && !l6;
      const rows = [
        '<div class="tm-opt tm-opt-all' + (isAll ? ' selected' : '') + '" data-tid="all" role="option" tabindex="-1" aria-selected="' + isAll + '">' +
          '<span class="tm-opt-info">' +
            '<span class="tm-opt-name-row">' +
              '<span class="tm-opt-name">Current Meta</span>' +
              '<span class="tm-opt-date tm-opt-all-count">' + currentMeta.length + ' tournament' + (currentMeta.length !== 1 ? 's' : '') +
                (currentListed() < currentMeta.length ? ', ' + currentListed() + ' with lists' : ' combined') + '</span>' +
            '</span>' +
          '</span>' +
        '</div>',
        '<div class="tm-opt tm-opt-last6w' + (l6 ? ' selected' : '') + '" data-tid="last6w" role="option" tabindex="-1" aria-selected="' + l6 + '">' +
          '<span class="tm-opt-info">' +
            '<span class="tm-opt-name-row">' +
              '<span class="tm-opt-name">Last 6 weeks</span>' +
              '<span class="tm-opt-date tm-opt-all-count">' + l6n + ' tournament' + (l6n !== 1 ? 's' : '') + ' combined</span>' +
            '</span>' +
          '</span>' +
        '</div>',
        '<div class="tm-opts-divider"></div>',
      ];
      const grouped = {};
      list.forEach(t => {
        const season = t.season_group || 'Other tournaments';
        if (!grouped[season]) grouped[season] = [];
        grouped[season].push(t);
      });
      Object.keys(grouped).sort((a, b) => {
        if (a === '2027 season') return -1;
        if (b === '2027 season') return 1;
        return b.localeCompare(a);
      }).forEach(season => {
        rows.push('<div class="tm-opts-season">' + escapeHtml(season) + '</div>');
        grouped[season].forEach(t => {
          const isSel = t.id === sel;
          rows.push(
            '<div class="tm-opt' + (isSel ? ' selected' : '') + '" data-tid="' + t.id + '" role="option" tabindex="-1" aria-selected="' + isSel + '">' +
              '<span class="tm-opt-info">' +
                '<span class="tm-opt-name-row">' +
                  '<span class="tm-opt-name">' + escapeHtml(t.name) + '</span>' +
                '</span>' +
                (t.date ? '<span class="tm-opt-date">' + escapeHtml(shortDate(t.date)) + '</span>' : '') +
              '</span>' +
            '</div>'
          );
        });
      });
      optsHost.innerHTML = rows.join('');
    }

    renderOptions();
    renderLabel();

    if (!trigger.dataset.bound) {
      trigger.dataset.bound = '1';
      document.addEventListener('md:listed', () => { renderLabel(); renderOptions(); });
      trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = popover.hidden;
        popover.hidden = !willOpen;
        trigger.setAttribute('aria-expanded', String(willOpen));
        if (willOpen && e.detail === 0) {
          const cur = optsHost.querySelector('.tm-opt.selected') || optsHost.querySelector('.tm-opt');
          if (cur) cur.focus();
        }
      });
      popover.addEventListener('keydown', (e) => {
        const opts = Array.from(optsHost.querySelectorAll('.tm-opt'));
        const i = opts.indexOf(document.activeElement);
        const go = k => { e.preventDefault(); if (opts[k]) opts[k].focus(); };
        if (e.key === 'ArrowDown') go(Math.min(opts.length - 1, i + 1));
        else if (e.key === 'ArrowUp') go(Math.max(0, i - 1));
        else if (e.key === 'Home') go(0);
        else if (e.key === 'End') go(opts.length - 1);
        else if ((e.key === 'Enter' || e.key === ' ') && i >= 0) { e.preventDefault(); opts[i].click(); trigger.focus(); }
        else if (e.key === 'Escape') { popover.hidden = true; trigger.setAttribute('aria-expanded', 'false'); trigger.focus(); }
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

    optsHost.onclick = (e) => {
      const row = e.target.closest('[data-tid]');
      if (!row) return;
      const raw = row.dataset.tid;
      MetaScope.state.tournamentIds.clear();
      MetaScope.state.last6w = raw === 'last6w' && MetaScope.state.last6wIds.length > 0;
      if (raw !== 'all' && raw !== 'last6w') MetaScope.state.tournamentIds.add(parseInt(raw, 10));
      _saveTournamentIds();
      _saveScopeFlag();
      // Keep ?t= in sync so the address bar always produces a shareable link.
      _setTournamentUrl(scopeUrlValue() == null ? 'all' : scopeUrlValue());
      // New tournament scope — flush the client cache so stale results from
      // the previous scope are never served for the new one.
      clearApiCache();
      renderOptions();
      renderLabel();
      populateDivisionCounts();
      popover.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      refreshMeasuredLines();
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
    const filtersBar = document.getElementById('filters-bar');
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
          if (filtersBar) filtersBar.classList.add('filters-bar-hidden');
          setTopbarH(0);
        } else if (isHidden && (dy < 0 || y <= 10)) {
          // Scrolling up, or back at the very top — restore topbar.
          topbar.classList.remove('topbar-hidden');
          if (filtersBar) filtersBar.classList.remove('filters-bar-hidden');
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

  // ---------- Mobile scope chip + sheet ----------
  // One chip replaces the tournament, division and day controls at <=640px.
  // The sheet holds a draft; Apply clicks the existing (CSS-hidden) controls so
  // state, URL params and page reloads follow the exact same path as desktop.
  function initScopeSheet() {
    const chip = document.getElementById('scope-chip');
    const sheet = document.getElementById('scope-sheet');
    const backdrop = document.getElementById('scope-sheet-backdrop');
    if (!chip || !sheet || !backdrop) return;
    const chipText = document.getElementById('scope-chip-text');
    const tournaments = document.getElementById('scope-tournaments');
    const supportsDay = !!document.getElementById('day-tabs');
    const DIV_LABEL = { all: 'All Divisions', masters: 'Masters', seniors: 'Seniors', juniors: 'Juniors' };
    const DAY_LABEL = { all: 'All days', '1': 'Day 1', '2': 'Day 2' };
    let draft = null;

    function currentTid() {
      if (MetaScope.state.last6w) return 'last6w';
      const ids = MetaScope.state.tournamentIds;
      return ids.size === 1 ? String(Array.from(ids)[0]) : 'all';
    }
    function updateChip() {
      const lbl = document.getElementById('tm-label');
      const parts = [(lbl && lbl.textContent.trim()) || 'Current Meta',
                     DIV_LABEL[getDivision()] || DIV_LABEL.all];
      if (supportsDay) parts.push(DAY_LABEL[getDay()] || 'All days');
      else if (getDay() !== 'all') parts.push('All days');
      chipText.textContent = parts.join(' \u00b7 ');
    }
    function paintDraft() {
      tournaments.querySelectorAll('[data-scope-tid]').forEach(b =>
        b.classList.toggle('selected', b.dataset.scopeTid === draft.tid));
      sheet.querySelectorAll('[data-scope-division]').forEach(b =>
        b.classList.toggle('selected', b.dataset.scopeDivision === draft.division));
      sheet.querySelectorAll('[data-scope-day]').forEach(b =>
        b.classList.toggle('selected', b.dataset.scopeDay === draft.day));
    }
    function buildTournaments() {
      tournaments.textContent = '';
      const src = document.getElementById('tm-options');
      if (!src) return;
      Array.from(src.children).forEach(node => {
        if (node.classList.contains('tm-opts-season')) {
          const h = document.createElement('div');
          h.className = 'scope-season';
          h.textContent = node.textContent;
          tournaments.appendChild(h);
        } else if (node.dataset && node.dataset.tid) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'scope-opt';
          b.dataset.scopeTid = node.dataset.tid;
          const name = node.querySelector('.tm-opt-name');
          const date = node.querySelector('.tm-opt-date');
          b.appendChild(document.createTextNode(name ? name.textContent : ''));
          if (date) {
            const sm = document.createElement('small');
            sm.textContent = date.textContent;
            b.appendChild(sm);
          }
          tournaments.appendChild(b);
        }
      });
    }
    function open() {
      draft = { tid: currentTid(), division: getDivision(), day: getDay() };
      buildTournaments();
      paintDraft();
      sheet.hidden = false;
      backdrop.hidden = false;
      chip.setAttribute('aria-expanded', 'true');
      MetaScope.ui.layer.open(sheet, close, chip);
      const first = sheet.querySelector('.scope-opt.selected') || sheet.querySelector('.scope-btn, .scope-opt');
      if (first) first.focus();
    }
    function close() {
      if (sheet.hidden) return;
      sheet.hidden = true;
      backdrop.hidden = true;
      chip.setAttribute('aria-expanded', 'false');
      MetaScope.ui.layer.closed(sheet, { keepFocus: true });
      chip.focus();
    }
    function apply() {
      const d = draft;
      close();
      if (d.division !== getDivision()) {
        const btn = document.querySelector('#division-bar [data-division="' + d.division + '"]');
        if (btn) btn.click();
      }
      if (supportsDay && d.day !== getDay()) {
        const btn = document.querySelector('#day-tabs [data-day="' + d.day + '"]');
        if (btn) btn.click();
      }
      if (d.tid !== currentTid()) {
        const row = document.querySelector('#tm-options [data-tid="' + d.tid + '"]');
        if (row) row.click();
      }
      updateChip();
    }

    chip.addEventListener('click', open);
    backdrop.addEventListener('click', close);
    document.getElementById('scope-apply').addEventListener('click', apply);
    sheet.addEventListener('click', (e) => {
      const t = e.target.closest('[data-scope-tid],[data-scope-division],[data-scope-day]');
      if (!t || !draft) return;
      if (t.dataset.scopeTid !== undefined) draft.tid = t.dataset.scopeTid;
      if (t.dataset.scopeDivision !== undefined) draft.division = t.dataset.scopeDivision;
      if (t.dataset.scopeDay !== undefined) draft.day = t.dataset.scopeDay;
      paintDraft();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !sheet.hidden) close();
    });
    const lbl = document.getElementById('tm-label');
    if (lbl) new MutationObserver(updateChip).observe(lbl, { childList: true, characterData: true, subtree: true });
    document.addEventListener('md:scope', updateChip);
    updateChip();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initScopeSheet);
  } else {
    initScopeSheet();
  }

  // ---------- Shared UI rules (v4) ----------
  // One place for the thresholds, small-sample rules, missing-list wording,
  // error and loading states, and the popup layer. Pages read these; they do
  // not redefine them.
  const _layers = [];
  let _layerIgnorePop = false;
  let _histLevel = (history.state && history.state.mdLayer) || 0; // popup depth of the entry we stand on
  const _FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),summary,[tabindex]:not([tabindex="-1"])';
  MetaScope.ui = {
    EVEN_LO: 47, EVEN_HI: 53,      // same band as deck_signals.py
    THIN_GAMES: 100, FEW_GAMES: 30, FEW_PLAYERS: 30, MIN_PICK_GAMES: 100,

    // Players whose list was never published. A state of the data, not a deck.
    isUnknown(name) { return !name || /^(unknown|other|n\/a)$/i.test(String(name).trim()); },
    splitKnown(rows) {
      const known = [], unknown = [];
      (rows || []).forEach(r => (this.isUnknown(r.archetype || r.name) ? unknown : known).push(r));
      return { known, unknown: unknown[0] || null };
    },
    deckName(row) { return (row && (row.display_name || row.archetype)) || ''; },

    bucket(rate) { const r = Number(rate); return r >= this.EVEN_HI ? 'favorable' : r <= this.EVEN_LO ? 'unfavorable' : 'even'; },
    // Seven symmetric steps around 50 for heatmap fills.
    step(rate) {
      const r = Number(rate);
      if (r > 60) return 'w3'; if (r > 55) return 'w2'; if (r >= this.EVEN_HI) return 'w1';
      if (r < 40) return 'l3'; if (r < 45) return 'l2'; if (r <= this.EVEN_LO) return 'l1';
      return 'e';
    },
    // Likely range (95%, normal approximation; ties count half).
    interval(rate, games) {
      const n = Number(games), p = Number(rate) / 100;
      if (!n || !(p >= 0)) return null;
      const h = 1.96 * Math.sqrt(p * (1 - p) / n) * 100;
      return { lo: Math.max(0, p * 100 - h), hi: Math.min(100, p * 100 + h) };
    },
    num(v) { return Number(v || 0).toLocaleString('en-US'); },
    pct(v, d) { return Number(v || 0).toFixed(d == null ? 1 : d) + '%'; },

    // One line for unpublished lists. Same wording and link on every page.
    unknownNote(row, opts) {
      opts = opts || {};
      if (!row || !row.player_count) return '';
      const ev = (MetaScope.state.unpublished || []).map(e => e.city || e.name).filter(Boolean);
      const why = ev.length ? ' (' + escapeHtml(ev.slice(0, 2).join(', ')) + ')' : '';
      return '<a class="unknown-note' + (opts.cls ? ' ' + opts.cls : '') + '" href="/decks/Unknown">' +
        '<span class="unknown-note-text"><strong>' + this.num(row.player_count) + ' players</strong> without a published list yet' + why + '</span>' +
        '<span class="unknown-note-go">Not ranked \u203a</span></a>';
    },
    // Whole-section state when an event has results but no lists.
    unpublishedState(what) {
      return '<div class="state-card" role="status"><strong>Decklists for this event are not out yet.</strong>' +
        '<span>' + escapeHtml(what || 'Deck numbers appear here once Limitless publishes them.') + '</span>' +
        '<button type="button" class="btn btn-ghost" data-scope-reset>Back to Current Meta</button></div>';
    },
    errorState(host, what, retry) {
      if (!host) return;
      host.innerHTML = '<div class="state-card state-card--error" role="alert"><strong>Could not load ' + escapeHtml(what) + '.</strong>' +
        '<button type="button" class="btn btn-ghost" data-retry>Try again</button></div>';
      const b = host.querySelector('[data-retry]');
      if (b && retry) b.addEventListener('click', () => { b.disabled = true; retry(); });
    },
    skeleton(rows, height) {
      return '<div class="skel-list" aria-hidden="true">' +
        Array.from({ length: rows }, () => '<span class="skel-row" style="height:' + (height || 40) + 'px"></span>').join('') + '</div>';
    },
    setTitle(t) { try { document.title = (t ? t + ' \u00b7 ' : '') + 'MetaDetective'; } catch (e) { /* ignore */ } },

    // ---- Popup layer: Back closes it, Escape closes it, Tab stays inside,
    // focus returns to the control that opened it, the page behind holds still.
    layer: {
      open(el, close, opener) {
        if (!el || _layers.some(l => l.el === el)) return;
        const rec = { el, close, opener: opener || document.activeElement, levels: [] };
        _layers.push(rec);
        document.body.classList.add('layer-open');
        this._push(rec);
      },
      // One history entry per popup, and one more for each sheet opened from a
      // sheet, so Back always undoes the last thing that opened.
      _push(rec) {
        const level = ((history.state && history.state.mdLayer) || 0) + 1;
        try { history.pushState(Object.assign({}, history.state, { mdLayer: level }), ''); rec.levels.push(level); _histLevel = level; } catch (e) { /* ignore */ }
      },
      // Undo `n` entries without treating it as a press of Back.
      _rewind(n, then) {
        if (n < 1) { if (then) then(); return; }
        _layerIgnorePop = then || true;
        try { history.go(-n); } catch (e) { _layerIgnorePop = false; if (then) then(); }
      },
      closed(el, opts) {
        const i = _layers.findIndex(l => l.el === el);
        if (i < 0) return;
        const rec = _layers.splice(i, 1)[0], above = _layers[i];
        if (!_layers.length) document.body.classList.remove('layer-open');
        if (!(opts && opts.keepHistory) && !this._popping) {
          // Entries of a popup closed underneath another go when that one goes.
          if (above) above.extra = (above.extra || 0) + rec.levels.length + (rec.extra || 0);
          else if (history.state && history.state.mdLayer) this._rewind(rec.levels.length + (rec.extra || 0));
        }
        const o = rec.opener;
        if (!(opts && opts.keepFocus) && o && o.isConnected && o.focus) o.focus({ preventScroll: true });
      },
      // A sheet opened from a sheet: same popup, one step deeper. `back` puts
      // the sheet before it back on screen.
      deeper(from, to, close, back) {
        const rec = _layers.find(l => l.el === from);
        if (!rec) { this.open(to, close); return; }
        rec.el = to; rec.close = close; rec.back = back;
        this._push(rec);
      },
      shown(from, to) { const rec = _layers.find(l => l.el === from); if (rec) rec.el = to; },
      // Answer Back: undo every step above the entry we landed on.
      pop(level) {
        this._popping = true;
        let extra = 0;
        while (_layers.length) {
          const rec = _layers[_layers.length - 1], n = rec.levels.length;
          if (n && rec.levels[n - 1] <= level) break;
          if (n > 1 && rec.back) { rec.levels.pop(); try { rec.back(); } catch (e) { /* ignore */ } continue; }
          extra += rec.extra || 0;
          try { rec.close(); } catch (e) { /* ignore */ }
          if (_layers.includes(rec)) _layers.pop();
        }
        this._popping = false;
        if (extra) this._rewind(extra);
      },
      top() { return _layers[_layers.length - 1] || null; },
      _popping: false,
    },

    // Old numbers never sit at full strength under a new scope label. Call
    // stale(true) on every block that holds data when the scope changes, and
    // stale(false) as each block renders.
    stale(els, on) {
      (Array.isArray(els) ? els : [els]).forEach(e => {
        const el = typeof e === 'string' ? document.querySelector(e) : e;
        if (!el) return;
        el.classList.toggle('is-stale', !!on);
        if (on) el.setAttribute('aria-busy', 'true'); else el.removeAttribute('aria-busy');
      });
    },

    // "My deck": one pinned deck, kept on this device. Nothing changes anywhere
    // until a deck is pinned. Pages listen for md:mydeck.
    myDeck: {
      _k: 'mdMyDeck',
      get() { try { return JSON.parse(localStorage.getItem(this._k)) || null; } catch (e) { return null; } },
      is(name) { const d = this.get(); return !!(d && d.archetype === name); },
      set(archetype, displayName) {
        try {
          if (archetype) localStorage.setItem(this._k, JSON.stringify({ archetype, name: displayName || archetype }));
          else localStorage.removeItem(this._k);
        } catch (e) { /* private mode: the pin just does not stick */ }
        document.dispatchEvent(new CustomEvent('md:mydeck'));
      },
    },

    // One match, one row, the same on the matches page, the players page and
    // the matchup sheet. The winner is named, not "player 1".
    // opts.left: the seat (1 or 2) to print on the left, so the deck you are
    // reading about never changes sides.
    matchRow(m, opts) {
      opts = opts || {};
      if (opts.left === 2) {
        m = Object.assign({}, m, {
          player1_id: m.player2_id, player1_name: m.player2_name, deck1: m.deck2, deck1_name: m.deck2_name,
          player2_id: m.player1_id, player2_name: m.player1_name, deck2: m.deck1, deck2_name: m.deck1_name,
          result: m.result === 'win' ? 'loss' : m.result === 'loss' ? 'win' : m.result,
        });
      }
      const r = m.result, none = r !== 'win' && r !== 'loss' && r !== 'tie';
      // opts.names: {deck key: full family name} for the decks the caller knows.
      const full = deck => (opts.names && opts.names[deck]) || deck;
      const side = (id, name, deck, won, shown) =>
        '<span class="mrow-side' + (won ? ' is-winner' : '') + '">' +
          (id ? '<a class="mrow-player" href="/players/' + id + '">' + escapeHtml(name || '—') + '</a>'
              : '<span class="mrow-player">' + escapeHtml(name || '—') + '</span>') +
          '<span class="mrow-deck">' + (this.isUnknown(deck) ? (opts.hideMissing ? '' : 'List not published')
              : (opts.plainDecks ? escapeHtml(shown || full(deck)) : '<a href="/decks/' + encodeURIComponent(deck) + '">' + escapeHtml(shown || full(deck)) + '</a>')) + '</span></span>';
      const mid = none ? '<span class="mrow-res mrow-res--none">No result</span>'
        : r === 'tie' ? '<span class="mrow-res mrow-res--tie">Tie</span>'
        : '<span class="mrow-res mrow-res--' + (r === 'win' ? 'left' : 'right') + '" aria-label="' + (r === 'win' ? 'Left' : 'Right') + ' player won">' + (r === 'win' ? '◀ Win' : 'Win ▶') + '</span>';
      return '<li class="mrow">' + side(m.player1_id, m.player1_name, m.deck1, r === 'win', m.deck1_name) + mid +
        side(m.player2_id, m.player2_name, m.deck2, r === 'loss', m.deck2_name) +
        '<span class="mrow-meta">R' + (m.round_number || '?') + (opts.event === false ? '' : ' · ' + escapeHtml(this.shortEvent(m.tournament_name))) + '</span></li>';
    },
    // In Versions mode the plain list of a family shares the family's name.
    // Say which one the row is, or its share seems to contradict its page.
    plainTag(r, rows) {
      if (!r || (r.variant_count || 0) > 1) return '';
      const start = r.archetype + ' ';
      return (rows || []).some(o => o.archetype.indexOf(start) === 0) ? ', no partner' : '';
    },
    // Expected meetings: a deck you will hardly see never reads as "~0.0".
    faces(n) { return Number(n) < 0.05 ? 'under 0.1' : '~' + Number(n).toFixed(1); },
    shortEvent(n) { return String(n || '').replace(/^(Regional|International|World) Championship\s+/, (m, k) => k === 'Regional' ? '' : k === 'World' ? 'Worlds ' : 'Internationals '); },
  };

  // ---------- Matchup sheet ----------
  // Tap any matchup row: the record, the real matches behind it, the cards
  // that move it (deck page), and the way to the opponent's page.
  MetaScope.pairSheet = {
    _ensure() {
      let el = document.getElementById('pair-sheet');
      if (el) return el;
      if (!document.getElementById('sheet-backdrop')) {
        const bd = document.createElement('div');
        bd.id = 'sheet-backdrop'; bd.className = 'sheet-backdrop'; bd.hidden = true;
        document.body.appendChild(bd);
      }
      el = document.createElement('div');
      el.id = 'pair-sheet'; el.className = 'sheet pair-sheet'; el.hidden = true;
      el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', 'pair-title');
      el.innerHTML = '<div class="sheet-head"><h3 class="sheet-title" id="pair-title" tabindex="-1"></h3>' +
        '<button type="button" class="sheet-close" aria-label="Close">×</button></div>' +
        '<div class="sheet-body"><div id="pair-top"></div><div id="pair-actions" class="pair-actions"></div>' +
        '<h4 class="pair-h">Matches between them</h4><ul class="mrow-list" id="pair-matches"></ul><div id="pair-more"></div></div>';
      document.body.appendChild(el);
      return el;
    },
    // o: {deck, opponent, deckName, opponentName, rate, games, wins, losses, ties, faces, merge, cards(),
    //     mirror: the deck against itself, exact: one version whose name is also a family's}
    // "~0.6 of 9 rounds" from any page becomes a sentence that says what it counts.
    _facesLine(text) {
      const m = String(text || '').match(/^\s*(?:~|about )?(under )?([\d.]+)(?: rounds?)?(?: of (\d+))?/);
      if (!m) return '';
      return '<p class="pair-line">You meet it in ' + (m[1] ? 'under ' : 'about ') + m[2] + (m[3] ? ' of ' + m[3] : '') + ' rounds.</p>';
    },
    open(o, opener) {
      const el = this._ensure(), ui = MetaScope.ui;
      this._o = o; this._offset = 0; this._gen = (this._gen || 0) + 1;
      const a = o.deckName || o.deck, b = o.opponentName || o.opponent;
      el.querySelector('#pair-title').textContent = o.mirror ? a + ' mirror' : a + ' vs ' + b;
      const iv = ui.interval(o.rate, o.games), k = ui.bucket(o.rate);
      const word = k === 'favorable' ? 'wins' : k === 'unfavorable' ? 'loses' : 'is even in';
      const top = el.querySelector('#pair-top');
      if (o.mirror) {
        // Every mirror game is one win and one loss, so only ties say anything.
        top.innerHTML = '<p class="pair-line">' + (o.games ? '<strong>' + ui.num(o.games) + ' mirror ' + (o.games === 1 ? 'game' : 'games') + '</strong>' +
          (o.ties != null ? ' \u00b7 ' + ui.num(o.ties) + (o.ties === 1 ? ' tie' : ' ties') + ' (' + Math.round(o.ties * 100 / o.games) + '%)' : '') : 'No recorded mirror games yet.') + '</p>' +
          this._facesLine(o.faces);
      }
      else if (o.rate == null || !o.games) top.innerHTML = '<p class="pair-line">No recorded games yet.</p>';
      else {
        top.innerHTML = '<div class="pair-rate pair-rate--' + k + '"><strong>' + Number(o.rate).toFixed(1) + '%</strong>' +
          '<span>' + escapeHtml(a) + ' ' + word + ' this matchup</span></div>' +
          '<div class="pair-bar">' + MetaScope.signalRow({ name: '', cls: k, rateText: '', barPct: MetaScope.barPct(o.rate), rate: o.rate, games: o.games, meta: '' }) + '</div>' +
          '<p class="pair-line">' + ui.num(o.games) + ' games' +
            (o.wins != null ? ' · ' + ui.num(o.wins) + 'W ' + ui.num(o.losses) + 'L ' + ui.num(o.ties) + 'T' : '') +
            '</p>' + this._facesLine(o.faces) +
          (iv ? '<p class="pair-line pair-line--quiet">Likely between ' + iv.lo.toFixed(0) + '% and ' + iv.hi.toFixed(0) + '%' +
            (o.games < ui.THIN_GAMES ? '. Few games, so treat it as a hint.' : '.') + '</p>' : '');
      }
      if (o.meet) top.insertAdjacentHTML('beforeend', '<p class="pair-line pair-line--quiet">' + escapeHtml(o.meet) + '</p>');
      const act = el.querySelector('#pair-actions');
      act.innerHTML = (o.cards ? '<button type="button" class="btn btn-primary" data-pair-cards>' + (o.mirror ? 'Cards that win the mirror' : 'Cards that change it') + '</button>' : '') +
        (o.mirror ? '' : '<a class="btn btn-ghost" href="/decks/' + encodeURIComponent(o.opponent) + '">Open ' + escapeHtml(b) + '</a>');
      act.hidden = !act.innerHTML;
      const cb = act.querySelector('[data-pair-cards]');
      if (cb) cb.addEventListener('click', () => o.cards());
      el.querySelector('#pair-matches').innerHTML = '<li>' + ui.skeleton(4, 52) + '</li>';
      el.querySelector('#pair-more').innerHTML = '';
      MetaScope.sheet.open('pair-sheet', opener);
      this._load(true);
    },
    async _load(first) {
      const o = this._o, gen = this._gen, ui = MetaScope.ui;
      const list = document.getElementById('pair-matches'), more = document.getElementById('pair-more');
      const q = new URLSearchParams({ division: getDivision(), merge: o.merge || 'family', archetype: o.deck, opponent: o.opponent, paged: '1', limit: '25', offset: String(this._offset) });
      if (o.exact) q.set('opponent_exact', '1');
      try {
        const d = await api('/api/matches?' + q.toString(), { timeoutMs: 30000 });
        if (gen !== this._gen) return;
        // Older servers answer with a plain list: filter it here.
        const rows = Array.isArray(d) ? d.filter(m => (m.deck1 === o.deck && m.deck2 === o.opponent) || (m.deck1 === o.opponent && m.deck2 === o.deck)) : (d.rows || []);
        const total = Array.isArray(d) ? rows.length : d.total;
        const names = { [o.deck]: o.deckName, [o.opponent]: o.opponentName };
        const html = rows.map(m => ui.matchRow(m, { plainDecks: true, names, left: m.side || (m.deck1 === o.deck || m.deck2 !== o.deck ? 1 : 2) })).join('');
        if (first) list.innerHTML = html || '<li class="pair-line">No matches to list in this scope.</li>';
        else list.insertAdjacentHTML('beforeend', html);
        this._offset += rows.length;
        more.innerHTML = total > this._offset && rows.length
          ? '<p class="pair-line pair-line--quiet">Showing ' + ui.num(this._offset) + ' of ' + ui.num(total) + '</p><button type="button" class="btn btn-ghost" data-pair-more>Show 25 more</button>' : '';
        const b = more.querySelector('[data-pair-more]');
        if (b) b.addEventListener('click', () => { b.disabled = true; this._load(false); });
      } catch (e) {
        if (gen !== this._gen) return;
        if (first) ui.errorState(list, 'these matches', () => this._load(true));
        else ui.errorState(more, 'more matches', () => this._load(false));
      }
    },
  };
  window.addEventListener('popstate', () => {
    const level = (history.state && history.state.mdLayer) || 0, was = _histLevel;
    _histLevel = level;
    if (_layerIgnorePop) {
      const then = _layerIgnorePop;
      _layerIgnorePop = false;
      if (typeof then === 'function') { then(); return; }
      if (MetaScope.syncScopeUrl) MetaScope.syncScopeUrl();
      return;
    }
    // Forward onto a popup that is closed: step off it, so no press is empty.
    if (level > was) { MetaScope.ui.layer._rewind(level - was); return; }
    if (!_layers.length) return;
    MetaScope.ui.layer.pop(level);
    if (MetaScope.syncScopeUrl) MetaScope.syncScopeUrl();
  });
  document.addEventListener('keydown', e => {
    const top = _layers[_layers.length - 1];
    if (!top || e.key !== 'Tab') return;
    const items = Array.from(top.el.querySelectorAll(_FOCUSABLE)).filter(x => x.offsetParent !== null || x === document.activeElement);
    if (!items.length) return;
    const a = document.activeElement, first = items[0], last = items[items.length - 1];
    if (!top.el.contains(a)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && (a === first || a.classList.contains('sheet-title'))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && a === last) { e.preventDefault(); first.focus(); }
  });
  // A link inside a popup replaces the popup's history entry, so Back returns
  // to the page behind it in one step.
  document.addEventListener('click', e => {
    if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target.closest && e.target.closest('a[href]');
    const top = _layers[_layers.length - 1];
    if (!a || !top || !top.el.contains(a) || a.target || a.hasAttribute('download')) return;
    if (a.origin !== location.origin) return;
    e.preventDefault();
    // Drop the steps under this one first, so Back from the new page needs one press.
    const steps = _layers.reduce((n, l) => n + l.levels.length + (l.extra || 0), 0);
    MetaScope.ui.layer._rewind(steps - 1, () => location.replace(a.href));
  });
  document.addEventListener('click', e => {
    if (!e.target.closest || !e.target.closest('[data-scope-reset]')) return;
    const row = document.querySelector('#tm-options [data-tid="all"]');
    if (row) row.click();
  });

  // ---------- Sortable tables ----------
  function makeSortable(table, render) {
    if (!table) return;
    const ths = table.querySelectorAll('thead th[data-sort]');
    ths.forEach(th => {
      th.classList.add('sortable-th');
      if (th.dataset.numeric !== undefined) th.classList.add('numeric');
      th.addEventListener('click', e => {
        if (e.target && e.target.closest && e.target.closest('.info-tip')) return;
        const key = th.dataset.sort;
        const isNum = th.dataset.numeric !== undefined;
        // First tap shows the useful end: high to low for measures, A to Z for
        // names, and low to high where low is good (data-first="asc").
        const start = th.dataset.first || (isNum ? 'desc' : 'asc');
        let dir = start;
        if (th.classList.contains('sort-asc')) dir = 'desc';
        else if (th.classList.contains('sort-desc')) dir = 'asc';
        ths.forEach(o => { o.classList.remove('sort-asc', 'sort-desc'); o.removeAttribute('aria-sort'); });
        th.classList.add(dir === 'asc' ? 'sort-asc' : 'sort-desc');
        th.setAttribute('aria-sort', dir === 'asc' ? 'ascending' : 'descending');
        render(key, dir, isNum);
      });
      if (!th.hasAttribute('tabindex')) th.tabIndex = 0;
      th.addEventListener('keydown', e => {
        if (e.target !== th || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        th.click();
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

  // Two-line matchup row shared by the deck page, round sheet, card sheet and matrix list.
  // barPct is a 0-100 position on the bar; the fill grows from the centre tick.
  MetaScope.signalRow = function (o) {
    const pct = Math.max(0, Math.min(100, Number(o.barPct)));
    const left = Math.min(50, pct), width = Math.abs(pct - 50);
    const n = v => Number(v || 0).toLocaleString('en-US');
    const tag = o.href ? 'a' : 'div';
    const label = o.ariaLabel || (o.name + ', ' + o.rateText.replace(/<[^>]*>/g, ''));
    // Likely range over the bar end, when the caller passes rate and games.
    let range = '';
    const iv = o.rate != null && o.games ? MetaScope.ui.interval(o.rate, o.games) : null; // pass rate + games only in sheets
    if (iv) {
      const a = MetaScope.barPct(iv.lo), b = MetaScope.barPct(iv.hi);
      range = '<span class="signal-range" style="left:' + a.toFixed(1) + '%;width:' + Math.max(1, b - a).toFixed(1) + '%"></span>';
    }
    return '<' + tag + ' class="signal-row signal-row--' + o.cls + (o.thin ? ' signal-row--thin' : '') + (o.extraClass ? ' ' + o.extraClass : '') + '"' +
      (o.href ? ' href="' + o.href + '"' : '') + ' aria-label="' + escapeHtml(label) + '"' + (o.title ? ' title="' + escapeHtml(o.title) + '"' : '') + '>' +
      '<span class="signal-name"><span class="signal-name-text">' + escapeHtml(o.name) + '</span></span>' +
      '<span class="signal-rate">' + o.rateText + '</span>' +
      (o.href ? '<svg class="chev" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M7 4l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>' : '<span class="chev"></span>') +
      '<span class="signal-sub"><span class="signal-bar"><span class="signal-fill" style="left:' + left + '%;width:' + width + '%"></span><span class="signal-tick"></span>' + range + '</span>' +
      '<span class="signal-meta">' + escapeHtml(o.meta) + (o.thin ? ' \u00b7 thin' : '') + '</span></span></' + tag + '>';
  };
  // The bar runs from 20% to 80%, so a 63% and a 73% matchup no longer look the same.
  MetaScope.barPct = function (rate) { return Math.max(0, Math.min(100, (Number(rate) - 20) / 60 * 100)); };

  function cardImageAttrs(hint, initialUrl) {
    if (!hint || !hint.card_name) return '';
    return ' data-card-image="1"' +
      ' data-card-name="' + escapeHtml(hint.card_name) + '"' +
      (hint.card_set ? ' data-card-set="' + escapeHtml(hint.card_set) + '"' : '') +
      (hint.card_number ? ' data-card-number="' + escapeHtml(hint.card_number) + '"' : '') +
      (initialUrl ? ' data-initial-url="' + escapeHtml(initialUrl) + '"' : '');
  }

  function fadeInImages(container) {
    container.querySelectorAll(
      'img.arch-thumb, img.amm-target-thumb, img.player-picker-thumb'
    ).forEach(img => {
      const placeholderClass = img.classList.contains('amm-target-thumb')
        ? 'amm-thumb-ph'
        : (img.classList.contains('player-picker-thumb')
          ? 'player-picker-thumb-ph' : 'arch-thumb-ph');
      if (img.dataset.cardImage) {
        const hint = {
          card_name: img.dataset.cardName || '',
          card_set: img.dataset.cardSet || null,
          card_number: img.dataset.cardNumber || null,
        };
        img.classList.remove('loaded', placeholderClass, 'img-failed');
        loadCardImage(hint, img.dataset.initialUrl || null).then(result => {
          if (!img.isConnected) return;
          if (result.url) {
            img.onload = () => img.classList.add('loaded');
            img.onerror = () => img.classList.add('loaded', placeholderClass, 'img-failed');
            img.src = result.url;
          } else {
            img.classList.add('loaded', placeholderClass, 'img-failed');
          }
        });
        return;
      }
      if (img.complete && img.naturalWidth) {
        img.classList.add('loaded');
      } else if (img.complete) {
        img.classList.add('loaded', placeholderClass, 'img-failed');
      } else {
        img.onload  = () => img.classList.add('loaded');
        img.onerror = () => img.classList.add('loaded', placeholderClass, 'img-failed');
      }
    });
    container.querySelectorAll('.callout-art').forEach(el => {
      if (el.dataset.cardImage) {
        const hint = {
          card_name: el.dataset.cardName || '',
          card_set: el.dataset.cardSet || null,
          card_number: el.dataset.cardNumber || null,
        };
        loadCardImage(hint, el.dataset.initialUrl || null).then(result => {
          if (!el.isConnected) return;
          el.classList.remove('img-loading');
          if (result.url) el.style.backgroundImage = 'url(' + result.url + ')';
          el.classList.add('loaded');
        });
        return;
      }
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
    if (score > 70) return 'success';
    if (score >= 45) return '';
    return 'warn';
  }

  function countryFlag(code) {
    if (!code || typeof code !== 'string') return '';
    let c = code.toUpperCase();
    if (c === 'UK') c = 'GB';
    if (c.length !== 2 || !/^[A-Z]{2}$/.test(c)) return '';
    const A = 0x41;
    const base = 0x1F1E6;
    return String.fromCodePoint(base + (c.charCodeAt(0) - A), base + (c.charCodeAt(1) - A));
  }

  // ---------- Generic full-screen modal helper ----------
  function openModal(modalEl) {
    if (!modalEl) return;
    if (!modalEl.classList.contains('hidden')) return;
    const opener = document.activeElement;
    modalEl.classList.remove('hidden');
    document.body.classList.add('modal-open');
    MetaScope.ui.layer.open(modalEl, () => closeModal(modalEl, modalEl._escHandler), opener);
    const closeBtn = modalEl.querySelector('.modal-head [data-close], button[data-close]');
    if (closeBtn) closeBtn.focus({ preventScroll: true });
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
    MetaScope.ui.layer.closed(modalEl);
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
    const ui = MetaScope.ui;
    const fix = (v, d) => (v == null ? '—' : Number(v).toFixed(d));
    const variantBadge = (r.variant_count && r.variant_count > 1)
      ? '<span class="family-pill" title="Merged from ' + r.variant_count + ' versions">⊕ ' + r.variant_count + ' versions</span>'
      : '';
    const thumbHtml = r.card_hint
      ? '<img class="arch-thumb arch-thumb-ph" alt="" loading="lazy"' +
        cardImageAttrs(r.card_hint, r.card_image_url) + '>'
      : '<div class="arch-thumb arch-thumb-ph"></div>';
    const name = ui.deckName(r);
    const link = '<a class="archetype-link" href="/decks/' + encodeURIComponent(r.archetype) + '">' + escapeHtml(name) + '</a>';
    const mine = ui.myDeck.is(r.archetype) ? '<span class="my-deck-tag">My deck</span>' : '';
    return '<tr data-archetype="' + escapeHtml(r.archetype) + '">' +
      '<td><div class="arch-name-cell">' + thumbHtml + '<span title="' + escapeHtml(name) + '">' + link + ' ' + mine + variantBadge + categoryBadgeHtml(r.card_category || null) + '</span></div></td>' +
      '<td class="numeric">' + ui.num(r.player_count) + '</td>' +
      '<td class="numeric">' + fix(r.usage_share, 1) + '%</td>' +
      '<td class="numeric">' + fix(r.win_rate, 1) + '%</td>' +
      '<td class="numeric col-cut">' + (r.cut_index != null ? Number(r.cut_index).toFixed(2) + 'x ' : '') + bandChipHtml(r.cut_band) + '</td>' +
      '<td class="numeric">' + fix(r.avg_placing, 1) + '</td>' +
      '<td class="numeric col-day2">' + (r.day2_conversion == null ? '—' : Number(r.day2_conversion).toFixed(0) + '%') + '</td>' +
      '<td class="numeric">' + (r.consistency_score == null ? '—' : '<span class="badge ' + consistencyColor(r.consistency_score) + '">' +
        Number(r.consistency_score).toFixed(0) + '</span>') + '</td>' +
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

  // Last good view: the newest successful answers for the default scope, per
  // division, so a slow server never means an empty page. At most 3 scopes.
  const lastGood = {
    KEY: 'mdLastGood:v1',
    all() { try { return JSON.parse(localStorage.getItem(this.KEY)) || []; } catch (e) { return []; } },
    read(scope) { return this.all().find(x => x.scope === scope) || null; },
    put(scope, block, data) {
      const list = this.all();
      const entry = list.find(x => x.scope === scope) || { scope, blocks: {} };
      entry.blocks[block] = { at: Date.now(), data };
      let next = [entry].concat(list.filter(x => x !== entry)).slice(0, 3);
      // A full store drops the oldest scope first, then gives up quietly.
      while (next.length) {
        try { localStorage.setItem(this.KEY, JSON.stringify(next)); return; }
        catch (e) { next = next.slice(0, -1); }
      }
    },
    when(at) {
      const d = new Date(at);
      return d.getDate() + ' ' + d.toLocaleDateString('en-US', { month: 'short' }) + ', ' +
        d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    },
  };

  // The five blocks load, fail and retry on their own.
  const DASH_BLOCKS = {
    meta:   { path: '/api/meta', merge: true, timeout: 45000, what: 'the deck numbers', saved: true,
              hosts: ['#scatter-bar-list', '#meta-scatter', '#callout-stack', '#archetype-table tbody'] },
    cards:  { path: '/api/signal-cards', merge: true, timeout: 45000, what: 'the insights', saved: true,
              hosts: ['#insights-carousel'] },
    matrix: { path: '/api/matchup-matrix', merge: true, timeout: 45000, what: 'the matchups', saved: true,
              hosts: ['#matchup-matrix', '#mobile-matchup-list'] },
    conv:   { path: '/api/conversion', merge: true, timeout: 30000, what: 'the Day 2 conversion', saved: true,
              hosts: ['#conversion-grid'] },
    amm:    { path: '/api/anti-meta', merge: false, timeout: 30000, what: 'the Clefairy numbers',
              hosts: ['#amm-stats'] },
  };

  MetaScope.dashboard = {
    state: {
      stats: [], sortKey: 'player_count', sortDir: 'desc', sortNumeric: true,
      mode: 'family',                  // dashboard-wide default
      modalMode: 'family',             // archetype modal mode
      modalSortKey: 'player_count', modalSortDir: 'desc', modalSortNumeric: true,
      modalSearch: '',
      chartMode: 'family',             // chart modal mode
      chartHighlight: '',
      chartAll: false,                 // false = decks with 100+ games only
      chartColor: false,               // colour dots by consistency score
      convModalMode: 'family',         // conversion modal mode (may differ from main mode)
      convModalData: null,             // loaded conversion rows for the modal's current mode
    },
    async init() {
      const phone = window.matchMedia('(max-width: 640px)').matches;
      ['amm-details', 'archetype-details', 'callouts-details'].forEach(id => {
        const d = document.getElementById(id);
        if (d) d.open = !phone;
      });
      this._placeFieldCard();
      this._wireControls();
      // Paint the saved view before the first request, so a slow server still
      // shows numbers, clearly marked with the time they were saved.
      this._paintSaved();
      await initDivisionTabs(() => this.load());
      initDaySelect(() => this.load());
      await this.load();
    },
    // The field card follows the insights on phones and conversion elsewhere.
    _placeFieldCard() {
      const card = document.querySelector('.dash-row-3');
      const matrix = document.getElementById('matchup-matrix-section');
      const conv = document.getElementById('conversion-card');
      if (!card || !matrix || !conv) return;
      const phone = window.matchMedia('(max-width: 640px)');
      const place = () => { if (phone.matches) matrix.before(card); else conv.after(card); };
      phone.addEventListener('change', place);
      place();
    },
    _wireControls() {
      const table = document.getElementById('archetype-table');
      makeSortable(table, (key, dir, numeric) => {
        this.state.sortKey = key; this.state.sortDir = dir; this.state.sortNumeric = numeric;
        this.renderTable();
      });
      document.querySelectorAll('#archetype-table thead th').forEach(th => {
        if (th.dataset.sort === 'player_count') th.classList.add('sort-desc');
      });
      const on = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener('click', fn); };
      on('open-meta-chart-btn', () => this.openChartModal());
      on('open-archetype-modal-btn', () => this.openArchetypeModal());
      on('open-conversion-modal-btn', () => this.openConversionModal());
      ['scatter-all-btn', 'chart-all-btn'].forEach(id => on(id, () => {
        this.state.chartAll = !this.state.chartAll; this._redrawCharts();
      }));
      ['scatter-color-btn', 'chart-color-btn'].forEach(id => on(id, () => {
        this.state.chartColor = !this.state.chartColor; this._redrawCharts();
      }));
      const convSearch = document.getElementById('conversion-modal-search');
      if (convSearch) convSearch.addEventListener('input', () => this._filterConversionModalTable(convSearch.value));
      // Unpublished event names can arrive after the deck numbers.
      document.addEventListener('md:coverage', () => setTimeout(() => {
        this._renderUnknownNote();
        this._saveMeasured();
      }, 0));
      document.addEventListener('md:mydeck', () => {
        if (!this.state.stats.length) return;
        this.renderTable(); this.renderBarList(); this._redrawCharts();
      });
    },
    _redrawCharts() {
      this._drawScatter();
      const modal = document.getElementById('meta-chart-modal');
      if (modal && !modal.classList.contains('hidden')) this.renderChartModal();
    },

    // ── Scope and last good view ────────────────────────────────────────
    _isDefaultScope() {
      let t = null;
      try { t = new URL(window.location.href).searchParams.get('t'); } catch (e) { /* ignore */ }
      if (getDay() !== 'all') return false;
      if (t === 'all') return true;
      if (t) return false;
      return !MetaScope.state.tournamentIds.size && !MetaScope.state.last6w;
    },
    _scopeKey() {
      const st = MetaScope.state;
      const t = st.last6w ? 'last6w' : Array.from(st.tournamentIds).join(',');
      return getDivision() + '|' + t + '|' + getDay();
    },
    _has: {},        // block -> scope of the data on screen
    _sig: {},        // block -> fingerprint of the data on screen
    _savedAt: {},    // block -> time, while the block still shows saved data
    _failed: {},
    _paintSaved() {
      if (!this._isDefaultScope()) return;
      const div = getDivision();
      const snap = lastGood.read(div);
      if (!snap) return;
      const scope = div + '||all';
      const field = snap.blocks.field && snap.blocks.field.data;
      if (field) {
        MetaScope.state.unpublished = field.unpublished || [];
        const line = document.querySelector('.hero [data-measured]');
        if (line) line.textContent = field.text;
      }
      // Meta first: the cards take their deck names from it.
      Object.keys(DASH_BLOCKS).forEach(key => {
        const rec = snap.blocks[key];
        if (!rec || !DASH_BLOCKS[key].saved) return;
        try {
          this._render(key, rec.data);
          this._has[key] = scope;
          this._sig[key] = 'all' + JSON.stringify(rec.data);
          this._savedAt[key] = rec.at;
        } catch (e) { console.warn('[MetaDetective] saved view skipped', key, e); }
      });
      this._savedLine();
    },
    _saveMeasured() {
      if (!this._isDefaultScope()) return;
      const line = document.querySelector('.hero [data-measured]');
      if (!line || !line.textContent) return;
      lastGood.put(getDivision(), 'field', { text: line.textContent, unpublished: MetaScope.state.unpublished || [] });
    },
    _savedLine() {
      const el = document.getElementById('saved-line');
      if (!el) return;
      const times = Object.values(this._savedAt);
      if (!times.length) { el.hidden = true; el.textContent = ''; return; }
      const when = lastGood.when(Math.min.apply(null, times));
      const failed = Object.keys(this._savedAt).filter(k => this._failed[k]);
      el.hidden = false;
      el.classList.toggle('is-failed', !!failed.length);
      if (!failed.length) {
        el.textContent = 'Showing numbers saved ' + when + '. Checking for newer ones.';
        return;
      }
      el.innerHTML = '<span>Could not check for newer numbers. Showing numbers saved ' + escapeHtml(when) + '.</span>' +
        '<button type="button" class="btn btn-ghost">Try again</button>';
      el.querySelector('button').addEventListener('click', () => {
        failed.forEach(k => { this._failed[k] = false; this._loadBlock(k, this._loadGen, this._loadCtrl.signal); });
        this._savedLine();
      });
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
      const scope = this._scopeKey();
      const keys = Object.keys(DASH_BLOCKS);

      // Show progress bar immediately so the user sees instant feedback.
      this._barStart();

      // Same scope: keep what is on screen. New scope: dim live numbers until
      // the new ones land; saved numbers from another scope are cleared.
      this._failed = {};
      keys.forEach(key => {
        if (this._has[key] === scope) return;
        if (this._has[key] && !this._savedAt[key]) this._stale(key, true);
        else this._skeleton(key);
        delete this._savedAt[key];
      });
      this._savedLine();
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

      const pending = new Set(keys);
      const all = keys.map(key => this._loadBlock(key, gen, signal).then(() => {
        if (gen !== self._loadGen) return;
        pending.delete(key);
        self._barAdv(30 + Math.round(((keys.length - pending.size) / keys.length) * 65), 350);
      }));

      // After 8 s, say the server is still working on the blocks with nothing to show.
      const slowTimer = setTimeout(() => {
        if (gen !== self._loadGen) return;
        pending.forEach(key => {
          const host = document.querySelector(DASH_BLOCKS[key].hosts[0]);
          const box = host && host.querySelector('.skel-list, .insight-slide--skeleton');
          if (!box) return;
          const note = document.createElement(host.tagName === 'UL' ? 'li' : 'p');
          note.className = 'slow-note';
          note.textContent = 'Still loading. The first look at a scope can take 30 seconds.';
          host.prepend(note);
        });
      }, 8000);

      // After 18 s, start the auto-reconnect loop, which polls /api/healthz and
      // re-runs load() as soon as the server responds.
      const watchdog = setTimeout(() => {
        if (gen !== self._loadGen) return;
        if (pending.has('meta') || pending.has('cards') || pending.has('matrix')) {
          self._startReconnect(() => self.load(), 'Server is busy computing — retrying automatically…');
        }
      }, 18000);

      await Promise.allSettled(all);
      clearTimeout(slowTimer);
      clearTimeout(watchdog);
      if (gen === self._loadGen) {
        this._stopReconnect();
        this._barDone();
      }
    },
    _loadBlock(key, gen, signal) {
      const b = DASH_BLOCKS[key];
      const div = getDivision();
      const scope = this._scopeKey();
      const save = this._isDefaultScope();
      const url = b.path + '?division=' + div + (b.merge ? '&merge=' + this.state.mode : '');
      return api(url, { timeoutMs: b.timeout, signal }).then(data => {
        if (gen !== this._loadGen) return;
        const sig = getDay() + JSON.stringify(data);
        const unchanged = this._has[key] === scope && this._sig[key] === sig;
        this._failed[key] = false;
        delete this._savedAt[key];
        this._stale(key, false);
        if (!unchanged) this._render(key, data);
        this._has[key] = scope;
        this._sig[key] = sig;
        if (save && b.saved && data != null) lastGood.put(div, key, data);
        this._savedLine();
      }).catch(e => {
        if (gen !== this._loadGen || signal.aborted) return;
        console.warn('[MetaDetective] dashboard block failed', key, e && e.message);
        this._stale(key, false);
        this._failed[key] = true;
        // Saved numbers beat an empty box: keep them and say so.
        if (this._has[key] === scope && this._savedAt[key]) { this._savedLine(); return; }
        delete this._has[key];
        delete this._savedAt[key];
        this._error(key);
        this._savedLine();
      });
    },
    _retryBlock(key) {
      this._failed[key] = false;
      this._skeleton(key);
      this._loadBlock(key, this._loadGen, this._loadCtrl.signal);
    },
    _stale(key, on) {
      const ui = MetaScope.ui;
      if (key === 'meta') ui.stale(['.dash-row-3', '#archetype-summary-card .table-wrap'], on);
      else ui.stale(DASH_BLOCKS[key].hosts, on);
    },
    // The popularity card and the summary table share one state box each.
    _cardState(state) {
      const card = document.querySelector('.dash-row-3');
      const sum = document.getElementById('archetype-summary-card');
      [card, sum].forEach(el => { if (el) el.classList.toggle('is-state', !!state); });
    },
    _skeleton(key) {
      const ui = MetaScope.ui;
      const set = (sel, html) => { const el = document.querySelector(sel); if (el) { el.classList.remove('is-stale'); el.removeAttribute('aria-busy'); el.innerHTML = html; } };
      if (key === 'meta') {
        this._pageNote(false);
        this._cardState(false);
        this.state.stats = [];
        set('#scatter-bar-list', Array.from({ length: 8 }, () => '<li class="skel-row" aria-hidden="true"></li>').join(''));
        const chart = document.getElementById('meta-scatter');
        if (chart) { if (window.Plotly) window.Plotly.purge(chart); chart.innerHTML = ui.skeleton(6, 56); }
        set('#callout-stack', ui.skeleton(3, 96));
        set('#field-note', '');
        set('#archetype-table tbody', '<tr><td colspan="8" class="muted">Loading…</td></tr>');
      } else if (key === 'cards') {
        const host = document.getElementById('insights-carousel');
        if (host) host.style.transform = '';
        set('#insights-carousel', '<div class="insight-slide insight-slide--skeleton"></div>'.repeat(3));
        set('#insights-dots', '');
      } else if (key === 'matrix') {
        set('#matchup-matrix', ui.skeleton(6, 44));
        set('#mobile-matchup-list', ui.skeleton(12, 44));
      } else if (key === 'conv') {
        set('#conversion-grid', ui.skeleton(4, 44));
      } else if (key === 'amm') {
        set('#amm-stats', ui.skeleton(3, 32));
      }
    },
    _error(key) {
      const ui = MetaScope.ui, b = DASH_BLOCKS[key];
      const retry = () => this._retryBlock(key);
      if (key === 'meta') {
        this._cardState(true);
        this.state.stats = [];
        ui.errorState(document.getElementById('field-state'), b.what, retry);
        ui.errorState(document.getElementById('summary-state'), b.what, retry);
        return;
      }
      if (key === 'cards') {
        const dots = document.getElementById('insights-dots');
        if (dots) dots.innerHTML = '';
      }
      b.hosts.forEach(sel => ui.errorState(document.querySelector(sel), b.what, retry));
    },
    _render(key, data) {
      if (key === 'meta') {
        this.state.stats = data || [];
        this.state.chartStats = null;
        this._renderMeta();
      } else if (key === 'cards') {
        const card = document.querySelector('.insights-carousel-card');
        if (!data || data.signal_cards == null) { if (card) card.hidden = true; return; }
        if (card) card.hidden = false;
        this.renderInsightsCarousel(data.signal_cards.map(c => ({
          type: 'sig' + c.rule, label: c.label, stat: c.value_text, main: c.main_text, unit: c.unit_text,
          archetype: c.archetype, support: c.support, card_hint: c.card_hint, card_image_url: c.card_image_url,
        })), data.day);
      } else if (key === 'matrix') {
        this.state.matrix = data;
        this.renderMobileMatchupList();
        if (window.MetaScopeCharts) MetaScopeCharts.matrix('matchup-matrix', this.state.matrix);
      } else if (key === 'conv') {
        this.state.conversion = data || [];
        this.renderConversionGrid();
      } else if (key === 'amm') {
        this.renderAntiMeta(data);
      }
    },
    // An event with results and no lists: say so, never show empty rankings.
    _noLists() {
      const { known, unknown } = MetaScope.ui.splitKnown(this.state.stats);
      return !known.length && !!(unknown && unknown.player_count);
    },
    // With no lists at all, one note under the title stands for every block.
    _pageNote(on) {
      const page = document.querySelector('.hero');
      if (!page) return;
      let note = document.getElementById('no-lists');
      if (on && !note) {
        note = document.createElement('div');
        note.id = 'no-lists';
        note.className = 'card';
        page.after(note);
      }
      if (note) {
        note.hidden = !on;
        note.innerHTML = on ? MetaScope.ui.unpublishedState('Deck numbers appear here once lists are published.') : '';
      }
      page.parentElement.classList.toggle('has-no-lists', !!on);
    },
    _renderMeta() {
      const none = this._noLists();
      this._pageNote(none);
      this._cardState(none);
      if (none) {
        const ui = MetaScope.ui;
        const f = document.getElementById('field-state'), t = document.getElementById('summary-state');
        if (f) f.innerHTML = ui.unpublishedState('Deck shares and win rates appear here once lists are published.');
        if (t) t.innerHTML = ui.unpublishedState('The deck table appears once lists are published.');
        // Cards that answered first could not know why they were empty.
        const host = document.getElementById('insights-carousel');
        if (host && !host.querySelector('.insight-slide[data-archetype], .insight-slide--skeleton, .state-card--error')) {
          host.innerHTML = ui.unpublishedState('Insights appear once lists are published.');
        }
      }
      this.renderTable();
      this.renderBarList();
      this.renderScatterAndCallouts();
      this._nameCards();
      this._renderUnknownNote();
    },
    _renderUnknownNote() {
      const host = document.getElementById('field-note');
      if (!host) return;
      const { unknown } = MetaScope.ui.splitKnown(this.state.stats);
      host.innerHTML = MetaScope.ui.unknownNote(unknown);
    },
    _displayName(archetype) {
      const row = (this.state.stats || []).find(r => r.archetype === archetype);
      return row ? MetaScope.ui.deckName(row) : archetype;
    },
    _nameCards() {
      document.querySelectorAll('.insight-slide[data-archetype]').forEach(slide => {
        const name = this._displayName(slide.dataset.archetype);
        slide.querySelectorAll('.ic-arch, .ic-arch-back').forEach(el => { el.textContent = name; });
      });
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
      const preview = document.getElementById('amm-preview');
      if (preview) preview.textContent = '';
      if (!data || data.total_players === 0) {
        el.innerHTML = '<div class="amm-no-data">No player data available for the current filter.</div>';
        return;
      }
      if (this._noLists()) {
        el.innerHTML = MetaScope.ui.unpublishedState('Clefairy advice needs published lists.');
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

      const players = c => '<span class="amm-pct-sub">' + MetaScope.ui.num(c) +
        '<span class="amm-pct-label">' + (c === 1 ? ' player' : ' players') + '</span></span>';

      // Target deck rows — flex: name auto-sizes left, stats pushed right
      const targetRows = targets.map((t, i) => {
        const thumbHtml = t.card_hint
          ? '<img class="amm-target-thumb amm-thumb-ph" alt="" loading="lazy"' +
            cardImageAttrs(t.card_hint, t.card_image_url) + '>'
          : '<div class="amm-target-thumb amm-thumb-ph"></div>';

        const d1Cell =
          '<div class="amm-col-cell">' +
            '<span class="amm-pct-main">' + t.pct.toFixed(1) + '%</span>' +
            players(t.player_count) +
          '</div>';

        const d2Cell = hasDay2
          ? '<div class="amm-col-cell">' +
              '<span class="amm-pct-main">' + t.day2_pct.toFixed(1) + '%</span>' +
              players(t.day2_count) +
            '</div>'
          : '';

        const tcCell = hasBracket
          ? '<div class="amm-col-cell">' +
              '<span class="amm-pct-main">' + t.topcut_pct.toFixed(1) + '%</span>' +
              players(t.topcut_count) +
            '</div>'
          : '';

        return (
          '<div class="amm-target-row' + (i % 2 === 0 ? ' amm-row-even' : '') + '">' +
            '<div class="amm-row-id">' +
              thumbHtml +
              '<div class="amm-target-name">' + escapeHtml(t.display_name || t.family) + '</div>' +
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
          '<div class="amm-prize-label">Chance to prize your Lillie\'s Clefairy ex, the <em class="amm-prize-em">pink ice cream swirl</em></div>' +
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

      if (preview) preview.textContent = 'Advice: ' + recLabel;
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
      fadeInImages(el);
    },

    _drawScatter() {
      if (!window.MetaScopeCharts || !MetaScopeCharts.scatter || !this.state.stats.length || this._noLists()) return;
      const pin = MetaScope.ui.myDeck.get();
      MetaScopeCharts.scatter('meta-scatter', this.state.stats, {
        fullscreen: false, labelTopN: 8, showAll: this.state.chartAll, colorBy: this.state.chartColor,
        pinned: pin && pin.archetype,
        onRender: info => this._chartControls('scatter', info),
      });
    },
    _chartControls(prefix, info) {
      const all = document.getElementById(prefix + '-all-btn');
      if (all) {
        all.textContent = this.state.chartAll ? 'Show 100+ games only' : 'Show all with 10+ games';
        all.setAttribute('aria-pressed', String(this.state.chartAll));
      }
      const col = document.getElementById(prefix + '-color-btn');
      if (col) col.setAttribute('aria-pressed', String(this.state.chartColor));
      const legend = document.getElementById(prefix + '-legend');
      if (legend) legend.hidden = !this.state.chartColor;
    },
    renderScatterAndCallouts() {
      const ui = MetaScope.ui;
      // Scatter on the left.
      this._drawScatter();
      // Callouts on the right — sleeper / overplayed / sweet-spot.
      const host = document.getElementById('callout-stack');
      if (!host) return;
      const preview = document.getElementById('callouts-preview');
      if (preview) preview.textContent = '';
      const { known } = ui.splitKnown(this.state.stats);
      if (!known.length) {
        host.innerHTML = '<div class="muted callout-none">No deck data yet.</div>';
        return;
      }
      // A recommendation needs 30+ players and 100+ games behind it.
      const eligible = known.filter(s => (s.player_count || 0) >= ui.FEW_PLAYERS && (s.games || 0) >= ui.MIN_PICK_GAMES);
      if (!eligible.length) {
        host.innerHTML = '<div class="muted callout-none">No deck has 30 players and 100 games yet, so there is nothing to highlight.</div>';
        return;
      }
      const sortedUsage = eligible.slice().sort((a, b) => a.usage_share - b.usage_share);
      const medianUsage = sortedUsage[Math.floor(sortedUsage.length / 2)].usage_share;
      const totalGames = eligible.reduce((s, x) => s + (x.games || 0), 0);
      const meanWR = totalGames
        ? eligible.reduce((s, x) => s + (x.win_rate * (x.games || 0)), 0) / totalGames
        : 50;

      const lowUsage = eligible.filter(s => s.usage_share < Math.min(medianUsage, 5)); // a tenth of the room is not a sleeper
      const highUsage = eligible.filter(s => s.usage_share >= medianUsage);

      // Sleeper and Sweet Spot judge a deck against this field where the server
      // has that rate (60%+ of the field covered), else on its plain win rate.
      const inField = s => s.field_rate != null && (s.field_coverage == null || s.field_coverage >= 60);
      const pick = (pool, score) => {
        const fielded = pool.filter(inField);
        const use = fielded.length ? fielded : pool;
        const rate = s => (fielded.length ? s.field_rate : s.win_rate);
        const best = use.filter(s => rate(s) >= 50).sort((a, b) => score(b, rate(b)) - score(a, rate(a)))[0];
        return best ? { a: best, rate: rate(best), vsField: !!fielded.length } : null;
      };
      const sleeper = pick(lowUsage, (s, r) => r);
      const sweetSpot = pick(highUsage, (s, r) => r * s.usage_share);

      // Overplayed is judged on the same rate as the other two, and only a deck
      // that is in fact below the bar is named, so no deck is called twice.
      const fielded = highUsage.filter(inField);
      const bar = fielded.length ? 50 : meanWR;
      const overRate = s => (fielded.length ? s.field_rate : s.win_rate);
      const over = (fielded.length ? fielded : highUsage)
        .filter(s => overRate(s) < bar && !(sweetSpot && sweetSpot.a === s))
        .sort((a, b) => (b.usage_share * (bar - overRate(b))) - (a.usage_share * (bar - overRate(a))))[0];
      const overplayed = over ? { a: over, rate: overRate(over), vsField: !!fielded.length } : null;

      const cards = [
        { tag: 'Sleeper',     emoji: '🌱', tone: 'success', pick: sleeper,
          tagline: 'Low usage, strong results. An under-the-radar pick.' },
        { tag: 'Overplayed',  emoji: '⚠',  tone: 'warn',    pick: overplayed,
          tagline: 'Popular but underdelivering. Easy to over-prepare for it.' },
        { tag: 'Sweet Spot',  emoji: '🏆', tone: 'primary', pick: sweetSpot,
          tagline: 'Heavy usage and winning. The meta benchmark.' },
      ];
      host.innerHTML = cards.map(c => {
        if (!c.pick) {
          return '<div class="callout-card tone-' + c.tone + ' empty">' +
            '<div class="callout-tag">' + escapeHtml(c.emoji) + ' ' + escapeHtml(c.tag) + '</div>' +
            '<div class="callout-empty muted">No deck qualifies yet.</div>' +
            '</div>';
        }
        const a = c.pick.a;
        const artHtml = a.card_hint
          ? '<div class="callout-art img-loading" ' + cardImageAttrs(a.card_hint, a.card_image_url) +
            (a.card_image_url ? ' style="background-image:url(' + escapeHtml(a.card_image_url) + ')"' : '') +
            '></div>'
          : '';
        return '<a class="callout-card tone-' + c.tone + (a.card_hint ? ' has-art' : '') +
          '" href="/decks/' + encodeURIComponent(a.archetype) + '">' +
          artHtml +
          '<div class="callout-tag">' + escapeHtml(c.emoji) + ' ' + escapeHtml(c.tag) + '</div>' +
          '<div class="callout-name">' + escapeHtml(ui.deckName(a)) + '</div>' +
          '<div class="callout-stats">' +
            '<span class="cs-pair"><span class="cs-num">' + c.pick.rate.toFixed(1) + '%</span> ' +
              '<span class="cs-lbl">' + (c.pick.vsField ? 'weighted by what you will face' : 'win rate') + '</span></span>' +
            (c.pick.vsField ? '<span class="cs-pair"><span class="cs-num">' + a.win_rate.toFixed(1) + '%</span> <span class="cs-lbl">raw</span></span>' : '') +
            '<span class="cs-pair"><span class="cs-num">' + a.usage_share.toFixed(1) + '%</span> <span class="cs-lbl">share</span></span>' +
          '</div>' +
          '<div class="callout-sample">' + ui.num(a.player_count) + ' players · ' + ui.num(a.games) + ' games</div>' +
          '<div class="callout-tagline">' + escapeHtml(c.tagline) + '</div>' +
          '</a>';
      }).join('');
      if (preview) preview.textContent = [...new Set(cards.filter(c => c.pick).map(c => ui.deckName(c.pick.a)))].join(', ');
      fadeInImages(host);
    },
    renderMobileMatchupList() {
      const host = document.getElementById('mobile-matchup-list');
      if (!host) return;
      const m = this.state.matrix, ui = MetaScope.ui;
      ui.stale(host, false);
      if (m && !(m.archetypes || []).length && (MetaScope.state.unpublished || []).length) {
        host.innerHTML = ui.unpublishedState('Matchups appear here once lists are published.');
        return;
      }
      if (!m || !(m.archetypes || []).length || m.archetypes.every(a => a.opp_share == null)) { host.innerHTML = ''; return; }
      const pin = ui.myDeck.get();
      const known = m.archetypes.map((a, i) => i).filter(i => !ui.isUnknown(m.archetypes[i].name));
      // Same rule as the grid: a deck with no 20 game matchup is left out, and counted.
      const order = known.filter(i => known.some(j => j !== i && ((m.matrix[i][j] || {}).games || 0) >= 20));
      const hidden = known.length - order.length;
      const at = pin ? order.findIndex(i => m.archetypes[i].name === pin.archetype) : -1;
      if (at > 0) order.unshift(order.splice(at, 1)[0]);
      // Which decks are open, sorted how: kept while the page lives.
      const seen = this._mmView || (this._mmView = {});
      const view = name => seen[name] || (seen[name] = { sort: 'faced', all: false, open: !!pin && pin.archetype === name });
      host.innerHTML = order.map((i, at) => {
        const a = m.archetypes[i], v = view(a.name), mine = !!pin && pin.archetype === a.name;
        const img = a.card_hint || a.card_image_url
          ? '<img class="arch-thumb arch-thumb-ph md-art" alt="" loading="lazy"' +
            cardImageAttrs(a.card_hint || { card_name: a.name }, a.card_image_url) + '>'
          : '<span class="arch-thumb arch-thumb-ph md-art"></span>';
        // Best and worst among opponents with enough games to mean something.
        const rated = known.filter(j => j !== i).map(j => ({ o: m.archetypes[j], c: m.matrix[i][j] }))
          .filter(r => r.c && r.c.games >= ui.FEW_GAMES && r.c.win_rate != null)
          .sort((x, y) => y.c.win_rate - x.c.win_rate);
        const part = (r, cls, word) => '<span class="' + cls + '">' + word + ' <b>' +
          escapeHtml(r.o.display_name || r.o.name) + '</b> <em>' + r.c.win_rate.toFixed(0) + '%</em></span>';
        const top = rated[0], low = rated[rated.length - 1];
        const bw = (top && Math.round(top.c.win_rate) > 50 ? part(top, 'is-win', 'beats') : '') +
          (low && Math.round(low.c.win_rate) < 50 ? part(low, 'is-loss', 'loses to') : '');
        const stat = (a.opp_share != null ? a.opp_share.toFixed(1) + '% of the field' : '') +
          (a.win_rate != null ? ' \u00b7 ' + a.win_rate.toFixed(1) + '% win rate' : '');
        return '<details class="matrix-deck' + (at < 8 ? '' : ' matrix-deck--more') + '" data-i="' + i + '"' + (v.open ? ' open' : '') + '><summary>' + img +
          '<span class="md-text"><span class="md-name">' + escapeHtml(a.display_name || a.name) + '</span>' +
          '<span class="md-bw">' + (bw || (rated.length ? 'Close to even all round' : 'Too few games to call')) + '</span></span>' +
          (mine ? '<span class="my-deck-tag">My deck</span>' : '') + '</summary>' +
          '<div class="matrix-deck-body"><p class="md-caption md-stat">' + stat + '</p>' + this._mmBody(i) + '</div></details>';
      }).join('') + (order.length > 8 ? '<button type="button" class="btn btn-ghost md-more" data-mmore aria-expanded="' +
        host.classList.contains('is-all') + '">' + (host.classList.contains('is-all') ? 'Show first 8' : 'Show all ' + order.length + ' decks') +
        '</button>' : '') + (hidden ? '<p class="muted mx-hidden-note">' + hidden + (hidden === 1 ? ' deck is' : ' decks are') +
        ' hidden: no matchup with 20 games yet.</p>' : '');
      fadeInImages(host);
      host.querySelectorAll('details.matrix-deck').forEach(d => {
        d.addEventListener('toggle', () => { view(m.archetypes[+d.dataset.i].name).open = d.open; });
      });
      host.onclick = e => {
        const more = e.target.closest('[data-mmore]');
        if (more) {
          const on = host.classList.toggle('is-all');
          more.textContent = on ? 'Show first 8' : 'Show all ' + order.length + ' decks';
          more.setAttribute('aria-expanded', String(on));
          return;
        }
        const d = e.target.closest('details.matrix-deck');
        if (!d) return;
        const i = +d.dataset.i, v = view(this.state.matrix.archetypes[i].name);
        const sort = e.target.closest('[data-msort]');
        const all = e.target.closest('[data-mall]');
        if (sort || all) {
          if (sort) v.sort = sort.dataset.msort; else v.all = !v.all;
          const body = d.querySelector('.matrix-deck-body');
          const stat = body.querySelector('.md-stat');
          body.innerHTML = this._mmBody(i);
          body.prepend(stat);
          const back = body.querySelector(sort ? '[data-msort="' + v.sort + '"]' : '[data-mall]');
          if (back) back.focus({ preventScroll: true });
          return;
        }
        // A plain tap opens the matchup; modifier clicks still follow the link.
        const row = e.target.closest('a.signal-row');
        if (!row || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        this._openPairSheet(i, +row.dataset.j, row);
      };
    },
    _mmBody(i) {
      const m = this.state.matrix, ui = MetaScope.ui, a = m.archetypes[i];
      const v = (this._mmView || {})[a.name] || { sort: 'faced', all: false };
      const rows = [];
      m.archetypes.forEach((o, j) => {
        const c = m.matrix[i][j];
        if (i === j || ui.isUnknown(o.name) || !c || c.games < 5 || c.win_rate == null) return;
        rows.push({ j, o, rate: c.win_rate, games: c.games, share: o.opp_share || 0 });
      });
      if (!rows.length) return '<p class="signal-empty">Not enough rounds against the top decks yet.</p>';
      // Under 30 games never tops Worst or Best; it drops to the end.
      const few = r => (r.games < 10 ? 2 : r.games < ui.FEW_GAMES ? 1 : 0);
      rows.sort(v.sort === 'worst' ? (x, y) => few(x) - few(y) || x.rate - y.rate
        : v.sort === 'best' ? (x, y) => few(x) - few(y) || y.rate - x.rate : (x, y) => y.share - x.share);
      const name = a.display_name || a.name;
      const tabs = [['faced', 'Most faced'], ['worst', 'Worst'], ['best', 'Best']].map(([k, t]) =>
        '<button type="button" class="seg-btn' + (v.sort === k ? ' is-active' : '') + '" data-msort="' + k +
        '" aria-pressed="' + (v.sort === k) + '">' + t + '</button>').join('');
      const body = (v.all ? rows : rows.slice(0, 8)).map(r => {
        const low = r.games < 20, tiny = r.games < 10;
        const k = low ? 'even' : ui.bucket(r.rate);
        const arrow = k === 'favorable' ? '\u25B2' : k === 'unfavorable' ? '\u25BC' : '\u25B6';
        const opp = r.o.display_name || r.o.name;
        return MetaScope.signalRow({
          cls: k, thin: r.games < ui.THIN_GAMES, name: opp,
          extraClass: low ? 'signal-row--low' + (tiny ? ' signal-row--tiny' : '') : '',
          href: '/decks/' + encodeURIComponent(r.o.name),
          rateText: tiny ? 'n=' + r.games : (low ? '' : arrow + ' ') + r.rate.toFixed(1) + '%', barPct: tiny ? 50 : MetaScope.barPct(r.rate),
          ariaLabel: name + ' against ' + opp + ', ' + (tiny ? '' : r.rate.toFixed(1) + '% win rate, ') + ui.num(r.games) + ' games',
          meta: ui.num(r.games) + ' games \u00b7 ' + this._meet(r.share).n + ' rounds',
        }).replace('<a ', '<a data-j="' + r.j + '" ');
      }).join('');
      return '<div class="md-tools"><div class="seg-toggle" role="group" aria-label="Sort opponents">' + tabs + '</div>' +
        '<span class="md-hint">' + escapeHtml(name) + '\u2019s win rate</span></div>' +
        '<p class="md-caption">Rounds are how often you meet that deck, out of ' + this._meet(0).of + '.</p>' + body +
        (rows.length > 8 ? '<button type="button" class="btn btn-ghost md-all" data-mall aria-expanded="' + v.all + '">' +
          (v.all ? 'Show first 8' : 'Show all ' + rows.length) + '</button>' : '');
    },
    // How often a deck this common turns up: Juniors and Seniors play fewer rounds.
    _meet(share) {
      const perDay = (this.state.matrix || {}).rounds || {};
      const of = Number(perDay[MetaScope.getDay() === '2' ? '2' : '1']) || 9;
      return { n: MetaScope.ui.faces(share * of / 100).replace('~', ''), of };
    },
    _openPairSheet(i, j, opener) {
      const m = this.state.matrix, a = m.archetypes[i], b = m.archetypes[j], c = m.matrix[i][j];
      MetaScope.pairSheet.open({
        deck: a.name, opponent: b.name, deckName: a.display_name || a.name, opponentName: b.display_name || b.name,
        rate: c.win_rate, games: c.games, wins: c.wins, losses: c.losses, ties: c.ties,
        meet: b.opp_share != null ? 'You meet it in ' + (b.opp_share * this._meet(0).of / 100 < 0.05 ? '' : 'about ') +
          this._meet(b.opp_share).n + ' of ' + this._meet(0).of + ' rounds.' : '',
        merge: this.state.mode,
      }, opener);
    },
    renderBarList() {
      const host = document.getElementById('scatter-bar-list');
      if (!host) return;
      const ui = MetaScope.ui;
      const known = ui.splitKnown(this.state.stats).known.slice().sort((a, b) => b.usage_share - a.usage_share);
      const top = known.slice(0, 8);
      const pin = ui.myDeck.get();
      // My deck is always in view, even outside the eight most played.
      const mine = pin && known.find(r => r.archetype === pin.archetype);
      if (mine && !top.includes(mine)) top.push(mine);
      const max = top.length ? top[0].usage_share : 1;
      const hint = document.querySelector('.field-head .field-hint');
      if (hint) hint.hidden = !top.some(r => r.trend && r.trend.recent_events >= 2);
      const TREND = { up: ['▲', 'rising'], down: ['▼', 'falling'], flat: ['•', 'steady'] };
      host.innerHTML = top.map(r => {
        const name = ui.deckName(r);
        // A trend needs two events: with one it only repeats the share.
        const moved = r.trend && r.trend.recent_events >= 2;
        const t = moved && TREND[r.trend.direction];
        const isMine = mine === r;
        const thumb = r.card_hint
          ? '<img class="arch-thumb arch-thumb-ph bar-thumb" alt="" loading="lazy"' + cardImageAttrs(r.card_hint, r.card_image_url) + '>'
          : '<span class="arch-thumb arch-thumb-ph bar-thumb"></span>';
        const label = name + (isMine ? ', my deck' : '') + ', ' + r.usage_share.toFixed(1) + '% share, ' +
          r.win_rate.toFixed(1) + '% win rate' + (t ? ', share ' + t[1] : '');
        return '<li><a class="bar-row' + (isMine ? ' is-mine' : '') + '" href="/decks/' + encodeURIComponent(r.archetype) + '" aria-label="' + escapeHtml(label) + '">' +
          thumb +
          '<span class="bar-main"><span class="bar-title"><span class="bar-name">' + escapeHtml(name) + '</span>' +
            (isMine ? '<span class="my-deck-tag">My deck</span>' : '') + '</span>' +
          '<span class="bar-track share-bar"><i class="bar-fill" style="width:' + Math.max(2, r.usage_share / max * 100).toFixed(0) + '%"></i></span></span>' +
          // The arrow is the share's trend, so it sits against the share.
          '<span class="bar-share">' + r.usage_share.toFixed(1) + '%' +
            '<span class="bar-trend bar-trend--' + (moved ? r.trend.direction : 'none') + '"' + (t ? ' title="share ' + t[1] + ' over the last 3 events"' : '') + '>' + (t ? t[0] : '') + '</span></span>' +
          '<span class="bar-wr">' + r.win_rate.toFixed(1) + '%</span></a></li>';
      }).join('');
      fadeInImages(host);
    },
    renderTable() {
      // Dashboard preview: the 10 most played, then sorted as asked. Sorting
      // never swaps in decks outside those 10.
      const ui = MetaScope.ui;
      const known = ui.splitKnown(this.state.stats).known;
      const ten = known.slice().sort((a, b) => b.usage_share - a.usage_share).slice(0, 10);
      const top = sortRows(ten, this.state.sortKey, this.state.sortDir, this.state.sortNumeric);
      const tbody = document.querySelector('#archetype-table tbody');
      tbody.closest('table').classList.toggle('is-day2', getDay() === '2');
      const preview = document.getElementById('top10-preview');
      if (preview) preview.textContent = ten.slice(0, 3).map(r => ui.deckName(r)).join(', ');
      if (!top.length) {
        tbody.innerHTML = '<tr><td colspan="8" class="muted">No deck data yet.</td></tr>';
        return;
      }
      tbody.innerHTML = top.map(renderArchetypeRow).join('');
      fadeInImages(tbody);
      this._wireRows(tbody);
    },
    _wireRows(tbody) {
      tbody.querySelectorAll('tr[data-archetype]').forEach(tr => {
        tr.addEventListener('click', (e) => {
          if (e.target.closest('a')) return;
          window.location.href = '/decks/' + encodeURIComponent(tr.dataset.archetype);
        });
      });
    },
    // -------- Chart modal --------
    openChartModal() {
      const modal = document.getElementById('meta-chart-modal');
      if (!modal) return;
      this.state.chartMode = this.state.mode;  // sync with current preview mode
      this.state.chartStats = null;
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
      const host = document.getElementById('meta-chart-fullscreen');
      if (host) { if (window.Plotly) window.Plotly.purge(host); host.innerHTML = MetaScope.ui.skeleton(5, 56); }
      try {
        const div = getDivision();
        this.state.chartStats = await api('/api/meta?division=' + div + '&merge=' + this.state.chartMode, { timeoutMs: 45000 });
      } catch (e) {
        this.state.chartStats = null;
        this._chartFailed = true;
      }
    },
    renderChartModal() {
      const ui = MetaScope.ui;
      const host = document.getElementById('meta-chart-fullscreen');
      const list = document.getElementById('meta-chart-list');
      const count = document.getElementById('meta-chart-count');
      if (this._chartFailed) {
        this._chartFailed = false;
        if (window.Plotly) window.Plotly.purge(host);
        ui.errorState(host, 'the chart', async () => { await this.refreshChartStats(); this.renderChartModal(); });
        if (list) list.innerHTML = '';
        if (count) count.textContent = '';
        return;
      }
      const stats = this.state.chartStats || (this.state.chartMode === this.state.mode ? this.state.stats : []);
      host.querySelectorAll('.skel-list').forEach(el => el.remove()); // Plotly adds to the box, it does not clear it
      const q = this.state.chartHighlight.toLowerCase();
      const pin = ui.myDeck.get();
      if (window.MetaScopeCharts && MetaScopeCharts.scatter) {
        MetaScopeCharts.scatter('meta-chart-fullscreen', stats, {
          fullscreen: true, highlight: q, labelTopN: 12, showAll: this.state.chartAll,
          colorBy: this.state.chartColor, pinned: pin && pin.archetype,
          onRender: info => {
            this._chartControls('chart', info);
            const hit = d => (ui.deckName(d) + ' ' + d.archetype).toLowerCase().includes(q);
            const matches = q ? info.rows.filter(hit) : info.rows;
            if (count) count.textContent = !q ? '' : matches.length
              ? matches.length + (matches.length === 1 ? ' match' : ' matches')
              : 'No match' + (this.state.chartAll ? '' : ' with 100+ games. Try Show all');
            // Every deck on the chart, by name, so nothing hides behind a dot.
            if (list) {
              list.innerHTML = matches.map(d => '<li><a href="/decks/' + encodeURIComponent(d.archetype) + '">' +
                '<span>' + escapeHtml(ui.deckName(d)) + '</span><span>' + d.usage_share.toFixed(1) + '%</span><span>' +
                d.win_rate.toFixed(1) + '%</span></a></li>').join('');
            }
          },
        });
      }
    },
    // -------- Conversion module --------
    renderConversionGrid() {
      const ui = MetaScope.ui;
      const all = ui.splitKnown(this.state.conversion || []).known;
      const grid = document.getElementById('conversion-grid');
      if (!grid) return;
      ui.stale(grid, false);
      const card = document.getElementById('conversion-card');
      if (!all.length) {
        grid.innerHTML = '<div class="muted" style="padding:14px">No conversion data yet — requires Day 2 tournament data.</div>';
        if (card) card.hidden = false;
        return;
      }
      if (card) card.hidden = false;

      const rows = all.slice().sort((a, b) => (b.conv_pct || 0) - (a.conv_pct || 0)).slice(0, 15);
      // The line: every listed deck's Day 2 finishes over its Day 1 players.
      const sum = k => rows.reduce((s, r) => s + (r[k] || 0), 0);
      const avg = sum('players_d1') ? sum('day2s') / sum('players_d1') * 100 : 0;
      const max = Math.max(30, Math.ceil(Math.max(...rows.map(r => r.conv_pct || 0)) / 10) * 10);
      const x = v => Math.max(0, Math.min(100, v / max * 100)).toFixed(1) + '%';
      const fix = v => (v == null ? '—' : v.toFixed(1));

      // The matrix may already hold the same deck's art address.
      const art = {};
      ((this.state.matrix && this.state.matrix.archetypes) || []).forEach(a => { art[a.name] = a.card_image_url; });

      const item = (r, k) => {
        const name = ui.deckName(r);
        const iv = r.conv_pct != null ? ui.interval(r.conv_pct, r.players_d1) : null;
        const tone = !iv || (avg >= iv.lo && avg <= iv.hi) ? 'even' : r.conv_pct > avg ? 'above' : 'below';
        const delta = r.delta_wr == null ? '' : (r.delta_wr > 0 ? '+' : r.delta_wr < 0 ? '\u2212' : '') + Math.abs(r.delta_wr).toFixed(1) + ' pts';
        const share = r.usage_share != null ? r.usage_share.toFixed(1) + '%' : '';
        const field = share ? share + ' of field' : '';
        const players = ui.num(r.players_d1) + ' players';
        const aria = name + ': ' + fix(r.conv_pct) + '% reached Day 2, ' + ui.num(r.day2s) + ' of ' + players +
          (field ? ', ' + field : '') + '. Win rate ' + fix(r.d1_wr) + '% on Day 1, ' + fix(r.d2_wr) + '% on Day 2' +
          (delta ? ', change ' + delta : '') + '. Open deck.';
        return '<a class="cv-row cv-row--' + tone + (k >= 5 ? ' cv-row--more' : '') + '" href="/decks/' +
          encodeURIComponent(r.archetype) + '" aria-label="' + escapeHtml(aria) + '" title="' +
          escapeHtml(ui.num(r.day2s) + ' of ' + players + ' reached Day 2') + '">' +
          '<img class="arch-thumb arch-thumb-ph cv-art" alt="" loading="lazy"' +
            cardImageAttrs(r.card_hint || { card_name: r.archetype }, r.card_image_url || art[r.archetype]) + '>' +
          '<span class="cv-name">' + escapeHtml(name) + '</span>' +
          '<span class="cv-track" aria-hidden="true"><i class="cv-fill" style="width:' + x(r.conv_pct || 0) + '"></i>' +
            '<i class="cv-avg" style="left:' + x(avg) + '"></i></span>' +
          '<span class="cv-pct">' + fix(r.conv_pct) + '%</span>' +
          '<span class="cv-base"><span>' + players + '</span>' + (share ? '<span>' + share + '<span class="cv-wide"> of field</span></span>' : '') + '</span>' +
          '<span class="cv-wr"><span class="cv-wr-pair"><span class="cv-wr-k">WR </span>' + fix(r.d1_wr) + '<span class="cv-wide"> </span>\u2192<span class="cv-wide"> </span>' + fix(r.d2_wr) + '%</span>' +
            '<span class="cv-wr-delta">' + delta.replace(' pts', '<span class="cv-wide"> pts</span>') + '</span></span>' +
          '</a>';
      };

      const axis = (first) => '<div class="cv-axis" aria-hidden="true">' +
        '<span class="cv-axis-deck">' + (first ? '<span class="cv-wide">Deck</span><span class="cv-narrow">Players, field share</span>' : 'Deck') + '</span>' +
        '<span class="cv-axis-track">' + (first ? '<span class="cv-axis-avg" style="left:' + x(avg) + '">Average ' + avg.toFixed(1) + '%</span>' : '') + '</span>' +
        '<span class="cv-axis-pct">Day 2</span>' +
        '<span class="cv-axis-wr">Win rate, Day 1 \u2192 2</span></div>';

      const open = !!this.state.convShowAll;
      const half = Math.ceil(rows.length / 2);
      const col = (list, from) => '<div class="cv-col">' + axis(from === 0) + list.map((r, k) => item(r, k + from)).join('') + '</div>';
      grid.innerHTML = '<div class="cv-cols' + (open ? ' is-open' : '') + '">' +
          col(rows.slice(0, half), 0) + col(rows.slice(half), half) + '</div>' +
        '<div class="cv-foot"><span class="cv-narrow">From Day 1 and 2 results. Win rate Day 1 to 2, in points. Blue: above average. Orange: below. Grey: close.</span>' +
        (rows.length > 5 ? '<button type="button" class="btn btn-ghost cv-more" aria-expanded="' + open + '">' +
          (open ? 'Show top 5' : 'Show all ' + rows.length) + '</button>' : '') + '</div>' +
        '<p class="cv-note">Line: average of these ' + rows.length + ' decks, ' + avg.toFixed(1) + '%. ' +
          '<b class="cv-key cv-key--above">Blue</b> beats it, <b class="cv-key cv-key--below">orange</b> trails it, grey is too close to call.</p>';
      fadeInImages(grid);
      const more = grid.querySelector('.cv-more');
      if (more) more.addEventListener('click', () => {
        this.state.convShowAll = !this.state.convShowAll;
        grid.querySelector('.cv-cols').classList.toggle('is-open', this.state.convShowAll);
        more.setAttribute('aria-expanded', String(this.state.convShowAll));
        more.textContent = this.state.convShowAll ? 'Show top 5' : 'Show all ' + rows.length;
      });
    },
    openConversionModal() {
      const modal = document.getElementById('conversion-modal');
      if (!modal) return;
      // Sync modal mode with the current dashboard mode and seed data.
      this.state.convModalMode = this.state.mode;
      this.state.convModalData = this.state.conversion || [];
      this._convGen = (this._convGen || 0) + 1;
      // Wire the Families / Versions seg-toggle.
      initSegToggle(document.getElementById('conv-modal-seg'), this.state.convModalMode, async (newMode) => {
        this.state.convModalMode = newMode;
        if (await this._loadConversionForModal(newMode)) this._filterConversionModalTable();
      });
      const table = document.getElementById('conversion-modal-table');
      if (table && !table.dataset.sortableBound) {
        table.dataset.sortableBound = '1';
        this._convSort = { key: 'conv_pct', dir: 'desc', numeric: true };
        const th = table.querySelector('th[data-sort="conv_pct"]');
        if (th) { th.classList.add('sort-desc'); th.setAttribute('aria-sort', 'descending'); }
        makeSortable(table, (key, dir, numeric) => {
          this._convSort = { key, dir, numeric };
          this._filterConversionModalTable();
        });
      }
      this._filterConversionModalTable();
      openModal(modal);
    },
    async _loadConversionForModal(mode) {
      const gen = this._convGen = (this._convGen || 0) + 1;
      const tbody = document.querySelector('#conversion-modal-table tbody');
      if (tbody) tbody.innerHTML = '<tr><td colspan="7">' + MetaScope.ui.skeleton(6, 36) + '</td></tr>';
      try {
        const div = getDivision();
        const mergeParam = mode === 'variant' ? 'variant' : 'family';
        const data = await api('/api/conversion?division=' + div + '&merge=' + mergeParam);
        if (gen !== this._convGen) return false;
        this.state.convModalData = data || [];
        return true;
      } catch (e) {
        if (gen !== this._convGen) return false;
        if (tbody) {
          tbody.innerHTML = '<tr><td colspan="7"></td></tr>';
          MetaScope.ui.errorState(tbody.querySelector('td'), 'the conversion table', async () => {
            if (await this._loadConversionForModal(mode)) this._filterConversionModalTable();
          });
        }
        return false;
      }
    },
    _renderConversionModalTable(rows) {
      const tbody = document.querySelector('#conversion-modal-table tbody');
      if (!tbody) return;
      if (!rows.length) {
        const q = (document.getElementById('conversion-modal-search') || {}).value;
        tbody.innerHTML = '<tr><td colspan="7" class="muted">' + (q ? 'No deck matches that search.' : 'No conversion data yet.') + '</td></tr>';
        return;
      }
      tbody.innerHTML = rows.map(r => {
        const conv = r.conv_pct != null ? r.conv_pct.toFixed(1) + '%' : '—';
        const d1wr = r.d1_wr != null ? r.d1_wr.toFixed(1) + '%' : '—';
        const d2wr = r.d2_wr != null ? r.d2_wr.toFixed(1) + '%' : '—';
        let deltaCell = '—';
        if (r.delta_wr != null) {
          const sign = r.delta_wr > 0 ? '+' : r.delta_wr < 0 ? '\u2212' : '';
          deltaCell = '<span class="cv-delta">' + sign + Math.abs(r.delta_wr).toFixed(1) + ' pts</span>';
        }
        const famBadge = (r.variant_count && r.variant_count > 1)
          ? ' <span class="family-pill sm" title="Merged from ' + r.variant_count + ' versions">⊕ ' + r.variant_count + '</span>'
          : '';
        return '<tr data-archetype="' + escapeHtml(r.archetype) + '" style="cursor:pointer">' +
          '<td><a class="cv-link" href="/decks/' + encodeURIComponent(r.archetype) + '">' + escapeHtml(MetaScope.ui.deckName(r)) + '</a>' + famBadge + '</td>' +
          '<td class="numeric">' + MetaScope.ui.num(r.players_d1) + '</td>' +
          '<td class="numeric">' + MetaScope.ui.num(r.day2s) + '</td>' +
          '<td class="numeric">' + conv + '</td>' +
          '<td class="numeric">' + d1wr + '</td>' +
          '<td class="numeric">' + d2wr + '</td>' +
          '<td class="numeric">' + deltaCell + '</td>' +
          '</tr>';
      }).join('');
      tbody.querySelectorAll('tr').forEach(tr => {
        tr.addEventListener('click', e => {
          if (e.target.closest('a')) return;
          const arch = tr.dataset.archetype;
          if (arch) window.location.href = '/decks/' + encodeURIComponent(arch);
        });
      });
    },
    _filterConversionModalTable() {
      const data = MetaScope.ui.splitKnown(this.state.convModalData || this.state.conversion || []).known;
      const box = document.getElementById('conversion-modal-search');
      const lq = ((box && box.value) || '').trim().toLowerCase();
      const rows = lq ? data.filter(r => (r.archetype + ' ' + MetaScope.ui.deckName(r)).toLowerCase().includes(lq)) : data;
      const s = this._convSort || { key: 'conv_pct', dir: 'desc', numeric: true };
      this._renderConversionModalTable(sortRows(rows, s.key, s.dir, s.numeric));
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
        if (await this.refreshModalStats()) this.renderArchetypeModal();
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
        // Phones hide some sort heads; the select drives the same ones.
        const sel = document.getElementById('archetype-modal-sort');
        if (sel) sel.addEventListener('change', () => {
          const [key, dir] = sel.value.split(':');
          const th = table.querySelector('th[data-sort="' + key + '"]');
          th.click();
          if (!th.classList.contains('sort-' + dir)) th.click();
        });
      }
      openModal(modal);
      this.refreshModalStats().then(ok => { if (ok) this.renderArchetypeModal(); });
    },
    async refreshModalStats() {
      const tbody = document.querySelector('#archetype-modal-table tbody');
      const state = document.getElementById('archetype-modal-state');
      const gen = this._modalGen = (this._modalGen || 0) + 1;
      this.state.modalStats = [];
      if (state) state.innerHTML = '';
      if (tbody) tbody.innerHTML = '<tr><td colspan="8" class="muted">Loading…</td></tr>';
      const tail = document.getElementById('archetype-modal-tail-tbody');
      if (tail) { tail.hidden = true; tail.innerHTML = ''; }
      document.getElementById('archetype-modal-longtail').hidden = true;
      try {
        const div = getDivision();
        const stats = await api('/api/meta?division=' + div + '&merge=' + this.state.modalMode, { timeoutMs: 45000 });
        if (gen !== this._modalGen) return false;
        this.state.modalStats = stats;
        return true;
      } catch (e) {
        if (gen !== this._modalGen) return false;
        if (tbody) tbody.innerHTML = '';
        MetaScope.ui.errorState(state, 'the deck table', async () => {
          if (await this.refreshModalStats()) this.renderArchetypeModal();
        });
        return false;
      }
    },
    renderArchetypeModal() {
      const ui = MetaScope.ui;
      const { known: all, unknown } = ui.splitKnown(this.state.modalStats);
      const q = this.state.modalSearch || '';
      const filtered = q ? all.filter(r => (ui.deckName(r) + ' ' + r.archetype).toLowerCase().includes(q)) : all;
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
      tbody.closest('table').classList.toggle('is-day2', getDay() === '2');
      if (!head.length) {
        tbody.innerHTML = '<tr><td colspan="8" class="muted">No decks match.</td></tr>';
      } else {
        tbody.innerHTML = head.map(renderArchetypeRow).join('');
        fadeInImages(tbody);
        this._wireRows(tbody);
      }
      const note = document.getElementById('archetype-modal-unknown');
      if (note) note.innerHTML = q ? '' : ui.unknownNote(unknown);
      const tailHost = document.getElementById('archetype-modal-longtail');
      const tailTbody = document.getElementById('archetype-modal-tail-tbody');
      // A search never leaves long-tail rows from before under its results.
      tailTbody.hidden = true;
      tailTbody.innerHTML = '';
      tailHost.hidden = !tail.length;
      if (!tail.length) return;
      const label = '(' + tail.length + ' decks, ' + tailShare.toFixed(1) + '% of meta)';
      const btn = document.getElementById('archetype-modal-longtail-btn');
      btn.textContent = 'Show long tail ' + label;
      btn.classList.remove('open');
      btn.setAttribute('aria-expanded', 'false');
      btn.onclick = () => {
        const nowOpen = tailTbody.hidden;
        tailTbody.hidden = !nowOpen;
        btn.classList.toggle('open', nowOpen);
        btn.setAttribute('aria-expanded', String(nowOpen));
        btn.textContent = (nowOpen ? 'Hide' : 'Show') + ' long tail ' + label;
      };
      tailTbody.innerHTML = tail.map(renderArchetypeRow).join('');
      fadeInImages(tailTbody);
      this._wireRows(tailTbody);
    },
    // day: 1 or 2 when the server built the cards for that day.
    renderInsightsCarousel(insights, day) {
      const host = document.getElementById('insights-carousel');
      if (!host) return;
      host.style.transform = '';
      // Up to 9 insights in the dashboard carousel; 3 visible at a time.
      const items = (insights || []).slice(0, 9);
      if (!items.length) {
        host.innerHTML = this._noLists()
          ? MetaScope.ui.unpublishedState('Insights appear once lists are published.')
          : '<div class="state-card"><strong>No insights yet.</strong><span>Once data loads, the analyst kicks in.</span></div>';
        const dotsEl = document.getElementById('insights-dots');
        if (dotsEl) dotsEl.innerHTML = '';
        this._wireCarouselControls(host, 0);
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
      const UNIT = { 'Best win rate': 'win rate', 'Most played': 'of the field' };
      const dayTag = day ? '<span class="ic-days">Day ' + escapeHtml(String(day)) + '</span>' : '';

      host.innerHTML = items.map((i, idx) => {
        const badge    = escapeHtml(i.label || TYPE_LABELS[i.type] || i.icon || '');
        const archName = i.archetype || '';
        const shown    = archName ? this._displayName(archName) : '';
        const tag      = archName ? ' data-archetype="' + escapeHtml(archName) + '"' : '';
        // Big number, its unit on a small line. Older servers send one string.
        const split = String(i.stat || '').match(/^([▲▼]?\s?[+−-]?[\d.,]+(?:x|%)?)\s*(.*)$/);
        const main = i.main || (split ? split[1].trim() : i.stat);
        const unit = i.unit || (split && split[2]) || UNIT[i.label] || '';
        // Every support fact, one line each.
        const facts = [];
        if (i.support) i.support.forEach(sp => facts.push([sp.label, sp.value]));
        if (i.win_rate   != null) facts.push(['Win Rate', i.win_rate.toFixed(1) + '%']);
        if (i.player_count != null) facts.push(['Players', String(i.player_count)]);
        if (i.usage_share != null) facts.push(['Field', i.usage_share.toFixed(1) + '%']);
        if (i.day2_conversion) facts.push(['D2 Rate', i.day2_conversion.toFixed(0) + '%']);
        // One line each on the back: the time span moves to the label, counts
        // get thousands separators, and a repeated win rate is said once.
        const best = facts.find(f => f[0] === 'Best win rate');
        const rows = facts.filter(f => !(f[0] === 'Win rate' && best && best[1] === f[1])).map(f => {
          let label = f[0], value = String(f[1]).replace(/ make Day 2$/, '');
          const span = value.match(/^(.*) in last (\d+) events?$/);
          if (span) { label += ', last ' + span[2]; value = span[1]; }
          if (/^\d{4,}$/.test(value)) value = MetaScope.ui.num(Number(value));
          return [label, value];
        });
        let extra = '';
        if (i.d1_win_rate != null && i.d2_win_rate != null) {
          const delta = i.d2_win_rate - i.d1_win_rate;
          extra += '<div class="ic-day-split">D1 ' + i.d1_win_rate.toFixed(1) + '% → D2 ' + i.d2_win_rate.toFixed(1) +
            '% (' + (delta >= 0 ? '+' : '') + delta.toFixed(1) + ' pts)</div>';
        }
        if (i.top_counters && i.top_counters.length) {
          extra += '<div class="ic-counters">Top counters: ' + i.top_counters.map(c =>
            escapeHtml(c.name) + ' ' + c.win_rate.toFixed(0) + '%').join(', ') + '</div>';
        }
        return (
          '<div class="insight-slide t-' + i.type + '" data-slide-idx="' + idx + '"' + tag + '>' +
          '<div class="insight-slide-inner">' +
          // FRONT face: art, label, number, unit, deck, two actions
          '<div class="insight-face insight-face-front">' +
          '<div class="insight-slide-bg" data-bg-idx="' + idx + '"></div>' +
          '<div class="insight-slide-overlay"></div>' +
          '<div class="insight-slide-content">' +
          '<div class="ic-tags"><span class="ic-badge">' + badge + '</span>' + dayTag + '</div>' +
          '<div class="ic-text">' +
            '<div class="ic-stat">' + escapeHtml(main) + '</div>' +
            (unit ? '<div class="ic-unit">' + escapeHtml(unit) + '</div>' : '') +
            (archName ? '<div class="ic-arch">' + escapeHtml(shown) + '</div>' : '') +
          '</div>' +
          '<div class="ic-actions">' +
            (archName ? '<a class="insight-open" href="/decks/' + encodeURIComponent(archName) + '">Open deck</a>' : '') +
            '<button type="button" class="ic-flip" aria-label="Details: ' + badge + ', ' + escapeHtml(shown) + '">Details</button>' +
          '</div>' +
          '</div>' +
          '</div>' +
          // BACK face: all the support facts and the way back. Open deck is on the front.
          '<div class="insight-face insight-face-back" inert>' +
          '<div class="insight-back-content">' +
          '<div class="ic-back-head">' + (archName ? '<span class="ic-arch-back">' + escapeHtml(shown) + '</span>' : '') +
            '<span class="ic-badge ic-badge-back">' + badge + '</span></div>' +
          (rows.length ? '<dl class="ic-facts">' + rows.map(c =>
            '<div class="ic-fact"><dt>' + escapeHtml(c[0]) + '</dt><dd>' + escapeHtml(c[1]) + '</dd></div>').join('') + '</dl>' : '') +
          extra +
          '<div class="ic-actions">' +
            '<button type="button" class="ic-unflip">Back</button>' +
          '</div>' +
          '</div>' +
          '</div>' +
          '</div>' +  // .insight-slide-inner
          '</div>'    // .insight-slide
        );
      }).join('');

      // Flip: a click anywhere on a face turns the card; links and buttons do
      // their own job. Keyboard: Details, then Back or Escape. The hidden face
      // is inert, so it can never take focus.
      host.querySelectorAll('.insight-slide').forEach(slide => {
        const front = slide.querySelector('.insight-face-front');
        const back  = slide.querySelector('.insight-face-back');
        const flip = (on, byKeyboard) => {
          slide.classList.toggle('is-flipped', on);
          front.inert = on; back.inert = !on;
          if (byKeyboard) {
            const next = on ? back.querySelector('button') : front.querySelector('.ic-flip');
            if (next) next.focus({ preventScroll: true });
          }
        };
        slide.addEventListener('click', e => {
          if (e.target.closest('a')) return;
          flip(!slide.classList.contains('is-flipped'), e.detail === 0);
        });
        slide.addEventListener('keydown', e => {
          if (e.key === 'Escape' && slide.classList.contains('is-flipped')) flip(false, true);
        });
      });

      this._wireCarouselControls(host, items.length);

      // Fetch card art for each slide's front face asynchronously.
      const renderToken = (this._imageRenderToken || 0) + 1;
      this._imageRenderToken = renderToken;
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
        // Start painting the server-pre-resolved URL immediately. The shared
        // loader still validates it and handles Route B, but waiting for its
        // probe before assigning the background leaves mobile users staring at
        // the dark base card while a full-size image downloads.
        const suppliedUrl = item.card_image_url || null;
        if (suppliedUrl) {
          bgEl.style.backgroundImage = 'url(' + suppliedUrl + ')';
          bgEl.classList.remove('img-loading');
          bgEl.classList.add('loaded');
        }
        // Use the server-pre-resolved URL when available; fall back to client-side fetch.
        loadCardImage(
          item.card_hint || { card_name: item.archetype },
          suppliedUrl
        ).then(result => {
          if (renderToken !== this._imageRenderToken || !bgEl.isConnected) return;
          const url = result.url;
          bgEl.classList.remove('img-loading');
          if (url) {
            bgEl.style.backgroundImage = 'url(' + url + ')';
            // loadCardImage already probes the URL before resolving. Reveal
            // the verified art immediately instead of waiting for a second
            // detached Image load event, which can leave the carousel at
            // opacity: 0 on mobile WebKit.
            bgEl.classList.add('loaded');
            const img = new Image();
            img.onerror = () => {
              bgEl.style.backgroundImage = '';
              bgEl.classList.remove('loaded');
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
      return (await loadCardImage(
        cardHint || { card_name: archetype },
        null
      )).url;
    },
    _wireCarouselControls(host, total) {
      // Three-visible looping carousel. The leftmost-visible slide index is
      // clamped to [0, max(0, total-3)] and wraps both ways.
      const prev = document.getElementById('insights-prev');
      const next = document.getElementById('insights-next');
      const dotsEl = document.getElementById('insights-dots');
      const visible = Math.min(3, total);
      const lastIdx = Math.max(0, total - visible);
      const isMobCarousel = () => window.matchMedia('(max-width: 920px)').matches;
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
        setReach(idx);
      };
      // Desktop cards outside the window must not take focus.
      const setReach = idx => {
        const mob = isMobCarousel();
        Array.from(host.children).forEach((c, i) => { c.inert = !mob && (i < idx || i >= idx + visible); });
      };
      [prev, next].forEach(b => { if (b) b.hidden = !lastIdx; });
      if (dotsEl) dotsEl.hidden = !lastIdx;
      setReach(0);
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
      if (isMobCarousel()) {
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
      if (!modal) return;
      const ui = MetaScope.ui;
      const m = this.state.matrix || {};
      const archetypes = m.archetypes || [];
      const i = archetypes.findIndex(a => a.name === a1), j = archetypes.findIndex(a => a.name === a2);
      const A = archetypes[i] || { name: a1 }, B = archetypes[j] || { name: a2 };
      const c = (i >= 0 && j >= 0 && m.matrix[i][j]) || {};
      const n1 = A.display_name || a1, n2 = B.display_name || a2;
      function thumbHtml(d) {
        return '<img class="arch-thumb arch-thumb-ph mm-art" alt="" loading="lazy"' +
          cardImageAttrs(d.card_hint || { card_name: d.name }, d.card_image_url) + '>';
      }
      title.innerHTML =
        thumbHtml(A) + '<span class="mm-arch-name" title="' + escapeHtml(n1) + '">' + escapeHtml(n1) + '</span>' +
        '<span class="mm-vs-sep">vs</span>' +
        thumbHtml(B) + '<span class="mm-arch-name" title="' + escapeHtml(n2) + '">' + escapeHtml(n2) + '</span>';
      fadeInImages(title);
      let top = '<p class="pair-line">No recorded games yet.</p>';
      if (c.win_rate != null && c.games) {
        const k = ui.bucket(c.win_rate), iv = ui.interval(c.win_rate, c.games);
        const word = k === 'favorable' ? 'wins' : k === 'unfavorable' ? 'loses' : 'is even in';
        top = '<div class="pair-rate pair-rate--' + k + '"><strong>' + c.win_rate.toFixed(1) + '%</strong>' +
          '<span>' + escapeHtml(n1) + ' ' + word + ' this matchup</span></div>' +
          '<div class="pair-bar">' + MetaScope.signalRow({ name: '', cls: k, rateText: '', barPct: MetaScope.barPct(c.win_rate), rate: c.win_rate, games: c.games, meta: '' }) + '</div>' +
          '<p class="pair-line">' + ui.num(c.games) + ' games \u00b7 ' + ui.num(c.wins) + 'W ' + ui.num(c.losses) + 'L ' + ui.num(c.ties) + 'T</p>' +
          (iv ? '<p class="pair-line pair-line--quiet">Likely between ' + iv.lo.toFixed(0) + '% and ' + iv.hi.toFixed(0) + '%' +
            (c.games < ui.THIN_GAMES ? '. Few games, so treat it as a hint.' : '.') + '</p>' : '');
      }
      body.innerHTML = top +
        '<div class="pair-actions">' +
          '<a class="btn btn-ghost" href="/decks/' + encodeURIComponent(a1) + '">Open ' + escapeHtml(n1) + '</a>' +
          '<a class="btn btn-ghost" href="/decks/' + encodeURIComponent(a2) + '">Open ' + escapeHtml(n2) + '</a></div>' +
        '<h4 class="pair-h">Matches between them</h4>' +
        (MetaScope.getDay() !== 'all' ? '<p class="pair-line pair-line--quiet">The match list covers all days.</p>' : '') +
        '<ul class="mrow-list" id="mm-matches"></ul><div id="mm-more"></div>';
      body.scrollTop = 0;
      this._mm = { a1, a2, names: { [a1]: n1, [a2]: n2 }, games: c.games || 0, offset: 0, gen: ((this._mm && this._mm.gen) || 0) + 1, merge: this.state.mode || 'family' };
      openModal(modal);
      this._loadModalMatches(true);
    },
    async _loadModalMatches(first) {
      const s = this._mm, ui = MetaScope.ui;
      const list = document.getElementById('mm-matches'), more = document.getElementById('mm-more');
      if (!list || !more) return;
      if (first) list.innerHTML = '<li>' + ui.skeleton(5, 52) + '</li>';
      const q = new URLSearchParams({ division: getDivision(), merge: s.merge, archetype: s.a1, opponent: s.a2, paged: '1', limit: '25', offset: String(s.offset) });
      try {
        const d = await api('/api/matches?' + q.toString(), { timeoutMs: 30000 });
        if (s !== this._mm) return;
        // An older server answers with a plain list: pick the pair out here.
        const old = Array.isArray(d);
        const rows = old ? d.filter(x => (x.deck1 === s.a1 && x.deck2 === s.a2) || (x.deck1 === s.a2 && x.deck2 === s.a1)) : (d.rows || []);
        const total = old ? rows.length : d.total;
        // The row deck always sits on the left.
        const html = rows.map(x => ui.matchRow(x, { plainDecks: true, names: s.names, left: x.side || (x.deck1 === s.a1 ? 1 : 2) })).join('');
        if (first) list.innerHTML = html || '<li class="pair-line">No recorded matches between these decks yet.</li>';
        else list.insertAdjacentHTML('beforeend', html);
        s.offset += rows.length;
        const of = old ? Math.max(s.games, s.offset) : total;
        more.innerHTML = s.offset
          ? '<p class="pair-line pair-line--quiet" role="status">Showing ' + ui.num(s.offset) + ' of ' + ui.num(of) + '</p>' +
            (total > s.offset && rows.length ? '<button type="button" class="btn btn-ghost" data-mm-more>Show 25 more</button>' : '')
          : '';
        const b = more.querySelector('[data-mm-more]');
        if (b) b.addEventListener('click', () => { b.disabled = true; this._loadModalMatches(false); });
      } catch (e) {
        if (s !== this._mm) return;
        if (first) ui.errorState(list, 'these matches', () => this._loadModalMatches(true));
        else ui.errorState(more, 'more matches', () => this._loadModalMatches(false));
      }
    }
  };

  // ---------- Decks list page ----------
  const _BAND_LABELS = { S: 'S', A: 'A', B: 'B', C: 'C', D: 'D' };
  // No letter means fewer than 15 top 32 spots, so say how many there were.
  function bandChipHtml(band, slots) {
    if (band) return '<span class="band-chip band-' + band + '">' + (_BAND_LABELS[band] || band) + '</span>';
    const n = slots == null ? NaN : Number(slots);
    const text = isFinite(n) ? n + (n === 1 ? ' cut' : ' cuts') : 'few cuts';
    return '<span class="band-chip band-thin" title="Too few top 32 spots for a letter">' + text + '</span>';
  }
  function trendArrowHtml(dir) {
    if (dir === 'up') return '<span class="trend-up" role="img" aria-label="rising">\u25B2</span>';
    if (dir === 'down') return '<span class="trend-down" role="img" aria-label="falling">\u25BC</span>';
    return '<span class="trend-flat">steady</span>';
  }

  // A table header can only stick when nothing around it scrolls sideways, so
  // the wrapper scrolls only when the table really is wider than its card.
  function _fitStickyTable(table) {
    const wrap = table && table.parentElement;
    if (!wrap) return;
    const bar = document.getElementById('filters-bar');
    if (bar && window.innerWidth > 640) {
      document.documentElement.style.setProperty('--md-filters-h', bar.offsetHeight + 'px');
    }
    wrap.classList.add('is-fit');
    if (window.innerWidth > 640 && table.scrollWidth > wrap.clientWidth + 1) wrap.classList.remove('is-fit');
  }

  const _DECKS_LAST_KEY = 'mdLastDecks';   // last good answers, default scope only
  const _DECKS_VIEW_KEY = 'mdDecksView';   // chips, sort, search, scroll
  const _DECKS_PARAMS = ['q', 'chip', 'sort', 'dir', 'view', 'tail'];
  // Sort key: [label in the phone select, first direction]
  const _DECK_SORTS = {
    usage_share: ['Usage share', 'desc'], win_rate: ['Win rate', 'desc'],
    field_rate: ['Best into this field', 'desc'], cut_index: ['Cut index', 'desc'],
    player_count: ['Players', 'desc'], day2_conversion: ['Day 2 rate', 'desc'],
    avg_placing: ['Average finish (best first)', 'asc'], consistency_score: ['Consistency', 'desc'],
    trend_delta: ['Change in share', 'desc'], archetype: ['Deck name', 'asc'],
  };
  const _FIELD_TIP = 'Win rate weighted by the decks you are likely to face.';

  MetaScope.decksList = {
    state: {
      stats: [], unknown: [], sortKey: 'usage_share', sortDir: 'desc', sortNumeric: true,
      mode: 'family', search: '', chip: 'all', tailOpen: false, matrix: null,
    },
    _loadGen: 0,
    async init() {
      const helpBtn = document.getElementById('decks-help');
      if (helpBtn) helpBtn.addEventListener('click', () => MetaScope.sheet.open('decks-help-sheet', helpBtn));
      const restoreY = this._restoreView();
      this._saveView(restoreY);
      this._bindChips();
      this._bindControls();
      this._paintSaved();
      await initDivisionTabs(() => this.load());
      const seg = document.querySelector('.seg-toggle[data-decks-mode]');
      if (seg) initSegToggle(seg, this.state.mode, async (newMode) => {
        this.state.mode = newMode; this._saveView(); await this.load();
      });
      makeSortable(document.getElementById('decks-table'), (key, dir, numeric) => {
        this.state.sortKey = key; this.state.sortDir = dir; this.state.sortNumeric = numeric;
        this._saveView(); this.renderTable();
      });
      document.addEventListener('md:mydeck', () => this._loadYours());
      document.addEventListener('md:coverage', () => this._renderUnknown());
      window.addEventListener('resize', () => _fitStickyTable(document.getElementById('decks-table')));
      window.addEventListener('pagehide', () => this._saveView(window.scrollY));
      await this.load();
      if (restoreY) window.scrollTo(0, restoreY);
    },

    // ---- view state: in the address, and remembered for the way back
    _restoreView() {
      let saved = {};
      try { saved = JSON.parse(sessionStorage.getItem(_DECKS_VIEW_KEY)) || {}; } catch (e) { /* ignore */ }
      let p = new URL(window.location.href).searchParams;
      if (!_DECKS_PARAMS.some(k => p.has(k))) p = new URLSearchParams(saved.qs || '');
      const s = this.state;
      s.search = (p.get('q') || '').trim().toLowerCase();
      s.chip = ['rising', 'falling', 'under2'].indexOf(p.get('chip')) >= 0 ? p.get('chip') : 'all';
      const chipSort = this._chipSort(s.chip);
      s.sortKey = _DECK_SORTS[p.get('sort')] ? p.get('sort') : chipSort[0];
      s.sortDir = p.get('dir') === 'asc' || p.get('dir') === 'desc' ? p.get('dir')
        : (p.get('sort') ? _DECK_SORTS[s.sortKey][1] : chipSort[1]);
      s.sortNumeric = s.sortKey !== 'archetype';
      s.mode = p.get('view') === 'variants' ? 'variant' : 'family';
      s.tailOpen = p.get('tail') === '1';
      const input = document.getElementById('decks-search');
      if (input) input.value = s.search;
      const nav = (performance.getEntriesByType && performance.getEntriesByType('navigation')[0]) || {};
      let fromDeck = false;
      try { fromDeck = new URL(document.referrer).pathname.indexOf('/decks/') === 0; } catch (e) { /* ignore */ }
      return (nav.type === 'back_forward' || fromDeck) ? (saved.y || 0) : 0;
    },
    _viewParams() {
      const s = this.state, p = new URLSearchParams(), base = this._chipSort(s.chip);
      if (s.search) p.set('q', s.search);
      if (s.chip !== 'all') p.set('chip', s.chip);
      if (s.sortKey !== base[0] || s.sortDir !== base[1]) { p.set('sort', s.sortKey); p.set('dir', s.sortDir); }
      if (s.mode === 'variant') p.set('view', 'variants');
      if (s.tailOpen) p.set('tail', '1');
      return p;
    },
    _saveView(y) {
      const p = this._viewParams();
      try {
        const url = new URL(window.location.href);
        _DECKS_PARAMS.forEach(k => url.searchParams.delete(k));
        p.forEach((v, k) => url.searchParams.set(k, v));
        window.history.replaceState(window.history.state, '', url);
        sessionStorage.setItem(_DECKS_VIEW_KEY, JSON.stringify({ qs: p.toString(), y: y == null ? window.scrollY : y }));
      } catch (e) { /* ignore */ }
    },

    _chipSort(chip) {
      return { all: ['usage_share', 'desc'], rising: ['trend_delta', 'desc'],
        falling: ['trend_delta', 'asc'], under2: ['cut_index', 'desc'] }[chip] || ['usage_share', 'desc'];
    },
    _setSort(key, dir) {
      this.state.sortKey = key;
      this.state.sortDir = dir || _DECK_SORTS[key][1];
      this.state.sortNumeric = key !== 'archetype';
      this._saveView();
      this.renderTable();
    },
    _bindChips() {
      const host = document.getElementById('decks-chips');
      if (!host) return;
      host.addEventListener('click', (e) => {
        const b = e.target.closest('[data-chip]');
        if (!b) return;
        this.state.chip = b.dataset.chip;
        const sort = this._chipSort(this.state.chip);
        this._setSort(sort[0], sort[1]);
      });
    },
    _bindControls() {
      const search = document.getElementById('decks-search');
      if (search) search.addEventListener('input', () => {
        this.state.search = search.value.trim().toLowerCase();
        this._saveView();
        this.renderTable();
      });
      const sel = document.getElementById('decks-sort');
      if (sel) sel.addEventListener('change', () => this._setSort(sel.value));
      const btn = document.querySelector('#decks-table .m-sort');
      if (btn) btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const same = this.state.sortKey === 'usage_share';
        this._setSort('usage_share', same && this.state.sortDir === 'desc' ? 'asc' : 'desc');
      });
      const tail = document.getElementById('decks-longtail-btn');
      if (tail) tail.addEventListener('click', () => {
        this.state.tailOpen = !this.state.tailOpen;
        this._saveView();
        this.renderTable();
      });
      // Remember where the list was when a deck is opened from it.
      const table = document.getElementById('decks-table');
      if (table) table.addEventListener('click', (e) => {
        if (e.target.closest('a')) this._saveView(window.scrollY);
      }, true);
    },

    // ---- last good answers
    _defaultScope() {
      const t = new URL(window.location.href).searchParams.get('t');
      return !MetaScope.state.tournamentIds.size && !MetaScope.state.last6w && (!t || t === 'all') &&
        (getDay() || 'all') === 'all';
    },
    _readSaved(key) {
      if (!this._defaultScope()) return null;
      try {
        const hit = (JSON.parse(localStorage.getItem(_DECKS_LAST_KEY)) || {})[key];
        return hit && Array.isArray(hit.rows) && hit.rows.length ? hit : null;
      } catch (e) { return null; }
    },
    _writeSaved(key, rows) {
      try {
        const all = JSON.parse(localStorage.getItem(_DECKS_LAST_KEY)) || {};
        all[key] = { t: Date.now(), rows };
        Object.keys(all).sort((a, b) => all[b].t - all[a].t).slice(3).forEach(k => delete all[k]);
        localStorage.setItem(_DECKS_LAST_KEY, JSON.stringify(all));
      } catch (e) { /* full or private: no saved view */ }
    },
    _savedLine(t, failed) {
      const el = document.getElementById('decks-saved');
      if (!el) return;
      if (!t) { el.hidden = true; el.textContent = ''; return; }
      const d = new Date(t);
      const when = d.getDate() + ' ' + d.toLocaleString('en-US', { month: 'short' }) + ', ' +
        d.toLocaleString('en-US', { hour: 'numeric', minute: '2-digit' });
      el.hidden = false;
      el.innerHTML = failed
        ? 'Could not check for newer numbers. Showing numbers saved ' + escapeHtml(when) + '. <button type="button" class="btn btn-ghost" data-retry>Try again</button>'
        : 'Showing numbers saved ' + escapeHtml(when) + '. Checking for newer ones.';
      const b = el.querySelector('[data-retry]');
      if (b) b.addEventListener('click', () => this.load());
    },
    _paintSaved() {
      const hit = this._readSaved(getDivision() + '|' + this.state.mode);
      if (!hit) return false;
      this._take(hit.rows);
      this.renderTable();
      this._savedLine(hit.t);
      return true;
    },

    _take(stats) {
      const ui = MetaScope.ui;
      const known = [], unknown = [];
      (stats || []).forEach(src => {
        const r = Object.assign({}, src);
        const t = r.trend || {};
        r.trend_delta = t.delta != null ? t.delta
          : (t.recent_share != null ? t.recent_share - r.usage_share : null);
        (ui.isUnknown(r.archetype) ? unknown : known).push(r);
      });
      this.state.stats = known;
      this.state.unknown = unknown;
    },
    _skeletonHtml() {
      let rows = '';
      for (let i = 0; i < 10; i++) {
        rows += '<tr class="skeleton-row deck-row">' +
          '<td><span class="skeleton"></span></td>'.repeat(10) + '</tr>';
      }
      return rows;
    },
    _clearSlowNote() {
      if (this._slowTimer) { clearTimeout(this._slowTimer); this._slowTimer = null; }
      const n = document.getElementById('decks-slow-note');
      if (n) n.remove();
    },
    async load() {
      const gen = ++this._loadGen;
      const division = getDivision();
      const mode = this.state.mode;
      const key = division + '|' + mode;
      const table = document.querySelector('#decks-table');
      const tbody = table.querySelector('tbody');
      const stateHost = document.getElementById('decks-state');
      stateHost.innerHTML = '';
      table.hidden = false;
      this.state.matrix = null;
      const saved = this._paintSaved();
      if (!saved) {
        this._savedLine(null);
        this.state.stats = []; this.state.unknown = [];
        tbody.innerHTML = this._skeletonHtml();
        document.getElementById('decks-longtail').hidden = true;
        document.getElementById('decks-tail-tbody').innerHTML = '';
        this._renderUnknown();
      }
      this._clearSlowNote();
      this._slowTimer = setTimeout(() => {
        if (saved || gen !== this._loadGen || document.getElementById('decks-slow-note')) return;
        const note = document.createElement('p');
        note.id = 'decks-slow-note';
        note.className = 'decks-slow-note';
        note.textContent = 'Still loading. Big tournaments take a moment the first time.';
        table.closest('.table-wrap').appendChild(note);
      }, 8000);
      try {
        const stats = await api('/api/decks?division=' + division + '&merge=' + mode, { timeoutMs: 45000 });
        if (gen !== this._loadGen || division !== getDivision() || mode !== this.state.mode) return;
        this._clearSlowNote();
        this._savedLine(null);
        this._take(stats);
        this.renderTable();
        if (this._defaultScope()) this._writeSaved(key, stats);
        this._loadYours();
      } catch (e) {
        if (gen !== this._loadGen) return;
        this._clearSlowNote();
        const hit = this._readSaved(key);
        if (hit) { this._savedLine(hit.t, true); return; }
        tbody.innerHTML = '';
        table.hidden = true;
        MetaScope.ui.errorState(stateHost, 'the deck list', () => this.load());
      }
    },

    // ---- "your deck" column, only when a deck is pinned
    async _loadYours() {
      const mine = MetaScope.ui.myDeck.get();
      this.state.matrix = null;
      if (!mine) { this.renderTable(); return; }
      const gen = this._loadGen;
      try {
        const m = await api('/api/matchup-matrix?division=' + getDivision() + '&merge=' + this.state.mode, { timeoutMs: 45000 });
        if (gen !== this._loadGen) return;
        this.state.matrix = m;
        this.renderTable();
      } catch (e) { /* the column just does not show */ }
    },
    _yoursMap() {
      const mine = MetaScope.ui.myDeck.get(), m = this.state.matrix, out = {};
      if (!mine || !m || !m.archetypes || !m.matrix) return out;
      const names = m.archetypes.map(a => (a && a.name) || a);
      const i = names.indexOf(mine.archetype);
      if (i < 0) return out;
      names.forEach((n, j) => {
        const c = m.matrix[i] && m.matrix[i][j];
        if (j !== i && c && c.win_rate != null && c.games >= MetaScope.ui.FEW_GAMES) out[n] = c;
      });
      return out;
    },

    _extraMetric(r) {
      const v = r[this.state.sortKey];
      switch (this.state.sortKey) {
        case 'player_count': return MetaScope.ui.num(v) + ' players';
        case 'avg_placing': return v != null ? 'Average place ' + Number(v).toFixed(1) : '';
        case 'day2_conversion': return 'Day 2 ' + this._day2(v);
        case 'consistency_score': return v != null ? 'Consistency ' + Number(v).toFixed(0) : '';
        case 'field_rate': return v != null ? Number(v).toFixed(1) + '% into this field' : 'No field rate';
        case 'trend_delta': return v != null ? 'Change ' + (v > 0 ? '+' : '') + Number(v).toFixed(1) + ' pts' : '';
        default: return '';
      }
    },
    _day2(v) {
      if (v == null) return '\u2014';
      return v > 0 && v < 1 ? 'under 1%' : Number(v).toFixed(0) + '%';
    },
    _rowHtml(r, ctx) {
      const ui = MetaScope.ui;
      const shown = ui.deckName(r) + ui.plainTag(r, ctx.all);
      const name = escapeHtml(r.archetype);
      const versions = r.variant_count > 1 ? r.variant_count : 0;
      const pill = versions
        ? ' <span class="family-pill" title="Groups ' + versions + ' versions">' + versions + ' versions</span>' : '';
      const thumbHtml = r.card_hint
        ? '<img class="arch-thumb arch-thumb-ph" alt="" loading="lazy"' + cardImageAttrs(r.card_hint, r.card_image_url) + '>'
        : '<div class="arch-thumb arch-thumb-ph"></div>';
      const t = r.trend || {};
      const dir = t.direction || 'flat';
      // One event has no trend: its share would only be repeated.
      const single = t.recent_events != null && t.recent_events < 2;
      const recent = t.recent_share != null && !single ? ' ' + Number(t.recent_share).toFixed(1) + '% last 3' : '';
      const share = Number(r.usage_share || 0).toFixed(1) + '%';
      const bar = '<span class="share-bar" aria-hidden="true"><i style="width:' +
        (ctx.maxShare ? Math.max(1, r.usage_share / ctx.maxShare * 100).toFixed(1) : 0) + '%"></i></span>';
      const sub = '<span class="ds-share">' + share + '</span>' + (single ? '' : ' <span class="ds-trend">' + trendArrowHtml(dir) + recent + '</span>');
      const isMine = ctx.mine && ctx.mine.archetype === r.archetype;
      const yc = ctx.yours[r.archetype];
      const yours = isMine ? '<span class="my-deck-tag">My deck</span>'
        : yc ? '<span class="deck-yours deck-yours--' + (yc.games < ui.THIN_GAMES ? 'even' : ui.bucket(yc.win_rate)) + '" title="' +
            escapeHtml(ctx.mine.name + ' wins ' + Number(yc.win_rate).toFixed(1) + '% against ' + shown + ', ' + ui.num(yc.games) + ' games') +
            '">my deck ' + Number(yc.win_rate).toFixed(0) + '%' + (yc.games < ui.THIN_GAMES ? ', ' + ui.num(yc.games) + ' games' : '') + '</span>' : '';
      const metric = this._extraMetric(r);
      const cutNum = r.cut_index != null ? Number(r.cut_index).toFixed(2) + 'x' : '\u2014';
      const avg = r.avg_placing != null ? '#' + ui.num(Math.round(r.avg_placing)) : '\u2014';
      const day2 = this._day2(r.day2_conversion);
      const cons = r.consistency_score != null
        ? '<span class="badge ' + ((r.player_count || 0) < 10 ? 'muted' : consistencyColor(r.consistency_score)) + '">' + r.consistency_score.toFixed(0) + '</span>' : '\u2014';
      const field = r.field_rate != null ? Number(r.field_rate).toFixed(1) + '%' : '\u2014';
      const fieldCov = r.field_rate != null && r.field_coverage ? Math.round(r.field_coverage) + '% of the field' : '';
      return '<tr class="deck-row' + (isMine ? ' is-mine' : '') + '" data-archetype="' + name + '">' +
        '<td class="deck-cell"><div class="arch-name-cell">' + thumbHtml +
          '<span class="deck-name-wrap"><span class="deck-name"><a class="archetype-link" href="/decks/' + encodeURIComponent(r.archetype) + '">' + escapeHtml(shown) + '</a>' + pill + categoryBadgeHtml(r.card_category || null) + '</span>' +
          '<span class="deck-sub">' + sub + '</span>' +
          '<span class="deck-barline">' + bar + '</span>' +
          (metric ? '<span class="deck-metric">' + escapeHtml(metric) + '</span>' : '') +
          (yours ? '<span class="deck-mine">' + yours + '</span>' : '') + '</span></div></td>' +
        '<td class="numeric col-players">' + ui.num(r.player_count) + '</td>' +
        '<td class="numeric col-usage"><span class="usage-main">' + bar + '<span>' + share + '</span></span>' +
          (single ? '' : '<span class="usage-trend">' + trendArrowHtml(dir) + recent + '</span>') + '</td>' +
        '<td class="numeric wr-cell"><span class="wr-main">' + r.win_rate.toFixed(1) + '%</span>' +
          '<span class="wr-games"><span class="wg-full">' + ui.num(r.games) + '</span><span class="wg-short" aria-hidden="true">' + (r.games >= 1000 ? (r.games / 1000).toFixed(1) + 'K' : ui.num(r.games)) + '</span> games</span></td>' +
        '<td class="numeric col-field"' + (fieldCov ? ' title="Based on matchups covering ' + fieldCov + '"' : '') + '>' + field + '</td>' +
        '<td class="numeric cut-cell"><span class="cut-main">' + cutNum + '</span>' + bandChipHtml(r.cut_band, r.cut_slots) + '</td>' +
        '<td class="numeric col-avg">' + avg + '</td>' +
        '<td class="numeric col-day2">' + day2 + '</td>' +
        '<td class="numeric col-cons">' + cons + '</td>' +
        '<td class="more-cell"><button type="button" class="row-expand" aria-expanded="false" aria-label="Show more for ' + escapeHtml(shown) + '"><svg class="chev" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3.5 6l4.5 4.5L12.5 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></button></td>' +
        '</tr>' +
        '<tr class="deck-row-detail" hidden><td colspan="10"><dl class="deck-detail-grid">' +
          '<div><dt>Day 2 %</dt><dd>' + day2 + '</dd></div>' +
          '<div><dt>Average finish</dt><dd>' + avg + '</dd></div>' +
          '<div><dt>Players</dt><dd>' + ui.num(r.player_count) + '</dd></div>' +
          '<div><dt>Consistency <button class="info-tip" type="button" aria-label="About the consistency score" data-tip="A 0 to 100 blend: 40% win rate, 35% Day 2 rate, 25% average placing, each scaled across the field.">i</button></dt><dd>' + cons + '</dd></div>' +
          (r.field_rate != null ? '<div><dt>Against this field</dt><dd>' + field + '</dd></div>' : '') +
          (versions ? '<div><dt>Versions</dt><dd>' + versions + '</dd></div>' : '') +
        '</dl></td></tr>';
    },
    _wireRows(host) {
      host.querySelectorAll('tr.deck-row').forEach(tr => {
        tr.addEventListener('click', (e) => {
          if (e.target.closest('a, .row-expand, .info-tip')) return;
          this._saveView(window.scrollY);
          window.location.href = '/decks/' + encodeURIComponent(tr.dataset.archetype);
        });
        const btn = tr.querySelector('.row-expand');
        if (btn) btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const open = btn.getAttribute('aria-expanded') !== 'true';
          document.querySelectorAll('#decks-table .row-expand[aria-expanded="true"]').forEach(o => {
            o.setAttribute('aria-expanded', 'false');
            const d = o.closest('tr').nextElementSibling;
            if (d) d.hidden = true;
          });
          btn.setAttribute('aria-expanded', String(open));
          const detail = tr.nextElementSibling;
          if (detail) detail.hidden = !open;
        });
      });
    },
    _applyChip(rows, chip) {
      switch (chip) {
        case 'rising': return rows.filter(r => (r.trend || {}).direction === 'up');
        case 'falling': return rows.filter(r => (r.trend || {}).direction === 'down');
        case 'under2': return rows.filter(r => r.usage_share < 2.0 && (r.cut_slots || 0) >= 3 && (r.cut_events || 0) >= 2 && (r.cut_index || 0) >= 1.25);
        default: return rows;
      }
    },
    // Missing values go last whichever way the column is sorted.
    _sorted(rows) {
      const key = this.state.sortKey, sign = this.state.sortDir === 'asc' ? 1 : -1;
      // A field rate that covers under 60% of the field is shown but never leads.
      const val = r => key === 'archetype' ? MetaScope.ui.deckName(r)
        : key === 'field_rate' && r.field_coverage != null && r.field_coverage < 60 ? null : r[key];
      // A handful of games can produce any rate, so those decks follow the rest.
      const performance = ['win_rate', 'day2_conversion', 'avg_placing', 'consistency_score', 'cut_index', 'field_rate'].indexOf(key) >= 0;
      const thin = r => performance && (r.games || 0) < MetaScope.ui.THIN_GAMES ? 1 : 0;
      return rows.slice().sort((a, b) => {
        const va = val(a), vb = val(b);
        if (va == null || vb == null) return (va == null) - (vb == null);
        if (thin(a) !== thin(b)) return thin(a) - thin(b);
        const d = key === 'archetype' ? va.localeCompare(vb) : va - vb;
        return d * sign || (b.player_count - a.player_count);
      });
    },
    _ruleText(byDefault, total) {
      const rules = {
        rising: 'Share up 1 point or more in the last 3 events.',
        falling: 'Share down 1 point or more in the last 3 events.',
        under2: 'Under 2% of players, cutting well above their share. 3 or more top 32 spots, across 2 events.',
      };
      if (rules[this.state.chip]) return rules[this.state.chip];
      if (this.state.search) return 'Searching all ' + total + ' decks.';
      return byDefault ? 'Top 80% of players. The rest are in the long tail.'
        : 'All ' + total + ' decks ranked together.' + (['win_rate', 'day2_conversion', 'avg_placing', 'consistency_score', 'cut_index', 'field_rate'].indexOf(this.state.sortKey) >= 0 ? ' Decks under 100 games come last.' : '');
    },
    _searched(rows) {
      const q = (this.state.search || '').trim().toLowerCase();
      const has = s => (s || '').toLowerCase().includes(q);
      return q ? rows.filter(r => has(r.archetype) || has(r.display_name) || (r.versions || []).some(has)) : rows;
    },
    _renderControls(all, byDefault) {
      const found = this._searched(all); // the chips count what a tap would show
      const counts = {
        all: found.length, rising: this._applyChip(found, 'rising').length,
        falling: this._applyChip(found, 'falling').length, under2: this._applyChip(found, 'under2').length,
      };
      document.querySelectorAll('#decks-chips [data-chip]').forEach(c => {
        const on = c.dataset.chip === this.state.chip;
        c.classList.toggle('is-active', on);
        c.setAttribute('aria-pressed', String(on));
        const n = c.querySelector('.chip-n');
        if (n) n.textContent = all.length ? counts[c.dataset.chip] : '';
      });
      const rule = document.getElementById('decks-rule');
      if (rule) rule.textContent = all.length ? this._ruleText(byDefault, all.length) : '';
      const hasField = all.some(r => r.field_rate != null);
      const table = document.getElementById('decks-table');
      table.classList.toggle('no-field', all.length > 0 && !hasField);
      const covs = all.map(r => r.field_coverage).filter(Boolean);
      const tip = document.querySelector('#decks-table th.col-field .info-tip');
      const covText = covs.length ? ' Based on matchups covering about ' + Math.round(Math.max.apply(null, covs)) +
        '% of the field. Decks under 60% covered sort last.' : '';
      if (tip) tip.dataset.tip = _FIELD_TIP + covText;
      const phoneTip = document.getElementById('decks-help');
      if (phoneTip) {
        delete phoneTip.dataset.tip;
        const fieldHelp = document.getElementById('decks-help-field');
        if (fieldHelp) {
          fieldHelp.hidden = !hasField;
          fieldHelp.querySelector('p').textContent = _FIELD_TIP + covText;
        }
      }
      const sel = document.getElementById('decks-sort');
      if (sel) {
        const keys = Object.keys(_DECK_SORTS).filter(k => (k !== 'field_rate' || hasField) &&
          (k !== 'trend_delta' || this.state.sortKey === 'trend_delta'));
        sel.innerHTML = keys.map(k => '<option value="' + k + '">' + _DECK_SORTS[k][0] + '</option>').join('');
        sel.value = this.state.sortKey;
      }
      document.querySelectorAll('#decks-table thead th[data-sort]').forEach(th => {
        const on = th.dataset.sort === this.state.sortKey;
        th.classList.toggle('sort-asc', on && this.state.sortDir === 'asc');
        th.classList.toggle('sort-desc', on && this.state.sortDir === 'desc');
        if (on) th.setAttribute('aria-sort', this.state.sortDir === 'asc' ? 'ascending' : 'descending');
        else th.removeAttribute('aria-sort');
      });
      const mUsage = document.querySelector('#decks-table .m-sort');
      if (mUsage) {
        mUsage.classList.toggle('is-sorted', this.state.sortKey === 'usage_share');
        mUsage.dataset.dir = this.state.sortDir;
      }
    },
    _renderUnknown() {
      const host = document.getElementById('decks-unknown');
      if (!host) return;
      const ui = MetaScope.ui;
      const rows = this.state.unknown || [];
      const main = rows.find(r => /^unknown$/i.test(r.archetype));
      host.innerHTML = ui.unknownNote(main) + rows.filter(r => r !== main && r.player_count).map(r =>
        '<a class="other-note" href="/decks/' + encodeURIComponent(r.archetype) + '">' +
        ui.num(r.player_count) + ' players on lists that fit no deck (' + escapeHtml(r.archetype) + ') \u203a</a>').join('');
    },
    renderTable() {
      const all = this.state.stats || [];
      if (!all.length && !(this.state.unknown || []).length) return;
      const q = this.state.search;
      const table = document.getElementById('decks-table');
      const stateHost = document.getElementById('decks-state');
      this._renderUnknown();
      // Results are in but no list is published: say so instead of an empty table.
      if (!all.length) {
        table.hidden = true;
        document.getElementById('decks-longtail').hidden = true;
        stateHost.innerHTML = MetaScope.ui.unpublishedState();
        this._renderControls(all, true);
        return;
      }
      table.hidden = false;
      stateHost.innerHTML = '';
      const byDefault = !q && this.state.chip === 'all' && this.state.sortDir === 'desc' &&
        (this.state.sortKey === 'usage_share' || this.state.sortKey === 'player_count');
      const chipped = this._applyChip(all, this.state.chip);
      const has = s => (s || '').toLowerCase().includes(q);
      const filtered = q ? chipped.filter(r => has(r.archetype) || has(r.display_name) || (r.versions || []).some(has)) : chipped;
      let head = this._sorted(filtered), tail = [], tailShare = 0;
      if (byDefault) {
        const split = splitByUsageThreshold(filtered, 80);
        head = this._sorted(split.head);
        tail = this._sorted(split.tail);
        tailShare = split.tailShare;
      }
      this._renderControls(all, byDefault);
      const mine = MetaScope.ui.myDeck.get();
      const ctx = { mine, all, yours: this._yoursMap(), maxShare: Math.max.apply(null, all.map(r => r.usage_share || 0)) };
      const key = document.getElementById('decks-mine-key');
      if (key) {
        const any = mine && Object.keys(ctx.yours).length;
        key.hidden = !any;
        key.textContent = any ? 'My deck: ' + mine.name + '\u2019s win rate against each row.' : '';
      }
      const tbody = table.querySelector('tbody');
      if (!head.length) {
        tbody.innerHTML = '<tr><td colspan="10" class="muted decks-empty">' +
          (q ? 'No deck matches your search.' : 'No decks meet this filter in the current scope.') +
          ' <button type="button" class="btn btn-ghost decks-clear">Show all decks</button></td></tr>';
        tbody.querySelector('.decks-clear').addEventListener('click', () => {
          this.state.search = ''; this.state.chip = 'all';
          document.getElementById('decks-search').value = '';
          this._setSort('usage_share', 'desc');
        });
      } else {
        tbody.innerHTML = head.map(r => this._rowHtml(r, ctx)).join('');
        fadeInImages(tbody);
        this._wireRows(tbody);
      }
      const tailHost = document.getElementById('decks-longtail');
      const tailTbody = document.getElementById('decks-tail-tbody');
      tailHost.hidden = !tail.length;
      tailTbody.hidden = !(tail.length && this.state.tailOpen);
      tailTbody.innerHTML = tail.map(r => this._rowHtml(r, ctx)).join('');
      if (tail.length) {
        const btn = document.getElementById('decks-longtail-btn');
        btn.textContent = (this.state.tailOpen ? 'Hide' : 'Show') + ' long tail (' + tail.length + ' decks, ' + tailShare.toFixed(1) + '% of meta)';
        btn.classList.toggle('open', this.state.tailOpen);
        btn.setAttribute('aria-expanded', String(this.state.tailOpen));
        fadeInImages(tailTbody);
        this._wireRows(tailTbody);
      }
      _fitStickyTable(table);
    }
  };

  // ---------- Deck detail page ----------
  // ---------- Card sheet ----------
  // One card: picture, name, how it is played, and any effects under it. Touch
  // and click open it; the hover picture stays for a mouse.
  MetaScope.cardSheet = {
    ensure() {
      let el = document.getElementById('card-sheet');
      if (el) return el;
      if (!document.getElementById('sheet-backdrop')) {
        const bd = document.createElement('div');
        bd.id = 'sheet-backdrop'; bd.className = 'sheet-backdrop'; bd.hidden = true;
        document.body.appendChild(bd);
      }
      el = document.createElement('div');
      el.id = 'card-sheet'; el.className = 'sheet'; el.hidden = true;
      el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', 'card-sheet-title');
      el.innerHTML = '<div class="sheet-head"><span class="sheet-title" id="card-sheet-title" tabindex="-1">Card</span>' +
        '<button class="sheet-close" type="button" aria-label="Close">&times;</button></div>' +
        '<div class="sheet-body">' +
        '<div class="cs-head"><span class="cs-art" id="card-sheet-art" hidden></span><div class="cs-facts">' +
        '<p class="card-sheet-sub" id="card-sheet-sub"></p><div id="card-sheet-facts"></div></div></div>' +
        '<div id="card-sheet-body"></div></div>';
      document.body.appendChild(el);
      return el;
    },
    // o: {title, card: {name, set, number}, sub, subHtml, facts: [text], html, onBody}
    open(o, opener) {
      const cur = MetaScope.sheet._open, b = cur && cur.querySelector('.sheet-body');
      MetaScope.sheet._leaving = b ? b.scrollTop : null; // read before the repaint below
      this._paint(o);
      MetaScope.sheet.open('card-sheet', opener, () => this._paint(o));
    },
    _paint(o) {
      const el = this.ensure(), get = id => document.getElementById(id);
      get('card-sheet-title').textContent = o.title;
      const sub = get('card-sheet-sub');
      if (o.subHtml != null) sub.innerHTML = o.subHtml; else sub.textContent = o.sub || '';
      get('card-sheet-facts').innerHTML = (o.facts || []).filter(Boolean).map(f => '<p>' + escapeHtml(f) + '</p>').join('');
      get('card-sheet-body').innerHTML = o.html || '';
      get('card-sheet-body').onclick = o.onBody || null;
      const art = get('card-sheet-art'), gen = (this._gen = (this._gen || 0) + 1);
      art.hidden = !o.card;
      art.className = 'cs-art'; art.innerHTML = '';
      if (o.card) {
        loadCardImage({ card_name: o.card.name, card_set: o.card.set || null, card_number: o.card.number || null }, null, { crossOrigin: 'anonymous' }).then(res => {
          if (gen !== this._gen) return;
          if (!res.url) { art.classList.add('is-missing'); art.textContent = 'No picture yet'; return; }
          const img = new Image();
          img.alt = o.card.name; img.src = res.url;
          art.appendChild(img);
        });
      }
      el.querySelector('.sheet-body').scrollTop = 0;
      if (MetaScope.deckDetail && MetaScope.deckDetail._cardHover) MetaScope.deckDetail._cardHover._hide();
    },
    // A row or thumbnail in a decklist. Extra facts come from the deck page.
    fromRow(row) {
      const name = row.dataset.cardName, q = row.querySelector('.qty, .qty-badge');
      const n = q ? parseInt(q.textContent.replace(/[^0-9]/g, ''), 10) || 0 : 0;
      const dd = MetaScope.deckDetail;
      const facts = dd && dd.state.detail ? dd._cardFacts(name) : [];
      const set = row.dataset.cardSet, num = row.dataset.cardNumber;
      this.open({
        title: name, card: { name, set, number: num },
        sub: q ? (n ? n + (n === 1 ? ' copy' : ' copies') + ' in this list' : 'Not in this list') : '',
        facts: facts.concat(set ? [set + (num ? ' ' + num : '')] : []),
      }, row);
    },
  };

  // ---------- Bottom sheet (side panel at 1024 px and up) ----------
  MetaScope.sheet = {
    _open: null, _opener: null, _bound: false,
    _under: [],   // sheets this one was opened from, oldest first
    _redo: null,  // repaints a sheet whose markup is shared (the card sheet)
    _bind() {
      if (this._bound) return;
      this._bound = true;
      document.addEventListener('keydown', e => { if (e.key === 'Escape' && this._open) this.close(); });
      const bd = document.getElementById('sheet-backdrop');
      if (bd) bd.addEventListener('click', () => this.close());
      document.addEventListener('pointerdown', e => {
        if (!this._open || this._open.contains(e.target) || e.target.id === 'sheet-backdrop') return;
        if (!window.matchMedia('(min-width: 1024px)').matches) return;
        if (e.clientX >= document.documentElement.clientWidth) return; // page scrollbar
        this.close();
      });
    },
    // `redo` repaints this sheet when Back returns to it.
    open(id, opener, redo) {
      const el = document.getElementById(id);
      if (!el) return;
      this._bind();
      const from = this._open;
      if (from && (from !== el || redo)) {
        const body = from.querySelector('.sheet-body');
        this._under.push({ el: from, redo: this._redo, focus: opener || document.activeElement, top: this._leaving != null ? this._leaving : body ? body.scrollTop : 0 });
        MetaScope.ui.layer.deeper(from, el, () => this.close(), () => this._goBack());
      }
      if (from && from !== el) this.close(true);
      if (!this._opener) this._opener = opener || document.activeElement;
      this._open = el; this._redo = redo || null; this._leaving = null;
      if (!from) MetaScope.ui.layer.open(el, () => this.close(), this._opener);
      this._show(el);
      const title = el.querySelector('.sheet-title');
      if (title) title.focus();
    },
    // One step back: the sheet before this one, where the reader left it.
    back() { if (this._under.length) history.back(); else this.close(); },
    _goBack() {
      const was = this._under.pop(), now = this._open;
      if (!was) return;
      if (now !== was.el) { now.classList.remove('is-open'); now.hidden = true; }
      this._open = was.el; this._redo = was.redo;
      MetaScope.ui.layer.shown(now, was.el);
      if (was.redo && now === was.el) was.redo();
      this._show(was.el);
      const body = was.el.querySelector('.sheet-body');
      if (body) body.scrollTop = was.top;
      const f = was.focus && was.focus.isConnected && was.el.contains(was.focus) ? was.focus : was.el.querySelector('.sheet-title');
      if (f) f.focus({ preventScroll: true });
    },
    _show(el) {
      el.hidden = false;
      void el.offsetWidth;
      el.classList.add('is-open');
      const bd = document.getElementById('sheet-backdrop');
      if (bd) bd.hidden = false;
      document.body.classList.add('sheet-open');
      const closeBtn = el.querySelector('.sheet-close');
      if (closeBtn) closeBtn.onclick = () => this.close();
      const head = el.querySelector('.sheet-head');
      let bk = head && head.querySelector('.sheet-back');
      if (head && !bk) {
        bk = document.createElement('button');
        bk.type = 'button'; bk.className = 'sheet-back'; bk.textContent = '\u2039';
        bk.setAttribute('aria-label', 'Back');
        bk.onclick = () => this.back();
        head.insertBefore(bk, head.firstChild);
      }
      if (bk) bk.hidden = !this._under.length;
    },
    close(keepBackdrop) {
      const el = this._open;
      if (!el) return;
      el.classList.remove('is-open');
      el.hidden = true;
      this._open = null;
      if (keepBackdrop) return;
      this._under = []; this._redo = null;
      const bd = document.getElementById('sheet-backdrop');
      if (bd) bd.hidden = true;
      document.body.classList.remove('sheet-open');
      const opener = this._opener;
      this._opener = null;
      MetaScope.ui.layer.closed(el, { keepFocus: true });
      if (opener && opener.isConnected && opener.focus) opener.focus();
    },
  };

  MetaScope.deckDetail = {
    state: { archetype: '', detail: null, sortKey: 'games', sortDir: 'desc',
             matchupView: 'table', neighbors: null },
    _loadGen: 0,
    _playerGen: 0,
    _consensusView: 'list',
    _individualView: 'list',
    _individualCards: [],
    _individualPlayerName: '',
    async init() {
      this.state.archetype = decodeURIComponent(document.getElementById('archetype-data').value);
      if (MetaScope.cardSheet) MetaScope.cardSheet.ensure();
      // The strip under the verdict always shows the division on screen, whoever
      // changed it (header tabs, phone sheet or the strip itself).
      const paintStrip = () => document.querySelectorAll('#division-strip .division-cell').forEach(c => {
        const on = c.dataset.division === getDivision();
        c.classList.toggle('active', on);
        c.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      if (document.addEventListener) {
        document.addEventListener('md:scope', paintStrip);
        document.addEventListener('md:coverage', () => { this.renderSample(); this._renderUnknownNote(); });
        document.addEventListener('md:mydeck', () => this.renderPin());
      }
      this._initPin();
      // Back to a deck lands where the reader left it. The browser cannot do
      // this alone: the page is still short when it tries.
      const posKey = 'mdDeckY:' + ((window.location || {}).pathname || '');
      let backY = 0;
      try {
        const nav = performance.getEntriesByType('navigation')[0];
        if (nav && nav.type === 'back_forward') backY = Number(sessionStorage.getItem(posKey)) || 0;
      } catch (e) { /* ignore */ }
      const on = (t, fn, o) => { if (window.addEventListener) window.addEventListener(t, fn, o); };
      on('pagehide', () => {
        try { sessionStorage.setItem(posKey, String(Math.round(window.scrollY))); } catch (e) { /* ignore */ }
      });
      ['wheel', 'touchmove', 'keydown'].forEach(t => on(t, () => { backY = 0; }, { once: true, passive: true }));
      await initDivisionTabs(() => this.load());
      paintStrip();
      await this.load();
      if (backY) requestAnimationFrame(() => window.scrollTo(0, backY));
      makeSortable(document.getElementById('matchup-table'), (k, d, n) => {
        this.state.sortKey = k; this.state.sortDir = d; this.state.sortNumeric = n;
        this.state.matchupSort = null;
        this.renderMatchupTable();
      });
      const moreSort = document.getElementById('matchup-sort-more');
      if (moreSort) moreSort.addEventListener('change', () => {
        const [key, dir] = moreSort.value.split(':');
        if (!key) return;
        this.state.sortKey = key; this.state.sortDir = dir; this.state.sortNumeric = key !== 'opponent';
        this.state.matchupSort = null;
        document.querySelectorAll('#matchup-table thead th').forEach(o => {
          o.classList.remove('sort-asc', 'sort-desc'); o.removeAttribute('aria-sort');
          if (o.dataset.sort === key) { o.classList.add('sort-' + dir); o.setAttribute('aria-sort', dir === 'asc' ? 'ascending' : 'descending'); }
        });
        this.renderMatchupTable();
      });
      document.querySelectorAll('#matchup-sort .seg-btn').forEach(b => {
        b.addEventListener('click', () => {
          this.state.matchupSort = b.dataset.sort;
          document.querySelectorAll('#matchup-table thead th').forEach(o => o.classList.remove('sort-asc', 'sort-desc'));
          this.renderMatchupTable();
        });
      });
      // Wire prev/next deck navigation.
      const prevBtn = document.getElementById('deck-prev-btn');
      const nextBtn = document.getElementById('deck-next-btn');
      if (prevBtn) prevBtn.addEventListener('click', () => this._goNeighbor('prev'));
      if (nextBtn) nextBtn.addEventListener('click', () => this._goNeighbor('next'));
      // Wire standings (bar/table) view toggle in The full numbers.
      this.state.standingsView = 'bar';
      initSegToggle('#standings-view-toggle', this.state.standingsView, (newMode) => {
        this.state.standingsView = newMode;
        document.querySelectorAll('#standings-view-toggle .seg-btn').forEach(b => {
          b.setAttribute('aria-selected', b.dataset.mode === newMode ? 'true' : 'false');
        });
        this._showStandingsView();
      });
      // Charts draw only once the disclosure is open (Plotly needs a visible box).
      const detailsEl = document.getElementById('deck-details-details');
      if (detailsEl) detailsEl.addEventListener('toggle', () => { if (detailsEl.open) this.renderViz(); });

      // --- Verdict explanations, matchup sheet, player picker ---
      document.querySelectorAll('.verdict-tile[data-explain]').forEach(tile => {
        tile.addEventListener('click', () => this.openExplain(tile.dataset.explain, tile));
      });
      document.querySelectorAll('.grain-toggle .seg-btn').forEach(b => b.addEventListener('click', () => this.setGrain(b.dataset.grain)));
      this._paintGrain();
      const searchEl = document.getElementById('matchup-search');
      if (searchEl) searchEl.addEventListener('input', () => this.renderMatchupTable());
      document.querySelectorAll('#matchup-chips .chip').forEach(chip => {
        chip.addEventListener('click', () => {
          this.state.matchupFilter = chip.dataset.filter;
          document.querySelectorAll('#matchup-chips .chip').forEach(c =>
            c.classList.toggle('is-active', c === chip));
          this.renderMatchupTable();
        });
      });
      const browse = document.getElementById('players-browse');
      if (browse) browse.addEventListener('click', () => this.openPlayerSheet(browse));
      const psearch = document.getElementById('player-search');
      if (psearch) psearch.addEventListener('input', () => { this.state.pickerShown = 50; this.renderPickerList(); });
      const pmore = document.getElementById('picker-more');
      if (pmore) pmore.addEventListener('click', () => { this.state.pickerShown = (this.state.pickerShown || 50) + 50; this.renderPickerList(); });
      document.querySelectorAll('#player-chips .chip').forEach(chip => {
        chip.addEventListener('click', () => {
          if (chip.dataset.div) {
            this.state.pickerDiv = this.state.pickerDiv === chip.dataset.div ? '' : chip.dataset.div;
          } else {
            this.state.pickerTop = Number(chip.dataset.top) || 0;
          }
          this.state.pickerShown = 50;
          this._syncPickerChips();
          this.renderPickerList();
        });
      });
      const coreGallery = document.getElementById('core-gallery');
      if (coreGallery) coreGallery.addEventListener('click', () => this.openBaselineViewer(coreGallery));

      // --- Baseline copy / save ---
      const consensusDownBtn = document.getElementById('download-consensus-btn');
      const consensusCopyBtn = document.getElementById('copy-consensus-btn');
      const coreCopy = document.getElementById('copy-core-sheet');
      const coreSave = document.getElementById('download-core-sheet');
      if (coreCopy) coreCopy.addEventListener('click', () => { if (consensusCopyBtn) consensusCopyBtn.click(); });
      if (coreSave) coreSave.addEventListener('click', () => { if (consensusDownBtn) consensusDownBtn.click(); });
      if (consensusCopyBtn) {
        consensusCopyBtn.addEventListener('click', async () => {
          const list = this._baselineCards();
          if (!list.length) return;
          const text = this._toPtcgLiveText(list.map(c => Object.assign({}, c)));
          try {
            await navigator.clipboard.writeText(text);
            // The core is not a full deck: say how much of the 60 was copied.
            const done = 'Copied ' + list.reduce((n, c) => n + c.quantity, 0) + '/60';
            [consensusCopyBtn, coreCopy].forEach(b => {
              if (!b) return;
              b.textContent = done;
              setTimeout(() => { if (b.isConnected) b.textContent = 'Copy list'; }, 2000);
            });
          } catch (_) { toast('Could not copy — try selecting text manually.', 'error'); }
        });
      }
      if (consensusDownBtn) {
        consensusDownBtn.addEventListener('click', () => {
          const cards = this._baselineCards().map(c => Object.assign({}, c));
          if (!cards.length) return;
          this._downloadDeckGallery(cards, this.state.archetype, 'baseline', consensusDownBtn);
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
          if (indivDownBtn) indivDownBtn.hidden = false;
        } else {
          this._renderDeckGallery(host, this._individualCards, { diff: true });
          if (indivDownBtn) indivDownBtn.hidden = false;
        }
      });
      if (indivCopyBtn) {
        indivCopyBtn.addEventListener('click', async () => {
          const cards = this._individualCards.map(c => Object.assign({}, c));
          const selectedName = this._individualPlayerName;
          if (!cards.length) return;
          const text = this._toPtcgLiveText(cards);
          try {
            await navigator.clipboard.writeText(text);
            const orig = indivCopyBtn.textContent;
            indivCopyBtn.textContent = 'Copied';
            setTimeout(() => {
              if (indivCopyBtn.isConnected && this._individualPlayerName === selectedName) indivCopyBtn.textContent = orig;
            }, 2000);
          } catch (_) { toast('Could not copy — try selecting text manually.', 'error'); }
        });
      }
      if (indivDownBtn) {
        indivDownBtn.addEventListener('click', () => {
          const cards = this._individualCards.map(c => Object.assign({}, c));
          const playerName = this._individualPlayerName;
          if (cards.length) this._downloadDeckGallery(cards, this.state.archetype, playerName, indivDownBtn);
        });
      }
    },
    _goNeighbor(dir) {
      const n = this.state.neighbors;
      if (!n) return;
      const target = dir === 'prev' ? n.prev : n.next;
      if (target) window.location.href = '/decks/' + encodeURIComponent(target);
    },
    // The name people read. Links and requests keep state.archetype.
    _name() {
      const d = this.state.detail || {};
      return d.display_name || this.state.archetype;
    },
    _isUnknown() { return !!(MetaScope.ui && MetaScope.ui.isUnknown(this.state.archetype)); },
    // Rounds on a usual Day 1 in this division (9 for Masters).
    _rounds() { return Number(((this.state.detail || {}).rounds || {})['1']) || 9; },
    // "0.6 rounds": the unit is always said.
    _facesText(n) { return MetaScope.ui.faces(n).replace('~', '') + ' rounds'; },
    // Every opponent with a name: unpublished lists are not a matchup.
    _namedMatchups() {
      const all = this._signals().all || [];
      return MetaScope.ui ? all.filter(r => !MetaScope.ui.isUnknown(r.opponent)) : all;
    },
    _faces(r) {
      if (r.expected_faces != null) return Number(r.expected_faces);
      return Number(r.opp_share || 0) * this._rounds() / 100;
    },
    // Families or versions: one choice for the headline, the bar, the rows and
    // the full list, so they always add up. Remembered on this device.
    _grain() {
      if (!(this.state.detail || {}).signals_family) return 'variant';
      if (!this._grainNow) { try { this._grainNow = localStorage.getItem('mdMatchupGrain'); } catch (e) { /* private mode */ } }
      return this._grainNow === 'variant' ? 'variant' : 'family';
    },
    setGrain(g) {
      if (this._grainNow === g) return;
      this._grainNow = g;
      try { localStorage.setItem('mdMatchupGrain', g); } catch (e) { /* private mode */ }
      this._paintGrain();
      if (!this.state.detail) return;
      this.renderHeadlines();
      this.renderSignals();
      this.renderRounds();
      this.renderMatchupTable();
    },
    _paintGrain() {
      const g = this.state.detail ? this._grain() : (this._grain(), this._grainNow === 'variant' ? 'variant' : 'family');
      document.querySelectorAll('.grain-toggle').forEach(t => {
        t.hidden = !!this.state.detail && !this.state.detail.signals_family;
        t.querySelectorAll('.seg-btn').forEach(b => {
          const on = b.dataset.grain === g;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
      });
    },
    _signals(grain) {
      const d = this.state.detail || {};
      return ((grain || this._grain()) === 'family' && d.signals_family) || d.signals || { all: [], favorable: [], unfavorable: [] };
    },
    _oppName(r) { return r.mirror && this._grain() === 'family' ? 'Mirror' : r.display_name || r.opponent; },
    _initPin() {
      const b = document.getElementById('deck-pin');
      if (!b || !MetaScope.ui) return;
      if (this._isUnknown()) { b.hidden = true; return; }
      b.addEventListener('click', () => {
        const my = MetaScope.ui.myDeck, on = my.is(this.state.archetype);
        my.set(on ? null : this.state.archetype, this._name());
        toast(on ? 'Unpinned' : this._name() + ' is my deck. The matchup grid opens on it, and every list marks it.', 'success');
      });
      this.renderPin();
    },
    renderPin() {
      const b = document.getElementById('deck-pin');
      if (!b || !MetaScope.ui) return;
      const on = MetaScope.ui.myDeck.is(this.state.archetype);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      const t = b.querySelector('.pin-text');
      if (t) t.innerHTML = on ? 'My deck' : 'Pin as<br>my deck';
      b.setAttribute('aria-label', on ? 'My deck, pinned' : 'Pin as my deck');
      b.title = on ? 'This is your deck. Tap to unpin.' : 'Pin this as your deck on this device';
    },
    _renderUnknownNote() {
      const note = document.getElementById('unknown-deck-note');
      if (note) {
        const s = (this.state.detail || {}).summary || {};
        note.hidden = !this._isUnknown();
        if (!note.hidden) {
          const wait = MetaScope.state.unpublished || [], ev = wait.map(e => e.city || e.name).filter(Boolean);
          const day = d => { const t = new Date(String(d).slice(0, 10) + 'T00:00:00Z'); return isNaN(t) ? '' : t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); };
          note.innerHTML = '<strong>This is not a deck.</strong><span>' + (s.player_count ? MetaScope.ui.num(s.player_count) + ' players' : 'Some players') +
            ' have results but no published list' + (ev.length ? ' (mostly ' + escapeHtml(ev.slice(0, 2).join(' and ')) + ')' : '') +
            '. They get no tier, trend or matchups here, and they move to their real decks once lists are out.</span>' +
            (wait.length ? '<strong class="wait-h">Events waiting on lists</strong><ul class="wait-list">' + wait.map(e => '<li><span>' + escapeHtml(e.city || e.name) + '</span><span>' + (e.date ? day(e.date) + ' \u00b7 ' : '') +
              MetaScope.ui.num(e.players) + ' players' + (e.status === 'partial' ? ', some lists in' : '') + '</span></li>').join('') + '</ul>' : '') +
            '<a class="btn btn-ghost" href="/decks">All decks</a>';
        }
      }
    },
    // One short line in the hero; the full sentence lives in the explain sheet.
    async renderSample() {
      const el = document.getElementById('deck-sample');
      if (!el || !MetaScope.ui) return;
      try {
        const f = await api('/api/field-summary?division=' + getDivision() + '&merge=family');
        if (!f) return;
        this.state.field = f;
        const n = MetaScope.ui.num;
        if (!f.events) { el.textContent = ''; return; } // the page below says why
        el.textContent = n(f.events) + (f.events === 1 ? ' event' : ' events') + ' \u00b7 ' + n(f.total_players) + ' players' + (f.thin ? ' \u00b7 thin sample' : '') +
          // A day picked on the dashboard does not apply here: say so.
          (getDay() !== 'all' && !document.getElementById('day-tabs') ? ' \u00b7 all days' : '');
        el.classList.toggle('is-thin', !!f.thin);
        this.renderViz();
      } catch (e) { el.textContent = ''; }
    },
    // Under 70% of the field behind it, the first tile says so itself.
    _thinField(v) { return v.weighted !== false && v.field_coverage != null && v.field_coverage < 70; },
    openExplain(key, opener) {
      const v = (this.state.detail || {}).verdict || {}, ui = MetaScope.ui;
      const cov = document.getElementById('explain-coverage');
      if (cov) {
        cov.hidden = v.field_coverage == null;
        cov.textContent = v.field_coverage == null ? '' : (this._thinField(v) ? 'Thin: covers ' : 'Covers ') + Math.round(v.field_coverage) +
          '% of the field. The rest are decks it has met too few times to count.';
      }
      const now = document.getElementById('explain-trend-now'), t = v.trend || {};
      if (now) {
        const ok = t.recent_share != null && t.baseline_share != null && !this._isUnknown();
        now.hidden = !ok;
        now.textContent = ok ? 'Now ' + ui.pct(t.recent_share) + ', against ' + ui.pct(t.baseline_share) + ' over the whole period.' : '';
      }
      MetaScope.sheet.open('verdict-sheet', opener);
      document.querySelectorAll('#verdict-sheet .explain').forEach(s => s.classList.toggle('is-asked', s.id === 'explain-' + key));
      const target = document.getElementById('explain-' + key);
      if (target) target.scrollIntoView({ block: 'nearest' });
    },
    _shortEvent(name) {
      return String(name || '').replace(/^(Regional|World) Championship\s+/i, '');
    },
    _setHead(sectionId, text, sub) {
      const h = document.querySelector('#' + sectionId + ' .headline');
      if (h) { h.textContent = text || ''; h.hidden = !text; }
      const hs = document.querySelector('#' + sectionId + ' .headline-sub');
      if (hs) { hs.textContent = sub || ''; hs.hidden = !sub; }
    },
    renderHeadlines() {
      const hl = (this.state.detail || {}).headlines || {};
      this._setHead('matchup-signals', this._grain() === 'variant' && 'matchups_versions' in hl ? hl.matchups_versions : hl.matchups, hl.matchups_sub);
      this._setHead('build-section', hl.build);
      const wide = (this.state.detail || {}).choices_scope;
      this._setHead('version-section', wide ? 'Across all ' + wide.display_name + ' decks' : hl.version);
      this._setHead('featured-lists', hl.lists);
    },
    renderRecord() {
      const d = this.state.detail || {};
      const s = d.summary || {};
      const line = document.getElementById('record-line');
      if (line) {
        const games = Number(s.games) || 0;
        line.hidden = !games;
        const n = v => Number(v || 0).toLocaleString('en-US');
        line.textContent = games
          ? n(s.wins) + ' W, ' + n(s.losses) + ' L, ' + n(s.ties) + ' T \u00b7 ' +
            Math.round((s.ties || 0) / games * 100) + '% ties \u00b7 ' + games.toLocaleString('en-US') + ' games'
          : '';
      }
      const byDiv = {};
      (d.divisions || []).forEach(x => { byDiv[x.division] = x; });
      document.querySelectorAll('#division-strip .division-cell').forEach(cell => {
        const x = byDiv[cell.dataset.division] || { games: 0 };
        const txt = cell.querySelector('.div-cell-text');
        if (!txt) return;
        const games = Number(x.games) || 0;
        if (!games) txt.innerHTML = '<span class="div-cell-muted">no lists yet</span>';
        else if (games < 30) txt.innerHTML = '<span class="div-cell-muted">' + games + ' games</span>';
        else txt.innerHTML = '<b>' + Number(x.win_rate).toFixed(1) + '%</b><span class="div-cell-win">win</span><span class="div-cell-muted">' +
          Number(x.usage_share).toFixed(1) + (this._isUnknown() ? '% of players' : '% of field') + '</span>';
      });
    },
    _signalRow(r, over) {
      const arrow = r.bucket === 'favorable' ? '\u25B2' : r.bucket === 'unfavorable' ? '\u25BC' : '\u25B6';
      return MetaScope.signalRow({
        cls: r.bucket, thin: r.thin, extraClass: over ? 'signal-row--over' : '', name: r.display_name || r.opponent, href: '/decks/' + encodeURIComponent(r.opponent),
        rateText: arrow + ' ' + Number(r.win_rate).toFixed(1) + '%', barPct: MetaScope.barPct(r.win_rate),
        meta: Number(r.games).toLocaleString('en-US') + ' games \u00b7 ' + this._facesText(this._faces(r)),
      });
    },
    // ---- One matchup, opened from a row, the strip or a table ----
    openPair(opponent, opener, extra, grain) {
      const d = this.state.detail || {};
      grain = grain || this._grain();
      const r = (this._signals(grain).all || []).find(x => x.opponent === opponent) || null;
      const faces = r ? MetaScope.ui.faces(this._faces(r)) + ' of ' + this._rounds() + ' rounds' : '';
      const x = Object.assign({}, r ? { rate: r.win_rate, games: r.games, wins: r.wins, losses: r.losses, ties: r.ties, faces,
        opponentName: r.display_name || r.opponent } : {}, extra || {});
      if (r && r.mirror && grain === 'family') x.mirror = true;
      MetaScope.pairSheet.open(Object.assign({
        deck: this.state.archetype, deckName: this._name(), opponent: opponent, merge: 'family',
        exact: grain === 'variant',
        cards: r && d.card_lift_available ? () => this.openCardSheet(null, opener, opponent, grain) : null,
      }, x), opener);
    },
    // Plain taps open the matchup sheet; a modified click still follows the link.
    _pairLinks(host, extraFor, grain) {
      if (!host) return;
      host.onclick = e => {
        if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        const a = e.target.closest('a.signal-row[href], a.archetype-link');
        if (!a || !host.contains(a)) return;
        const m = (a.getAttribute('href') || '').match(/^\/decks\/([^?#]+)/);
        if (!m) return;
        e.preventDefault();
        const name = decodeURIComponent(m[1]);
        this.openPair(name, a, extraFor ? extraFor(name) : null, grain);
      };
    },
    _roundUrl(field, event) {
      return '/api/decks/' + encodeURIComponent(this.state.archetype) + '/round?field=' + field +
        '&event=' + encodeURIComponent(event) + '&division=' + encodeURIComponent(getDivision());
    },
    _roundBucket(r) { return r.mirror ? 'even' : r.estimated ? 'even' : r.bucket || MetaScope.ui.bucket(r.win_rate); },

    // ---------- Your 9 rounds ----------
    // One bar, as long as the day, drawn from the same rows as the list under
    // it. Each block is a deck you expect to meet and its width is how many
    // rounds you will spend on it. Orange loses, grey is even, blue wins;
    // hatched blocks have too few games to call.
    _roundSegs() {
      const n = this._rounds(), MIN = 0.15; // rounds; thinner blocks are pooled
      const segs = [], pool = {}, mirror = { n: 0 };
      let met = 0;
      this._namedMatchups().forEach(r => {
        const f = this._faces(r);
        if (!(f > 0)) return;
        met += f;
        if (r.mirror) { mirror.n += f; mirror.name = r.opponent; return; }
        const k = r.eligible ? r.bucket : 'guess';
        if (f < MIN) { (pool[k] = pool[k] || { n: 0, c: 0 }).n += f; pool[k].c += 1; return; }
        segs.push({ r, name: r.display_name || r.opponent, n: f, k, soft: k === 'guess' || r.thin });
      });
      if (mirror.n) segs.push({ mirror: true, name: 'Mirror', opponent: mirror.name, n: mirror.n, k: 'even' });
      // Decks in the field this one has not met yet belong with the few games.
      const rest = n - met;
      if (rest > 0.05) { (pool.guess = pool.guess || { n: 0, c: 0 }).n += rest; }
      const order = { unfavorable: 0, even: 1, favorable: 2, guess: 3 };
      const word = { unfavorable: 'losing', even: 'even', favorable: 'winning' };
      Object.keys(pool).forEach(k => segs.push({ pooled: true, k, n: pool[k].n, soft: k === 'guess',
        name: k === 'guess' ? 'Everyone else' : pool[k].c + ' smaller' , say: k === 'guess' ? 'Everyone else, too few games to call' : pool[k].c + ' smaller ' + word[k] + (pool[k].c === 1 ? ' matchup' : ' matchups') }));
      return segs.sort((a, b) => order[a.k] - order[b.k] || (a.pooled ? 1 : 0) - (b.pooled ? 1 : 0) || b.n - a.n);
    },
    renderRounds() {
      const host = document.getElementById('rounds-strip');
      const sub = document.querySelector('#matchup-signals .headline-sub');
      if (!host || !this.state.detail) return;
      const nobody = !((this.state.detail.summary || {}).player_count);
      const p = this.state.detail.projection, segs = p && !nobody && !this._isUnknown() ? this._roundSegs() : [];
      // No projection: the strip steps aside and the server's one-line text stays.
      if (!segs.length) {
        host.hidden = true; host.innerHTML = '';
        if (sub) sub.hidden = !sub.textContent || nobody || this._isUnknown();
        return;
      }
      if (sub) sub.hidden = true;
      host.hidden = false;
      const total = segs.reduce((s, x) => s + x.n, 0) || 1;
      const sum = k => segs.filter(x => x.k === k).reduce((s, x) => s + x.n, 0);
      const tip = x => (x.say || x.name) + ', ' + (x.n < 0.05 ? 'under 0.1' : 'about ' + x.n.toFixed(1)) + (x.n.toFixed(1) === '1.0' ? ' round' : ' rounds') +
        (x.mirror ? ', the same deck as yours' : x.pooled ? '' : x.k === 'guess' ? ', too few games to call'
          : ', ' + Number(x.r.win_rate).toFixed(1) + '% win rate' + (x.soft ? ' from few games' : ''));
      const range = p.low !== p.high ? ' (' + p.low.toFixed(1) + ' to ' + p.high.toFixed(1) + ')' : '';
      const key = (k, label) => sum(k) >= 0.05 ? '<li><i class="' + (k === 'guess' ? 'is-soft' : 'rseg--' + k) + '"></i>' + label + ' <b>' + sum(k).toFixed(1) + '</b></li>' : '';
      host.innerHTML =
        '<div class="rounds-head"><h3>Your ' + p.rounds + ' rounds</h3>' +
          (segs.every(x => x.mirror || x.k === 'guess') ? '<p>too few games to project</p></div>'
            : '<p>about <b>' + p.expected_wins.toFixed(1) + ' wins</b>' + range + '</p></div>') +
        '<div class="rounds-bar" role="group" aria-label="Who you meet in ' + p.rounds + ' rounds, widest first within each colour">' +
          segs.map((x, i) => '<button type="button" class="rseg rseg--' + (x.mirror ? 'mirror' : x.k) + (x.soft ? ' is-soft' : '') + '" data-i="' + i + '" tabindex="' + (i ? -1 : 0) + '"' +
            ' style="width:' + (x.n / total * 100).toFixed(3) + '%" title="' + escapeHtml(tip(x)) + '" aria-label="' + escapeHtml(tip(x)) + '"><span>' + escapeHtml(x.name) + '</span></button>').join('') +
        '</div><div class="rounds-rule" style="--n:' + p.rounds + '" aria-hidden="true"></div>' +
        '<ul class="rounds-key">' + key('unfavorable', 'Loses') + key('even', 'Even') + key('favorable', 'Wins') + key('guess', 'Few games') + '</ul>' +
        '<p class="rounds-note">Each number is how many rounds you meet it, of ' + p.rounds + '.</p>';
      const bar = host.querySelector('.rounds-bar');
      const btns = Array.from(bar.querySelectorAll('.rseg'));
      // A name is printed only where all of it fits.
      const fit = () => btns.forEach(b => { const t = b.firstChild; t.classList.remove('is-out'); t.classList.toggle('is-out', t.offsetWidth > b.clientWidth - 6); });
      fit();
      if (this._roundsObs) this._roundsObs.disconnect();
      if (window.ResizeObserver) { this._roundsObs = new ResizeObserver(fit); this._roundsObs.observe(bar); }
      bar.onclick = e => {
        const b = e.target.closest('.rseg');
        // Too thin for a finger, or beside the blocks: show the whole day as a
        // list. A key press (detail 0) already sits on one block.
        if (!b || (e.detail && b.offsetWidth < 24)) { this.openRoundSheet(b || btns[0]); return; }
        const x = segs[Number(b.dataset.i)];
        if (x.pooled) this.openMatchupSheet(b, { unfavorable: 'struggles', even: 'even', favorable: 'wins', guess: 'thin' }[x.k]);
        else this.openPair(x.mirror ? x.opponent : x.r.opponent, b, x.mirror ? this._mirrorPair() : null);
      };
      bar.onkeydown = e => {
        const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
        const i = btns.indexOf(document.activeElement);
        if (!step || i < 0 || !btns[i + step]) return;
        e.preventDefault();
        btns[i].tabIndex = -1; btns[i + step].tabIndex = 0; btns[i + step].focus();
      };
    },
    // The mirror is the whole deck against itself, whichever view is on.
    _mirrorPair() {
      const rows = (this._signals('family').all || []).filter(r => r.mirror), one = rows.length === 1 ? rows[0] : null;
      const f = this._namedMatchups().filter(r => r.mirror).reduce((n, r) => n + this._faces(r), 0);
      return { mirror: true, exact: false, opponent: this.state.archetype, games: this._signals('family').mirror_games || 0,
        ties: one && one.wins == null ? one.ties : null, faces: MetaScope.ui.faces(f) + ' of ' + this._rounds() + ' rounds' };
    },
    renderSignals() {
      const body = document.getElementById('signals-body');
      if (!body) return;
      const d = this.state.detail || {};
      const sg = this._signals();
      const all = this._namedMatchups();
      if (!all.length) {
        const n = ((d.summary || {}).player_count) || 0;
        if (this._isUnknown()) {
          body.innerHTML = '<p class="signal-empty">No matchups here. We do not know what these players brought, so their games cannot be sorted by deck.</p>';
          return;
        }
        if (!n) { body.innerHTML = '<p class="signal-empty">No published list in this division runs ' + escapeHtml(this._name()) + ' yet.</p>'; return; }
        body.innerHTML = '<p class="signal-empty">Not enough rounds to call this one yet. Only ' + n +
          ' players brought it, so any matchup number would be a guess. Check back after the next event.</p>';
        return;
      }
      if (this._isUnknown()) {
        body.innerHTML = '<p class="signal-empty">No matchups here. We do not know what these players brought, so their games cannot be sorted by deck.</p>';
        return;
      }
      // Up to 8 rows a side. A phone shows 14 in all, so the page keeps its
      // length; the rest are one tap away in the full list.
      const ns = Math.min(8, (sg.unfavorable || []).length), nw = Math.min(8, (sg.favorable || []).length);
      const over = Math.max(0, ns + nw - 14), offS = Math.min(over, Math.max(0, ns - 7));
      const cap = { 'signals-struggles': ns - offS, 'signals-wins': nw - (over - offS) };
      const group = (id, label, rows, empty) => '<div class="signal-group" id="' + id + '">' +
        '<h3 class="signal-group-label signal-group-label--rows"><span>' + label + '<small> \u00b7 most faced first</small></span><span class="signal-hint">' +
          (id === 'signals-struggles' ? 'win rate, line at 50%' : 'its win rate') + '</span></h3>' +
        (rows.length ? rows.slice(0, 8).map((r, i) => this._signalRow(r, i >= cap[id])).join('') : '<p class="signal-empty">' + empty + '</p>') +
        '</div>';
      body.innerHTML =
        group('signals-struggles', 'Where it struggles', sg.unfavorable || [], 'No deck beats this one often enough to call yet.') +
        group('signals-wins', 'Where it wins', sg.favorable || [], 'No clear favourable matchups yet.') +
        '<div class="btn-row signals-actions">' +
        '<button class="btn btn-ghost" id="matchups-see-all" type="button">See all ' + all.length + ' matchups</button>' +
        '<button class="btn btn-ghost" id="round-by-round" type="button">Round by round</button>' +
        '</div>';
      this._pairLinks(body);
      const btn = document.getElementById('matchups-see-all');
      if (btn) btn.addEventListener('click', () => this.openMatchupSheet(btn));
      const rbtn = document.getElementById('round-by-round');
      if (rbtn) rbtn.addEventListener('click', () => this.openRoundSheet(rbtn));
    },
    openRoundSheet(opener) {
      const st = this.state;
      st.roundField = st.roundField || 1;
      st.roundEvent = st.roundEvent || 'avg';
      if (!this._roundWired) {
        this._roundWired = true;
        document.getElementById('round-field').addEventListener('click', (e) => {
          const b = e.target.closest('[data-field]');
          if (!b) return;
          st.roundField = parseInt(b.dataset.field, 10);
          this.loadRound();
        });
        document.getElementById('round-event-size').addEventListener('change', (e) => {
          st.roundEvent = e.target.value;
          this.loadRound();
        });
      }
      MetaScope.sheet.open('round-sheet', opener);
      this.loadRound(200); // rows land once the sheet has stopped moving
    },
    async loadRound(settle) {
      const st = this.state;
      const rows = document.getElementById('round-rows');
      const seq = (this._roundSeq = (this._roundSeq || 0) + 1);
      document.querySelectorAll('#round-field [data-field]').forEach(b =>
        b.classList.toggle('is-active', parseInt(b.dataset.field, 10) === st.roundField));
      document.getElementById('round-note').hidden = st.roundField !== 2;
      const est = document.getElementById('round-est');
      if (est) est.hidden = true;
      rows.innerHTML = MetaScope.ui.skeleton(8, 40);
      let d;
      try {
        [d] = await Promise.all([api(this._roundUrl(st.roundField, st.roundEvent), { timeoutMs: 30000 }), settle ? _sleep(settle) : null]);
      } catch (e) {
        if (seq === this._roundSeq) MetaScope.ui.errorState(rows, 'the round projection', () => this.loadRound());
        return;
      }
      if (seq !== this._roundSeq) return;
      document.getElementById('round-sheet-title').textContent = 'Round by round \u00b7 ' + this._name();
      document.getElementById('round-summary').textContent = 'Expected ' + d.expected_wins.toFixed(1) + ' wins of ' + d.rounds +
        ' (' + d.low.toFixed(1) + ' to ' + d.high.toFixed(1) + ') in ' + d.event.label;
      const sel = document.getElementById('round-event-size');
      const cur = String(st.roundEvent);
      sel.innerHTML = '<option value="avg">Average event (' + (d.event.id === 'avg' ? d.event.players : '') + ' players)</option>' +
        (d.events || []).map(e => '<option value="' + e.id + '">' + escapeHtml(e.name) + ' (' + e.players + ' players)</option>').join('');
      if (d.event.id === 'avg') {
        const avgPlayers = d.event.players;
        sel.options[0].textContent = 'Average event (' + avgPlayers + ' players)';
        this._roundAvgPlayers = avgPlayers;
      } else {
        sel.options[0].textContent = 'Average event (' + (this._roundAvgPlayers || '') + ' players)';
      }
      sel.value = cur;
      const row = (r) => {
        const cls = this._roundBucket(r);
        const arrow = cls === 'favorable' ? '\u25B2' : cls === 'unfavorable' ? '\u25BC' : '\u25B6';
        const rateTxt = r.mirror ? '\u2014' : arrow + ' ' + r.win_rate.toFixed(1) + '%' + (r.estimated ? ' <small class="est">est.</small>' : '');
        const tip = r.estimated ? 'Fewer than ' + d.floor_games + ' games, so this uses the deck\'s rate against the whole field.' : '';
        return MetaScope.signalRow({
          cls: cls, thin: !r.mirror && r.thin && r.games > 0, extraClass: r.mirror || !r.games ? 'signal-row--thin' : '',
          // Range marks belong to a measured rate, never to an estimate.
          rate: r.mirror || r.estimated ? null : r.win_rate, games: r.games,
          name: r.mirror ? 'Mirror' : r.display_name || r.opponent, href: '/decks/' + encodeURIComponent(r.opponent),
          rateText: rateTxt, barPct: MetaScope.barPct(r.win_rate), title: tip,
          ariaLabel: (r.mirror ? 'Mirror' : r.display_name || r.opponent) + (r.mirror ? '' : ', ' + r.win_rate.toFixed(1) + '%'),
          meta: this._facesText(r.expected_faces) + (r.games ? ' \u00b7 ' + Number(r.games).toLocaleString('en-US') + ' games' : ''),
        });
      };
      const ee = d.everyone_else;
      rows.innerHTML = d.rows.map(row).join('') + MetaScope.signalRow({
        cls: 'even', thin: false, extraClass: 'signal-row--thin round-else',
        name: 'Everyone else \u00b7 ' + ee.share.toFixed(1) + '% of the field',
        rateText: ee.win_rate.toFixed(1) + '%', barPct: MetaScope.barPct(ee.win_rate),
        meta: this._facesText(ee.expected_faces),
      });
      if (est) {
        est.hidden = !d.rows.some(r => r.estimated && !r.mirror);
        est.textContent = 'est. means fewer than ' + d.floor_games + ' games, so the deck\u2019s rate against the whole field stands in.';
      }
      this._pairLinks(rows, name => {
        const r = d.rows.find(x => x.opponent === name);
        if (!r) return null;
        const faces = { faces: MetaScope.ui.faces(r.expected_faces) + ' of ' + d.rounds + ' rounds' };
        return r.mirror ? Object.assign(this._mirrorPair(), faces) : faces;
      }, 'family');
    },
    openMatchupSheet(opener, filter) {
      this.state.matchupFilter = filter || this.state.matchupFilter || 'signals';
      document.querySelectorAll('#matchup-chips .chip').forEach(c => c.classList.toggle('is-active', c.dataset.filter === this.state.matchupFilter));
      this.state.matchupSort = this.state.matchupSort === undefined ? 'faced' : this.state.matchupSort;
      this.renderMatchupTable();
      MetaScope.sheet.open('matchup-sheet', opener);
    },
    renderMatchupTable() {
      const tbody = document.querySelector('#matchup-table tbody');
      if (!tbody) return;
      const sg = Object.assign({ favorable: [], unfavorable: [] }, this._signals(), { all: this._namedMatchups() });
      const filter = this.state.matchupFilter || 'signals';
      const searchEl = document.getElementById('matchup-search');
      const q = ((searchEl && searchEl.value) || '').trim().toLowerCase();
      let rows;
      if (filter === 'signals') rows = (sg.favorable || []).slice(0, 12).concat((sg.unfavorable || []).slice(0, 6));
      else if (filter === 'wins') rows = sg.favorable || [];
      else if (filter === 'struggles') rows = sg.unfavorable || [];
      else if (filter === 'even') rows = (sg.all || []).filter(r => r.bucket === 'even' && !r.mirror);
      else if (filter === 'thin') rows = (sg.all || []).filter(r => r.games < MetaScope.ui.THIN_GAMES && !r.mirror);
      else rows = sg.all || [];
      // A typed name looks through every matchup, whichever chip is on.
      if (q) rows = (sg.all || []).filter(r => (r.opponent + ' ' + (r.display_name || '') + (r.mirror ? ' mirror' : '')).toLowerCase().includes(q));
      const mode = this.state.matchupSort;
      if (mode === 'faced') {
        rows = rows.slice().sort((a, b) => (b.opp_share - a.opp_share) || (b.games - a.games) || String(a.opponent).localeCompare(String(b.opponent)));
      } else if (mode === 'rate') {
        const dir = filter === 'struggles' ? 1 : -1;
        rows = rows.slice().sort((a, b) => dir * (a.win_rate - b.win_rate) || (b.games - a.games));
      } else if (mode === 'swing') {
        const sw = r => r.opp_share * Math.abs(r.win_rate - 50);
        rows = rows.slice().sort((a, b) => (sw(b) - sw(a)) || (b.games - a.games));
      } else {
        const key = this.state.sortKey || 'games';
        rows = sortRows(key === 'rounds_of_9' ? rows.map(r => Object.assign({}, r, { rounds_of_9: this._faces(r) })) : rows, key, this.state.sortDir || 'desc', key !== 'opponent');
      }
      const moreSort = document.getElementById('matchup-sort-more');
      if (moreSort) {
        moreSort.value = mode ? '' : (this.state.sortKey || 'games') + ':' + (this.state.sortDir || 'desc');
        moreSort.classList.toggle('is-active', !mode);
      }
      document.querySelectorAll('#matchup-sort .seg-btn').forEach(b => {
        const on = b.dataset.sort === mode;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      const note = document.getElementById('matchup-note');
      if (note) {
        note.hidden = !rows.some(r => !r.eligible);
        note.textContent = 'Grey names have fewer than ' + sg.floor_games + ' games, too few to call.';
      }
      if (!rows.length) {
        tbody.innerHTML = '<tr class="mt-empty"><td colspan="6" class="muted">' + (q ? 'No deck called \u201c' + escapeHtml(searchEl.value.trim()) + '\u201d in these matchups.' : 'No matchups in this view.') + '</td></tr>';
        return;
      }
      const n = v => Number(v || 0).toLocaleString('en-US');
      const lift = (this.state.detail || {}).card_lift_available;
      tbody.innerHTML = rows.map(r => {
        if (r.mirror && r.wins == null) {
          return '<tr class="mt-row mt-row--mirror"><td class="mt-name"><a class="archetype-link" href="/decks/' + encodeURIComponent(r.opponent) + '">Mirror</a></td>' +
            '<td class="numeric mt-rate"><span class="mt-pct mt-pct--even mt-pct--few">50.0%</span><span class="mt-bar"></span></td>' +
            '<td class="numeric mt-games">' + n(r.games) + '<span class="mt-unit"> games</span></td><td class="mt-rec">' + n(r.ties) + ' ties</td>' +
            '<td class="numeric mt-faces">' + this._facesText(this._faces(r)) + '</td>' +
            '<td class="mt-cards">' + (lift ? '<button type="button" class="cards-link" data-opponent="' + escapeHtml(r.opponent) + '" aria-label="Cards for the mirror">cards</button>' : '') + '</td></tr>';
        }
        const ui = MetaScope.ui, below = !r.eligible, few = r.games < ui.FEW_GAMES;
        const k = few ? 'even' : r.eligible && r.bucket ? r.bucket : ui.bucket(r.win_rate);
        // The bar and its range marks come from the shared row, so every sheet
        // draws a matchup the same way.
        const bar = (MetaScope.signalRow({ name: '', cls: k, rateText: '', barPct: MetaScope.barPct(r.win_rate), rate: r.win_rate, games: r.games, meta: '' })
          .match(/<span class="signal-bar">.*<\/span>(?=<span class="signal-meta">)/) || [''])[0];
        return '<tr class="mt-row' + (below ? ' matchup-below-floor' : '') + '">' +
          '<td class="mt-name"><a class="archetype-link" href="/decks/' + encodeURIComponent(r.opponent) + '">' + escapeHtml(r.display_name || r.opponent) + (r.mirror ? ' (same deck)' : '') + '</a></td>' +
          '<td class="numeric mt-rate"><span class="mt-pct mt-pct--' + k + (few ? ' mt-pct--few' : '') + '">' + Number(r.win_rate).toFixed(1) + '%</span>' +
            '<span class="mt-bar signal-row--' + k + (r.games < MetaScope.ui.THIN_GAMES ? ' signal-row--thin' : '') + '">' + bar + '</span></td>' +
          '<td class="numeric mt-games">' + n(r.games) + '<span class="mt-unit"> ' + (r.games === 1 ? 'game' : 'games') + '</span>' +
            '</td>' +
          '<td class="mt-rec" title="Wins, losses, ties">' + n(r.wins) + '-' + n(r.losses) + '-' + n(r.ties) + '</td>' +
          '<td class="numeric mt-faces">' + this._facesText(this._faces(r)) + '</td>' +
          '<td class="mt-cards">' + (lift ? '<button type="button" class="cards-link" data-opponent="' + escapeHtml(r.opponent) + '" aria-label="Cards against ' + escapeHtml(r.opponent) + '">cards</button>' : '') + '</td></tr>';
      }).join('');
      this._pairLinks(tbody, name => { const r = rows.find(x => x.opponent === name); return r && r.mirror && r.wins == null ? this._mirrorPair() : null; });
      tbody.querySelectorAll('.cards-link').forEach(b =>
        b.addEventListener('click', () => this.openCardSheet(null, b, b.dataset.opponent)));
    },
    async load() {
      const gen = ++this._loadGen;
      const division = getDivision();
      this.state.detail = null;
      this._vizDrawn = false;
      this._featuredById = {};
      this._mastersVersions = null;
      const ui = MetaScope.ui;
      const skel = (rows, h) => ui ? '<span class="sr-only-select" role="status">Loading</span>' + ui.skeleton(rows, h) : '';
      const consensusHost = document.getElementById('consensus-list');
      if (consensusHost) consensusHost.innerHTML = skel(8, 28);
      const signalsBody = document.getElementById('signals-body');
      if (signalsBody) signalsBody.innerHTML = skel(8, 40);
      const featuredBody = document.getElementById('featured-body');
      if (featuredBody) featuredBody.innerHTML = skel(4, 80);
      this._setLoadState('loading');
      const copyBaseline = document.getElementById('copy-consensus-btn');
      const downloadBaseline = document.getElementById('download-consensus-btn');
      if (copyBaseline) copyBaseline.disabled = true;
      if (downloadBaseline) { downloadBaseline.disabled = true; downloadBaseline.hidden = true; }
      const coreGalleryBtn = document.getElementById('core-gallery');
      if (coreGalleryBtn) coreGalleryBtn.disabled = true;
      const browse = document.getElementById('players-browse');
      if (browse) browse.disabled = true;
      ++this._playerGen;
      this._individualCards = [];
      this._individualPlayerName = '';
      const individualHost = document.getElementById('individual-list');
      const individualActions = document.getElementById('individual-list-actions');
      const playerSelect = document.getElementById('player-select');
      if (playerSelect) {
        playerSelect.disabled = true;
        playerSelect.innerHTML = '<option value="">Loading Day Two players…</option>';
      }
      if (individualHost) individualHost.innerHTML = '<div class="muted decklist-state">Loading Day Two player lists…</div>';
      if (individualActions) individualActions.hidden = true;
      const copyIndividual = document.getElementById('copy-individual-btn');
      const downloadIndividual = document.getElementById('download-individual-btn');
      if (copyIndividual) { copyIndividual.hidden = true; copyIndividual.disabled = true; }
      if (downloadIndividual) { downloadIndividual.hidden = true; downloadIndividual.disabled = true; }
      try {
        const arch = encodeURIComponent(this.state.archetype);
        const current = () => gen === this._loadGen && division === getDivision();
        // The deck itself can take 16 s when the server is cold. Everything
        // else paints as soon as it lands.
        const detailReq = api('/api/decks/' + arch + '?division=' + division, { timeoutMs: 45000 });
        api('/api/decks/' + arch + '/neighbors?division=' + division, { quiet: true }).catch(() => null).then(n => {
          if (!current()) return;
          this.state.neighbors = n;
          this.renderNeighbors();
        });
        this.state.viz = null;
        api('/api/decks/' + arch + '/viz?division=' + division, { timeoutMs: 45000, quiet: true }).catch(() => null).then(v => {
          if (!current()) return;
          this.state.viz = v;
          this.renderViz();
        });
        const strip = document.getElementById('rounds-strip');
        if (strip && !this._isUnknown()) { strip.hidden = false; strip.innerHTML = '<div class="rounds-head"><h3>Your rounds</h3></div><span class="skel-row rounds-skel"></span>'; }
        const detail = await detailReq;
        if (!current()) return;
        this.state.detail = detail;
        if (await this._noListsYet(detail)) { if (current()) this._setLoadState('nolists'); return; }
        if (!current()) return;
        this._setLoadState('ready');
        this._paintGrain();
        this.renderHeader();
        this.renderRecord();
        this.renderHeadlines();
        this.renderSignals();
        this.renderConsensus();
        this.renderVersion();
        this.renderPlayerSelect();
        this.renderFeatured();
        this.renderDay2Delta();
        this.renderNeighbors();
        this.renderRounds();
        this.renderViz();
        this._balanceColumns();
        if (document.getElementById('matchup-sheet') && this.state.matchupFilter) this.renderMatchupTable();
      } catch (e) {
        if (gen !== this._loadGen) return;
        this._setLoadState('failed');
        if (playerSelect) playerSelect.disabled = true;
        if (individualHost) {
          individualHost.innerHTML = '<div class="decklist-state decklist-state--error" role="alert">' +
            '<span>Could not load deck details.</span> ' +
            '<button class="btn btn-sm btn-ghost deck-detail-retry" type="button">Retry</button></div>';
          const retry = individualHost.querySelector('.deck-detail-retry');
          if (retry) retry.addEventListener('click', () => this.load());
        }
      }
    },
    // Two desktop columns that end near each other: a deck with few matchups
    // (Juniors) gets the Day 2 lists on the left and the two folded sections on
    // the right. Phones order the cards in CSS, so nothing moves there.
    _balanceColumns() {
      const left = document.querySelector('.deck-col--left'), right = document.querySelector('.deck-col--right');
      const get = id => document.getElementById(id), feat = get('featured-lists'), small = [get('day2-delta'), get('deck-details')];
      if (!left || !right || !feat || small.some(e => !e) || !left.appendChild || !left.contains) return;
      if (!window.matchMedia('(min-width: 1024px)').matches) return;
      const h = id => { const e = get(id); return e && !e.hidden ? e.offsetHeight + 12 : 0; };
      const s = h('day2-delta') + h('deck-details'), f = h('featured-lists'), l = h('matchup-signals') + h('version-section'), r = h('build-section');
      const swap = Math.max(l + f, r + s) < Math.max(l + s, r + f);
      if (swap === left.contains(feat)) return;
      (swap ? left : right).appendChild(feat);
      small.forEach(e => (swap ? right : left).appendChild(e));
    },
    // The chosen event has results but no published lists: nothing on this page
    // can be worked out, which is not the same as nobody playing the deck.
    async _noListsYet(detail) {
      if (this._isUnknown() || ((detail || {}).summary || {}).player_count) return false;
      try {
        const f = await api('/api/field-summary?division=' + getDivision() + '&merge=family');
        return !!f && !f.events && !!((f.coverage || {}).missing_events || []).length;
      } catch (e) { return false; }
    },
    // One place says what is going on: a line after 8 s, one card on failure.
    _setLoadState(state) {
      const host = document.getElementById('deck-error');
      if (!host || !MetaScope.ui) return;
      clearTimeout(this._slowTimer);
      const strip = document.getElementById('verdict-strip'), cols = document.querySelector('.deck-columns');
      [strip, document.getElementById('record-block')].forEach(el => { if (el) el.setAttribute('aria-busy', state === 'loading' ? 'true' : 'false'); });
      const blank = this._isUnknown();
      const none = state === 'nolists';
      if (strip) strip.hidden = state === 'failed' || none || blank;
      if (cols) cols.hidden = state === 'failed' || none || blank;
      const rec = document.getElementById('record-block');
      if (rec) rec.hidden = none;
      const page = document.getElementById('main');
      if (page) page.classList.toggle('is-unknown', blank);
      if (blank) this._renderUnknownNote(); // says what this is before the numbers land
      const nav = document.querySelector('.dvh-right');
      if (nav) nav.classList.toggle('is-alone', blank);
      host.hidden = state !== 'failed' && !none;
      host.innerHTML = '';
      if (none) {
        host.innerHTML = MetaScope.ui.unpublishedState('Matchups, card lists and versions for ' + this._name() + ' appear here once Limitless publishes them.');
        const sub = document.getElementById('deck-summary');
        if (sub) sub.textContent = 'Lists not out yet';
        return;
      }
      if (state === 'loading') {
        ['verdict-field', 'verdict-tier', 'verdict-trend', 'verdict-day2'].forEach(id => { const e = document.getElementById(id); if (e) e.textContent = '\u2014'; });
        document.querySelectorAll('#division-strip .div-cell-text').forEach(e => { e.innerHTML = '<span class="div-cell-muted">\u2026</span>'; });
        const line = document.getElementById('record-line');
        if (line) { line.hidden = false; line.textContent = '\u00a0'; }
        const vs = document.getElementById('version-section');
        if (vs) vs.hidden = true;
        this._setHead('matchup-signals', ''); this._setHead('build-section', ''); this._setHead('featured-lists', '');
        this._slowTimer = setTimeout(() => {
          host.hidden = false;
          host.innerHTML = '<p class="slow-line" role="status"><span class="slow-dot" aria-hidden="true"></span>Still loading this deck. Big decks can take a while the first time.</p>';
        }, 8000);
      } else if (state === 'failed') {
        document.querySelectorAll('#division-strip .div-cell-text').forEach(e => { e.innerHTML = ''; });
        const strips = document.getElementById('rounds-strip');
        if (strips) { strips.hidden = true; strips.innerHTML = ''; }
        ['consensus-list', 'signals-body', 'featured-body'].forEach(id => { const e = document.getElementById(id); if (e) e.innerHTML = ''; });
        const line = document.getElementById('record-line');
        if (line) line.hidden = true;
        MetaScope.ui.errorState(host, 'this deck', () => this.load());
      }
    },
    renderViz() {
      const v = this.state.viz || {};
      const detailsEl = document.getElementById('deck-details-details');
      if (!detailsEl || !detailsEl.open) return;
      const buckets = this._bands();
      const tableHost = document.getElementById('viz-standings-table');
      if (tableHost) {
        const known = buckets.some(b => b.share != null);
        const pilots = buckets.reduce((s, b) => s + b.count, 0) || 1;
        tableHost.innerHTML = !buckets.length ? '<p class="viz-empty">No standings data yet.</p>' :
          '<table class="data-table viz-data-table"><thead><tr>' +
          '<th>Place</th><th class="numeric">Players</th><th class="numeric">Of this deck</th>' + (known ? '<th class="numeric">Of all finishes</th>' : '') +
          '</tr></thead><tbody>' +
          buckets.map(b => '<tr><td>' + escapeHtml(b.label) + '</td>' +
              '<td class="numeric">' + b.count.toLocaleString('en-US') + '</td>' +
              '<td class="numeric">' + (b.count * 100 / pilots).toFixed(1) + '%</td>' +
              (known ? '<td class="numeric">' + (b.share == null ? '\u2014' : b.share.toFixed(1) + '%') + '</td>' : '') + '</tr>').join('') +
          '</tbody></table>';
      }
      this._showStandingsView();
      const types = (v.card_type_breakdown || [])
        .map(t => ({ label: t.type, value: t.quantity }))
        .filter(t => t.value > 0);
      if (window.MetaScopeCharts && MetaScopeCharts.donut) {
        MetaScopeCharts.donut('viz-cardtype-donut', types);
      }
    },
    // Finishing bands with the share of ALL finishes in each band this deck
    // took. total_cut_slots counts top 32 places, so slots / 32 = brackets.
    _bands() {
      const v = this.state.viz || {}, f = this.state.field || {};
      const brackets = Number(f.total_cut_slots) / 32 || 0;
      const size = { 8: 8, 16: 8, 32: 16, 64: 32 };
      return (v.standings_distribution || []).filter(b => b && (b.count || !/unranked/i.test(b.label || ''))).map(b => {
        const raw = String(b.label || b.bucket || ''), m = raw.match(/^(\d+)\D+(\d+)$/);
        const label = m ? (m[1] === '1' ? 'Top ' + m[2] : m[1] + ' to ' + m[2]) : /^65/.test(raw) ? '65 and below' : raw || '\u2014';
        const slots = !brackets ? 0 : m ? (size[m[2]] || 0) * brackets
          : /^65/.test(raw) ? Math.max(0, Number(f.total_players || 0) - 64 * brackets) : 0;
        const count = Number(b.count) || 0;
        return { label, count, share: slots && count <= slots ? count * 100 / slots : null };
      });
    },
    _showStandingsView() {
      const tableHost = document.getElementById('viz-standings-table');
      const barHost = document.getElementById('viz-standings-bar');
      if (!tableHost || !barHost) return;
      const isBar = (this.state.standingsView || 'bar') === 'bar';
      barHost.hidden = !isBar;
      tableHost.hidden = isBar;
      if (isBar && window.MetaScopeCharts && MetaScopeCharts.standingsBar) {
        const s = (this.state.detail || {}).summary || {};
        const rows = this._bands(), known = rows.some(b => b.share != null);
        MetaScopeCharts.standingsBar('viz-standings-bar', rows, { field: known ? s.usage_share : 0 });
        const foot = document.getElementById('viz-standings-foot');
        if (foot && known) foot.textContent = 'Of everyone who finished in each band, the share who played this deck. Past the line means it finishes there more often than its size alone would give.';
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
      const nice = (name, shown) => !name ? '' : shown || name;
      const loadGen = this._loadGen;
      const resetThumb = thumb => {
        if (!thumb) return;
        thumb.src = _emptyThumbSrc;
        thumb.hidden = true;
        thumb.classList.remove('loaded', 'img-failed');
      };

      // Wire prev button
      if (prevBtn) {
        prevBtn.disabled = !n.prev;
        prevBtn.classList.toggle('is-end', !n.prev);
        prevBtn.setAttribute('aria-label', n.prev ? 'Previous deck: ' + n.prev : 'Previous deck');
        if (prevLabel) { prevLabel.textContent = nice(n.prev, n.prev_display_name) || 'First deck'; prevLabel.title = n.prev || ''; }
        resetThumb(prevThumb);
        if (n.prev && prevThumb) {
          loadCardImage(
            n.prev_card_hint || { card_name: n.prev },
            n.prev_card_image_url || null
          ).then(result => {
            if (loadGen !== this._loadGen) return;
            if (result.url) {
              prevThumb.hidden = false;
              prevThumb.src = result.url;
              prevThumb.onload = () => prevThumb.classList.add('loaded');
            } else {
              prevThumb.classList.add('img-failed');
            }
          });
        }
      }

      // Wire next button
      if (nextBtn) {
        nextBtn.disabled = !n.next;
        nextBtn.classList.toggle('is-end', !n.next);
        nextBtn.setAttribute('aria-label', n.next ? 'Next deck: ' + n.next : 'Next deck');
        if (nextLabel) { nextLabel.textContent = nice(n.next, n.next_display_name) || 'Last deck'; nextLabel.title = n.next || ''; }
        resetThumb(nextThumb);
        if (n.next && nextThumb) {
          loadCardImage(
            n.next_card_hint || { card_name: n.next },
            n.next_card_image_url || null
          ).then(result => {
            if (loadGen !== this._loadGen) return;
            if (result.url) {
              nextThumb.hidden = false;
              nextThumb.src = result.url;
              nextThumb.onload = () => nextThumb.classList.add('loaded');
            } else {
              nextThumb.classList.add('img-failed');
            }
          });
        }
      }

      const pos = document.getElementById('deck-position');
      if (pos) pos.textContent = n.position && n.total ? (n.is_family_rank ? 'family ' : '') + n.position + ' of ' + n.total : '';
      const sub = document.getElementById('deck-summary');
      if (sub && n.position && n.total) {
        sub.querySelectorAll('.dvh-pos').forEach(e => e.remove());
        if (sub.textContent) sub.insertAdjacentHTML('beforeend', '<span class="dvh-pos"> \u00b7 ' + (n.is_family_rank ? 'part of ' + escapeHtml(n.display_name || '') + ', ' : '') + '#' + n.position + ' of ' + n.total + '</span>');
      }
    },
    renderVerdict() {
      const d = this.state.detail || {};
      const v = d.verdict;
      const s = d.summary || {};
      const set = (id, text) => { const e = document.getElementById(id); if (e) e.textContent = text; };
      if (!v || !s.player_count || this._isUnknown()) {
        ['verdict-field', 'verdict-tier', 'verdict-trend', 'verdict-day2'].forEach(id => set(id, '\u2014'));
        return;
      }
      const fw = v.field_weighted_win_rate != null ? v.field_weighted_win_rate : v.raw_win_rate;
      set('verdict-field', fw != null ? Number(fw).toFixed(1) + '%' : '\u2014');
      set('verdict-field-label', v.weighted === false ? 'raw win rate' : this._thinField(v) ? 'vs the field' : 'vs the field (weighted)');
      const ft = document.querySelector('.verdict-tile[data-explain="field"]'), thin = this._thinField(v);
      if (ft) {
        ft.classList.toggle('is-thin', thin);
        ft.querySelectorAll('.verdict-thin').forEach(e => e.remove());
        if (thin) ft.insertAdjacentHTML('beforeend', '<span class="verdict-thin">thin: covers ' + Math.round(v.field_coverage) + '% of the field</span>');
      }
      set('verdict-tier', v.tier ? v.tier_label : 'No tier');
      const tl = document.querySelector('.verdict-tile[data-explain="tier"] .verdict-label');
      if (tl) tl.textContent = v.tier ? 'by share and results' : 'too few players';
      const tr = v.trend || {};
      const arrow = tr.direction === 'up' ? '\u25B2 ' : tr.direction === 'down' ? '\u25BC ' : '\u25B6 ';
      set('verdict-trend', tr.recent_share != null ? ((tr.recent_events || 0) < 2 ? '' : arrow) + Number(tr.recent_share).toFixed(1) + '%' : '\u2014');
      set('verdict-trend-label', (tr.recent_events || 0) < 2 ? 'share of the field' : 'field share, last ' + tr.recent_events + ' events');
      set('verdict-day2', Number(s.day2_conversion || 0).toFixed(0) + '%');
      // A share of a handful of players is a count, and says so.
      const dt = document.querySelector('.verdict-tile[data-explain="day2"]'), few = s.player_count < 30;
      if (dt) {
        dt.classList.toggle('is-few', few);
        dt.querySelector('.verdict-label').textContent = few
          ? 'made Day 2, ' + Math.round(s.player_count * (s.day2_conversion || 0) / 100) + ' of ' + s.player_count : 'make Day 2';
      }
    },
    renderHeader() {
      const d = this.state.detail || {};
      const s = d.summary || {};
      const sub = document.getElementById('deck-summary');
      if (sub) sub.textContent = s.player_count
        ? (s.player_count.toLocaleString('en-US') + (s.player_count === 1 ? ' player · ' : ' players · ') + (this._isUnknown() ? 'left out of every share' : s.usage_share.toFixed(1) + '% of field'))
        : 'No data for this division';
      const shown = this._name(), unknown = this._isUnknown();
      if (MetaScope.ui) MetaScope.ui.setTitle(unknown ? 'Lists not published' : shown);
      const alias = document.getElementById('deck-alias');
      if (alias) { alias.hidden = shown === this.state.archetype; alias.textContent = 'Also listed as ' + this.state.archetype; }
      this._renderUnknownNote();

      // Inject / update the category badge inside the deck title h1.
      const titleEl = document.getElementById('deck-title');
      if (titleEl) {
        titleEl.textContent = shown;
        titleEl.querySelectorAll('.arch-cat-badge').forEach(el => el.remove());
        if (d.card_category) {
          const CAT_KNOWN = { trainer: 'trainer', energy: 'energy', item: 'item' };
          const catSlug = CAT_KNOWN[d.card_category.toLowerCase()] || 'other';
          titleEl.insertAdjacentHTML('beforeend',
            ' <span class="arch-cat-badge arch-cat-badge--title badge-cat-' +
            catSlug + '">' + escapeHtml(d.card_category) + '</span>');
        }
      }

      this.renderVerdict();
      const grid = document.getElementById('deck-stat-grid');
      if (!s.player_count) { if (grid) grid.innerHTML = ''; return; }
      if (grid) {
        grid.innerHTML = [
          [s.avg_placing != null ? '#' + s.avg_placing.toFixed(0) : '\u2014', 'Avg placing'],
          [Number(s.player_count).toLocaleString('en-US'), 'Players'],
          [[s.wins, s.losses, s.ties].map(x => Number(x || 0).toLocaleString('en-US')).map((x, i) => '<span>' + x + ' ' + 'WLT'[i] + '</span>').join(' '), 'Record'],
        ].map(([v, l]) =>
          '<div class="stat-tile">' +
            '<div class="stat-tile-val">' + v + '</div>' +
            '<div class="stat-tile-label">' + l + '</div>' +
          '</div>'
        ).join('');
      }

      // Fetch card image and populate the hero background + foreground card art.
      // Reset hero state first so re-renders on division change don't accumulate stale nodes.
      const hint = d.card_hint || null;
      const bgReset = document.getElementById('dvh-bg');
      const imgReset = document.getElementById('dvh-card-img');
      const leftReset = document.querySelector('.dvh-left');
      const renderToken = (this._imageRenderToken || 0) + 1;
      this._imageRenderToken = renderToken;
      if (bgReset) {
        bgReset.classList.remove('fallback-hero', 'loaded');
        bgReset.classList.add('img-loading');
        bgReset.style.backgroundImage = '';
      }
      if (imgReset) {
        imgReset.style.display = '';
        imgReset.classList.remove('loaded');
        imgReset.removeAttribute('src');
      }
      if (leftReset) leftReset.querySelectorAll('.art-placeholder').forEach(el => el.remove());

      loadCardImage(hint || { card_name: this.state.archetype }, d.card_image_url || null)
      .then(result => {
        if (renderToken !== this._imageRenderToken) return;
        const url = result.url;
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
              if (bg) bg.classList.remove('img-loading'), bg.classList.add('fallback-hero');
              if (left) {
                left.querySelectorAll('.art-placeholder').forEach(el => el.remove());
                const cat = (this.state.detail && this.state.detail.card_category) || null;
                left.insertAdjacentHTML('beforeend', artPlaceholderHtml(this.state.archetype, cat));
              }
            };
          }
        } else {
          if (bg) bg.classList.remove('img-loading'), bg.classList.add('fallback-hero');
          if (img) img.style.display = 'none';
          if (left) {
            left.querySelectorAll('.art-placeholder').forEach(el => el.remove());
            const cat = (this.state.detail && this.state.detail.card_category) || null;
            left.insertAdjacentHTML('beforeend', artPlaceholderHtml(this.state.archetype, cat));
          }
        }
        if (bg) bg.classList.remove('img-loading');
      });
    },

    // Card image cache + fetcher — same logic as dashboard, local to deckDetail.
    // Uses the shared persistent cache so images fetched on one page are
    // immediately available on another without a second network round-trip.
    _cardImageCache: {},

    async _fetchCardImage(archetype, type, cardHint) {
      return (await loadCardImage(
        cardHint || { card_name: archetype },
        null
      )).url;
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
        el.innerHTML = '<img class="cpp-img" src="' + _emptyThumbSrc + '" alt="" />';
        document.body.appendChild(el);
        this._popup = el;
      },

      attach(host) {
        this._ensurePopup();
        const mouse = !window.matchMedia('(hover: none), (pointer: coarse)').matches;
        host.querySelectorAll('.card-hoverable[data-card-name]').forEach(row => {
          if (row.dataset.hoverBound) return;
          row.dataset.hoverBound = '1';
          if (mouse) {
            row.addEventListener('mouseenter', () => this._scheduleShow(row));
            row.addEventListener('mouseleave', () => this._hide());
          } else if (!row.hasAttribute('role')) {
            row.addEventListener('click', () => MetaScope.cardSheet.fromRow(row));
          }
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
        popup.dataset.name = name;
        popup.classList.add('visible');

        if (cacheKey in this._cache) {
          this._applyImage(this._cache[cacheKey]);
          return;
        }

        const sharedResult = await loadCardImage({
          card_name: name,
          card_set: set || null,
          card_number: number || null,
        }, null, { crossOrigin: 'anonymous' });
        this._cache[cacheKey] = sharedResult.url;
        if (this._current === cacheKey) this._applyImage(sharedResult.url);
        return;
      },

      _applyImage(url) {
        const img = this._popup.querySelector('.cpp-img');
        if (!img) return;
        img.classList.remove('loaded');
        this._popup.classList.toggle('no-img', !url);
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
    _renderDeckGallery(host, cards, opts) {
      const base = opts && opts.diff ? this._baselineMap() : {};
      const marks = Object.keys(base).length > 0, seen = {};
      if (marks) (cards || []).forEach(c => { const k = c.card_name + '|' + (c.card_type || 'Other'); seen[k] = (seen[k] || 0) + c.quantity; });
      const markOf = c => {
        if (!marks) return 0;
        const k = c.card_name + '|' + (c.card_type || 'Other');
        return (seen[k] || 0) - (base[k] || 0);
      };
      const groups = { 'Pokemon': [], 'Trainer': [], 'Energy': [], 'Other': [] };
      (cards || []).forEach(c => { (groups[c.card_type] || groups['Other']).push(c); });
      host.innerHTML = (marks ? this._diffLegend() : '') +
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
              const df = markOf(c);
              return '<div class="gallery-thumb card-hoverable' + (df > 0 ? ' gallery-thumb--add' : df < 0 ? ' gallery-thumb--cut' : '') + '"' + ha + '>' +
                (df ? '<span class="diff-badge" title="' + (df > 0 ? df + ' more than the core' : -df + ' fewer than the core') + '">' + (df > 0 ? '+' + df : '\u2212' + -df) + '</span>' : '') +
                '<img class="gallery-thumb-img" alt="' + escapeHtml(c.card_name || '') + '" />' +
                '<span class="qty-badge">\xd7' + (c.quantity || 0) + '</span>' +
                '</div>';
            }).join('') + '</div></div>';
        }).join('');
      this._cardHover.attach(host);
      host.querySelectorAll('.gallery-thumb[data-card-name]').forEach(async thumb => {
        const img = thumb.querySelector('.gallery-thumb-img');
        if (!img) return;
        const url = await this._fetchThumbUrl(
          thumb.dataset.cardName,
          thumb.dataset.cardNumber || '',
          thumb.dataset.cardSet || ''
        );
        if (url) {
          img.crossOrigin = 'anonymous';
          img.onload = () => img.classList.add('loaded');
          img.src = url;
        }
      });
    },

    // Fetch a card image URL, reusing the _cardHover cache to avoid duplicate requests.
    async _fetchThumbUrl(name, number, set) {
      return (await loadCardImage({
        card_name: name,
        card_set: set || null,
        card_number: number || null,
      }, null, { crossOrigin: 'anonymous' })).url;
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
      const loadImg = url => new Promise(res => {
        const img = new Image(); img.crossOrigin = 'anonymous';
        const finish = value => {
          clearTimeout(timer);
          img.onload = img.onerror = null;
          res(value);
        };
        const timer = setTimeout(() => finish(null), 14000);
        img.onload = () => finish(img); img.onerror = () => finish(null);
        const source = new URL(url, window.location.href);
        source.searchParams.set('_cb', Date.now());
        img.src = source.href;
      });

      try {
        await Promise.all(sections.flatMap(sec => sec.cards.map(async c => {
          const key = (c.card_name || '') + '|' + (c.set_code || '') + '|' + (c.card_number || '');
          if (key in imageMap) return;
          imageMap[key] = null;
          const url = await this._fetchThumbUrl(
            c.card_name || '', c.card_number || '', c.set_code || ''
          );
          if (url) imageMap[key] = await loadImg(url);
        })));
        if (Object.values(imageMap).some(img => !img)) throw new Error('missing_card_image');
      } catch (_) {
        if (triggerBtn) triggerBtn.classList.remove('btn-spinning');
        toast('Could not export image — a card image could not load or blocked cross-origin access. Check your connection and try again.', 'error');
        return;
      }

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
          const key = (c.card_name || '') + '|' + (c.set_code || '') + '|' + (c.card_number || '');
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

    _diffLegend() {
      return '<p class="diff-legend"><span class="diff-key diff-key--add">+1</span> more than the core <span class="diff-key diff-key--cut">\u22121</span> fewer</p>';
    },

    // Render individual player list (extracted so it can be called from both list-mode and on toggle).
    _renderIndividualList(host, cards, opts) {
      const base = (opts && opts.noDiff) ? {} : this._baselineMap();
      const hasBase = Object.keys(base).length > 0;
      const seen = {};
      const groups = { 'Pokemon': [], 'Trainer': [], 'Energy': [], 'Other': [] };
      (cards || []).forEach(c => {
        seen[c.card_name + '|' + (c.card_type || 'Other')] = (seen[c.card_name + '|' + (c.card_type || 'Other')] || 0) + c.quantity;
        (groups[c.card_type] || groups['Other']).push(c);
      });
      const rowHtml = (c, cls, df) => {
        const ha = this._hoverAttrs(c);
        return '<div class="card-row card-hoverable' + (cls ? ' ' + cls : '') + '"' + ha + '>' +
          '<span class="qty">' + c.quantity + '</span>' +
          '<span class="name">' + escapeHtml(c.card_name) + this._setTag(c) + '</span>' +
          (df ? '<span class="diff-n">' + (df > 0 ? '+' + df : '\u2212' + -df) + '</span>' : '') + '</div>';
      };
      let html = ['Pokemon', 'Trainer', 'Energy', 'Other'].map(type => {
        if (!groups[type] || !groups[type].length) return '';
        const label = type === 'Pokemon' ? 'Pok\u00e9mon' : type;
        const total = groups[type].reduce((s, c) => s + (c.quantity || 0), 0);
        return '<div class="deck-section"><h3>' + label + ' <span class="count">(' + total + ')</span></h3>' +
          groups[type].map(c => {
            let cls = '', df = 0;
            if (hasBase) {
              const key = c.card_name + '|' + (c.card_type || 'Other');
              const own = seen[key] || 0, ref = base[key] || 0;
              df = own - ref;
              if (own > ref) cls = 'diff-add';
              else if (own < ref) cls = 'diff-cut';
            }
            return rowHtml(c, cls, df);
          }).join('') + '</div>';
      }).join('');
      if (hasBase) {
        const missing = [];
        (this._baselineCards() || []).forEach(c => {
          if (!seen[c.card_name + '|' + (c.card_type || 'Other')]) missing.push(Object.assign({}, c, { quantity: 0 }));
        });
        if (missing.length) {
          html += '<div class="deck-section"><h3>Not in this list <span class="count">(' + missing.length + ')</span></h3>' +
            missing.map(c => rowHtml(c, 'diff-cut', -(base[c.card_name + '|' + (c.card_type || 'Other')] || 0))).join('') + '</div>';
        }
      }
      host.innerHTML = (hasBase ? this._diffLegend() : '') + (hasBase ? '<div class="has-diff">' + html + '</div>' : html);
      this._cardHover.attach(host);
    },

    _baselineCards() {
      const list = (this.state.detail && this.state.detail.consensus) || [];
      return list.map(c => Object.assign({}, c, {
        quantity: c.quantity != null && Number.isInteger(Number(c.quantity))
          ? Number(c.quantity) : Math.max(0, Math.round(Number(c.avg_copies) || 0)),
      })).filter(c => c.quantity > 0);
    },
    _baselineMap() {
      const map = {};
      this._baselineCards().forEach(c => { map[c.card_name + '|' + (c.card_type || 'Other')] = c.quantity; });
      return map;
    },
    _setTag(c) {
      return c.set_code && c.card_number
        ? '<span class="card-set-badge">' + escapeHtml(c.set_code) + ' ' + escapeHtml(c.card_number) + '</span>'
        : (c.set_code ? '<span class="card-set-badge">' + escapeHtml(c.set_code) + '</span>' : '');
    },
    _hoverAttrs(c) {
      return c.card_name
        ? ' data-card-name="' + escapeHtml(c.card_name) + '"' +
          (c.card_number ? ' data-card-number="' + escapeHtml(c.card_number) + '"' : '') +
          (c.set_code ? ' data-card-set="' + escapeHtml(c.set_code) + '"' : '')
        : '';
    },
    // The usual number of copies among lists that go past the core, and how
    // every list splits by copy count.
    _copies(c) {
      const base = Number(c.baseline_quantity) || 0;
      const opts = (c.quantity_options || []).map(q => ({ n: Number(q.quantity), f: Number(q.frequency) || 0 })).filter(q => q.n > 0).sort((a, b) => a.n - b.n);
      const past = opts.filter(q => q.n > base);
      const usual = (past.length ? past : opts).slice().sort((a, b) => b.f - a.f)[0] || null;
      return { base, opts, usual };
    },
    _flexPct(c) { return Number(c.baseline_quantity) > 0 ? Number(c.variation_frequency) || 0 : Number(c.frequency) || 0; },
    _flexRow(c) {
      const most = Number(c.slot_cost) || Math.max(1, (Number(c.max_quantity) || 1) - (Number(c.baseline_quantity) || 0));
      const pct = this._flexPct(c), cp = this._copies(c), u = cp.usual;
      // Slots the usual count costs on top of the core, so +1 means one slot.
      const cost = u ? Math.max(1, u.n - cp.base) : most;
      const f = u ? u.f : pct;
      const key = (c.card_name || '') + '|' + (c.card_type || 'Other');
      const tr = ((this.state.detail || {}).card_trend || {})[key];
      const pill = tr && !(this.state.detail || {}).choices_scope ? '<span class="trend-pill ' + (tr.delta_pts > 0 || tr.delta_copies > 0 ? 'trend-pill--up' : 'trend-pill--down') + '" title="Change at recent events">' + escapeHtml(tr.arrow_text) + '</span>' : '';
      const lift = ' data-card-key="' + escapeHtml(key) + '" role="button" tabindex="0"';
      const share = v => v > 0 && v < 1 ? 'under 1%' : v.toFixed(0) + '%';
      const say = u ? u.n + (u.n === 1 ? ' copy' : ' copies') + ', ' + share(f) : share(pct) + ' run it';
      const tip = share(pct) + (cp.base ? ' run more than the ' + cp.base + ' in the core' : ' run it') + (most > cost ? '. Some go up to +' + most : '') +
        (cp.opts.length > 1 ? '. ' + cp.opts.map(q => q.n + ': ' + share(q.f)).join(', ') : '');
      const bar = '<span class="copies" aria-hidden="true">' + (u ? cp.opts.filter(q => q === u || q.f >= 1.5).map(q => '<i class="' + (q === u ? 'is-usual' : '') + '" style="width:' + q.f.toFixed(1) + '%"></i>').join('') : '<i class="is-usual" style="width:' + pct.toFixed(1) + '%"></i>') + '</span>';
      return '<div class="card-row flex-row card-hoverable"' + this._hoverAttrs(c) + lift + ' title="' + escapeHtml(tip) + '">' +
        '<span class="qty" aria-label="' + cost + (cost === 1 ? ' slot' : ' slots') + '">+' + cost + '</span>' +
        '<span class="name">' + escapeHtml(c.card_name || 'Card') + '</span>' + pill +
        '<span class="adopt">' + say + '</span>' + bar + '</div>';
    },
    _coreGrid(list) {
      const group = c => {
        const t = String(c.card_type || '').toLowerCase();
        return t.startsWith('pok') ? 'Pok\u00e9mon' : t.startsWith('energy') ? 'Energy' : 'Trainer';
      };
      const order = ['Pok\u00e9mon', 'Trainer', 'Energy'];
      const groups = {};
      list.forEach(c => { (groups[group(c)] = groups[group(c)] || []).push(c); });
      return '<div class="core-grid">' + order.filter(g => groups[g]).map(g => {
        const rows = groups[g].slice().sort((a, b) => (b.quantity - a.quantity) || String(a.card_name).localeCompare(String(b.card_name)));
        const total = rows.reduce((sum, c) => sum + c.quantity, 0);
        return '<div class="core-type-head">' + g + ' \u00b7 ' + total + '</div>' + rows.map(c =>
          '<div class="core-row card-hoverable" role="button" tabindex="0" aria-label="' + c.quantity + ' ' + escapeHtml(c.card_name) + ', show the card"' + this._hoverAttrs(c) + '><span class="qty">' + c.quantity + '</span><span class="name">' + escapeHtml(c.card_name) + '</span></div>').join('');
      }).join('') + '</div>';
    },
    renderVersion() {
      const section = document.getElementById('version-section');
      const body = document.getElementById('version-body');
      if (!section || !body) return;
      const d = this.state.detail || {};
      const title = section.querySelector('.section-title');
      if (d.version_choices == null) { section.hidden = true; return; }
      if (!d.choices_computed) {
        section.hidden = false;
        if (title) title.hidden = true;
        body.innerHTML = '<p class="note-quiet"><svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M10 9v5M10 6.2v.1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>' +
          '<span>Versions cover Masters and All, current meta and last 6 weeks. Change scope to see them.</span></p>';
        const div = getDivision();
        if ((div === 'juniors' || div === 'seniors') && !this._isUnknown()) {
          body.insertAdjacentHTML('beforeend', '<button type="button" class="btn btn-ghost btn-block" id="masters-versions">See Masters versions</button><div id="masters-versions-body"></div>');
          const mb = document.getElementById('masters-versions');
          if (mb) mb.addEventListener('click', () => this.showMastersVersions(mb));
        }
        return;
      }
      if (!d.version_choices.length) { section.hidden = true; body.innerHTML = ''; return; }
      section.hidden = false;
      if (title) title.hidden = false;
      body.innerHTML = this._versionNote(this._wideNote(d)) + d.version_choices.slice(0, 3).map((v, i) => this._versionRow(v, i)).join('');
      body.querySelectorAll('.version-row').forEach(b =>
        b.addEventListener('click', () => this.openVersion(Number(b.dataset.version), b)));
    },
    // On a version page the choices come from every list of the family.
    _wideNote(d) {
      const wide = d && d.choices_scope, n = wide && ((d.version_choices || [])[0] || {}).total_lists;
      return wide ? 'From ' + (n ? Number(n).toLocaleString('en-US') + ' lists' : 'lists') + ' of every ' + escapeHtml(wide.display_name) + ' version, not only this one. ' : '';
    },
    _versionNote(extra) {
      return '<p class="version-note">' + (extra || '') + 'Lists with it, not because of it. Bars run 40 to 60%.</p>';
    },
    // Two bars on one 40 to 60 scale, grown from 50 like every matchup bar.
    // i = null draws the same row without the tap (no lists to open).
    _versionRow(v, i) {
      const n = x => Number(x || 0).toLocaleString('en-US');
      const even = Math.abs(v.delta_wr) < 1.5;
      const gap = Math.abs(Number(v.with_wr) - Number(v.without_wr)).toFixed(1);
      const chip = even ? '<span class="vchip">about even</span>'
        : '<span class="vchip vchip--gap">+' + gap + ' pts ' + (v.delta_wr > 0 ? 'with' : 'without') + '</span>';
      const line = (word, wr, players, d2, best) => {
        const p = Math.max(0, Math.min(100, (Number(wr) - 40) / 20 * 100));
        const k = MetaScope.ui ? MetaScope.ui.bucket(wr) : 'even';
        return '<span class="vline' + (best ? ' is-best' : '') + '"><span class="vline-word">' + word + '</span>' +
          '<span class="vbar"><i class="vbar--' + k + '" style="left:' + Math.min(50, p).toFixed(1) + '%;width:' + Math.max(1, Math.abs(p - 50)).toFixed(1) + '%"></i></span>' +
          '<b>' + Number(wr).toFixed(1) + '%</b><span class="vline-n">' + n(players) + ' players</span>' +
          (d2 != null ? '<span class="vline-d2">' + Number(d2).toFixed(1) + '% make Day 2</span>' : '') + '</span>';
      };
      const tag = i == null ? 'div' : 'button';
      return '<' + tag + (i == null ? '' : ' type="button" data-version="' + i + '"') + ' class="version-row">' +
        '<span class="version-main"><span class="version-line"><span class="version-name">' + escapeHtml(v.with_label) + '</span>' + chip + '</span>' +
        line('with', v.with_wr, v.with_players, v.with_d2, !even && v.delta_wr > 0) + line('without', v.without_wr, v.without_players, v.without_d2, !even && v.delta_wr < 0) + '</span>' +
        (i == null ? '' : '<svg class="chev" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M7 4l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>') +
        '</' + tag + '>';
    },
    // Juniors and Seniors have too few lists for their own split, so show the
    // Masters one here without leaving the division.
    async showMastersVersions(btn) {
      const host = document.getElementById('masters-versions-body');
      const gen = this._loadGen;
      btn.disabled = true;
      host.innerHTML = MetaScope.ui.skeleton(3, 52);
      try {
        const m = await api('/api/decks/' + encodeURIComponent(this.state.archetype) + '?division=masters', { timeoutMs: 45000 });
        if (gen !== this._loadGen) return;
        const rows = (m && m.choices_computed && m.version_choices) || [];
        btn.hidden = true;
        host.innerHTML = rows.length
          ? '<h3 class="version-from">' + this._divChip('masters') + ' versions</h3>' + this._versionNote(this._wideNote(m)) + rows.slice(0, 3).map(v => this._versionRow(v, null)).join('')
          : '<p class="signal-empty">No Masters versions for this scope. Current Meta has the most lists.</p>';
      } catch (e) {
        if (gen !== this._loadGen) return;
        btn.disabled = false;
        MetaScope.ui.errorState(host, 'Masters versions', () => this.showMastersVersions(btn));
      }
    },
    async openVersion(i, opener) {
      const v = ((this.state.detail || {}).version_choices || [])[i];
      if (!v) return;
      let ids = [];
      try {
        const r = await api('/api/decks/' + encodeURIComponent(this.state.archetype) + '/version-players?card=' +
          encodeURIComponent(v.card_key) + '&kind=' + v.split_kind + '&division=' + encodeURIComponent(getDivision()));
        ids = r.player_ids || [];
      } catch (e) { toast('Could not load those lists', 'error'); return; }
      this.openPlayerSheet(opener, ids, 'Day 2 lists that run ' + v.card_name);
    },
    _card(name) {
      const d = this.state.detail || {};
      const core = this._baselineCards().find(c => c.card_name === name) || null;
      const flex = ((d.core || {}).flex || d.consensus_variations || []).find(c => c.card_name === name) || null;
      return { core, flex, any: core || flex };
    },
    // Plain facts about a card in this deck, for the card sheet.
    _cardFacts(name) {
      const { core, flex } = this._card(name);
      const out = [];
      if (core) {
        out.push(core.quantity + (core.quantity === 1 ? ' copy' : ' copies') + ' in the core' +
          (core.quantity_agreement != null && !flex ? '. ' + Math.round(core.quantity_agreement) + '% of lists run ' + core.quantity + (core.quantity < 4 ? ' or more' : '') : ''));
      } else if (!flex) out.push('Not in the core or the flex cards of ' + this._name());
      if (flex) {
        const cp = this._copies(flex);
        if (cp.opts.length) out.push('Copies: ' + cp.opts.filter(q => q.f >= 0.5).map(q => q.f.toFixed(0) + '% run ' + q.n).join(', '));
      }
      return out;
    },
    async openCardSheet(key, opener, opponent, grain) {
      const d = this.state.detail || {};
      const name = key ? key.split('|')[0] : '';
      grain = grain || this._grain();
      let r = null;
      // Core cards sit in nearly every list, so there is no "without" to compare.
      if (d.card_lift_available && (!key || this._card(name).flex)) {
        if (opener) opener.setAttribute('aria-busy', 'true');
        try {
          r = await api('/api/decks/' + encodeURIComponent(this.state.archetype) + '/card-lift?' +
            (key ? 'card=' + encodeURIComponent(key) : 'opponent=' + encodeURIComponent(opponent)) +
            (grain === 'family' ? '&merge=family' : '') + '&division=' + encodeURIComponent(getDivision()));
        } catch (e) { toast('Could not load card effects', 'error'); if (!key) return; }
        finally { if (opener) opener.removeAttribute('aria-busy'); }
      }
      // Two samples: call it chance when the gap is inside 1.96 standard errors.
      const chance = x => {
        if (x.rate_with == null || x.rate_without == null || !x.games_with || !x.games_without) return false;
        const a = x.rate_with / 100, b = x.rate_without / 100;
        return Math.abs(a - b) < 1.96 * Math.sqrt(a * (1 - a) / x.games_with + b * (1 - b) / x.games_without);
      };
      const few = x => x.thin || Math.min(x.games_with, x.games_without) < MetaScope.ui.THIN_GAMES;
      const own = x => (this._signals('family').all || []).some(y => y.mirror && y.opponent === x.opponent);
      // Card rows open that card; opponent rows open that deck's page.
      const rowHtml = (x, withCard) => MetaScope.signalRow({
        cls: x.lift >= 3 ? 'favorable' : x.lift <= -3 ? 'unfavorable' : 'even', thin: few(x) && !chance(x), extraClass: few(x) ? 'signal-row--thin' : '',
        name: withCard ? x.card_key.split('|')[0] : own(x) ? 'Mirror' : x.display_name || x.opponent, href: '/decks/' + encodeURIComponent(withCard ? this.state.archetype : x.opponent),
        rateText: (x.lift > 0 ? '+' : '') + Number(x.lift).toFixed(1) + ' pts',
        barPct: Math.max(0, Math.min(100, 50 + x.lift * 2)),
        meta: MetaScope.ui.num(x.games_with) + ' vs ' + MetaScope.ui.num(x.games_without) + ' games' + (chance(x) ? ' \u00b7 maybe chance' : ''),
      });
      if (key) {
        const { core, flex, any } = this._card(name), tr = (d.card_trend || {})[key];
        const u = flex ? this._copies(flex).usual : null, card = any || {};
        const lists = flex || core, pct = lists && lists.frequency != null ? Math.round(lists.frequency) : null;
        const sub = (pct != null ? 'Run by ' + pct + '% of lists' + (u ? '; ' + Math.round(u.f) + '% run ' + u.n : '') : 'Run by some lists') +
          (tr ? ' \u00b7 ' + tr.arrow_text + ' vs earlier events' + (d.choices_scope ? ' across all ' + d.choices_scope.display_name + ' decks' : '') : '');
        const wideNote = d.choices_scope ? '<p class="muted card-sheet-foot">Effects measured across all ' + escapeHtml(d.choices_scope.display_name) + ' decks.</p>' : '';
        const some = r && ((r.answers || []).length || (r.hurts || []).length);
        const html = !flex || !d.card_lift_available ? ''
          : !some ? '<p class="signal-empty">No matchup effect seen yet.</p>'
          : wideNote + '<h3 class="signal-group-label">Answers</h3>' +
            ((r.answers || []).length ? r.answers.map(x => rowHtml(x, false)).join('') : '<p class="signal-empty">No clear answers yet.</p>') +
            '<h3 class="signal-group-label">Hurts against</h3>' +
            ((r.hurts || []).length ? r.hurts.map(x => rowHtml(x, false)).join('') : '<p class="signal-empty">Nothing it clearly hurts against.</p>') +
            '<p class="muted card-sheet-foot">No clear effect against ' + (r.no_effect_count || 0) + ' other decks</p>';
        MetaScope.cardSheet.open({
          title: name + ' in ' + this._name(), sub, facts: this._cardFacts(name), html,
          card: { name, set: card.set_code, number: card.card_number },
        }, opener);
        return;
      }
      const mirror = own({ opponent }), row = (this._signals(grain).all || []).find(x => x.opponent === opponent);
      const shown = (row && row.display_name) || opponent;
      const rows = (r && r.rows) || [];
      MetaScope.cardSheet.open({
        title: 'Cards against ' + (mirror ? 'the mirror' : shown),
        subHtml: 'Flex cards ranked by effect on this matchup' + (d.choices_scope ? ', across all ' + escapeHtml(d.choices_scope.display_name) + ' decks' : '') + '.' + (mirror ? '' : ' <a href="/decks/' + encodeURIComponent(opponent) + '">Open ' + escapeHtml(shown) + '</a>'),
        html: rows.length ? rows.map(x => rowHtml(x, true)).join('') : '<p class="signal-empty">Not enough lists to call this yet.</p>',
        onBody: e => {
        const body = document.getElementById('card-sheet-body');
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        const a = e.target.closest('a.signal-row');
        if (!a) return;
        e.preventDefault();
        const i = Array.from(body.querySelectorAll('a.signal-row')).indexOf(a);
        if (rows[i]) this.openCardSheet(rows[i].card_key, a, null, grain);
        },
      }, opener);
    },
    renderConsensus() {
      const detail = this.state.detail || {};
      const list = this._baselineCards();
      const host = document.getElementById('consensus-list');
      const copyBtn = document.getElementById('copy-consensus-btn');
      const downBtn = document.getElementById('download-consensus-btn');
      const galleryBtn = document.getElementById('core-gallery');
      if (!host) return;
      const summary = detail.consensus_summary || {};
      const core = detail.core || {};
      const threshold = Number(summary.agreement_threshold) || Number(core.threshold) || 80;
      const baselineTotal = list.reduce((sum, c) => sum + c.quantity, 0);
      const baselineCount = summary.baseline_card_count != null
        ? Number(summary.baseline_card_count) : baselineTotal;
      const overflow = summary.baseline_overflow != null
        ? Number(summary.baseline_overflow) || 0 : Math.max(0, baselineTotal - 60);
      const completeLists = Number(summary.total_lists) || Number(core.complete_lists) ||
        Number((detail.consensus || [])[0] && (detail.consensus || [])[0].list_count) || 0;
      const slotsRemaining = summary.flex_slots != null
        ? Number(summary.flex_slots) || 0 : Math.max(0, 60 - baselineTotal);
      const flex = (core.flex || detail.consensus_variations || []);
      if (copyBtn) { copyBtn.disabled = !list.length; copyBtn.textContent = 'Copy list'; }
      if (downBtn) { downBtn.disabled = !list.length; downBtn.textContent = 'Save image'; downBtn.hidden = !list.length; }
      if (galleryBtn) { galleryBtn.disabled = !list.length; galleryBtn.textContent = 'Card view'; }
      if (!list.length) {
        host.innerHTML = completeLists > 0
          ? '<div class="decklist-state">No cards meet ' + threshold + '% agreement across ' + completeLists +
            ' complete lists.</div>'
          : '<div class="decklist-state">' + (this._isUnknown() ? 'These players have no published list, so there is nothing to copy yet.' : 'No complete decklists are available for a shared baseline yet.') + '</div>';
        return;
      }
      const totalPlayers = Number(core.total_players) || 0;
      const coverage = core.coverage_pct != null ? Math.round(Number(core.coverage_pct)) : null;
      let html = '<p class="muted core-coverage">From ' + completeLists.toLocaleString('en-US') + ' complete lists' +
        (coverage != null && coverage < 95 && totalPlayers
          ? ' (' + coverage + '% of ' + totalPlayers.toLocaleString('en-US') + ' players)' : '') + '</p>';
      if (overflow > 0) {
        html += '<p class="decklist-state decklist-state--warning" role="status">Shared baseline: ' + baselineCount +
          ' cards; ' + slotsRemaining + ' slots remain; sample: ' + completeLists +
          ' complete lists. Shared choices exceed 60 by ' + overflow +
          '. This is not a tournament-legal list; trim or choose cards before play.</p>';
      }
      html += '<h3 class="signal-group-label">The core \u00b7 ' + baselineCount + ' cards</h3>' + this._coreGrid(list);
      const FLEX_SHOWN = 7;
      // Everyday choices first, one-off cards in a second step.
      const rest = flex.slice(FLEX_SHOWN);
      const common = rest.filter(c => this._flexPct(c) >= 5), rare = rest.filter(c => this._flexPct(c) < 5);
      const steps = [
        common.length && { id: 'flex-rest', rows: common, label: 'Show ' + common.length + ' more flex choices' },
        rare.length && { id: 'flex-rare', rows: rare, label: common.length ? 'Show ' + rare.length + ' rare cards, under 5% of lists' : 'Show ' + rare.length + ' more flex choices, all under 5%' },
      ].filter(Boolean);
      if (flex.length) {
        html += '<h3 class="signal-group-label" id="flex-head">Your flex slots' + (slotsRemaining ? ' \u00b7 ' + slotsRemaining + ' to fill' : '') + '</h3><p class="copies-key"><i class="is-usual"></i>the count shown <i></i>another count <i class="is-none"></i>not run</p><div id="flex-top">' +
          flex.slice(0, FLEX_SHOWN).map(c => this._flexRow(c)).join('') + '</div>';
        if (steps.length) {
          html += steps.map(s => '<div id="' + s.id + '" hidden>' + s.rows.map(c => this._flexRow(c)).join('') + '</div>').join('') +
            '<button class="btn btn-ghost" id="flex-more" type="button" aria-expanded="false">' + steps[0].label + '</button>';
        }
      }
      host.innerHTML = html;
      const activate = t => {
        const row = t.closest('.flex-row[data-card-key]'), core = t.closest('.core-row');
        if (row) this.openCardSheet(row.dataset.cardKey, row);
        else if (core) this.openCardSheet(core.dataset.cardName + '|', core);
        return !!(row || core);
      };
      host.onclick = e => { activate(e.target); };
      host.onkeydown = e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.getAttribute('role') === 'button' && activate(e.target)) e.preventDefault(); };
      const more = document.getElementById('flex-more');
      let open = 0;
      if (more) more.addEventListener('click', () => {
        if (open < steps.length) {
          const box = document.getElementById(steps[open].id);
          if (box) { box.hidden = false; this._cardHover.attach(box); }
          open += 1;
        } else {
          steps.forEach(s => { const box = document.getElementById(s.id); if (box) box.hidden = true; });
          open = 0;
          const head = document.getElementById('flex-head');
          if (head && head.getBoundingClientRect().top < 0) head.scrollIntoView({ block: 'center' });
        }
        more.textContent = open < steps.length ? steps[open].label : 'Show fewer';
        more.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
      this._cardHover.attach(host);
    },
    _divChip(division) {
      const d = String(division || '').toLowerCase();
      return '<span class="div-chip div-chip--' + escapeHtml(d) + '">' + escapeHtml(d ? d.charAt(0).toUpperCase() + d.slice(1) : '') + '</span>';
    },
    renderFeatured() {
      const d = this.state.detail || {};
      const body = document.getElementById('featured-body');
      const browse = document.getElementById('players-browse');
      const roster = this._roster();
      if (browse) {
        browse.disabled = !roster.length;
        browse.textContent = roster.length ? 'Browse ' + roster.length.toLocaleString('en-US') + ' Day 2 lists' : 'No lists to browse';
      }
      if (!body) return;
      // Your division first: a Juniors page opens with Juniors lists.
      const mine = getDivision();
      const feats = (d.featured_lists || []).slice();
      if (mine === 'seniors' || mine === 'juniors') feats.sort((a, b) => (b.division === mine) - (a.division === mine));
      this._featuredById = {};
      feats.forEach(f => { this._featuredById[String(f.player_id)] = f; });
      if (!feats.length) {
        body.innerHTML = '<p class="signal-empty">' + (this._isUnknown() ? 'No lists yet. That is what makes these players unknown.' : 'No Day 2 lists with all 60 cards yet.') + '</p>';
        return;
      }
      const line = f => {
        if (f.version_label) return 'runs ' + escapeHtml(f.version_label);
        const added = (f.diff.added || []).map(a => '+' + a.delta + ' ' + escapeHtml(a.card_name));
        const removed = (f.diff.removed || []).map(r =>
          (r.delta === r.baseline_quantity ? 'no ' : r.delta + ' fewer ') + escapeHtml(r.card_name));
        return added.concat(removed).join(', ') || 'matches the shared list';
      };
      const place = f => '#' + f.final_standing + (Number(f.event_size) < 400
        ? ' \u00b7 top ' + Math.max(1, Math.round(Number(f.place_pct) * 100)) + '%' : '');
      body.innerHTML = '<div class="tile-grid" id="featured-grid">' + feats.map(f =>
        '<button class="featured-tile featured-tile--' + escapeHtml(f.division) + '" type="button" data-player-id="' + f.player_id + '">' +
        '<span class="tile-top">' + this._divChip(f.division) + '<span class="tile-place">' + place(f) + '</span></span>' +
        '<span class="tile-name">' + escapeHtml(f.name) + '</span>' +
        '<span class="tile-event">' + escapeHtml(this._shortEvent(f.tournament_name)) + ' \u00b7 ' +
          Number(f.event_size).toLocaleString('en-US') + ' players</span>' +
        '<span class="tile-diff">' + line(f) + '</span></button>').join('') + '</div>';
      body.querySelectorAll('.featured-tile').forEach(tile => {
        tile.addEventListener('click', () => this.openPlayerList(tile.dataset.playerId, tile));
      });
    },
    renderDay2Delta() {
      const d = (this.state.detail || {}).day2_delta || {};
      const summary = document.getElementById('day2-delta-summary');
      const body = document.getElementById('day2-delta-body');
      const gained = d.gained || [], lost = d.lost || [];
      if (summary) summary.textContent = d.reason === 'too_few'
        ? 'What Day 2 players changed'
        : 'What Day 2 players changed \u00b7 ' + (gained.length + lost.length ? gained.length + ' gained, ' + lost.length + ' lost' : 'no big moves');
      if (!body) return;
      if (d.reason === 'too_few') {
        body.innerHTML = '<p class="signal-empty">Fewer than 20 Day 2 lists so far. We will show this once there are enough.</p>';
        return;
      }
      const rows = (label, arr) => arr.length
        ? '<h3 class="signal-group-label">' + label + '</h3>' + arr.map(c =>
          '<div class="card-row flex-row card-hoverable"' + this._hoverAttrs(c) + '>' +
          '<span class="qty">' + (c.delta > 0 ? '+' : '') + Math.round(c.delta) + '</span>' +
          '<span class="name">' + escapeHtml(c.card_name) + this._setTag(c) + '</span>' +
          '<span class="adopt">' + Math.round(c.day2_freq) + '% of Day 2 lists (' + Math.round(c.all_freq) + '% overall)</span></div>').join('')
        : '';
      body.innerHTML = rows('Gained ground', gained) + rows('Lost ground', lost) ||
        '<p class="signal-empty">Day 2 lists look like everyone else\u2019s. No card moved by 10 points or more.</p>';
      this._cardHover.attach(body);
    },
    _roster() {
      const raw = (this.state.detail && this.state.detail.players) || [];
      return raw.filter(p => Number(p.day2_flag) === 1).slice().sort((a, b) =>
        (Number(a.final_standing) || Number.MAX_SAFE_INTEGER) - (Number(b.final_standing) || Number.MAX_SAFE_INTEGER));
    },
    _syncPickerChips() {
      document.querySelectorAll('#player-chips .chip').forEach(c => {
        const on = c.dataset.div ? c.dataset.div === (this.state.pickerDiv || '')
          : Number(c.dataset.top) === (this.state.pickerTop || 0);
        c.classList.toggle('is-active', on);
        c.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    },
    openPlayerSheet(opener, onlyIds, title) {
      this.state.pickerTop = this.state.pickerTop || 0;
      const dv = getDivision();
      this.state.pickerDiv = dv === 'all' ? '' : dv;
      this._syncPickerChips();
      this.state.pickerShown = 50;
      this.state.pickerOnly = onlyIds ? new Set(onlyIds.map(String)) : null;
      const t = document.getElementById('player-sheet-title');
      if (t) t.textContent = title || 'All Day 2 lists';
      this.renderPickerList();
      MetaScope.sheet.open('player-sheet', opener);
    },
    renderPickerList() {
      const host = document.getElementById('picker-list');
      if (!host) return;
      const searchEl = document.getElementById('player-search');
      const q = ((searchEl && searchEl.value) || '').trim().toLowerCase();
      const top = this.state.pickerTop || 0;
      const only = this.state.pickerOnly;
      const rows = this._roster().filter(p => {
        if (only && !only.has(String(p.id))) return false;
        if (top && !(Number(p.final_standing) > 0 && Number(p.final_standing) <= top)) return false;
        if (this.state.pickerDiv && p.division !== this.state.pickerDiv) return false;
        if (!q) return true;
        return (String(p.name || '') + ' ' + String(p.tournament_name || '')).toLowerCase().includes(q);
      });
      const shown = Math.min(rows.length, this.state.pickerShown || 50), num = v => v.toLocaleString('en-US');
      const count = document.getElementById('picker-count'), more = document.getElementById('picker-more');
      const every = this._roster().length, dv = this.state.pickerDiv;
      if (count) {
        const some = num(rows.length) + (dv ? ' ' + dv.charAt(0).toUpperCase() + dv.slice(1) : '') + (rows.length < every ? ' of ' + num(every) : '') + ' Day 2 lists';
        count.textContent = !rows.length ? '' : some + (shown < rows.length ? ', first ' + num(shown) + ' shown' : '');
      }
      if (more) { more.hidden = shown >= rows.length; more.textContent = 'Show ' + Math.min(50, rows.length - shown) + ' more'; }
      host.innerHTML = rows.length ? rows.slice(0, shown).map(p =>
        '<li><button class="picker-row" type="button" data-player-id="' + escapeHtml(p.id) + '">' + this._divChip(p.division) + ' ' +
        (p.final_standing ? '#' + escapeHtml(p.final_standing) + ' \u00b7 ' : '') +
        escapeHtml(p.name || 'Unknown player') +
        (p.tournament_name ? ' \u00b7 ' + escapeHtml(this._shortEvent(p.tournament_name)) : '') +
        '</button></li>').join('') : '<li class="muted decklist-state">No lists match.</li>';
      host.querySelectorAll('.picker-row').forEach(btn => {
        btn.addEventListener('click', () => this.openPlayerList(btn.dataset.playerId, btn));
      });
    },
    _viewerChrome(title, linksHtml, baselineMode, opener) {
      const t = document.getElementById('list-sheet-title');
      if (t) t.textContent = title;
      const links = document.getElementById('list-sheet-links');
      if (links) links.innerHTML = linksHtml;
      const bAct = document.getElementById('baseline-list-actions');
      const iAct = document.getElementById('individual-list-actions');
      if (bAct) bAct.hidden = !baselineMode;
      if (baselineMode && iAct) iAct.hidden = true;
      MetaScope.sheet.open('list-sheet', opener);
    },
    openPlayerList(id, opener) {
      const sel = document.getElementById('player-select');
      const p = this._roster().find(x => String(x.id) === String(id)) || {};
      const arch = encodeURIComponent(this.state.archetype);
      const title = (p.name || 'Player') + (p.final_standing ? ' \u00b7 #' + p.final_standing : '') +
        (p.tournament_name ? ' \u00b7 ' + this._shortEvent(p.tournament_name) : '');
      const links = (p.tournament_id
        ? '<a href="/players?tournament=' + encodeURIComponent(p.tournament_id) + '&archetype=' + arch + '">This event\u2019s players</a>' : '') +
        '<a href="/matches?archetype=' + arch + '">This deck\u2019s matches</a>';
      if (sel) {
        sel.value = String(id);
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      this._viewerChrome(title, links, false, opener);
    },
    openBaselineViewer(opener) {
      const cards = this._baselineCards();
      if (!cards.length) return;
      const host = document.getElementById('individual-list');
      const arch = encodeURIComponent(this.state.archetype);
      ++this._playerGen;
      const total = cards.reduce((s, c) => s + c.quantity, 0);
      this._renderDeckGallery(host, cards);
      this._viewerChrome('Core list, ' + total + ' cards',
        '<a href="/matches?archetype=' + arch + '">This deck\u2019s matches</a>', true, opener);
    },
    renderPlayerSelect() {
      const rawPlayers = (this.state.detail && this.state.detail.players) || [];
      const players = rawPlayers.filter(p => Number(p.day2_flag) === 1)
        .slice().sort((a, b) => {
          const af = Number(a.final_standing) || Number.MAX_SAFE_INTEGER;
          const bf = Number(b.final_standing) || Number.MAX_SAFE_INTEGER;
          return af - bf;
        });
      const sel = document.getElementById('player-select');
      const host = document.getElementById('individual-list');
      const actionsEl = document.getElementById('individual-list-actions');
      const copyBtn = document.getElementById('copy-individual-btn');
      const downBtn = document.getElementById('download-individual-btn');
      if (!sel || !host) return;
      ++this._playerGen;
      this._individualCards = [];
      this._individualPlayerName = '';
      if (actionsEl) actionsEl.hidden = true;
      if (copyBtn) { copyBtn.hidden = true; copyBtn.disabled = true; }
      if (downBtn) { downBtn.hidden = true; downBtn.disabled = true; }
      host.innerHTML = players.length
        ? '<div class="decklist-state muted">Choose a Day Two player to view their exact 60-card list.</div>'
        : '<div class="decklist-state">No complete Day Two player lists are available for this deck.</div>';
      sel.innerHTML = '<option value="">' + (players.length ? 'Choose a Day Two player…' : 'No Day Two players available') + '</option>' +
        players.map(p => '<option value="' + escapeHtml(p.id) + '">' +
          escapeHtml(p.name || 'Unknown player') +
          (p.final_standing ? ' · #' + escapeHtml(p.final_standing) : '') +
          (p.tournament_name ? ' · ' + escapeHtml(p.tournament_name) : '') +
          (p.division ? ' · ' + escapeHtml(p.division.charAt(0).toUpperCase() + p.division.slice(1)) : '') + '</option>').join('');
      sel.disabled = !players.length;
      sel.onchange = async () => {
        const id = sel.value;
        const requestGen = ++this._playerGen;
        const loadGen = this._loadGen;
        this._individualCards = [];
        this._individualPlayerName = '';
        if (actionsEl) actionsEl.hidden = true;
        if (copyBtn) { copyBtn.hidden = true; copyBtn.disabled = true; }
        if (downBtn) { downBtn.hidden = true; downBtn.disabled = true; }
        if (!id) {
          host.innerHTML = '<div class="decklist-state muted">Choose a Day Two player to view their exact 60-card list.</div>';
          return;
        }
        host.innerHTML = '<div class="decklist-state decklist-state--loading" role="status">Loading selected player list…</div>';
        try {
          const featured = (this._featuredById || {})[String(id)];
          const detail = featured
            ? { player: { name: featured.name }, decklist: featured.decklist }
            : await api('/api/players/' + encodeURIComponent(id));
          if (requestGen !== this._playerGen || loadGen !== this._loadGen || sel.value !== id) return;
          const cards = (detail.decklist || []).map(c => Object.assign({}, c, {
            quantity: Number(c.quantity) || 0,
          })).filter(c => c.quantity > 0);
          if (!cards.length) {
            host.innerHTML = '<div class="decklist-state">This Day Two player has no complete decklist available.</div>';
            return;
          }
          const totalCards = cards.reduce((sum, c) => sum + c.quantity, 0);
          if (totalCards !== 60) {
            host.innerHTML = '<div class="decklist-state decklist-state--error" role="status">This submitted list is incomplete (' +
              totalCards + ' of 60 cards). An exact player list cannot be shown.</div>';
            return;
          }
          this._individualCards = cards;
          this._individualPlayerName = (detail.player && detail.player.name) ||
            (players.find(p => String(p.id) === String(id)) || {}).name || '';
          if (actionsEl) actionsEl.hidden = false;
          if (copyBtn) { copyBtn.hidden = false; copyBtn.disabled = false; copyBtn.textContent = 'Copy'; }
          if (downBtn) {
            downBtn.hidden = false;
            downBtn.disabled = false;
            downBtn.textContent = 'Save image';
          }
          if (this._individualView === 'gallery') this._renderDeckGallery(host, cards, { diff: true });
          else this._renderIndividualList(host, cards);
        } catch (e) {
          if (requestGen !== this._playerGen || loadGen !== this._loadGen || sel.value !== id) return;
          host.innerHTML = '<div class="decklist-state decklist-state--error" role="alert">' +
            'Could not load this player list. <button class="btn btn-sm btn-ghost decklist-retry" type="button">Retry</button></div>';
          const retry = host.querySelector('.decklist-retry');
          if (retry) retry.addEventListener('click', () => sel.dispatchEvent(new Event('change', { bubbles: true })));
        }
      };
    }
  };

  // ---------- Players page ----------
  const PEOPLE_URL = 'mdPeopleUrl', PEOPLE_SCROLL = 'mdPeopleScroll', PEOPLE_RETURN = 'mdPeopleReturn';
  const ssGet = k => { try { return sessionStorage.getItem(k); } catch (e) { return null; } };
  const ssSet = (k, v) => { try { if (v == null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, v); } catch (e) { /* ignore */ } };
  const byId = id => document.getElementById(id);
  const peopleSearch = () => byId('players-search') || byId('filter-keyword');
  const narrowMatches = window.matchMedia('(max-width: 899px)');
  // Limitless writes UK; the flag for it is filed under GB.
  const flagOf = code => countryFlag(code === 'UK' ? 'GB' : code);
  const divisionName = d => d ? d.charAt(0).toUpperCase() + d.slice(1) : '';
  // Short event name for a phone row: the city, or Worlds.
  const eventCity = n => /^World Championship/.test(n || '') ? 'Worlds'
    : String(n || '—').replace(/^(Regional|International) Championship\s+/, '');
  // The scope chip can already narrow the page to one event.
  const scopeEventId = () => MetaScope.state.tournamentIds.size === 1 ? String(Array.from(MetaScope.state.tournamentIds)[0]) : '';
  function setOption(select, value, label) {
    if (!select) return;
    if (value && ![...select.options].some(o => o.value === value)) {
      const o = document.createElement('option'); o.value = value; o.textContent = label || value; select.appendChild(o);
    }
    select.value = value || '';
  }

  MetaScope.players = {
    state: { rows: [], sortKey: 'final_standing', sortDir: 'asc', sortNumeric: true, shown: 50, mode: 'standings' },
    f: { q: '', archetype: '', country: '', tournament: '', round: '', result: '' },
    PAGE: 50,
    SERVER_CAP: 1000,
    // [FEATURE: deck-images-players] archetype→imageUrl lookup, populated at init.
    _archImages: {},
    _loadGen: 0,
    _partial: {},
    _decks: [],
    _tournaments: [],
    async init() {
      const root = byId('people');
      if (!root) return;
      try { history.scrollRestoration = 'manual'; } catch (e) { /* ignore */ }
      const qs = new URLSearchParams(window.location.search);
      Object.keys(this.f).forEach(k => { this.f[k] = qs.get(k) || ''; });
      const st = this.state;
      st.mode = root.dataset.view === 'matches' || qs.get('view') === 'matches' ? 'matches' : 'standings';
      if (qs.get('sort')) st.sortKey = qs.get('sort');
      if (qs.get('dir') === 'desc') st.sortDir = 'desc';
      st.sortNumeric = st.sortKey === 'final_standing';
      st.shown = Math.max(this.PAGE, Math.min(1000, Number(qs.get('n')) || this.PAGE));
      MetaScope.matches._want = Math.max(this.PAGE, Math.min(500, Number(qs.get('m')) || this.PAGE));
      const back = this._returning();

      const imgPromise = api('/api/archetype-images')
        .then(r => { this._archImages = r || {}; if (st.rows.length) this.renderTable(); })
        .catch(() => {});
      this._syncControls();
      this._paintMode();
      await initDivisionTabs(() => this._scopeChanged());
      this._wire();
      await Promise.all([this.populateFilters(), this.load(), imgPromise]);
      this._writeUrl();
      if (back) requestAnimationFrame(() => window.scrollTo(0, back));
    },
    // Scroll position to restore after Back or the "All players" link.
    _returning() {
      const nav = (performance.getEntriesByType('navigation')[0] || {}).type;
      const asked = ssGet(PEOPLE_RETURN);
      ssSet(PEOPLE_RETURN, null);
      if (!asked && nav !== 'back_forward' && nav !== 'reload') return 0;
      try {
        const s = JSON.parse(ssGet(PEOPLE_SCROLL) || 'null');
        return s && s.url === location.pathname + location.search ? s.y : 0;
      } catch (e) { return 0; }
    },
    _wire() {
      const search = peopleSearch();
      search.addEventListener('input', () => {
        this.f.q = search.value.trim();
        this.state.shown = this.PAGE;
        MetaScope.matches._want = this.PAGE;
        // Loaded rows filter at once; the server is asked so anyone is reachable.
        if (this.state.mode === 'standings') this.renderTable();
        clearTimeout(this._searchTimer);
        this._searchTimer = setTimeout(() => { this._writeUrl(); this.load(); }, 250);
      });
      [['filter-archetype', 'archetype'], ['filter-country', 'country'], ['filter-tournament', 'tournament'],
       ['filter-round', 'round'], ['filter-result', 'result']].forEach(([id, key]) => {
        byId(id).addEventListener('change', e => { this.f[key] = e.target.value; this._refresh(); });
      });
      byId('players-more').addEventListener('click', () => {
        if (this.state.mode === 'matches') { MetaScope.matches.showMore(); return; }
        this.state.shown += this.PAGE;
        this.renderTable();
        this._writeUrl();
      });
      byId('players-sort').addEventListener('change', e => this._setSort(e.target.value, 'asc'));
      byId('players-sort-dir').addEventListener('click', () => this._setSort(this.state.sortKey, this.state.sortDir === 'asc' ? 'desc' : 'asc'));
      initSegToggle('#players-mode', this.state.mode, mode => this.setMode(mode));
      makeSortable(byId('players-table'), (k, d) => this._setSort(k, d));
      this._paintSort();
      narrowMatches.addEventListener('change', () => { if (this.state.mode === 'matches') MetaScope.matches.render(); });
      // Sticky headings sit under the scope bar, whatever its height is here.
      const bar = byId('filters-bar');
      if (bar && window.ResizeObserver) {
        new ResizeObserver(() => byId('people').style.setProperty('--people-bar-h', bar.offsetHeight + 'px')).observe(bar);
      }
      const top = byId('people-top');
      window.addEventListener('scroll', () => { top.hidden = window.scrollY < 1200; }, { passive: true });
      top.addEventListener('click', () => { window.scrollTo(0, 0); peopleSearch().focus({ preventScroll: true }); });
      window.addEventListener('pagehide', () => {
        ssSet(PEOPLE_SCROLL, JSON.stringify({ url: location.pathname + location.search, y: Math.round(window.scrollY) }));
      });
    },
    _setSort(key, dir) {
      Object.assign(this.state, { sortKey: key, sortDir: dir, sortNumeric: key === 'final_standing' });
      this._paintSort();
      this.renderTable();
      this._writeUrl();
    },
    _paintSort() {
      const { sortKey, sortDir } = this.state;
      byId('players-sort').value = sortKey;
      const btn = byId('players-sort-dir');
      btn.textContent = sortDir === 'asc' ? '↑' : '↓';
      btn.setAttribute('aria-label', sortDir === 'asc' ? 'Ascending. Reverse the order' : 'Descending. Reverse the order');
      document.querySelectorAll('#players-table thead th[data-sort]').forEach(th => {
        th.classList.remove('sort-asc', 'sort-desc'); th.removeAttribute('aria-sort');
        if (th.dataset.sort === sortKey) {
          th.classList.add('sort-' + sortDir);
          th.setAttribute('aria-sort', sortDir === 'asc' ? 'ascending' : 'descending');
        }
      });
    },
    _syncControls() {
      const f = this.f;
      peopleSearch().value = f.q;
      setOption(byId('filter-archetype'), f.archetype);
      setOption(byId('filter-country'), f.country);
      setOption(byId('filter-tournament'), f.tournament);
      setOption(byId('filter-round'), f.round, 'Round ' + f.round);
      byId('filter-result').value = f.result;
    },
    // A single event chosen in the scope control also fills the tournament box,
    // unless a link asked for a particular tournament.
    _paintScopeLock() {
      const sel = byId('filter-tournament');
      const one = this.f.tournament ? '' : scopeEventId();
      sel.disabled = !!one;
      byId('tournament-hint').hidden = !one;
      const t = one && this._tournaments.find(x => String(x.id) === one);
      setOption(sel, one || this.f.tournament, t && t.name);
    },
    _paintMode() {
      const matches = this.state.mode === 'matches';
      document.querySelectorAll('#players-mode .seg-btn').forEach(b => {
        b.classList.toggle('is-active', b.dataset.mode === this.state.mode);
        b.setAttribute('aria-selected', String(b.dataset.mode === this.state.mode));
      });
      byId('people').dataset.mode = this.state.mode;
      byId('people-title').textContent = matches ? 'Matches' : 'Players';
      byId('people-sub').textContent = matches ? 'Every recorded match, filterable by deck, player, round, and result.'
        : 'Search, filter, and compare players across tournaments.';
      const s = peopleSearch();
      s.placeholder = matches ? 'Search players or decks' : 'Player name';
      s.setAttribute('aria-label', s.placeholder);
      document.querySelectorAll('.topnav .navlink').forEach(a => {
        const href = a.getAttribute('href');
        if (href === '/players' || href === '/matches') a.classList.toggle('active', href === (matches ? '/matches' : '/players'));
      });
      byId('players-matches').hidden = !matches;
      if (matches) byId('players-standings').hidden = true;
      else byId('matches-notice').hidden = true;
    },
    setMode(mode) {
      this.state.mode = mode;
      byId('people-count').textContent = '';
      byId('players-more').hidden = true;
      byId('people-state').innerHTML = '';
      this._paintMode();
      this._writeUrl();
      this.load();
    },
    _writeUrl() {
      const url = new URL(window.location.href);
      const st = this.state, matches = st.mode === 'matches';
      url.pathname = matches ? (url.pathname === '/matches' ? '/matches' : '/players') : '/players';
      const set = (k, v) => { if (v) url.searchParams.set(k, v); else url.searchParams.delete(k); };
      Object.keys(this.f).forEach(k => set(k, this.f[k]));
      set('view', matches && url.pathname === '/players' ? 'matches' : '');
      set('sort', st.sortKey === 'final_standing' ? '' : st.sortKey);
      set('dir', st.sortDir === 'desc' ? 'desc' : '');
      set('n', st.shown > this.PAGE ? String(st.shown) : '');
      set('m', MetaScope.matches._want > this.PAGE ? String(MetaScope.matches._want) : '');
      history.replaceState(history.state, '', url);
      ssSet(PEOPLE_URL, url.pathname + url.search);
    },
    _refresh() {
      this.state.shown = this.PAGE;
      MetaScope.matches._want = this.PAGE;
      this._writeUrl();
      this.load();
    },
    _scopeChanged() {
      this.state.shown = this.PAGE;
      MetaScope.matches._want = this.PAGE;
      MetaScope.ui.stale([this.state.mode === 'matches' ? '#players-matches' : '#players-standings'], true);
      this.populateFilters();
      this.load();
    },
    // One request, shared by the filters and by the matches list, which must
    // know the unpublished events before it asks for its first page.
    _loadEvents() {
      if (!this._eventsP) {
        this._eventsP = api('/api/settings/tournaments').then(rows => {
          this._tournaments = (rows || []).filter(t => t.scrape_status === 'ok');
          return this._tournaments;
        }).catch(e => { this._eventsP = null; throw e; });
      }
      return this._eventsP;
    },
    async populateFilters() {
      const division = getDivision();
      const [decksR, toursR, countriesR] = await Promise.allSettled([
        api('/api/decks?division=' + encodeURIComponent(division)),
        this._loadEvents(),
        api('/api/players/countries?division=' + encodeURIComponent(division)),
      ]);
      if (division !== getDivision()) return;
      const f = this.f, ui = MetaScope.ui;

      if (decksR.status === 'fulfilled') {
        const decks = decksR.value || [];
        this._decks = decks;
        const { known, unknown } = ui.splitKnown(decks);
        const opt = (d, label) => '<option value="' + escapeHtml(d.archetype) + '">' + escapeHtml(label) + ' (' + ui.num(d.player_count) + ')</option>';
        byId('filter-archetype').innerHTML = '<option value="">All decks</option>' +
          known.map(d => opt(d, ui.deckName(d))).join('') + (unknown ? opt(unknown, 'No list published') : '');
        setOption(byId('filter-archetype'), f.archetype);
      }
      if (toursR.status === 'fulfilled') {
        byId('filter-tournament').innerHTML = '<option value="">All tournaments</option>' +
          this._tournaments.map(t => '<option value="' + t.id + '">' + escapeHtml(t.name || t.url) + '</option>').join('');
        this._paintScopeLock();
        if (this.state.mode === 'matches') MetaScope.matches.paintNotice();
      }
      if (countriesR.status === 'fulfilled') {
        byId('filter-country').innerHTML = '<option value="">All countries</option>' +
          (countriesR.value || []).map(c => {
            const code = (c.country || '').toUpperCase();
            return '<option value="' + escapeHtml(code) + '">' +
              flagOf(code) + ' ' + escapeHtml(code) + ' (' + ui.num(c.player_count) + ')</option>';
          }).join('');
        setOption(byId('filter-country'), f.country);
      }
    },
    // Events with results but no Day 2 and no lists. The server flags them; the
    // fallback is only safe on rows that no filter has narrowed.
    _markPartial(rows, filtered) {
      if (rows.some(r => r.partial !== undefined)) {
        rows.forEach(r => { this._partial[r.tournament_id] = !!r.partial; });
        return;
      }
      if (filtered) return;
      const seen = {};
      rows.forEach(r => {
        const complete = !!r.day2_flag || !MetaScope.ui.isUnknown(r.deck_archetype);
        seen[r.tournament_id] = seen[r.tournament_id] || complete;
      });
      Object.keys(seen).forEach(id => { this._partial[id] = !seen[id]; });
    },
    async load() {
      this._paintScopeLock();
      if (this.state.mode === 'matches') return MetaScope.matches.load();
      const gen = ++this._loadGen;
      const params = new URLSearchParams();
      const division = getDivision();
      const { q, archetype, country, tournament } = this.f;
      params.set('division', division);
      if (q) params.set('name', q);
      if (archetype) params.set('archetype', archetype);
      if (country) params.set('country', country);
      if (tournament) params.set('tournament', tournament);
      const state = byId('people-state'), wrap = byId('players-standings');
      if (!this.state.rows.length) state.innerHTML = MetaScope.ui.skeleton(8, 48);
      try {
        const rows = await api('/api/players?' + params.toString(), { timeoutMs: 45000 });
        if (gen !== this._loadGen || division !== getDivision() || this.state.mode !== 'standings') return;
        this.state.rows = rows || [];
        this._total = null;
        const narrowed = !!(q || archetype || country || tournament || scopeEventId());
        this._markPartial(this.state.rows, !!(q || archetype || country));
        state.innerHTML = '';
        wrap.hidden = false;
        this.renderTable();
        MetaScope.ui.stale(wrap, false);
        // How many players the 1,000 rows were taken from. Never quoted under filters.
        if (!narrowed && this.state.rows.length >= this.SERVER_CAP) {
          api('/api/division-counts').then(c => {
            if (gen !== this._loadGen || !c) return;
            this._total = division === 'all'
              ? (c.all || (c.masters || 0) + (c.seniors || 0) + (c.juniors || 0)) : c[division];
            this.renderTable();
          }).catch(() => {});
        }
      } catch (e) {
        if (gen !== this._loadGen) return;
        this.state.rows = [];
        wrap.hidden = true;
        byId('people-count').textContent = '';
        byId('players-more').hidden = true;
        MetaScope.ui.stale(wrap, false);
        MetaScope.ui.errorState(state, 'the standings', () => this.load());
      }
    },
    _placeCell(p, partial) {
      // Trophies for top 3, plain number otherwise, em-dash for unranked. A part
      // recorded event has no winner yet, so no medal.
      const fs = p.final_standing;
      if (fs == null) return '<span class="place-cell place-none muted">—</span>';
      const medal = !partial && ['🥇', '🥈', '🥉'][fs - 1];
      if (medal) return '<span class="place-cell place-trophy place-' + fs + '" title="Place ' + fs + '">' + medal + ' <span class="place-num">' + fs + '</span></span>';
      return '<span class="place-cell place-num">' + fs + '</span>';
    },
    _sortPlayers(rows, key, dir) {
      const late = r => this._partial[r.tournament_id] ? 1 : 0;
      // Place: unranked always last; on equal places complete events come first.
      if (key === 'final_standing') {
        const sign = dir === 'asc' ? 1 : -1;
        return rows.slice().sort((a, b) => {
          const av = a.final_standing, bv = b.final_standing;
          if (av == null && bv == null) return 0;
          if (av == null) return 1;
          if (bv == null) return -1;
          return (av - bv) * sign || late(a) - late(b);
        });
      }
      return sortRows(rows, key, dir, this.state.sortNumeric);
    },
    _deckCell(p) {
      if (MetaScope.ui.isUnknown(p.deck_archetype)) {
        return '<div class="arch-name-cell"><a class="archetype-link no-list" href="/decks/Unknown">No list</a></div>';
      }
      const meta0 = this._archImages[p.deck_archetype];
      const meta = (meta0 && typeof meta0 === 'object') ? meta0 : { card_image_url: meta0 || null };
      const hint = p.card_hint || meta.card_hint || null;
      const initialUrl = p.card_hint ? (p.card_image_url || null) : (meta.card_image_url || null);
      const thumb = hint
        ? '<img class="arch-thumb arch-thumb-ph" alt="" loading="lazy"' + cardImageAttrs(hint, initialUrl) + '>'
        : '<div class="arch-thumb arch-thumb-ph"></div>';
      return '<div class="arch-name-cell">' + thumb + archetypeLink(p.deck_archetype) + '</div>';
    },
    renderTable() {
      if (this.state.mode !== 'standings') return;
      const tbody = document.querySelector('#players-table tbody');
      const q = this.f.q.toLowerCase();
      const matching = q
        ? this.state.rows.filter(p => String(p.name || '').toLowerCase().includes(q))
        : this.state.rows;
      const all = this._sortPlayers(matching, this.state.sortKey, this.state.sortDir);
      const sorted = all.slice(0, this.state.shown);
      const ui = MetaScope.ui;
      const more = byId('players-more');
      const left = all.length - sorted.length;
      more.hidden = left <= 0;
      more.textContent = 'Show ' + Math.min(this.PAGE, Math.max(left, 0)) + ' more';
      const count = byId('people-count');
      if (!sorted.length) {
        count.textContent = '';
        tbody.innerHTML = '<tr class="no-hover empty-row"><td colspan="7" class="muted">No players match.' +
          (this._narrowed() ? ' <button type="button" class="btn btn-ghost" data-clear>Clear filters</button>' : '') + '</td></tr>';
        const c = tbody.querySelector('[data-clear]');
        if (c) c.addEventListener('click', () => this.clearFilters());
        return;
      }
      const capped = this.state.rows.length >= this.SERVER_CAP;
      count.textContent = !capped
        ? 'Showing ' + ui.num(sorted.length) + ' of ' + ui.num(all.length) + (all.length === 1 ? ' finish' : ' finishes')
        : 'Showing ' + ui.num(sorted.length) + ' of the top ' + ui.num(this.SERVER_CAP) + ' finishes' +
          (this._total ? ' (' + ui.num(this._total) + ' players)' : '') + '. Search by name to reach everyone.';
      const allDivisions = getDivision() === 'all';
      byId('players-table').classList.toggle('all-divisions', allDivisions);
      tbody.innerHTML = sorted.map(p => {
        const code = (p.country || '').toUpperCase();
        const partial = !!this._partial[p.tournament_id];
        const countryCell = code
          ? '<span title="' + escapeHtml(code) + '">' + flagOf(code) + '<span class="ctry-code"> ' + escapeHtml(code) + '</span></span>'
          : '<span class="muted">—</span>';
        const div = divisionName(p.division);
        return '<tr data-id="' + p.id + '">' +
          '<td class="numeric c-place">' + this._placeCell(p, partial) + '</td>' +
          '<td class="record-cell c-rec">' + formatRecord(p) + '</td>' +
          '<td class="c-div">' + divisionLabel(div) + '</td>' +
          '<td class="c-name"><a class="player-link" href="/players/' + encodeURIComponent(p.id) + '">' + escapeHtml(p.name) + '</a></td>' +
          '<td class="c-ctry">' + countryCell + '</td>' +
          '<td class="c-deck">' + this._deckCell(p) + '</td>' +
          '<td class="muted c-event" title="' + escapeHtml(p.tournament_name || '') + '">' +
            '<span class="ev-full">' + escapeHtml(p.tournament_name || '—') + '</span>' +
            '<span class="ev-short">' + (allDivisions && div ? div + ' · ' : '') + escapeHtml(eventCity(p.tournament_name)) + '</span>' +
            (partial ? '<span class="partial-tag">Partial results</span>' : '') + '</td>' +
          '</tr>';
      }).join('');
      fadeInImages(tbody);
      tbody.querySelectorAll('tr').forEach(tr => {
        tr.addEventListener('click', (e) => {
          if (e.target.closest('a')) return;
          window.location.href = '/players/' + tr.dataset.id;
        });
      });
    },
    _narrowed() { return Object.keys(this.f).some(k => this.f[k]); },
    clearFilters() {
      Object.keys(this.f).forEach(k => { this.f[k] = ''; });
      this._syncControls();
      this._paintScopeLock();
      this._refresh();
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
                '<img class="gallery-thumb-img img-loading" alt="' + escapeHtml(c.card_name || '') + '" />' +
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
        const url = await this._fetchThumbUrl(
          thumb.dataset.cardName,
          thumb.dataset.cardNumber || '',
          thumb.dataset.cardSet || ''
        );
        if (url) {
          img.classList.remove('img-loading', 'img-failed');
          img.crossOrigin = 'anonymous';
          img.onload = () => img.classList.add('loaded');
          img.onerror = () => {
            img.classList.remove('img-loading');
            thumb.classList.add('is-failed');
          };
          img.src = url;
        } else {
          img.classList.remove('img-loading');
          thumb.classList.add('is-failed');
        }
      });
    },

    // Fetch a card image URL, sharing the _cardHover cache to avoid duplicate requests.
    async _fetchThumbUrl(name, number, set) {
      return (await loadCardImage({
        card_name: name,
        card_set: set || null,
        card_number: number || null,
      }, null, { crossOrigin: 'anonymous' })).url;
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
        const url = await this._fetchThumbUrl(
          c.card_name || '', c.card_number || '', c.set_code || ''
        );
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
      const loaded = this.load();   // controls are wired while it loads

      const copyBtn = document.getElementById('copy-decklist-btn');
      if (copyBtn) {
        copyBtn.addEventListener('click', async () => {
          if (!this._cards.length) return;
          const text = this._toPtcgLiveText(this._cards);
          try {
            await navigator.clipboard.writeText(text);
            const orig = copyBtn.textContent;
            copyBtn.textContent = 'Copied';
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
          this._renderDecklist();
        });
      }

      document.querySelectorAll('.player-jump').forEach(b => b.addEventListener('click', () => {
        const el = document.getElementById(b.dataset.jump);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }));
      // Return to the list the way it was left: filters, view and scroll.
      const back = document.querySelector('#player-page .back-link');
      const last = ssGet(PEOPLE_URL);
      if (back && last) {
        back.setAttribute('href', last);
        if (/^\/matches|view=matches/.test(last)) back.textContent = '← Back to matches';
        back.addEventListener('click', () => ssSet(PEOPLE_RETURN, '1'));
      }
      await loaded;
    },

    _renderDecklist() {
      const host = document.getElementById('player-decklist');
      host.classList.toggle('is-list', this._view === 'list');
      if (this._view === 'list') this._renderList(host);
      else this._renderGallery(host);
    },

    _paintRounds(rounds) {
      const rbody = document.querySelector('#rounds-table tbody');
      if (!rounds.length) { rbody.innerHTML = '<tr class="no-hover empty-row"><td colspan="5" class="muted">No round data.</td></tr>'; return; }
      const ui = MetaScope.ui;
      rbody.innerHTML = rounds.map(r => {
        const res = r.result === 'win' || r.result === 'loss' || r.result === 'tie' ? r.result : 'none';
        const label = { win: 'Win', loss: 'Loss', tie: 'Tie', none: 'No result' }[res];
        return '<tr class="no-hover res-' + res + '">' +
          '<td class="r-round">R' + r.round_number + '</td>' +
          '<td class="r-table' + (r.table_number == null ? ' is-empty' : '') + '">' + (r.table_number != null ? r.table_number : '—') + '</td>' +
          '<td class="r-opp">' + (r.opponent_id
            ? '<a href="/players/' + r.opponent_id + '">' + escapeHtml(r.opponent_name || '—') + '</a>'
            : escapeHtml(r.opponent_name || '—')) + '</td>' +
          '<td class="r-deck">' + (ui.isUnknown(r.opponent_deck)
            ? '<a class="archetype-link no-list" href="/decks/Unknown">No list</a>' : archetypeLink(r.opponent_deck)) + '</td>' +
          '<td class="r-res"><span class="result-pill ' + res + '">' + label + '</span></td>' +
          '</tr>';
      }).join('');
    },

    // No list: keep the card and say why.
    async _paintNoList(p) {
      const card = document.getElementById('decklist-card');
      let why = 'No decklist recorded for this player.';
      try {
        const events = await api('/api/settings/tournaments');
        const t = (events || []).find(x => x.id === p.tournament_id);
        if (t && t.decklist_enrichment && t.decklist_enrichment.status === 'not_published') {
          why = 'Decklists for this event are not published yet.';
        }
      } catch (e) { /* keep the plain sentence */ }
      card.classList.add('is-empty');
      document.getElementById('player-decklist').innerHTML = '<p class="player-nolist">' + why + '</p>';
    },

    _fail(e) {
      const page = document.getElementById('player-page');
      const host = document.getElementById('player-state');
      page.classList.add('is-failed');
      document.getElementById('player-name').textContent = 'Player';
      if (e && e.httpStatus === 404) {
        document.getElementById('player-name').textContent = 'Player not found';
        host.innerHTML = '<div class="state-card" role="status"><strong>This player is not in the data.</strong>' +
          '<span>The event may have been removed or the link is out of date.</span>' +
          '<a class="btn btn-ghost" href="/players">Find a player</a></div>';
        return;
      }
      MetaScope.ui.errorState(host, 'this player', () => this.load());
    },

    async load() {
      const id = document.getElementById('player-id-data').value;
      try {
        const data = await api('/api/players/' + id);
        const p = data.player;
        document.getElementById('player-page').classList.remove('is-failed');
        document.getElementById('player-state').innerHTML = '';
        document.getElementById('player-name').textContent = p.name;
        MetaScope.ui.setTitle(p.name);
        document.getElementById('player-meta').innerHTML =
          // The event has its own line on a phone, so no separator is left hanging.
          '<span class="pm-event">' + escapeHtml(p.tournament_name || '') + '</span><span class="pm-rest">' +
          divisionLabel(divisionName(p.division)) + ' · ' +
          (MetaScope.ui.isUnknown(p.deck_archetype)
            ? '<a class="archetype-link no-list" href="/decks/Unknown">No list</a>' : archetypeLink(p.deck_archetype)) + '</span>';
        const coverFrame = document.getElementById('player-cover-frame');
        const coverImg = document.getElementById('player-cover-img');
        const coverHint = data.card_hint || null;
        if (coverFrame && coverImg && (coverHint || data.card_image_url)) {
          coverFrame.hidden = false;
          coverImg.alt = coverHint && coverHint.card_name
            ? coverHint.card_name + ' cover art'
            : 'Player deck cover art';
          coverImg.classList.add('img-loading');
          loadCardImage(coverHint, data.card_image_url || null).then(result => {
            if (!coverImg.isConnected) return;
            coverImg.classList.remove('img-loading');
            if (result.url) {
              coverImg.onload = () => coverImg.classList.add('loaded');
              coverImg.onerror = () => {
                coverFrame.hidden = true;
              };
              coverImg.src = result.url;
            } else {
              coverFrame.hidden = true;
            }
          });
        }
        const grid = document.getElementById('player-stat-grid');
        grid.innerHTML = [
          [p.partial ? 'Place so far' : 'Final standing', p.final_standing != null ? '#' + p.final_standing : '—'],
          ['Record', formatRecord(p)],
          ['Day 2', p.day2_flag ? 'Yes' : p.partial ? 'Not in yet' : 'No'],
        ].map(([l, v]) =>
          '<div class="stat-card"><div class="stat-label">' + l + '</div><div class="stat-value">' + (typeof v === 'number' ? MetaScope.ui.num(v) : v) + '</div></div>'
        ).join('');

        this._paintRounds(data.rounds || []);

        this._playerName = p.name || '';
        this._deckName   = p.deck_archetype || '';
        this._cards = data.decklist || [];
        const card = document.getElementById('decklist-card');
        card.hidden = false;
        document.getElementById('jump-decklist').hidden = !this._cards.length;
        if (this._cards.length) {
          card.classList.remove('is-empty');
          this._renderDecklist();
        } else {
          await this._paintNoList(p);
        }
      } catch (e) {
        this._fail(e);
      }
    }
  };

  // ---------- Matches ----------
  // 50 at a time from the paged endpoint. An older server returns a plain list
  // of at most 1,000 rows: then it is searched and paged here.
  MetaScope.matches = {
    limit: 50,
    _want: 50,
    _rows: [],
    _total: 0,
    _capped: false,
    _legacy: false,
    _gen: 0,
    init() { return MetaScope.players.init(); },
    populateRounds() {
      const sel = byId('filter-round');
      const max = Math.max(18, ...this._rows.map(m => m.round_number || 0), 0);
      if (sel.options.length > max) return;
      const current = MetaScope.players.f.round;
      sel.innerHTML = '<option value="">All rounds</option>' +
        Array.from({ length: max }, (_, i) => '<option value="' + (i + 1) + '">Round ' + (i + 1) + '</option>').join('');
      setOption(sel, current, 'Round ' + current);
    },
    _params() {
      const f = MetaScope.players.f;
      const p = new URLSearchParams();
      p.set('division', getDivision());
      if (f.archetype) p.set('archetype', f.archetype);
      if (f.round) p.set('round', f.round);
      if (f.result) p.set('result', f.result);
      if (f.tournament) {
        // api() already adds the scope's events; only add ids when it will not.
        const scoped = MetaScope.state.tournamentIds.size || (MetaScope.state.last6w && MetaScope.state.last6wIds.length);
        p.set(scoped ? 'tournament' : 'tournament_ids', f.tournament);
      }
      return p;
    },
    _fetch(extra) {
      const p = this._params();
      Object.keys(extra || {}).forEach(k => p.set(k, extra[k]));
      return api('/api/matches?' + p.toString(), { timeoutMs: 45000 });
    },
    async _fetchLegacy(first) {
      const f = MetaScope.players.f, q = f.q.toLowerCase();
      let rows = first;
      if (q) {
        const asks = [this._fetch({ player: f.q })];
        const deck = !f.archetype && MetaScope.players._decks.find(d => d.archetype.toLowerCase().includes(q));
        if (deck) asks.push(this._fetch({ archetype: deck.archetype }));
        const seen = new Map();
        [first || await this._fetch()].concat(await Promise.all(asks)).forEach(list => (list || []).forEach(m => seen.set(m.id, m)));
        rows = [...seen.values()]
          .filter(m => [m.player1_name, m.player2_name, m.deck1, m.deck2].join(' ').toLowerCase().includes(q))
          .sort((a, b) => String(b.tournament_date).localeCompare(String(a.tournament_date)) || b.round_number - a.round_number);
      } else if (!rows) rows = await this._fetch();
      rows = rows || [];
      this._capped = rows.length >= 1000;
      // The older endpoint ignores some filters, so apply them again here.
      return rows.filter(m => (!f.tournament || String(m.tournament_id) === f.tournament) &&
        (!f.round || String(m.round_number) === f.round) && (!f.result || m.result === f.result));
    },
    async _page(offset, limit) {
      const f = MetaScope.players.f;
      if (!this._legacy) {
        const extra = { paged: 1, limit, offset };
        if (f.q) extra.q = f.q;
        const skip = this._skipIds();
        if (skip.length) extra.skip = skip.join(',');
        const data = await this._fetch(extra);
        if (data && !Array.isArray(data)) return { rows: data.rows || [], total: data.total };
        const gen = this._gen;
        const all = await this._fetchLegacy(f.q ? null : data);
        if (gen !== this._gen) return { rows: [], total: 0 };
        this._legacy = true;
        this._all = all;
      }
      return { rows: this._all.slice(offset, offset + limit), total: this._all.length };
    },
    async load() {
      const gen = ++this._gen;
      const state = byId('people-state');
      if (!this._rows.length) { state.innerHTML = MetaScope.ui.skeleton(8, 56); byId('players-matches').hidden = true; }
      MetaScope.ui.stale('#players-matches', !!this._rows.length);
      this.paintNotice();
      try {
        if (this._legacy) {
          const all = await this._fetchLegacy();
          if (gen !== this._gen) return;
          this._all = all;
        }
        try { await MetaScope.players._loadEvents(); } catch (e) { /* the list still loads, unfiltered */ }
        if (gen !== this._gen) return;
        this.paintNotice();
        const res = await this._page(0, this._want);
        if (gen !== this._gen || MetaScope.players.state.mode !== 'matches') return;
        this._rows = res.rows;
        this._total = res.total;
        state.innerHTML = '';
        byId('players-matches').hidden = false;
        this.populateRounds();
        this.render();
        MetaScope.ui.stale('#players-matches', false);
      } catch (e) {
        if (gen !== this._gen) return;
        this._rows = [];
        byId('players-matches').hidden = true;
        byId('players-more').hidden = true;
        byId('people-count').textContent = '';
        MetaScope.ui.stale('#players-matches', false);
        MetaScope.ui.errorState(state, 'the matches', () => this.load());
      }
    },
    async showMore() {
      const btn = byId('players-more'), gen = this._gen;
      btn.disabled = true;
      try {
        const res = await this._page(this._rows.length, this.limit);
        if (gen !== this._gen) return;
        this._rows = this._rows.concat(res.rows);
        this._total = res.total;
        this._want = Math.min(500, this._rows.length);
        this.render();
        MetaScope.players._writeUrl();
      } catch (e) { toast('Could not load more matches. Try again.', 'error'); }
      finally { btn.disabled = false; }
    },
    // The newest event may have results before its lists. Say so and offer the
    // newest event that has them; the other filters stay as they are.
    // With nothing picked, start on the newest event people can learn from.
    // A search or any filter brings the unpublished events back in.
    _skipIds() {
      const f = MetaScope.players.f;
      if (f.tournament || scopeEventId() || f.q || f.round || f.result) return [];
      return MetaScope.players._tournaments.filter(t => t.decklist_enrichment && t.decklist_enrichment.status === 'not_published').map(t => String(t.id));
    },
    paintNotice() {
      const host = byId('matches-notice');
      const list = MetaScope.players._tournaments.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
      const unpublished = t => t && t.decklist_enrichment && t.decklist_enrichment.status === 'not_published';
      const newest = list[0], f = MetaScope.players.f;
      const event = f.tournament || scopeEventId();
      const show = MetaScope.players.state.mode === 'matches' && unpublished(newest) && (!event || event === String(newest.id));
      host.hidden = !show;
      if (!show) { host.innerHTML = ''; return; }
      if (!this._legacy && this._skipIds().includes(String(newest.id))) {
        const city = escapeHtml(eventCity(newest.name));
        host.innerHTML = '<span><strong>' + city + ' decklists are not published yet</strong>, so its matches are left out here.</span>' +
          '<button type="button" class="btn btn-ghost">Show ' + city + '</button>';
        host.querySelector('button').addEventListener('click', () => {
          f.tournament = String(newest.id);
          setOption(byId('filter-tournament'), f.tournament, newest.name);
          MetaScope.players._refresh();
        });
        return;
      }
      const next = list.find(t => !unpublished(t));
      host.innerHTML = '<span><strong>' + escapeHtml(eventCity(newest.name)) + ' decklists are not published yet</strong>, so its matches show no decks.</span>' +
        (next && !scopeEventId() ? '<button type="button" class="btn btn-ghost">Jump to ' + escapeHtml(eventCity(next.name)) + '</button>' : '');
      const btn = host.querySelector('button');
      if (btn) btn.addEventListener('click', () => {
        f.tournament = String(next.id);
        setOption(byId('filter-tournament'), f.tournament, next.name);
        MetaScope.players._refresh();
      });
    },
    _tableRow(m, showDivision) {
      const ui = MetaScope.ui, r = m.result;
      const name = (id, n, won) => '<td class="mt-name' + (won ? ' is-winner' : '') + '">' +
        (id ? '<a href="/players/' + id + '">' + escapeHtml(n || '—') + '</a>' : escapeHtml(n || '—')) + '</td>';
      const deck = (d, shown) => '<td>' + (ui.isUnknown(d) ? '<a class="archetype-link no-list" href="/decks/Unknown">No list</a>'
        : '<a class="archetype-link" href="/decks/' + encodeURIComponent(d) + '">' + escapeHtml(shown || d) + '</a>') + '</td>';
      const empty = !m.player2_name;
      const res = r === 'win' ? '<span class="mrow-res" aria-label="Player 1 won">◀ Win</span>'
        : r === 'loss' ? '<span class="mrow-res" aria-label="Player 2 won">Win ▶</span>'
        : r === 'tie' ? '<span class="mrow-res mrow-res--tie">Tie</span>'
        : '<span class="mrow-res mrow-res--none">No result</span>';
      return '<tr class="no-hover"><td class="muted">R' + (m.round_number || '?') + '</td>' +
        name(m.player1_id, m.player1_name, r === 'win') + deck(m.deck1, m.deck1_name) + '<td class="mt-res">' + res + '</td>' +
        (empty ? '<td class="muted">No opponent</td><td class="muted">—</td>' : name(m.player2_id, m.player2_name, r === 'loss') + deck(m.deck2, m.deck2_name)) +
        '<td class="mt-div">' + (showDivision ? divisionLabel(divisionName(m.division)) : '') + '</td></tr>';
    },
    render() {
      const ui = MetaScope.ui, rows = this._rows;
      const tbody = document.querySelector('#matches-table tbody'), list = byId('matches-list');
      const more = byId('players-more'), count = byId('people-count');
      const phone = narrowMatches.matches;
      byId('matches-tablewrap').hidden = phone || !rows.length;
      const left = this._total - rows.length;
      more.hidden = left <= 0;
      more.textContent = 'Show ' + Math.min(this.limit, Math.max(left, 0)) + ' more';
      if (!rows.length) {
        count.textContent = '';
        tbody.innerHTML = '';
        const q = MetaScope.players.f.q;
        list.innerHTML = '<div class="state-card" role="status"><strong>' +
          (q ? 'No match for “' + escapeHtml(q) + '” in this scope.' : 'No matches found.') + '</strong>' +
          (MetaScope.players._narrowed() ? '<button type="button" class="btn btn-ghost" data-clear>Clear filters</button>' : '') + '</div>';
        const c = list.querySelector('[data-clear]');
        if (c) c.addEventListener('click', () => MetaScope.players.clearFilters());
        return;
      }
      count.textContent = 'Showing ' + ui.num(rows.length) + ' of ' +
        (this._legacy && this._capped
          ? (MetaScope.players.f.q ? ui.num(this._total) + ' or more matches. Add a tournament or round to narrow it.'
            : 'the newest ' + ui.num(this._total) + ' matches. Search or pick a tournament to see others.')
          : ui.num(this._total) + (this._total === 1 ? ' match' : ' matches'));
      const showDivision = getDivision() === 'all';
      byId('matches-table').classList.toggle('all-divisions', showDivision);
      const groups = [];
      rows.forEach(m => {
        const g = groups[groups.length - 1];
        if (g && g.id === m.tournament_id) g.rows.push(m);
        else groups.push({ id: m.tournament_id, name: m.tournament_name || '—', rows: [m] });
      });
      if (phone) {
        tbody.innerHTML = '';
        list.innerHTML = groups.map(g => '<section class="match-event"><h2 class="match-event-h">' + escapeHtml(g.name) + '</h2><ul class="mrow-list">' +
          g.rows.map((m, i) => {
            const rd = i && g.rows[i - 1].round_number === m.round_number ? '' : '<li class="mrow-round">Round ' + escapeHtml(String(m.round_number || '?')) + '</li>';
            const bothMissing = ui.isUnknown(m.deck1) && ui.isUnknown(m.deck2);
            let row = ui.matchRow(m, { event: false, hideMissing: bothMissing });
            if (bothMissing) row = row.replace('class="mrow"', 'class="mrow mrow--bare"');
            // An empty second seat is not a deck waiting to be published.
            if (!m.player2_name) row = row.replace(/(<span class="mrow-player">—<\/span>)<span class="mrow-deck">(?:List not published)?<\/span>/,
              '<span class="mrow-player">No opponent</span><span class="mrow-deck"></span>');
            // The round is the heading above, so the row only says the division.
            row = row.replace(/<span class="mrow-meta">[^<]*<\/span>/, showDivision && m.division ? '<span class="mrow-meta">' + escapeHtml(divisionName(m.division)) + '</span>' : '');
            return rd + row;
          }).join('') + '</ul></section>').join('');
      } else {
        list.innerHTML = '';
        tbody.innerHTML = groups.map(g => '<tr class="match-group no-hover"><th colspan="7" scope="rowgroup">' + escapeHtml(g.name) + '</th></tr>' +
          g.rows.map(m => this._tableRow(m, showDivision)).join('')).join('');
      }
    }
  };

  // ---------- Compare divisions ----------
  const _CMP_DIVS = ['masters', 'seniors', 'juniors'];
  const _CMP_VIEW_KEY = 'compare_view';

  MetaScope.compare = {
    state: {
      rows: [], unknown: null, fieldSize: {}, sortKey: 'overall', sortDir: 1, topN: 25,
      hiddenDivs: new Set(), pair: 'masters-juniors', openRow: null, mode: 'family', mSort: 'a', max: 0,
    },
    _SS_KEY: 'compare_hidden_divs',
    _gen: 0,
    // Lift and spread wait behind one button, so the table opens on the
    // numbers people compare. The choice is remembered.
    _paintMore() {
      const btn = document.getElementById('compare-more'), table = document.getElementById('compare-table');
      if (!btn || !table) return;
      const on = this.state.more || /_lift$|^spread$/.test(this.state.sortKey);
      table.classList.toggle('hide-lift', !on);
      table.querySelectorAll('th.div-group[data-div]').forEach(th => { th.colSpan = on ? 3 : 2; });
      btn.setAttribute('aria-pressed', String(on));
      btn.textContent = on ? 'Hide lift and spread' : 'Show lift and spread';
    },
    _bindMore() {
      const btn = document.getElementById('compare-more');
      if (!btn) return;
      try { this.state.more = localStorage.getItem('mdCompareMore') === '1'; } catch (e) { /* ignore */ }
      btn.addEventListener('click', () => {
        this.state.more = btn.getAttribute('aria-pressed') !== 'true';
        if (!this.state.more && /_lift$|^spread$/.test(this.state.sortKey)) { this.state.sortKey = 'overall'; this.state.sortDir = 1; }
        try { localStorage.setItem('mdCompareMore', this.state.more ? '1' : '0'); } catch (e) { /* ignore */ }
        this.render();
      });
    },
    async init() {
      this._restore();
      this._bindMore();
      this._paintMore();
      this._allDivisionsChip();
      // A new tournament (or scope) must refetch, not only change the label.
      await initDivisionTabs(() => this.load());

      // Wire up division toggle pills
      document.querySelectorAll('.div-toggle-pill').forEach(btn => {
        btn.addEventListener('click', () => {
          const div = btn.dataset.div;
          if (this.state.hiddenDivs.has(div)) this.state.hiddenDivs.delete(div);
          else this.state.hiddenDivs.add(div);
          try { sessionStorage.setItem(this._SS_KEY, JSON.stringify([...this.state.hiddenDivs])); } catch (_) {}
          this.applyDivVisibility();
        });
      });
      this.applyDivVisibility();

      const pairHost = document.getElementById('compare-pair');
      if (pairHost) {
        pairHost.querySelectorAll('[data-pair]').forEach(x => {
          x.classList.toggle('is-active', x.dataset.pair === this.state.pair);
          x.setAttribute('aria-pressed', String(x.dataset.pair === this.state.pair));
        });
        pairHost.addEventListener('click', (e) => {
          const b = e.target.closest('[data-pair]');
          if (!b) return;
          this.state.pair = b.dataset.pair;
          pairHost.querySelectorAll('[data-pair]').forEach(x => {
            x.classList.toggle('is-active', x === b);
            x.setAttribute('aria-pressed', String(x === b));
          });
          this._saveView();
          this.render();
        });
      }

      const seg = document.querySelector('.seg-toggle[data-compare-mode]');
      if (seg) initSegToggle(seg, this.state.mode, (mode) => {
        this.state.mode = mode; this.state.openRow = null; this._saveView(); this.load();
      });

      const cmpSearch = document.getElementById('compare-search');
      this._wanted = '';
      if (cmpSearch) {
        const want = new URLSearchParams(window.location.search).get('archetype');
        if (want) { cmpSearch.value = want; this._wanted = want.toLowerCase(); }
        cmpSearch.addEventListener('input', () => this.render());
      }
      const topSel = document.getElementById('compare-top-n');
      topSel.value = String(this.state.topN);
      topSel.addEventListener('change', () => {
        this.state.topN = parseInt(topSel.value, 10) || 25;
        this._saveView();
        this.load();
      });
      const mSort = document.getElementById('compare-m-sort');
      if (mSort) mSort.addEventListener('change', () => {
        this.state.mSort = mSort.value; this._saveView(); this.render();
      });
      document.querySelectorAll('#compare-table th[data-sort]').forEach(th => {
        const sort = () => {
          const key = th.dataset.sort;
          if (this.state.sortKey === key) this.state.sortDir *= -1;
          else {
            this.state.sortKey = key;
            // First tap: biggest first for numbers, A to Z for names.
            this.state.sortDir = key === 'archetype' ? -1 : 1;
          }
          try {
            sessionStorage.setItem('compare_sort', JSON.stringify({ sortKey: this.state.sortKey, sortDir: this.state.sortDir }));
          } catch (e) {/* */}
          this.render();
        };
        th.tabIndex = 0;
        th.addEventListener('click', sort);
        th.addEventListener('keydown', e => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          sort();
        });
      });
      try {
        const VALID_SORT_KEYS = new Set([
          'archetype', 'spread', 'spread_pts', 'overall', 'overall_wr',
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
      document.addEventListener('md:coverage', () => this._renderUnknown());
      window.addEventListener('resize', () => _fitStickyTable(document.getElementById('compare-table')));
      await this.load();
    },
    _restore() {
      try {
        const saved = JSON.parse(sessionStorage.getItem(this._SS_KEY) || '[]');
        this.state.hiddenDivs = new Set(Array.isArray(saved) ? saved : []);
      } catch (_) { this.state.hiddenDivs = new Set(); }
      try {
        const v = JSON.parse(sessionStorage.getItem(_CMP_VIEW_KEY)) || {};
        if (v.mode === 'family' || v.mode === 'variant') this.state.mode = v.mode;
        if (/^(masters|seniors)-(seniors|juniors)$/.test(v.pair)) this.state.pair = v.pair;
        if ([15, 25, 40, 60].indexOf(v.topN) >= 0) this.state.topN = v.topN;
        if (v.mSort) this.state.mSort = v.mSort;
      } catch (_) { /* defaults */ }
    },
    _saveView() {
      const s = this.state;
      try { sessionStorage.setItem(_CMP_VIEW_KEY, JSON.stringify({ mode: s.mode, pair: s.pair, topN: s.topN, mSort: s.mSort })); } catch (_) {}
    },
    // This page always shows all three divisions, so the scope chip says so.
    // The stored division is left alone for the other pages.
    _allDivisionsChip() {
      const el = document.getElementById('scope-chip-text');
      if (!el) return;
      const fix = () => {
        const want = el.textContent.replace(/\u00b7 (All Divisions|All divisions|Masters|Seniors|Juniors)$/, '\u00b7 All divisions');
        if (want !== el.textContent) el.textContent = want;
      };
      new MutationObserver(fix).observe(el, { childList: true, characterData: true, subtree: true });
      fix();
    },
    applyDivVisibility() {
      const card = document.getElementById('compare-card');
      const table = document.getElementById('compare-table');
      if (!table) return;
      _CMP_DIVS.forEach(div => {
        const hidden = this.state.hiddenDivs.has(div);
        table.classList.toggle('hide-' + div, hidden);
        const pill = document.querySelector('.div-toggle-pill[data-div="' + div + '"]');
        if (pill) { pill.classList.toggle('active', !hidden); pill.setAttribute('aria-pressed', String(!hidden)); }
      });
      if (card) _fitStickyTable(table);
    },
    visibleColspan() {
      // Always visible: deck, share track, difference, overall x2, spread = 6; each shown division adds 3.
      const divCount = _CMP_DIVS.filter(d => !this.state.hiddenDivs.has(d)).length;
      return 6 + divCount * 3;
    },
    _message(desktopHtml, mobileHtml) {
      document.getElementById('compare-tbody').innerHTML =
        '<tr><td colspan="' + this.visibleColspan() + '" class="empty">' + desktopHtml + '</td></tr>';
      document.getElementById('compare-m-body').innerHTML = mobileHtml == null ? desktopHtml : mobileHtml;
    },
    async load() {
      const gen = ++this._gen;
      const ui = MetaScope.ui;
      const blocks = ['#compare-tbody', '#compare-m-body'];
      if (this.state.rows.length) ui.stale(blocks, true);
      else this._message('Loading\u2026', ui.skeleton(8, 84));
      try {
        const data = await api('/api/compare-divisions?top_n=' + this.state.topN +
          (this.state.mode === 'family' ? '&merge=family' : ''), { timeoutMs: 45000 });
        if (gen !== this._gen) return;
        const all = (data && data.rows) || [];
        this.state.rows = all.filter(r => !ui.isUnknown(r.archetype));
        this.state.unknown = all.find(r => /^unknown$/i.test(r.archetype)) || null;
        this.state.fieldSize = (data && data.field_size) || {};
        this.state.max = 0;
        this.state.rows.forEach(r => _CMP_DIVS.forEach(d => {
          this.state.max = Math.max(this.state.max, this._dv(r, d).usage_share || 0);
        }));
        ui.stale(blocks, false);
        // A link that names one version lands on the Versions view.
        const want = this._wanted;
        if (want && this.state.mode === 'family' && !this.state.rows.some(r => this._matches(r, want))) {
          this._wanted = '';
          this.state.mode = 'variant';
          document.querySelectorAll('[data-compare-mode] .seg-btn').forEach(b =>
            b.classList.toggle('is-active', b.dataset.mode === 'variant'));
          return this.load();
        }
        this.render();
      } catch (e) {
        if (gen !== this._gen) return;
        ui.stale(blocks, false);
        this.state.rows = [];
        this._message('', '');
        const cell = document.querySelector('#compare-tbody td');
        ui.errorState(cell, 'the comparison', () => this.load());
        ui.errorState(document.getElementById('compare-m-body'), 'the comparison', () => this.load());
      }
    },
    _dv(row, div) { return (row.divisions || {})[div] || {}; },
    _players(dv) { return dv.players != null ? dv.players : (dv.player_count || 0); },
    _matches(r, q) {
      const has = s => String(s || '').toLowerCase().includes(q);
      return has(r.archetype) || has(r.display_name) || (r.versions || []).some(has);
    },
    _sortValue(row, key) {
      const overall = row.overall || {};
      if (key === 'overall')       return overall.usage_share || 0;
      if (key === 'overall_wr')    return overall.win_rate != null ? overall.win_rate : -Infinity;
      if (key === 'spread')        return row.spread || 0;
      if (key === 'spread_pts')    return row.spread_pts != null ? row.spread_pts : 0;
      if (key === 'archetype')     return MetaScope.ui.deckName(row).toLowerCase();
      const [div, field] = key.split('_');
      const dv = this._dv(row, div);
      if (!field)       return dv.usage_share || 0;
      if (field === 'wr')   return dv.win_rate != null ? dv.win_rate : -Infinity;
      if (field === 'lift') return dv.lift != null ? dv.lift : -Infinity;
      return 0;
    },
    updateSortIndicators() {
      document.querySelectorAll('#compare-table th[data-sort]').forEach(th => {
        th.classList.remove('sort-asc', 'sort-desc');
        th.removeAttribute('aria-sort');
        if (th.dataset.sort === this.state.sortKey) {
          const desc = this.state.sortDir === 1;
          th.classList.add(desc ? 'sort-desc' : 'sort-asc');
          th.setAttribute('aria-sort', desc ? 'descending' : 'ascending');
        }
      });
    },
    _sortRows(rows, key, dir) {
      return rows.slice().sort((a, b) => {
        const av = this._sortValue(a, key);
        const bv = this._sortValue(b, key);
        if (key === 'archetype') return dir * bv.localeCompare(av);
        return dir * ((bv === -Infinity ? -1e9 : (bv || 0)) - (av === -Infinity ? -1e9 : (av || 0)));
      });
    },
    _renderUnknown() {
      const host = document.getElementById('compare-unknown');
      if (!host) return;
      const cov = MetaScope.state.coverage || {};
      const n = this.state.unknown ? (this.state.unknown.overall || {}).player_count : cov.missing_players;
      host.innerHTML = MetaScope.ui.unknownNote({ player_count: n || 0 });
    },
    render() {
      this._renderUnknown();
      this._paintMore();
      document.getElementById('compare-card').classList.toggle('is-empty', !this.state.rows.length);
      if (!this.state.rows.length) {
        if (this.state.unknown) this._message(MetaScope.ui.unpublishedState());
        else this._message('No data yet for this tournament.');
        return;
      }
      const input = document.getElementById('compare-search');
      const typed = ((input || {}).value || '').trim();
      const q = typed.toLowerCase();
      const rows = this.state.rows.filter(r => !q || this._matches(r, q));
      this.updateSortIndicators();
      this._renderScale();
      if (!rows.length) {
        const html = '<div class="cmp-none">No deck matches \u201c' + escapeHtml(typed) + '\u201d. ' +
          '<button type="button" class="btn btn-ghost" data-cmp-clear>Clear search</button></div>';
        this._message(html);
        document.querySelectorAll('[data-cmp-clear]').forEach(b => b.addEventListener('click', () => {
          input.value = ''; this.render(); input.focus();
        }));
        return;
      }
      const tbody = document.getElementById('compare-tbody');
      tbody.innerHTML = this._sortRows(rows, this.state.sortKey, this.state.sortDir).map(r => this.renderRow(r)).join('');
      fadeInImages(tbody);
      this.renderMobile(rows);
      _fitStickyTable(document.getElementById('compare-table'));
    },
    _DIV_NAMES: { masters: 'Masters', seniors: 'Seniors', juniors: 'Juniors' },

    // ---- the three-mark track: one scale for every deck on the page.
    // A square root scale: most decks sit under 5%, and a plain scale would
    // stack their marks on the left edge. The ticks show where values fall.
    _scaleMax() { return Math.max(5, Math.ceil(this.state.max / 5) * 5); },
    _at(v) { return Math.min(100, Math.sqrt(Math.max(0, v) / this._scaleMax()) * 100); },
    _renderScale() {
      const max = this._scaleMax();
      const ticks = [0, 1, 5, 10, 20, 40, 60, 80].filter(t => t < max * 0.8).concat(max);
      document.querySelectorAll('.cmp-scale').forEach(el => {
        el.innerHTML = ticks.map(t => '<span style="left:' + this._at(t).toFixed(1) + '%">' + t + '%</span>').join('');
      });
      const card = document.getElementById('compare-card');
      if (card) card.style.setProperty('--cmp-ticks', ticks.slice(1, -1).map(t =>
        'linear-gradient(var(--line), var(--line)) ' + this._at(t).toFixed(1) + '% 13px / 1px 8px no-repeat').join(', ') || 'none');
    },
    _mark(div) { return '<i class="mk mk--' + div + '" aria-hidden="true"></i>'; },
    _trackHtml(r, pair) {
      const x = d => this._at(this._dv(r, d).usage_share || 0);
      const label = _CMP_DIVS.map(d => this._DIV_NAMES[d] + ' ' + Number(this._dv(r, d).usage_share || 0).toFixed(1) + '%').join(', ');
      let link = '';
      if (pair) {
        const a = x(pair[0]), b = x(pair[1]);
        link = '<span class="cmp-link" style="left:' + Math.min(a, b).toFixed(1) + '%;width:' + Math.abs(a - b).toFixed(1) + '%"></span>';
      }
      return '<span class="cmp-track" role="img" aria-label="Share of players: ' + label + '"><span class="cmp-track-in">' + link +
        _CMP_DIVS.map(d => '<span class="mk-pos mk-pos--' + d + '" style="left:' + x(d).toFixed(1) + '%">' + this._mark(d) + '</span>').join('') +
        '</span></span>';
    },
    _winHtml(dv) {
      if (dv.win_rate == null) return '\u2014';
      const few = this._players(dv) < MetaScope.ui.FEW_PLAYERS;
      const cls = few ? 'wr-few' : dv.win_rate >= 55 ? 'wr-good' : dv.win_rate <= 45 ? 'wr-bad' : '';
      return '<span class="' + cls + '">' + dv.win_rate.toFixed(1) + '%</span>';
    },
    _day2(v) {
      if (v == null) return '\u2014';
      return v > 0 && v < 1 ? 'under 1%' : v.toFixed(0) + '%';
    },

    _detailHtml(r) {
      const ui = MetaScope.ui;
      const body = _CMP_DIVS.map(d => {
        const dv = this._dv(r, d), n = this._players(dv), few = n < ui.FEW_PLAYERS;
        return '<tr class="' + (few ? 'is-few' : '') + '"><th scope="row">' + this._mark(d) + this._DIV_NAMES[d] +
          (few ? '<small>few players</small>' : '') + '</th>' +
          '<td>' + ui.num(n) + '</td><td>' + Number(dv.usage_share || 0).toFixed(1) + '%</td>' +
          '<td>' + this._winHtml(dv) + '</td><td>' + this._day2(dv.day2_conversion) + '</td></tr>';
      }).join('');
      return '<table class="cmp-dt"><thead><tr><th scope="col">Division</th><th scope="col">Players</th><th scope="col">Share</th>' +
        '<th scope="col">Win</th><th scope="col">Day 2</th></tr></thead><tbody>' + body + '</tbody></table>' +
        '<a class="cmp-open" href="/decks/' + encodeURIComponent(r.archetype) + '">Open deck \u203a</a>';
    },
    renderMobile(rows) {
      const body = document.getElementById('compare-m-body');
      if (!body) return;
      const [a, b] = this.state.pair.split('-');
      const names = this._DIV_NAMES;
      const set = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
      set('cmp-h-a', names[a]); set('cmp-h-b', names[b]);
      const use = (r, d) => this._dv(r, d).usage_share || 0;
      const sel = document.getElementById('compare-m-sort');
      if (sel) {
        const opts = [['a', names[a] + ' share'], ['b', names[b] + ' share'], ['gap', 'Biggest gap'],
          ['overall', 'Share, all divisions'], ['overall_wr', 'Win rate, all divisions'],
          ['masters_wr', 'Masters win rate'], ['seniors_wr', 'Seniors win rate'], ['juniors_wr', 'Juniors win rate'],
          ['archetype', 'Deck name']];
        if (!opts.some(o => o[0] === this.state.mSort)) this.state.mSort = 'a';
        sel.innerHTML = opts.map(o => '<option value="' + o[0] + '">Sort: ' + o[1] + '</option>').join('');
        sel.value = this.state.mSort;
      }
      const k = this.state.mSort;
      let list;
      if (k === 'a' || k === 'b') list = this._sortRows(rows, k === 'a' ? a : b, 1);
      else if (k === 'gap') list = rows.slice().sort((x, y) => Math.abs(use(y, a) - use(y, b)) - Math.abs(use(x, a) - use(x, b)));
      else if (/_wr$/.test(k) && k !== 'overall_wr') {
        // Win rates from a handful of players never lead the list.
        const d = k.split('_')[0];
        const val = r => this._players(this._dv(r, d)) >= MetaScope.ui.FEW_PLAYERS ? this._dv(r, d).win_rate : -1;
        list = rows.slice().sort((x, y) => val(y) - val(x));
      } else list = this._sortRows(rows, k, k === 'archetype' ? -1 : 1);

      body.innerHTML = list.map((r, i) => {
        const ua = use(r, a), ub = use(r, b), gap = Math.abs(ua - ub);
        const gapText = gap < 0.05 ? 'Even' : names[ua > ub ? a : b] + ' +' + gap.toFixed(1) + ' pts';
        const open = this.state.openRow === r.archetype;
        const num = d => '<span class="cmp-num' + (d === a || d === b ? ' is-picked' : '') + '">' + this._mark(d) + '<span class="visually-hidden">' + names[d] + ' </span>' + use(r, d).toFixed(1) + '%</span>';
        return '<div class="cmp-item"><button type="button" class="cmp-row" aria-expanded="' + open + '" aria-controls="cmp-d-' + i + '" data-arch="' + escapeHtml(r.archetype) + '">' +
          '<span class="cmp-topline"><span class="cmp-deck">' + escapeHtml(MetaScope.ui.deckName(r) + MetaScope.ui.plainTag(r, this.state.rows)) + '</span><span class="cmp-gap">' + gapText + '</span></span>' +
          this._trackHtml(r, [a, b]) +
          '<span class="cmp-nums">' + _CMP_DIVS.map(num).join('') + '</span></button>' +
          '<div class="cmp-detail" id="cmp-d-' + i + '"' + (open ? '' : ' hidden') + '>' + this._detailHtml(r) + '</div></div>';
      }).join('');
      body.querySelectorAll('.cmp-row').forEach(btn => btn.addEventListener('click', () => {
        const arch = btn.dataset.arch;
        this.state.openRow = this.state.openRow === arch ? null : arch;
        body.querySelectorAll('.cmp-row').forEach(x => {
          const on = x.dataset.arch === this.state.openRow;
          x.setAttribute('aria-expanded', String(on));
          x.nextElementSibling.hidden = !on;
        });
      }));
    },
    diffHtml(d) {
      const cls = d > 0.5 ? 'diff-up' : (d < -0.5 ? 'diff-down' : 'diff-flat');
      const arrow = d > 0.5 ? '\u25B2' : (d < -0.5 ? '\u25BC' : '\u25B6');
      const sign = d > 0 ? '+' : '';
      return '<span class="' + cls + '">' + arrow + ' ' + sign + d.toFixed(1) + '</span>';
    },
    renderRow(r) {
      const overall = r.overall || {};
      const ui = MetaScope.ui;
      const cells = _CMP_DIVS.map(d => {
        const dv = this._dv(r, d);
        const usage = (dv.usage_share != null) ? dv.usage_share.toFixed(1) + '%' : '\u2014';
        const n = this._players(dv);
        const liftCell = (dv.lift == null) ? '<span class="muted">\u2014</span>' : this.liftPill(dv.lift);
        return (
          '<td class="num cell-use" data-div="' + d + '" style="' + this.heatStyle(dv.usage_share || 0) + '">' + usage +
            '<span class="cell-sub"' + (n < ui.FEW_PLAYERS ? ' title="Few players: treat the win rate with care"' : '') + '>' + ui.num(n) + '</span></td>' +
          '<td class="num" data-div="' + d + '">' + this._winHtml(dv) +
            '<span class="cell-sub" title="Day 2 conversion">Day 2 ' + this._day2(dv.day2_conversion) + '</span>' + '</td>' +
          '<td class="num cell-lift" data-div="' + d + '">' + liftCell + '</td>'
        );
      }).join('');
      const thumbHtml = r.archetype
        ? '<img class="arch-thumb arch-thumb-ph" alt="" loading="lazy"' +
          cardImageAttrs(r.card_hint || {card_name: r.archetype}, r.card_image_url) + '>'
        : '<div class="arch-thumb arch-thumb-ph"></div>';
      const shown = ui.deckName(r) + ui.plainTag(r, this.state.rows);
      return '<tr>' +
        '<td class="archetype-col"><div class="arch-name-cell">' + thumbHtml + '<span title="' + escapeHtml(shown) + '"><a class="archetype-link" href="/decks/' +
          encodeURIComponent(r.archetype) + '">' + escapeHtml(shown) + '</a></span></div></td>' +
        '<td class="cell-track">' + this._trackHtml(r, null) + '</td>' +
        '<td class="num diff-cell">' + (r.spread_pts != null ? this.diffHtml(r.spread_pts) : '\u2014') + '</td>' +
        '<td class="num strong">' + (overall.usage_share != null ? overall.usage_share.toFixed(1) + '%' : '\u2014') + '<span class="cell-sub">' + ui.num(overall.player_count) + '</span></td>' +
        '<td class="num">' + this._winHtml(Object.assign({ players: overall.player_count }, overall)) +
          '<span class="cell-sub" title="Day 2 conversion">Day 2 ' + this._day2(overall.day2_conversion) + '</span></td>' +
        cells +
        '<td class="num spread-cell">' + (r.spread != null ? r.spread.toFixed(1) : '\u2014') + '</td>' +
        '</tr>';
    },
    liftPill(lift) {
      const cls = lift > 0.25 ? 'lift-pos' : (lift < -0.25 ? 'lift-neg' : 'lift-flat');
      const sign = lift > 0 ? '+' : '';
      return '<span class="lift-pill ' + cls + '" title="Points against all divisions">' + sign + lift.toFixed(1) + '</span>';
    },
    // One scale for the whole table, so a small share never looks like a big one.
    heatStyle(usage) {
      const intensity = Math.min(1, usage / Math.max(this.state.max, 0.01));
      return 'background: rgba(59, 130, 246, ' + (intensity * 0.20).toFixed(2) + ');';
    }
  };

  // ---------- Settings ----------
  MetaScope.settings = {
    async init() {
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
      const discoveryCheckBtn = document.getElementById('discovery-check-btn');
      if (discoveryCheckBtn) discoveryCheckBtn.addEventListener('click', () => this.checkDiscoveryNow());
      const exportCardImagesBtn = document.getElementById('export-card-images-btn');
      if (exportCardImagesBtn) exportCardImagesBtn.addEventListener('click', () => this.downloadExport('card-images'));
      const exportCorpusBtn = document.getElementById('export-corpus-btn');
      if (exportCorpusBtn) exportCorpusBtn.addEventListener('click', () => this.downloadExport('corpus-lite'));
      // Reflect any cached unlock state from this tab.
      this.applyLockState();
      const tools = document.getElementById('operator-tools');
      if (this.isUnlocked()) tools.open = true;
      // The log has no height while folded; jump to its newest line on open.
      tools.addEventListener('toggle', () => {
        const v = document.getElementById('log-viewer');
        if (tools.open) v.scrollTop = v.scrollHeight;
      });
      document.getElementById('data-health').innerHTML = MetaScope.ui.skeleton(5, 56);
      await initDivisionTabs();
      await Promise.all([this.loadSummary(), this.loadTournaments(), this.loadLog(), this.loadSetCodeGaps(), this.loadCacheStats(), this.loadBackupStatus(), this.loadDiscoveryStatus(), _loadLastUpdated()]);
      // Row buttons are drawn during the loads: match them to the lock again.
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
        document.getElementById('operator-tools').open = false;
        this.loadTournaments();
        this.loadBackupStatus();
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
          document.getElementById('operator-tools').open = true;
          this.loadTournaments();
          this.loadBackupStatus();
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
      if (ub) ub.textContent = unlocked ? '🔓 Lock tools' : '🔒 Unlock tools';
      // Re-render tournament rows to enable/disable Remove buttons.
      document.querySelectorAll('#tournaments-table button[data-remove]').forEach(b => {
        b.disabled = !unlocked;
      });
      document.querySelectorAll('#tournaments-table button[data-clean-restart]').forEach(b => {
        b.disabled = !unlocked;
      });
       document.querySelectorAll('#tournaments-table button[data-recover]').forEach(b => {
         b.disabled = !unlocked ||
           this._backfillPollers.has(String(b.dataset.recover)) ||
           b.dataset.recoveryComplete === '1';
       });
      // Enable/disable the cache clear button based on lock state.
      const clearBtn = document.getElementById('clear-image-cache-btn');
      if (clearBtn) clearBtn.disabled = !unlocked;
      // Enable/disable backup and export buttons based on lock state.
      const backupBtn = document.getElementById('backup-now-btn');
      // A title means the server said SQLite backups do not apply.
      if (backupBtn) backupBtn.disabled = !unlocked || !!backupBtn.title;
      const discoveryBtn = document.getElementById('discovery-check-btn');
      if (discoveryBtn) discoveryBtn.disabled = !unlocked;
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
          '<div class="stat-card"><div class="stat-label">' + l + '</div><div class="stat-value">' + (typeof v === 'number' ? MetaScope.ui.num(v) : v) + '</div></div>'
        ).join('');
      } catch (e) {/* */}
    },
    // ── Scrape progress polling ──────────────────────────────────────────────
    _scrapePoller: null,
    _lastScrapePhase: null,
     _backfillPollers: new Map(),
     _backfillBaselines: new Map(),
     _backfillLastCoverage: new Map(),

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
          if (st.phase !== _self._lastScrapePhase) {
            _self._lastScrapePhase = st.phase || null;
            if (st.running && st.phase === 'decklists') {
              // Refresh as soon as core standings and pairings are ready,
              // without waiting for the long enrichment phase to finish.
              _self.loadTournaments();
            }
          }
          if (!st.running) {
            clearInterval(_self._scrapePoller);
            _self._scrapePoller = null;
            _self._lastScrapePhase = null;
            // Reload the table so newly-completed tournaments show "ok"
            _self.loadTournaments();
            _self.loadSummary();
          }
        } catch (e) { /* network blip — keep polling */ }
      }, 3000);
    },

     _renderBackfillProgress(tournamentId, coverage) {
       const host = document.querySelector(
         '[data-recovery-progress="' + String(tournamentId) + '"]'
       );
       if (!host || !coverage) return;

       const counts = coverage.counts || {};
       const baseline = this._backfillBaselines.get(String(tournamentId)) || {};
       const initialMissing = Math.max(
         Number(baseline.initialMissing != null ? baseline.initialMissing : counts.missing || 0),
         0
       );
       const missing = Math.max(Number(counts.missing || 0), 0);
       const recovered = Math.max(initialMissing - missing, 0);
       const expected = Math.max(Number(counts.expected || 0), 0);
       const complete = Math.max(Number(counts.complete || 0), 0);
       const active = Number(counts.pending || 0) +
         Number(counts.leased || 0) +
         Number(counts.retryable || 0) > 0;
       const verified = coverage.verified === true;
       const terminalFailure = !active && !verified && Number(counts.failed || 0) > 0;
       const percent = initialMissing > 0
         ? Math.min(Math.round((recovered / initialMissing) * 100), 100)
         : (verified ? 100 : 0);

       host.hidden = false;
       host.classList.toggle('backfill-progress--complete', verified);
       host.classList.toggle('backfill-progress--stalled', terminalFailure);
       const label = host.querySelector('[data-recovery-label]');
       const count = host.querySelector('[data-recovery-count]');
       const fill = host.querySelector('[data-recovery-fill]');
       const detail = host.querySelector('[data-recovery-detail]');
       if (label) {
         label.textContent = verified
           ? 'Decklist recovery complete'
           : terminalFailure
             ? 'Recovery stopped with failed decklists'
             : 'Recovering missing decklists';
       }
       if (count) {
         count.textContent = initialMissing > 0
           ? recovered + ' of ' + initialMissing + ' recovered'
           : complete + ' / ' + expected + ' complete';
       }
       if (fill) fill.style.width = percent + '%';
       if (detail) {
         detail.textContent = verified
           ? missing + ' remaining'
           : terminalFailure
             ? missing + ' remaining · ' + Number(counts.failed || 0) + ' failed'
             : missing + ' remaining' +
               (Number(counts.leased || 0) > 0
                 ? ' · ' + Number(counts.leased || 0) + ' in progress'
                 : '');
       }
       this._backfillLastCoverage.set(String(tournamentId), coverage);
     },

     _startBackfillPoller(tournamentId) {
       const key = String(tournamentId);
       if (this._backfillPollers.has(key)) return;
       const poll = async () => {
         try {
           const coverage = await api(
             '/api/scrape/backfill-decklists/coverage/' + encodeURIComponent(tournamentId),
             { noCache: true }
           );
           this._renderBackfillProgress(tournamentId, coverage);
           const counts = coverage.counts || {};
           const active = Number(counts.pending || 0) +
             Number(counts.leased || 0) +
             Number(counts.retryable || 0) > 0;
           if (coverage.verified || !active) {
             clearInterval(this._backfillPollers.get(key));
             this._backfillPollers.delete(key);
             const button = document.querySelector(
               '#tournaments-table button[data-recover="' + key + '"]'
             );
             if (button) {
               button.disabled = coverage.verified ? true : !this.isUnlocked();
               button.dataset.recoveryComplete = coverage.verified ? '1' : '0';
               button.textContent = coverage.verified
                 ? 'Recovery complete'
                 : 'Retry recovery';
             }
             toast(
               coverage.verified
                 ? 'All expected decklists are recovered.'
                 : 'Recovery finished with decklists still missing. You can retry it.',
               coverage.verified ? 'success' : 'warn'
             );
           }
         } catch (e) {
           // Keep polling through a temporary network failure.
         }
       };
       this._backfillPollers.set(key, setInterval(poll, 3000));
       poll();
     },

    async loadTournaments() {
      try {
        const [list, scrapeStatus] = await Promise.all([
          api('/api/settings/tournaments'),
          api('/api/scrape/status').catch(() => null),
        ]);
        const tbody = document.querySelector('#tournaments-table tbody');
        this.renderHealth(list);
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
          const enrichment = t.decklist_enrichment || {};
          const enrichmentCounts = enrichment.counts || {};
          const enrichmentLabels = {
            waiting: 'Waiting for core results',
            not_published: 'No published decklists',
            complete: 'Decklists verified',
            in_progress: 'Enriching decklists',
            pending: 'Decklists pending',
            failed: 'Decklist retries exhausted',
          };
          const statusBadge = (() => {
            switch (t.scrape_status) {
              case 'ok': return '<span class="badge success">core ready</span>';
              case 'failed': return '<span class="badge danger">core failed</span>';
              case 'in_progress': return '<span class="badge">loading core…</span>';
               case 'rejected_pre_rotation': return '<span class="badge warn">pre-rotation</span>';
              default: return '<span class="badge muted">' + escapeHtml(t.scrape_status || 'pending') + '</span>';
            }
          })();
          const coreFailureDetail = t.scrape_status === 'failed' && t.core_request_failure
            ? '<div class="muted" style="margin-top:4px;font-size:12px">Failed request: ' +
              escapeHtml(t.core_request_failure) + '</div>'
            : '';
          const importStopDetail = t.import_stop
            ? '<div class="muted" style="margin-top:4px;font-size:12px">' +
              escapeHtml(t.import_stop.message) + '</div>'
            : '';
          const enrichmentDetail = Number(enrichmentCounts.expected || 0) > 0
            ? ' · ' + Number(enrichmentCounts.complete || 0) + '/' +
              Number(enrichmentCounts.expected || 0) + ' published'
            : '';
          const enrichmentBadge = '<div class="muted" style="margin-top:4px;font-size:12px">' +
            escapeHtml(enrichmentLabels[enrichment.status] || 'Decklist status unavailable') +
            escapeHtml(enrichmentDetail) + '</div>';
           const scopeBadge = t.is_active === 1
             ? '<span class="badge success">active</span>'
             : '<span class="badge muted">archived</span>';
           const backfillKey = String(t.id);
           const lastCoverage = this._backfillLastCoverage.get(backfillKey);
           const recoveryActive = this._backfillPollers.has(backfillKey);
           const recoveryComplete = !!(lastCoverage && lastCoverage.verified);
           const recoveryLabel = recoveryActive
             ? 'Recovering…'
             : recoveryComplete
               ? 'Recovery complete'
               : 'Recover decklists';
            const canRecoverDecklists = (
              t.scrape_status === 'ok' || t.scrape_status === 'failed'
            ) && Number(enrichmentCounts.missing || 0) > 0 &&
              ['pending', 'failed'].includes(enrichment.status);
            const recoveryProgress = canRecoverDecklists
             ? '<div class="backfill-progress"' +
               ' data-recovery-progress="' + t.id + '"' +
               (recoveryActive || lastCoverage ? '' : ' hidden') + '>' +
               '<div class="backfill-progress-header">' +
               '<span data-recovery-label>Checking recovery progress</span>' +
               '<span data-recovery-count class="backfill-progress-count"></span>' +
               '</div>' +
               '<div class="backfill-progress-track"><div data-recovery-fill class="backfill-progress-fill"></div></div>' +
               '<div data-recovery-detail class="backfill-progress-detail"></div>' +
               '</div>'
             : '';
           return '<tr class="no-hover">' +
            '<td><a href="' + escapeHtml(t.url) + '" target="_blank" rel="noopener">' + escapeHtml(t.url) + '</a></td>' +
            '<td>' + escapeHtml(t.name || '—') + '</td>' +
            '<td>' + escapeHtml(t.date || '—') + '</td>' +
             '<td>' + scopeBadge + '</td>' +
            '<td class="muted">' + escapeHtml(t.last_scraped_at || 'never') + '</td>' +
             '<td>' + statusBadge + importStopDetail + coreFailureDetail + enrichmentBadge + '</td>' +
              '<td><div class="row gap" style="flex-wrap:wrap">' +
                (t.is_active === 1
                  ? '<button class="btn btn-danger" data-clean-restart="' + t.id + '"' +
                    (this.isUnlocked() ? '' : ' disabled') + '>Restart clean</button>'
                  : '') +
                (canRecoverDecklists
                  ? '<button class="btn btn-secondary" data-recover="' + t.id + '"' +
                    (this.isUnlocked() && !recoveryActive && !recoveryComplete ? '' : ' disabled') +
                    (recoveryComplete ? ' data-recovery-complete="1"' : '') + '>' +
                    recoveryLabel + '</button>' + recoveryProgress
                 : '') +
               '<button class="btn btn-danger" data-remove="' + t.id + '"' +
                 (this.isUnlocked() ? '' : ' disabled') + '>Remove</button>' +
               '</div></td>' +
            '</tr>';
         }).join('');
         this._backfillLastCoverage.forEach((coverage, tournamentId) => {
           this._renderBackfillProgress(tournamentId, coverage);
         });
         tbody.querySelectorAll('button[data-recover]').forEach(b => {
           b.addEventListener('click', async () => {
             if (!this.isUnlocked()) {
               toast('Unlock edit mode to recover decklists', 'warn');
               return;
             }
             if (!confirm(
               'Recover only the missing decklists for this tournament? ' +
               'Existing decklists will be kept.'
             )) return;
             b.disabled = true;
             try {
                try {
                  const before = await api(
                    '/api/scrape/backfill-decklists/coverage/' +
                    encodeURIComponent(b.dataset.recover),
                    { noCache: true }
                  );
                  this._backfillBaselines.set(String(b.dataset.recover), {
                    initialMissing: Number((before.counts || {}).missing || 0),
                  });
                  this._renderBackfillProgress(b.dataset.recover, before);
                } catch (e) {
                  // Recovery can still start if the initial progress read fails.
                }
               await api(
                 '/api/scrape/backfill-decklists?tournament_id=' +
                 encodeURIComponent(b.dataset.recover),
                 { method: 'POST' }
               );
               toast(
                 'Targeted recovery started. Check the scrape log and coverage report.',
                 'success'
               );
                this._startBackfillPoller(b.dataset.recover);
             } catch (e) {
               b.disabled = false;
               toast('Recovery failed to start: ' + e.message, 'error');
             }
           });
         });
        tbody.querySelectorAll('button[data-clean-restart]').forEach(b => {
          b.addEventListener('click', async () => {
            if (!this.isUnlocked()) {
              toast('Unlock edit mode to restart a tournament', 'warn');
              return;
            }
            if (!confirm(
              'Restart this tournament from scratch? Existing tournament rows and ' +
              'saved import checkpoints will be replaced. Fresh source data will be fetched.'
            )) return;
            b.disabled = true;
            try {
              await api(
                '/api/scrape/' + encodeURIComponent(b.dataset.cleanRestart) + '?clean=1',
                { method: 'POST', retry: false }
              );
              toast('Clean tournament restart started', 'success');
              this._startScrapePoller();
            } catch (e) {
              b.disabled = !this.isUnlocked();
              toast('Could not restart tournament: ' + e.message, 'error');
            }
          });
        });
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
      } catch (e) {
        MetaScope.ui.errorState(document.getElementById('data-health'), 'the event list', () => this.loadTournaments());
        const tbody = document.querySelector('#tournaments-table tbody');
        if (tbody && !tbody.querySelector('button')) {
          tbody.innerHTML = '<tr><td colspan="7" class="muted">Could not load the event list.</td></tr>';
        }
      }
    },
    // What a visitor needs: which events count, and how complete each one is.
    renderHealth(list) {
      const host = document.getElementById('data-health');
      if (!host) return;
      const ui = MetaScope.ui;
      const day = v => {
        const d = new Date(String(v || '').slice(0, 10) + 'T00:00:00Z');
        return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
      };
      const current = list.filter(t => t.is_active === 1);
      const archived = list.length - current.length;
      if (!list.length) { host.innerHTML = '<p class="muted">No events yet.</p>'; return; }
      const rows = current.map(t => {
        const en = t.decklist_enrichment || {};
        const c = en.counts || {};
        const have = Number(c.complete || 0), expected = Number(c.expected || 0);
        let badge = ['muted', 'Waiting'];
        if (t.scrape_status === 'failed') badge = ['danger', 'Import failed'];
        else if (t.scrape_status === 'in_progress') badge = ['muted', 'Loading'];
        else if (en.status === 'complete') badge = ['success', 'Complete'];
        else if (en.status === 'not_published') badge = ['warn', 'Lists not out'];
        else if (expected > 0 && have / expected >= 0.98) badge = ['success', 'Nearly all in'];
        else if (en.status === 'failed') badge = ['warn', 'Lists missing'];
        else if (en.status === 'pending' || en.status === 'in_progress') badge = ['muted', 'Adding lists'];
        const lists = expected > 0
          ? ui.num(have) + ' of ' + ui.num(expected) + ' decklists published'
          : en.status === 'not_published' ? 'Decklists not published yet' : 'No decklist count yet';
        return '<li class="health-row">' +
          '<span class="health-name">' + escapeHtml(t.name || t.url) + '</span>' +
          '<span class="badge ' + badge[0] + '">' + badge[1] + '</span>' +
          '<span class="health-meta">' + escapeHtml(day(t.date) || 'No date') + ' · ' + lists + '</span>' +
          '<span class="health-meta health-checked">' +
            (day(t.last_scraped_at) ? 'Last checked ' + day(t.last_scraped_at) : 'Not checked yet') + '</span>' +
          '</li>';
      }).join('');
      host.innerHTML = '<ul class="health-list">' + rows + '</ul>' +
        (archived ? '<p class="muted health-archived">' + archived + ' older event' + (archived === 1 ? ' is' : 's are') +
          ' archived. The full list is under Operator tools.</p>' : '');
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
          'Look up the TCG API set.id in the provider documentation ' +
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
        if (data && data.backend === 'managed_postgres') {
          line.textContent = 'Production data uses managed PostgreSQL. Backups and recovery are handled in the Database tool.';
          const btn = document.getElementById('backup-now-btn');
          if (btn) {
            btn.disabled = true;
            btn.title = 'SQLite backups are unavailable for managed PostgreSQL';
          }
          return;
        }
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
        // The server can spend up to 120 seconds creating and checking a backup.
        // Never retry this POST: a timeout must not start a second backup.
        const data = await api('/api/admin/backup-now', {
          method: 'POST', timeoutMs: 125000, retry: false,
        });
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
    async loadDiscoveryStatus() {
      const line = document.getElementById('discovery-status-line');
      if (!line) return;
      try {
        const data = await api('/api/settings/tournament-discovery');
        if (!data || !data.checked_at) {
          line.textContent = 'Tournament discovery has not run yet — click "Check Limitless Labs Now" or wait for tomorrow\'s scheduled check.';
          return;
        }
        const when = data.checked_at.replace('T', ' ').replace(/\.\d+.*$/, ' UTC');
        if (!data.ok) {
          line.innerHTML = '⚠️ Last discovery check (' + escapeHtml(when) + ') failed: ' + escapeHtml(data.error || 'unknown error');
          return;
        }
        const added = data.added || [];
        if (added.length === 0) {
          line.textContent = '✅ Last checked Limitless Labs: ' + when + ' — no new tournaments found.';
        } else {
          const names = added.map(a => escapeHtml(a.label)).join(', ');
          line.innerHTML = '🆕 Last checked ' + escapeHtml(when) + ' — added ' + added.length +
            ' new tournament' + (added.length === 1 ? '' : 's') + ': <strong>' + names + '</strong>';
        }
      } catch (e) {
        line.textContent = 'Could not load discovery status: ' + e.message;
      }
    },
    async checkDiscoveryNow() {
      if (!this.isUnlocked()) { toast('Unlock edit mode first', 'warn'); return; }
      const btn = document.getElementById('discovery-check-btn');
      if (btn) { btn.disabled = true; btn.textContent = 'Checking…'; }
      try {
        const data = await api('/api/settings/tournament-discovery/check', {
          method: 'POST', timeoutMs: 30000, retry: false,
        });
        const added = data.added || [];
        if (added.length === 0) {
          toast('No new tournaments found', 'success');
        } else {
          toast('Added ' + added.length + ' new tournament' + (added.length === 1 ? '' : 's') + ' — scraping now', 'success');
          this.loadTournaments();
        }
        this.loadDiscoveryStatus();
      } catch (e) {
        toast('Discovery check failed: ' + e.message, 'error');
      } finally {
        if (btn) { btn.disabled = !this.isUnlocked(); btn.textContent = 'Check Limitless Labs Now'; }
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

// ------------------------------------------------------------
// Deck Quiz module
// ------------------------------------------------------------
(function () {
  const { api, toast, confirmToast, escapeHtml, initDivisionTabs } = window.MetaScope.utils;
  const MS = window.MetaScope;
  const quizDeck = r => MS.ui.deckName(r) + (r && r.no_partner ? ', no partner' : '');

  // ---------- Quiz (question flow) ----------
  // Progress lives in sessionStorage (survives reload); each question is one
  // history entry ({mdQuiz: index}), so browser Back steps one question.
  const QUIZ_KEY = 'mdQuiz';
  MS.quiz = {
    state: { questions: [], answers: [], index: 0 },
    _timer: null,
    _run: 0,
    async init() {
      await initDivisionTabs();
      const startBtn = document.getElementById('quiz-start-btn');
      if (!startBtn) return; // not on quiz page
      startBtn.addEventListener('click', () => this.start());
      document.getElementById('quiz-back-btn').addEventListener('click', () => this.back());
      // Keyboard shortcut: digits 1-4 pick options
      document.addEventListener('keydown', (e) => {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (document.getElementById('quiz-question').hidden) return;
        const n = parseInt(e.key, 10);
        if (n >= 1 && n <= 4) {
          const opts = document.querySelectorAll('.quiz-option');
          if (opts[n - 1]) opts[n - 1].click();
        }
      });
      await this.loadQuestions();
    },
    async loadQuestions() {
      const startBtn = document.getElementById('quiz-start-btn');
      const host = document.getElementById('quiz-load-error');
      startBtn.disabled = true;
      try {
        const data = await api('/api/quiz/questions');
        this.state.questions = data.questions || [];
        document.getElementById('quiz-step-total').textContent = data.num_questions;
      } catch (e) {
        MS.ui.errorState(host, 'the quiz', () => this.loadQuestions());
        return;
      }
      host.innerHTML = '';
      startBtn.disabled = false;
      window.addEventListener('popstate', () => this.sync());
      // Coming back from the result page out of the back/forward cache.
      window.addEventListener('pageshow', (e) => { if (e.persisted) this.sync(); });
      this.sync();
    },
    _histIndex() {
      const st = window.history.state;
      return st && Number.isInteger(st.mdQuiz) ? st.mdQuiz : null;
    },
    _save() {
      try { sessionStorage.setItem(QUIZ_KEY, JSON.stringify(this.state.answers)); } catch (e) { /* private mode */ }
    },
    _saved() {
      try {
        const a = JSON.parse(sessionStorage.getItem(QUIZ_KEY));
        return Array.isArray(a) && a.length === this.state.questions.length ? a : null;
      } catch (e) { return null; }
    },
    _clear() {
      try { sessionStorage.removeItem(QUIZ_KEY); } catch (e) { /* ignore */ }
    },
    _pushStep(i) {
      window.history.pushState(Object.assign({}, window.history.state, { mdQuiz: i }), '');
    },
    // Show whatever the current history entry says.
    sync() {
      clearTimeout(this._timer);
      this._timer = null;
      this._run += 1;
      const h = this._histIndex();
      if (h === null) { this.show('quiz-intro'); return; }
      const saved = this._saved();
      if (!saved) {
        // Finished quiz: drop its old question steps so one more Back leaves.
        this.show('quiz-intro');
        window.history.go(-(h + 1));
        return;
      }
      this.state.answers = saved;
      const gap = saved.findIndex(a => a === null);
      this.state.index = Math.max(0, Math.min(h, gap < 0 ? saved.length - 1 : gap));
      this.show('quiz-question');
      this.renderCurrent();
    },
    start() {
      this.state.answers = new Array(this.state.questions.length).fill(null);
      this.state.index = 0;
      this._save();
      this._pushStep(0);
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
      if (this._timer) return; // a second tap must not skip a question
      this.state.answers[this.state.index] = optionIndex;
      this._save();
      // Visual confirm
      const opts = document.querySelectorAll('.quiz-option');
      opts.forEach(o => o.classList.remove('selected'));
      const picked = opts[optionIndex];
      if (picked) picked.classList.add('selected', 'pulse');
      // Advance after a short beat so the user sees their pick.
      this._timer = setTimeout(() => {
        this._timer = null;
        if (this.state.index < this.state.questions.length - 1) {
          this.state.index += 1;
          this._pushStep(this.state.index);
          this.renderCurrent();
        } else {
          this.submit();
        }
      }, 240);
    },
    back() {
      if (this.state.index === 0) return;
      clearTimeout(this._timer);
      this._timer = null;
      if (this._histIndex() === this.state.index) { window.history.back(); return; }
      this.state.index -= 1;
      this.renderCurrent();
    },
    async submit() {
      const run = this._run;
      this.show('quiz-loading');
      try {
        const data = await api('/api/quiz/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ answers: this.state.answers }),
        });
        if (run !== this._run) return; // the player stepped back meanwhile
        this._clear();
        // Navigate to the shareable URL.
        window.location.href = '/quiz/result?a=' + encodeURIComponent(data.token);
      } catch (e) {
        if (run !== this._run) return;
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
  // Same 47 to 53 even band as every matchup on the site.
  function colorWinRate(wr) {
    if (wr == null) return 'wr-unknown';
    const k = MS.ui.bucket(wr);
    return k === 'favorable' ? 'wr-good' : k === 'unfavorable' ? 'wr-bad' : 'wr-mid';
  }
  function fitNumber(rec) {
    return Math.round(rec.fit_score != null ? rec.fit_score : rec.fit);
  }
  // The server note about set codes is only true when a card line lacks one.
  function setCodeNote(text) {
    const lines = String(text || '').split('\n').filter(l => /^\d+\s/.test(l));
    const missing = lines.filter(l => !/\s[A-Z][A-Z0-9-]{1,5}\s+[A-Z]{0,3}\d+[a-z]?\s*$/.test(l)).length;
    const base = 'Paste into PTCG Live → Decks → Import.';
    if (!missing) return base;
    if (missing === lines.length) return base + ' Set codes are not included; the importer will prompt you to choose a printing for each card.';
    return base + ' Some cards have no set code; the importer will prompt you to choose a printing for those.';
  }

  MS.quizResult = {
    state: { result: null },
    _gen: 0,
    async init() {
      initDivisionTabs();
      const stage = document.getElementById('quiz-result-stage');
      if (!stage) return;
      // Wire shared buttons once
      document.getElementById('qr-share-btn').addEventListener('click', () => this.copyShareLink());
      document.getElementById('qr-modal-close').addEventListener('click', () => this.closeModal());
      document.getElementById('qr-modal-backdrop').addEventListener('click', () => this.closeModal());
      document.getElementById('qr-modal-copy').addEventListener('click', () => this.copyDecklist());
      document.getElementById('qr-modal-download').addEventListener('click', () => this.downloadDecklist());
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') this.closeModal();
      });
      await this.load();
    },
    async load() {
      const token = document.getElementById('quiz-result-stage').dataset.token || '';
      if (!token) { this.showError(); return; }
      try {
        const data = await api('/api/quiz/result/' + encodeURIComponent(token));
        this.state.result = data;
        this.render(data);
      } catch (e) {
        console.error(e);
        // A 4xx means the link itself is bad. Anything else is worth a retry.
        if (e.httpStatus >= 400 && e.httpStatus < 500) this.showError();
        else MS.ui.errorState(document.getElementById('quiz-result-loading'), 'your result', () => this.load());
      }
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
      this._others = data.alternatives || [];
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
        const val = Number(a.val) || 0;
        const pct = Math.max(0, Math.min(100, ((val + a.range) / (a.range * 2)) * 100));
        const lean = val > 0 ? a.pos : val < 0 ? a.neg : '';
        return (
          '<div class="qr-meter" role="img" aria-label="' + a.neg + ' to ' + a.pos + ': ' +
              (lean ? 'leans ' + lean : 'in the middle') + '">' +
            '<span class="qr-meter-label' + (val < 0 ? ' is-side' : '') + '">' + a.neg + '</span>' +
            '<div class="qr-meter-track">' +
              '<div class="qr-meter-fill" style="left:' + Math.min(50, pct).toFixed(1) + '%; width:' +
                Math.abs(pct - 50).toFixed(1) + '%; background:' + p.color + '"></div>' +
              '<div class="qr-meter-mid" aria-hidden="true"></div>' +
            '</div>' +
            '<span class="qr-meter-label' + (val > 0 ? ' is-side' : '') + '">' + a.pos + '</span>' +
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
    // The pick follows your answers. When it is losing, name the closest deck
    // that is winning, so nobody sleeves up a weak deck without knowing.
    _saferHtml() {
      const safer = (this._others || []).find(a => a.win_rate >= 50);
      if (!safer) return ' It is not the safest pick.';
      return ' For results, the closest winning deck is <a href="/decks/' + encodeURIComponent(safer.archetype) + '">' +
        escapeHtml(quizDeck(safer)) + '</a>: ' + fitNumber(safer) + '% match, wins ' + fmtPct(safer.win_rate, 1) + '.';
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
            '<h2 class="qr-hero-name">' + escapeHtml(quizDeck(rec)) + '</h2>' +
            '<div class="qr-hero-fit">' +
              '<span class="qr-hero-fit-num">' + fitNumber(rec) + '%</span>' +
              '<span class="qr-hero-fit-label">match</span>' +
            '</div>' +
          '</div>' +
          '<p class="qr-hero-blurb">' + escapeHtml(rec.blurb || '') + '</p>' +
          '<p class="qr-scope">All divisions, current meta. Shares are for this exact version.</p>' +
          '<div class="qr-hero-stats">' +
            '<div class="qr-hero-stat"><span class="qhs-num">' + fmtPct(rec.usage_share, 1) + '</span><span class="qhs-label">meta share</span></div>' +
            '<div class="qr-hero-stat"><span class="qhs-num ' + colorWinRate(rec.win_rate) + '">' + fmtPct(rec.win_rate, 1) + '</span><span class="qhs-label">win rate</span></div>' +
            '<div class="qr-hero-stat"><span class="qhs-num">' + MS.ui.num(rec.player_count || 0) + '</span><span class="qhs-label">players</span></div>' +
          '</div>' +
          (rec.win_rate != null && rec.win_rate < 48 ? '<p class="qr-caveat">Its results are below average right now. It fits how you like to play.' + this._saferHtml() + '</p>' : '') +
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
      el.querySelector('[data-action="view-decklist"]').addEventListener('click', (e) => {
        this.openDecklist(rec.archetype, e.currentTarget, quizDeck(rec));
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
      const maxUse = Math.max(20, ...divs.map(d => rec.divisions[d].usage_share || 0));
      const cells = divs.map(d => {
        const dv = rec.divisions[d];
        const usePct = (dv.usage_share || 0);
        const barPct = Math.round((usePct / maxUse) * 100);
        return (
          '<div class="qr-div-row">' +
            '<div class="qr-div-name">' + divisionDot(d) + divisionLabel(d) + '</div>' +
            '<div class="qr-div-bar"><div class="qr-div-bar-fill qr-div-' + d + '" style="width:' + barPct + '%"></div></div>' +
            '<div class="qr-div-stats">' +
              '<span><strong>' + fmtPct(usePct, 1) + '</strong> meta</span>' +
              '<span class="' + colorWinRate(dv.win_rate) + '"><strong>' + fmtPct(dv.win_rate, 1) + '</strong> win</span>' +
              '<span><strong>' + (dv.day2_conversion != null ? Math.round(dv.day2_conversion) + '%' : '—') + '</strong> make Day 2</span>' +
              '<span class="muted">' + MS.ui.num(dv.player_count || 0) + ((dv.player_count || 0) === 1 ? ' player' : ' players') + ((dv.player_count || 0) < 30 ? ', few' : '') + '</span>' +
            '</div>' +
          '</div>'
        );
      }).join('');
      el.innerHTML = (
        '<div class="card-head"><h2>How this deck performs across divisions</h2></div>' +
        '<p class="qr-div-head">Meta share by division</p>' +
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
          '<h3 class="qr-alt-name">' + escapeHtml(quizDeck(rec)) + '</h3>' +
          '<p class="qr-alt-blurb">' + escapeHtml(rec.blurb || '') + '</p>' +
          '<div class="qr-alt-stats">' +
            '<span><strong>' + fitNumber(rec) + '%</strong> match</span>' +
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
          this.openDecklist(card.dataset.archetype, btn, card.querySelector('.qr-alt-name').textContent);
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
    async openDecklist(archetype, opener, name) {
      const modal = document.getElementById('qr-modal');
      const body = document.getElementById('qr-modal-body');
      const title = document.getElementById('qr-modal-title');
      const copyBtn = document.getElementById('qr-modal-copy');
      const dlBtn = document.getElementById('qr-modal-download');
      const gen = ++this._gen;
      this._currentDecklist = null;
      copyBtn.disabled = dlBtn.disabled = true;
      title.textContent = (name || archetype) + ' — decklist';
      body.innerHTML = '<span class="sr-only" role="status">Loading…</span>' + MS.ui.skeleton(8, 20);
      if (modal.hidden) {
        modal.hidden = false;
        modal.classList.remove('hidden');
        MS.ui.layer.open(modal, () => this.closeModal(), opener);
      }
      document.getElementById('qr-modal-close').focus();
      const stale = () => gen !== this._gen || modal.hidden;
      try {
        const data = await api('/api/decks/' + encodeURIComponent(archetype) + '/export');
        if (stale()) return;
        this._currentDecklist = data;
        const sourceText = data.source_player && data.source_player.name
          ? 'Source: ' + escapeHtml(data.source_player.name) +
            (data.source_player.final_standing ? ' · placed #' + data.source_player.final_standing : '') +
            (data.source_player.tournament_name ? ' · ' + escapeHtml(data.source_player.tournament_name) : '')
          : '';
        body.innerHTML = (
          (sourceText ? '<div class="qr-modal-source muted">' + sourceText + '</div>' : '') +
          '<pre class="qr-modal-pre" tabindex="0">' + escapeHtml(data.text) + '</pre>' +
          '<p class="muted qr-modal-note">' + setCodeNote(data.text) + '</p>'
        );
        copyBtn.disabled = dlBtn.disabled = false;
      } catch (e) {
        if (stale()) return;
        // 4xx is an answer ("no list for this deck"), not something to retry.
        if (e.httpStatus >= 400 && e.httpStatus < 500) {
          body.innerHTML = '<div class="muted" role="alert">Could not load decklist: ' + escapeHtml(e.message || '') + '</div>';
        } else {
          MS.ui.errorState(body, 'decklist', () => this.openDecklist(archetype, opener, name));
        }
      }
    },
    closeModal() {
      const modal = document.getElementById('qr-modal');
      if (!modal || modal.hidden) return;
      modal.hidden = true;
      modal.classList.add('hidden');
      MS.ui.layer.closed(modal);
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
